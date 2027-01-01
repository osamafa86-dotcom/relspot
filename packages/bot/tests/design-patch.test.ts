import { describe, expect, it } from "vitest";
import { type DesignInput, designRequest } from "../src/claude/prompts.ts";
import {
  type DesignChange,
  type DesignOutcome,
  designSchema,
  toDesignOutcome,
} from "../src/claude/schemas.ts";
import { type DesignFile, written } from "../src/design-files.ts";
import { B, M } from "../src/messages.ts";
import type { TestApp } from "./helpers/app.ts";
import type { Sent } from "./helpers/fake-telegram.ts";
import { now, ONE_SIZE, previewed, usualDraft } from "./helpers/flow.ts";

const start: DesignFile[] = [
  { name: "template.json", content: '{ "id": "custom" }' },
  { name: "index.html", content: "<p>one</p>\n<p>two</p>" },
  { name: "style.css", content: ".a { color: red; }\n.b { color: red; }" },
];
const change = (file: string, find: string, replace: string): DesignChange => ({ file, find, replace });
const css = (files: DesignFile[]): string | undefined =>
  files.find((file) => file.name === "style.css")?.content;

describe("a template of which only parts are written", () => {
  it("is the one it starts from with each part put in its place, in order", () => {
    const result = written(
      start,
      [],
      [
        change("style.css", ".a { color: red; }", ".a { color: green; }"),
        // Found in what the change before it wrote.
        change("style.css", "color: green", "color: blue"),
        change("index.html", "<p>two</p>", ""),
      ],
    );
    expect(result).toEqual({
      ok: true,
      files: [
        start[0],
        { name: "index.html", content: "<p>one</p>\n" },
        { name: "style.css", content: ".a { color: blue; }\n.b { color: red; }" },
      ],
    });
    // What it started from is as it was.
    expect(css(start)).toContain(".a { color: red; }");
  });

  it("takes what is put in word for word, whatever signs it holds", () => {
    const result = written(start, [], [change("index.html", "two", "$& $1 $$ \\n")]);
    expect(result.ok && result.files[1]?.content).toBe("<p>one</p>\n<p>$& $1 $$ \\n</p>");
  });

  it("takes whole files among them: new ones, and in place of those of their name", () => {
    const svg = { name: "mark.svg", content: "<svg/>" };
    const result = written(
      start,
      [svg, { name: "style.css", content: ".c {}" }],
      [change("style.css", ".c", ".d")],
    );
    expect(result).toEqual({
      ok: true,
      files: [start[0], start[1], { name: "style.css", content: ".d {}" }, svg],
    });
  });

  it("is refused whole, naming each part that has no one place and the file to write whole", () => {
    const result = written(
      start,
      [],
      [
        change("index.html", "one", "1"),
        change("style.css", "color: red", "color: green"),
        change("style.css", ".z", ".y"),
        change("extra.css", "a", "b"),
        change("index.html", "", "x"),
      ],
    );
    expect(result.ok).toBe(false);
    const problems = result.ok ? [] : result.problems;
    expect(problems).toHaveLength(4);
    expect(problems[0]).toMatch(/style\.css.*2 times/);
    expect(problems[1]).toMatch(/style\.css.*not in the file/);
    expect(problems[2]).toMatch(/extra\.css.*no such file/);
    expect(problems[3]).toMatch(/index\.html.*empty/);
    for (const problem of problems) expect(problem).toContain("whole");
  });

  it("is a whole template when its page and its description are both there and nothing is a part", () => {
    // A file that was left out is gone from it, as it always was.
    const whole = [start[0], start[1]] as DesignFile[];
    expect(written(start, whole, [])).toEqual({ ok: true, files: whole });
    // One file alone is laid over what there is.
    expect(written(start, [{ name: "style.css", content: ".c {}" }], [])).toEqual({
      ok: true,
      files: [start[0], start[1], { name: "style.css", content: ".c {}" }],
    });
    expect(written(start, [], [])).toEqual({ ok: true, files: start });
  });

  it("cannot be made of parts when there is nothing to start from", () => {
    expect(written(undefined, start, [])).toEqual({ ok: true, files: start });
    const result = written(undefined, start, [change("style.css", ".a", ".b")]);
    expect(result).toMatchObject({ ok: false });
  });
});

describe("the designer's answer", () => {
  it("carries the parts beside the files", () => {
    const raw = {
      outcome: "design" as const,
      files: [],
      changes: [change("style.css", "red", "green")],
      fields: [],
      note: "",
      reason: null,
    };
    expect(toDesignOutcome(designSchema.parse(raw))).toEqual({
      outcome: "design",
      files: [],
      changes: raw.changes,
      fields: [],
      note: "",
    });
    expect(designSchema.safeParse({ ...raw, changes: [{ file: "style.css", find: "red" }] }).success).toBe(
      false,
    );
  });
});

describe("what the designer is told of writing parts", () => {
  const input: DesignInput = {
    brief: "شريط أخضر",
    editorText: "نص",
    media: [],
    current: usualDraft,
    sizes: ["1:1"],
    contract: "C",
    baseCss: "B",
    brand: "R",
    base: { role: "current", files: start },
  };
  const textOf = (request: ReturnType<typeof designRequest>): string =>
    request.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");

  it("is when it may, and that each part has one place", () => {
    const { system } = designRequest(input);
    expect(system).toContain("changes:");
    expect(system).toMatch(/exactly once/);
    expect(textOf(designRequest(input))).toContain("The present template");
    expect(
      textOf(
        designRequest({
          ...input,
          review: { files: start, fields: [], problems: ["style.css: x"], pictures: [] },
        }),
      ),
    ).toContain("The template as it stands");
  });
});

// ----- a request

const needsDesigner = { outcome: "needs_designer", brief: "شريط أخضر" } as const;
type Previewed = TestApp & { card: Sent; preview: Sent };
const stored = (t: TestApp, name: string): string | undefined => {
  const file = t.store.ownTemplate(1)?.find((entry) => entry.name === name);
  return file === undefined ? undefined : Buffer.from(file.base64, "base64").toString("utf8");
};
/** A change of the present template by one part at the head of its style sheet. */
const part =
  (mark: string, more: Partial<Extract<DesignOutcome, { outcome: "design" }>> = {}) =>
  (input: DesignInput): DesignOutcome => {
    const files = input.review?.files ?? input.base.files;
    const first =
      (css(files) ?? "").split("\n").find((line) => (css(files) ?? "").split(line).length === 2) ?? "";
    return {
      outcome: "design",
      files: [],
      changes: [change("style.css", first, `/* ${mark} */\n${first}`)],
      fields: input.current.fields,
      note: "جعلت الشريط أخضر",
      ...more,
    };
  };

async function changed(
  script: (t: TestApp) => void,
  env: Record<string, string> = ONE_SIZE,
): Promise<Previewed> {
  const t = await previewed({
    env,
    setup: (app) => {
      app.claude.reply("edit", needsDesigner);
      script(app);
    },
  });
  await t.tg.text(t.editor, "اجعل الشريط أخضر", { replyTo: t.preview.id });
  await t.app.settled();
  return t;
}

describe("a change to a design that comes in parts", () => {
  it("is laid over the template the editor has seen, and shown", async () => {
    const t = await changed((app) => app.claude.reply("design", part("green"), { outcome: "keep" }));
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });
    expect(stored(t, "style.css")).toContain("/* green */");
    expect(stored(t, "index.html")).toBeDefined();
    // What is drawn next to the designer's next look is the whole template.
    expect(
      t.claude
        .inputs("design")[1]
        ?.review?.files.map((file) => file.name)
        .sort(),
    ).toEqual(["index.html", "style.css", "template.json"]);
  });

  it("keeps the request's text when it gives none", async () => {
    const t = await changed((app) =>
      app.claude.reply("design", part("green", { fields: [] }), { outcome: "keep" }),
    );
    expect(t.store.getJob(1)?.draft).toMatchObject({ fields: usualDraft.fields });
  });

  it("corrects in parts what it wrote before", async () => {
    const t = await changed((app) =>
      app.claude.reply("design", part("green"), part("darker"), { outcome: "keep" }),
    );
    expect(stored(t, "style.css")).toContain("/* green */");
    expect(stored(t, "style.css")).toContain("/* darker */");
  });

  it("asks for the file whole when a part has no one place, without taking a round for it", async () => {
    const t = await changed(
      (app) =>
        app.claude.reply(
          "design",
          part("lost", { changes: [change("style.css", "no such rule", "x")] }),
          (input) => ({
            outcome: "design",
            files: [{ name: "style.css", content: `${css(input.base.files)}\n/* whole */` }],
            fields: input.current.fields,
            note: "",
          }),
        ),
      { ...ONE_SIZE, RELSPOT_DESIGN_ROUNDS: "0" },
    );
    const [, again] = t.claude.inputs("design");
    expect(again?.review?.problems.join()).toMatch(/style\.css.*whole/);
    expect(again?.review?.files).toEqual(t.claude.inputs("design")[0]?.base.files);
    expect(stored(t, "style.css")).toContain("/* whole */");
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });
  });

  it("leaves the design as it was when its parts never find their place", async () => {
    const lost = part("lost", { changes: [change("style.css", "no such rule", "x")] });
    const t = await changed((app) => app.claude.reply("design", lost, lost, lost, lost, lost, lost), {
      ...ONE_SIZE,
      RELSPOT_DESIGN_ROUNDS: "1",
    });
    // One for the change, one that is given for the lost place, one round of correction.
    expect(t.claude.inputs("design")).toHaveLength(3);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 1 });
    expect(t.store.ownTemplate(1)).toBeUndefined();
    const said = t.tg.to(t.editor.id).map((message) => message.text);
    expect(said).toContain(M.designFailed(1, "change"));
  });

  it("is no way to write a new style: an example is not changed but learned from", async () => {
    const t = await previewed({
      env: { ...ONE_SIZE, RELSPOT_DESIGN_ROUNDS: "0" },
      setup: (app) => app.claude.reply("design", part("green"), part("green")),
    });
    await t.app.engine.requestStyle(1, { words: "بطاقة داكنة" }, t.editor.id);
    await t.app.settled();
    expect(t.claude.inputs("design")[1]?.review?.problems.join()).toContain("whole");
    expect(t.store.ownTemplate(1)).toBeUndefined();
    expect(
      now(t, t.preview)
        .buttons.flat()
        .map((button) => button.label),
    ).toContain(B.approve);
  });
});
