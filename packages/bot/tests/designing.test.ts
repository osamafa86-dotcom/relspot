import { existsSync, readFileSync } from "node:fs";
import { copyFile, rm } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DesignInput } from "../src/claude/prompts.ts";
import type { DesignOutcome } from "../src/claude/schemas.ts";
import { type DesignFile, readTemplateFolder, textFiles } from "../src/design-files.ts";
import { loadDesignerBasics } from "../src/designing.ts";
import { jobDir } from "../src/job-files.ts";
import { B, M } from "../src/messages.ts";
import type { TestApp } from "./helpers/app.ts";
import { FakeClaude } from "./helpers/fake-claude.ts";
import { FakeRenderer } from "./helpers/fake-renderer.ts";
import type { Sent } from "./helpers/fake-telegram.ts";
import {
  datas,
  labels,
  last,
  now,
  ONE_SIZE,
  previewed,
  requested,
  restarted,
  usualDraft,
} from "./helpers/flow.ts";
import { repoRoot, tiny } from "./helpers/paths.ts";

const news = path.join(repoRoot, "templates", "news");
const newsFiles = async (): Promise<DesignFile[]> => textFiles(await readTemplateFolder(news));
const picture = { mediaType: "image/jpeg", base64: readFileSync(tiny).toString("base64") };

/** The files it was given, with a rule of its own at the end of the style sheet. */
const restyled = (files: DesignFile[], mark: string): DesignFile[] =>
  files.map((file) =>
    file.name === "style.css"
      ? { ...file, content: `${file.content}\n.band { background: ${mark}; }\n` }
      : file,
  );
/** A designer that changes the present template's style sheet and keeps the request's text. */
const design =
  (mark = "green") =>
  (input: DesignInput): DesignOutcome => ({
    outcome: "design",
    files: restyled(input.base.files, mark),
    fields: input.current.fields,
    note: "جعلت الشريط أخضر",
  });
const needsDesigner = { outcome: "needs_designer", brief: "شريط أخضر" } as const;
const overflow = {
  pieceId: "p1",
  size: "1:1" as const,
  code: "overflow" as const,
  message: 'the text of "headline" does not fit its box',
  details: [{ field: "headline", kind: "clipped", ratio: 1.4 }],
};
const broken = {
  pieceId: "p1",
  code: "template_error" as const,
  message: "the page threw: x is not defined",
};

type Previewed = TestApp & { card: Sent; preview: Sent };
const dirOf = (t: TestApp): string => jobDir(t.dataDir, 1);
const own = (t: TestApp, name: string): string => path.join(dirOf(t), "custom", name);
const states = (t: TestApp): string[] => t.store.events(1).map((event) => event.to);
const photos = (t: TestApp): Sent[] =>
  t.tg.to(t.editor.id).filter((message) => message.method === "sendPhoto");
const stored = (t: TestApp, name: string): string | undefined => {
  const file = t.store.ownTemplate(1)?.find((entry) => entry.name === name);
  return file === undefined ? undefined : Buffer.from(file.base64, "base64").toString("utf8");
};

/** A previewed request, and an edit of it that the fields do not cover. */
async function changed(
  script: (t: TestApp) => void = () => undefined,
  opts: { env?: Record<string, string>; before?: (t: Previewed) => void } = {},
): Promise<Previewed> {
  const t = await previewed({
    env: opts.env ?? ONE_SIZE,
    setup: (app) => {
      app.claude.reply("edit", needsDesigner);
      script(app);
    },
  });
  opts.before?.(t);
  await t.tg.text(t.editor, "اجعل الشريط أخضر", { replyTo: t.preview.id });
  await t.app.settled();
  return t;
}

/** The job is where its first preview left it. */
function untouched(t: Previewed): void {
  expect(t.store.getJob(1)).toMatchObject({
    state: "preview_ready",
    specRev: 1,
    draft: usualDraft,
    pending: null,
    receiptMessageId: null,
  });
  expect(t.store.ownTemplate(1)).toBeUndefined();
  expect(existsSync(path.join(dirOf(t), "custom"))).toBe(false);
  expect(photos(t)).toHaveLength(1);
  expect(datas(now(t, t.preview))).toEqual(["j:1:ok:1", "j:1:edit", "j:1:tpl", "j:1:style"]);
}

describe("what the designer is given", () => {
  it("is the team's guide, the shared style sheet, the brand in words and a built-in template", async () => {
    const basics = await loadDesignerBasics(new FakeRenderer());
    expect(basics.contract).toBe(readFileSync(path.join(repoRoot, "templates", "README.md"), "utf8"));
    expect(basics.baseCss).toBe(
      readFileSync(path.join(repoRoot, "templates", "_shared", "base.css"), "utf8"),
    );
    expect(basics.example.map((file) => file.name).sort()).toEqual([
      "index.html",
      "style.css",
      "template.json",
    ]);
    expect(
      JSON.parse(basics.example.find((file) => file.name === "template.json")?.content ?? "{}"),
    ).toMatchObject({
      id: "frame",
    });
    // The colours and typefaces by the names the style sheets use, and nothing of the font files.
    expect(basics.brand).toContain("--brand-primary:");
    expect(basics.brand).toContain("--font-heading:");
    expect(basics.brand).toContain("data-logo");
    expect(basics.brand).not.toContain("unicode-range");
    expect(basics.brand).not.toContain("@font-face");
    expect(basics.brand.length).toBeLessThan(4000);
  });
});

describe("a change the fields do not cover", () => {
  it("goes to the designer, and comes back as a preview", async () => {
    const before = await readTemplateFolder(news);
    const t = await changed((app) => app.claude.reply("design", design()));

    expect(states(t).slice(-5)).toEqual([
      "editing",
      "designing",
      "preview_queued",
      "previewing",
      "preview_ready",
    ]);
    const inputs = t.claude.inputs("design");
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toMatchObject({
      brief: "اجعل الشريط أخضر",
      editorText: "نص الخبر",
      current: usualDraft,
      sizes: ["1:1"],
      media: t.claude.inputs("understand")[0]?.media,
      base: { role: "current", files: await newsFiles() },
    });
    expect(inputs[0]?.review).toBeUndefined();
    expect(inputs[0]?.reference).toBeUndefined();
    expect(inputs[0]?.contract).toContain("data-field");
    expect(inputs[0]?.baseCss).toContain("{");
    expect(inputs[0]?.brand).toContain("--brand-primary:");

    // The design is the job's own: in the database, and laid out in its folder.
    expect(t.store.getJob(1)).toMatchObject({
      state: "preview_ready",
      specRev: 2,
      draft: { ...usualDraft, templateId: "custom" },
      pending: null,
    });
    expect(stored(t, "style.css")).toContain(".band { background: green; }");
    expect(JSON.parse(stored(t, "template.json") ?? "{}")).toMatchObject({ id: "custom" });
    expect(readFileSync(own(t, "style.css"), "utf8")).toContain(".band { background: green; }");
    // The team's template is as it was.
    expect(await readTemplateFolder(news)).toEqual(before);

    expect(t.renderer.renders.map((render) => render.quality)).toEqual(["preview", "check", "preview"]);
    expect(t.renderer.renders.at(-1)?.spec.pieces[0]).toMatchObject({
      templateId: "custom",
      fields: { category: "عاجل", headline: "افتتاح الخط الجديد" },
    });
    // The check's pictures are not kept.
    expect(existsSync(path.join(dirOf(t), "output", "check"))).toBe(false);

    const fresh = last(t);
    expect(fresh.method).toBe("sendPhoto");
    expect(datas(fresh)).toEqual(["j:1:ok:2", "j:1:edit", "j:1:tpl", "j:1:style"]);
    // What the designer says it did goes with the preview.
    expect(fresh.caption ?? fresh.text).toContain("جعلت الشريط أخضر");
    expect(datas(now(t, t.preview))).toEqual([]);
  });

  it("says that it is designing while it does", async () => {
    const t = await previewed({ env: ONE_SIZE, setup: (app) => app.claude.reply("edit", needsDesigner) });
    const gate = t.claude.hold("design");
    await t.tg.text(t.editor, "اجعل الشريط أخضر", { replyTo: t.preview.id });
    await t.claude.held("design");
    expect(t.store.getJob(1)).toMatchObject({ state: "designing" });
    expect(last(t).text).toBe(M.designWorking(1));
    expect(datas(last(t))).toEqual(["j:1:halt"]);
    expect(labels(last(t))).toEqual([B.stopDesign]);
    // A second change waits for the design.
    await t.tg.text(t.editor, "وكبّر العنوان", { replyTo: t.preview.id });
    expect(last(t).text).toBe(M.busyDesigning(1));
    expect(await t.app.engine.requestStyle(1, { words: "نمط آخر" }, t.editor.id)).toBe("designing");
    gate.release();
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });
  });

  it("keep after a clean check ends the rounds", async () => {
    const t = await changed((app) => app.claude.reply("design", design()));
    const [, second] = t.claude.inputs("design");
    expect(t.claude.inputs("design")).toHaveLength(2);
    expect(second?.review).toMatchObject({
      files: restyled(await newsFiles(), "green"),
      fields: usualDraft.fields,
      problems: [],
      pictures: [picture],
    });
  });

  it("shows the designer its check, and the designer corrects it", async () => {
    const t = await changed((app) => app.claude.reply("design", design("green"), design("blue")), {
      env: {},
      before: (app) => app.renderer.failNext([overflow]),
    });
    const inputs = t.claude.inputs("design");
    expect(inputs).toHaveLength(3);
    const problems = inputs[1]?.review?.problems.join("\n") ?? "";
    expect(problems).toContain('"headline"');
    expect(problems).toContain("1:1");
    expect(problems).toContain("1.40");
    // The sizes that were drawn are shown.
    expect(inputs[1]?.review?.pictures.length).toBeGreaterThanOrEqual(1);
    expect(inputs[2]?.review).toMatchObject({ files: restyled(await newsFiles(), "blue"), problems: [] });
    expect(stored(t, "style.css")).toContain("blue");
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });
  });

  it("keeps on record what the check of each round found", async () => {
    const t = await changed((app) => app.claude.reply("design", design("green"), design("blue")), {
      env: {},
      before: (app) => app.renderer.failNext([overflow]),
    });
    const checks = t.logs
      .map((line) => JSON.parse(line) as { msg: string; jobId?: number; round?: number; problems?: string[] })
      .filter((entry) => entry.msg === "a design was checked");
    expect(checks.map((entry) => [entry.jobId, entry.round, entry.problems?.length])).toEqual([
      [1, 0, 1],
      [1, 1, 0],
    ]);
    expect(checks[0]?.problems?.[0]).toContain('"headline"');
  });

  it("after the last round an overflowing design still goes to the ordinary preview", async () => {
    const t = await changed((app) => app.claude.reply("design", design("green"), design("blue")), {
      env: { ...ONE_SIZE, RELSPOT_DESIGN_ROUNDS: "1" },
      before: (app) => app.renderer.failNext([overflow], 2),
    });
    expect(t.claude.inputs("design")).toHaveLength(2);
    expect(t.renderer.renders.map((render) => render.quality)).toEqual([
      "preview",
      "check",
      "check",
      "preview",
    ]);
    expect(stored(t, "style.css")).toContain("blue");
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", draft: { templateId: "custom" } });
  });

  it("asks once and checks once when no correction round is allowed", async () => {
    const t = await changed((app) => app.claude.reply("design", design()), {
      env: { ...ONE_SIZE, RELSPOT_DESIGN_ROUNDS: "0" },
    });
    expect(t.claude.inputs("design")).toHaveLength(1);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });
  });

  it("drops a design that never renders: the job, its template and its preview are as they were", async () => {
    let jobJson = "";
    let preview = "";
    const t = await changed(
      (app) => app.claude.reply("design", design("a"), design("b"), design("c"), design("d")),
      {
        before: (app) => {
          jobJson = readFileSync(path.join(dirOf(app), "job.json"), "utf8");
          preview = readFileSync(path.join(dirOf(app), "output", "preview", "result.json"), "utf8");
          app.renderer.failNext([broken], 4);
        },
      },
    );
    const inputs = t.claude.inputs("design");
    expect(inputs).toHaveLength(4);
    expect(inputs[3]?.review?.problems.join("\n")).toContain("the page threw: x is not defined");
    expect(last(t)).toMatchObject({ text: M.designFailed(1, "change"), buttons: [] });
    untouched(t);
    expect(readFileSync(path.join(dirOf(t), "job.json"), "utf8")).toBe(jobJson);
    expect(readFileSync(path.join(dirOf(t), "output", "preview", "result.json"), "utf8")).toBe(preview);
    expect(existsSync(path.join(dirOf(t), "output", "check"))).toBe(false);
  });

  it("falls back on the last design that rendered when a correction breaks it", async () => {
    const t = await changed((app) => app.claude.reply("design", design("green"), design("blue")), {
      env: { ...ONE_SIZE, RELSPOT_DESIGN_ROUNDS: "1" },
      before: (app) => {
        // The first check is clean; the corrected design does not render.
        app.renderer.failNext([]);
        app.renderer.failNext([broken]);
      },
    });
    expect(t.claude.inputs("design")).toHaveLength(2);
    expect(stored(t, "style.css")).toContain("green");
    expect(readFileSync(own(t, "style.css"), "utf8")).toContain("green");
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });
  });

  it("never lets files the check refuses reach the job's folder", async () => {
    const seen: boolean[] = [];
    const t = await changed((app) =>
      app.claude.reply(
        "design",
        (input) => ({
          outcome: "design",
          files: [...input.base.files, { name: "run.js", content: "alert(1)" }],
          fields: input.current.fields,
          note: "",
        }),
        (input) => {
          seen.push(existsSync(path.join(dirOf(app), "custom")));
          return design()(input);
        },
      ),
    );
    const inputs = t.claude.inputs("design");
    expect(inputs).toHaveLength(3);
    expect(inputs[1]?.review?.problems.join("\n")).toContain("run.js");
    expect(inputs[1]?.review?.pictures).toEqual([]);
    // Nothing of the refused design was laid out or drawn.
    expect(seen).toEqual([false]);
    expect(t.renderer.renders.map((render) => render.quality)).toEqual(["preview", "check", "preview"]);
    expect(existsSync(own(t, "run.js"))).toBe(false);
    expect(t.store.ownTemplate(1)?.map((file) => file.name)).not.toContain("run.js");
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });
  });

  it("sends a design back when the request's text does not suit its fields", async () => {
    const t = await changed((app) =>
      app.claude.reply(
        "design",
        (input) => ({ ...design()(input), fields: [{ key: "nosuch", value: "نص" }] }) as DesignOutcome,
        design(),
      ),
    );
    const inputs = t.claude.inputs("design");
    expect(inputs).toHaveLength(3);
    expect(inputs[1]?.review?.problems.join("\n")).toContain("nosuch");
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });
  });

  it("tells the editor why when it cannot be done, and changes nothing", async () => {
    const t = await changed((app) =>
      app.claude.reply("design", { outcome: "cannot", reason: "لا أستطيع توليد صورة جديدة." }),
    );
    expect(t.claude.inputs("design")).toHaveLength(1);
    expect(last(t)).toMatchObject({ text: M.designCannot(1, "لا أستطيع توليد صورة جديدة."), buttons: [] });
    expect(last(t).text).toContain("لا أستطيع توليد صورة جديدة.");
    untouched(t);
  });

  it("leaves the design as it was when the provider declines", async () => {
    const t = await changed((app) => app.claude.fail("design", "refused"));
    expect(last(t).text).toBe(M.editRefused(1, t.config.aiName));
    untouched(t);
  });

  it("leaves the design as it was when the provider cannot be reached", async () => {
    const t = await changed((app) => app.claude.fail("design", "unavailable"));
    expect(last(t).text).toBe(M.claudeUnavailable(1, t.config.aiName));
    untouched(t);
  });

  it("says that the design failed when the answer is no design", async () => {
    const t = await changed((app) => app.claude.fail("design", "bad_output"));
    expect(last(t).text).toBe(M.designFailed(1, "change"));
    untouched(t);
  });

  it("records every designer request as usage of the job", async () => {
    const t = await changed((app) => app.claude.reply("design", design()));
    expect(t.store.usageOf(1).map((usage) => usage.step)).toEqual(["understand", "edit", "design", "design"]);
  });

  it("puts the note above the proposal when the proposal was being changed", async () => {
    const t = await requested({
      env: ONE_SIZE,
      setup: (app) => {
        app.claude.reply("edit", needsDesigner);
        app.claude.reply("design", { outcome: "cannot", reason: "لا أستطيع." });
      },
    });
    await t.tg.text(t.editor, "اجعل الشريط أخضر", { replyTo: t.card.id });
    await t.app.settled();
    const card = now(t, t.card);
    expect(card.text).toBe(`${M.designCannot(1, "لا أستطيع.")}\n\n${t.card.text}`);
    expect(card.buttons).toEqual(t.card.buttons);
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", specRev: 1, pending: null });
  });
});

describe("a new style", () => {
  it("is designed from words and previewed with the request's text", async () => {
    const t = await requested({ env: ONE_SIZE, setup: (app) => app.claude.reply("design", design("black")) });
    expect(await t.app.engine.requestStyle(1, { words: "  نمط داكن بعنوان كبير " }, t.editor.id)).toBe(
      "started",
    );
    await t.app.settled();

    const [first] = t.claude.inputs("design");
    expect(first).toMatchObject({
      brief: "نمط داكن بعنوان كبير",
      current: usualDraft,
      // The request's present template shows the form; its look is not to be copied.
      base: { role: "example", files: await newsFiles() },
    });
    expect(first?.reference).toBeUndefined();
    expect(states(t).slice(-4)).toEqual(["designing", "preview_queued", "previewing", "preview_ready"]);
    expect(t.store.getJob(1)).toMatchObject({
      state: "preview_ready",
      specRev: 2,
      draft: { templateId: "custom" },
    });
    expect(t.renderer.renders.at(-1)).toMatchObject({ quality: "preview" });
    expect(t.renderer.renders.at(-1)?.spec.pieces[0]).toMatchObject({
      templateId: "custom",
      fields: { headline: "افتتاح الخط الجديد" },
    });
    expect(last(t).method).toBe("sendPhoto");
    expect(datas(last(t))).toEqual(["j:1:ok:2", "j:1:edit", "j:1:tpl", "j:1:style"]);
  });

  it("shows the designer the editor's reference picture", async () => {
    const t = await requested({ env: ONE_SIZE });
    await copyFile(tiny, path.join(dirOf(t), "input", "reference.jpg"));
    await t.app.engine.requestStyle(1, { words: "", reference: "reference.jpg" }, t.editor.id);
    await t.app.settled();
    // Without words of the editor's, the picture is the whole brief.
    expect(t.claude.inputs("design")[0]).toMatchObject({
      brief: "Follow the style of the reference picture.",
      reference: picture,
    });
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", draft: { templateId: "custom" } });
  });

  it("asks for nothing when there is neither a word nor a picture", async () => {
    const t = await requested({ env: ONE_SIZE });
    expect(await t.app.engine.requestStyle(1, { words: "   " }, t.editor.id)).toBe("none");
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", specRev: 1 });
    expect(t.claude.inputs("design")).toHaveLength(0);
  });

  it("designs from the words alone when the picture that came with them cannot be read", async () => {
    const t = await requested({ env: ONE_SIZE, setup: (app) => app.claude.reply("design", design()) });
    await t.app.engine.requestStyle(1, { words: "بطاقة داكنة", reference: "gone.jpg" }, t.editor.id);
    await t.app.settled();
    const first = t.claude.inputs("design")[0];
    expect(first).toMatchObject({ brief: "بطاقة داكنة" });
    expect(first?.reference).toBeUndefined();
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", draft: { templateId: "custom" } });
  });

  it("says that the design failed when the picture was all there was, and it cannot be read", async () => {
    const t = await requested({ env: ONE_SIZE });
    await t.app.engine.requestStyle(1, { words: "", reference: "gone.jpg" }, t.editor.id);
    await t.app.settled();
    expect(t.claude.inputs("design")).toHaveLength(0);
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", specRev: 1, pending: null });
    expect(now(t, t.card).text).toBe(`${M.designFailed(1, "style")}\n\n${t.card.text}`);
  });

  it("returns to the proposal with the reason when it cannot be designed", async () => {
    const t = await requested({
      env: ONE_SIZE,
      setup: (app) => app.claude.reply("design", { outcome: "cannot", reason: "لا أستطيع." }),
    });
    await t.app.engine.requestStyle(1, { words: "ارسم لي صورة" }, t.editor.id);
    await t.app.settled();
    expect(now(t, t.card).text).toBe(`${M.designCannot(1, "لا أستطيع.")}\n\n${t.card.text}`);
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", specRev: 1, draft: usualDraft });
    expect(t.store.ownTemplate(1)).toBeUndefined();
  });

  it("is turned away where an edit is", async () => {
    const t = await requested({ env: ONE_SIZE });
    expect(await t.app.engine.requestStyle(9, { words: "نمط" }, t.editor.id)).toBe("none");
    await t.app.engine.cancel(1, t.editor.id);
    expect(await t.app.engine.requestStyle(1, { words: "نمط" }, t.editor.id)).toBe("finished");
    expect(t.claude.inputs("design")).toEqual([]);
  });

  it("starts from the job's own template when it is asked for a second time", async () => {
    const t = await requested({ env: ONE_SIZE, setup: (app) => app.claude.reply("design", design("black")) });
    await t.app.engine.requestStyle(1, { words: "نمط داكن" }, t.editor.id);
    await t.app.settled();
    t.claude.reply("design", design("white"));
    await t.app.engine.requestStyle(1, { words: "نمط فاتح" }, t.editor.id);
    await t.app.settled();
    const again = t.claude.inputs("design").filter((input) => input.review === undefined)[1];
    expect(again?.base.role).toBe("example");
    expect(again?.base.files.find((file) => file.name === "style.css")?.content).toContain("black");
    expect(again?.current.templateId).toBe("custom");
    expect(stored(t, "style.css")).toContain("white");
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 3 });
  });
});

describe("a designed request", () => {
  it("is edited with its own template's fields", async () => {
    const t = await changed((app) => app.claude.reply("design", design()));
    const custom = { ...usualDraft, templateId: "custom" };
    t.claude.reply("edit", {
      ...custom,
      fields: custom.fields.map((field) => (field.key === "headline" ? { ...field, value: "أقصر" } : field)),
    });
    await t.tg.text(t.editor, "اختصر العنوان", { replyTo: last(t).id });
    await t.app.settled();
    const input = t.claude.inputs("edit").at(-1);
    expect(input?.current).toEqual(custom);
    expect(input?.templates.map((manifest) => manifest.id)).toEqual([
      // Those for clips with subtitles are offered to requests for subtitles alone.
      ...t.renderer
        .templates()
        .filter(({ manifest }) => manifest.subtitles?.only !== true)
        .map(({ manifest }) => manifest.id),
      "custom",
    ]);
    expect(t.renderer.renders.at(-1)?.spec.pieces[0]).toMatchObject({
      templateId: "custom",
      fields: { headline: "أقصر" },
    });
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 3 });
    // The understanding of a new request is offered the team's templates only.
    expect(t.claude.inputs("understand")[0]?.templates.map((manifest) => manifest.id)).not.toContain(
      "custom",
    );
  });

  it("is changed again from its own template", async () => {
    const t = await changed((app) => app.claude.reply("design", design("green")));
    t.claude.reply("edit", needsDesigner);
    t.claude.reply("design", design("red"));
    await t.tg.text(t.editor, "اجعله أحمر", { replyTo: last(t).id });
    await t.app.settled();
    const again = t.claude.inputs("design").filter((input) => input.review === undefined)[1];
    expect(again?.base.role).toBe("current");
    expect(again?.base.files.find((file) => file.name === "style.css")?.content).toContain("green");
    expect(stored(t, "style.css")).toContain("red");
    expect(stored(t, "style.css")).toContain("green");
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 3 });
  });

  it("has its folder laid out again before a render that finds it missing", async () => {
    const t = await changed((app) => app.claude.reply("design", design()));
    await rm(path.join(dirOf(t), "custom"), { recursive: true, force: true });
    await t.tg.press(t.editor, last(t), B.approve);
    await t.app.settled();
    expect(readFileSync(own(t, "style.css"), "utf8")).toContain("green");
    expect(t.store.getJob(1)?.state).toBe("delivered");
    // The delivery keeps the design: the request can be opened again.
    expect(t.store.ownTemplate(1)).toBeDefined();
    expect(existsSync(own(t, "template.json"))).toBe(true);
  });
});

describe("a design whose first preview cannot be drawn", () => {
  /** The check of the design passes; the preview that follows it fails for good. */
  /** The designed request with a shorter headline. */
  const shorter = {
    ...usualDraft,
    templateId: "custom",
    fields: usualDraft.fields.map((field) =>
      field.key === "headline" ? { ...field, value: "أقصر" } : field,
    ),
  };
  const undrawn = (app: TestApp): void => {
    app.renderer.failNext([]);
    app.renderer.failNext([broken]);
  };

  it("is given up: the request is as it was before it, with a preview of its earlier design", async () => {
    const t = await changed((app) => app.claude.reply("design", design()), { before: undrawn });

    expect(states(t).slice(-6)).toEqual([
      "designing",
      "preview_queued",
      "previewing",
      "preview_queued",
      "previewing",
      "preview_ready",
    ]);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 3, draft: usualDraft });
    expect(t.store.getJob(1)?.failure).toBeNull();
    expect(t.store.ownTemplate(1)).toBeUndefined();
    expect(t.store.designBefore(1)).toBeUndefined();
    expect(existsSync(path.join(dirOf(t), "custom"))).toBe(false);
    expect(t.renderer.renders.map((render) => render.quality)).toEqual([
      "preview",
      "check",
      "preview",
      "preview",
    ]);
    expect(t.renderer.renders.at(-1)?.spec.pieces[0]).toMatchObject({ templateId: "news" });
    // The editor is told, and has a preview to go on from.
    const said = t.tg.to(t.editor.id).map((message) => message.text ?? message.caption ?? "");
    expect(said).toContain(M.designFailed(1, "change"));
    expect(last(t).method).toBe("sendPhoto");
    expect(datas(last(t))).toEqual(["j:1:ok:3", "j:1:edit", "j:1:tpl", "j:1:style"]);
  });

  it("is given up when the renderer itself breaks", async () => {
    const t = await changed((app) =>
      app.claude.reply("design", design(), () => {
        // Asked after the check passed: the render that follows is the design's first preview.
        app.renderer.throwNext(new Error("the renderer went away"));
        return { outcome: "keep" };
      }),
    );
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 3, draft: usualDraft });
    expect(t.store.ownTemplate(1)).toBeUndefined();
  });

  it("returns a request that had only its proposal to the proposal", async () => {
    const t = await requested({ env: ONE_SIZE, setup: (app) => app.claude.reply("design", design("black")) });
    undrawn(t);
    await t.app.engine.requestStyle(1, { words: "نمط داكن" }, t.editor.id);
    await t.app.settled();

    // The revision moves on: nothing that showed the design can be acted on.
    expect(t.store.getJob(1)).toMatchObject({
      state: "proposed",
      specRev: 3,
      draft: usualDraft,
      pending: null,
    });
    expect(t.store.ownTemplate(1)).toBeUndefined();
    expect(t.store.designBefore(1)).toBeUndefined();
    const card = now(t, t.card);
    expect(card.text).toContain(M.designFailed(1, "style"));
    expect(datas(card)).toContain("j:1:go");
    // The proposal goes on as any other.
    await t.tg.press(t.editor, card, B.go);
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", draft: usualDraft });
    expect(t.renderer.renders.at(-1)?.spec.pieces[0]).toMatchObject({ templateId: "news" });
  });

  it("returns to the request's earlier design of its own", async () => {
    const t = await changed((app) => app.claude.reply("design", design("green")));
    t.claude.reply("edit", needsDesigner);
    t.claude.reply("design", design("red"));
    undrawn(t);
    await t.tg.text(t.editor, "اجعله أحمر", { replyTo: last(t).id });
    await t.app.settled();

    expect(t.store.getJob(1)).toMatchObject({
      state: "preview_ready",
      specRev: 4,
      draft: { templateId: "custom" },
    });
    expect(stored(t, "style.css")).toContain("green");
    expect(stored(t, "style.css")).not.toContain("background: red");
    expect(readFileSync(own(t, "style.css"), "utf8")).not.toContain("background: red");
    expect(t.store.designBefore(1)).toBeUndefined();
  });

  it("is kept through the shortening of its text, and given up when the shortened preview breaks", async () => {
    const t = await changed((app) => app.claude.reply("design", design()), {
      before: (app) => {
        // The check passes, the preview overflows, and the preview of the shortened text breaks.
        app.renderer.failNext([]);
        app.renderer.failNext([overflow]);
        app.renderer.failNext([broken]);
        app.claude.reply("edit", shorter);
      },
    });
    expect(t.claude.inputs("edit").at(-1)?.instruction).toContain("does not fit");
    expect(t.renderer.renders.map((render) => render.quality)).toEqual([
      "preview",
      "check",
      "preview",
      "preview",
      "preview",
    ]);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", draft: usualDraft });
    expect(t.store.ownTemplate(1)).toBeUndefined();
  });

  it("is not gone back to once the editor has left it for one of the team's templates", async () => {
    const t = await changed((app) => app.claude.reply("design", design()), {
      before: (app) => {
        // The check passes, the preview overflows, and no shorter text is found: the proposal.
        app.renderer.failNext([]);
        app.renderer.failNext([overflow]);
        app.claude.reply("edit", { ...usualDraft, templateId: "custom" });
      },
    });
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", draft: { templateId: "custom" } });
    expect(t.store.designBefore(1)).toBeDefined();

    expect(await t.app.engine.chooseTemplate(1, "news", t.editor.id)).toBe(true);
    await t.app.settled();
    expect(t.store.designBefore(1)).toBeUndefined();
    t.renderer.failNext([broken]);
    await t.tg.press(t.editor, last(t), B.go);
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "failed", draft: { templateId: "news" } });
  });

  it("is given up for a clip too, whose moving preview is drawn for the first time after the check", async () => {
    const t = await previewed({
      env: ONE_SIZE,
      clip: true,
      setup: (app) => {
        app.claude.reply("edit", needsDesigner);
        app.claude.reply("design", design());
      },
    });
    const before = t.store.getJob(1)?.draft;
    undrawn(t);
    await t.tg.text(t.editor, "اجعل الشريط أخضر", { replyTo: t.preview.id });
    await t.app.settled();

    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 3, draft: before });
    expect(t.store.ownTemplate(1)).toBeUndefined();
    const said = t.tg.to(t.editor.id).map((message) => message.text ?? message.caption ?? "");
    expect(said).toContain(M.designFailed(1, "change"));
    expect(datas(last(t))).toContain("j:1:ok:3");
  });

  it("stands once its preview was delivered: a later preview that breaks fails the request as any other", async () => {
    const t = await changed((app) => app.claude.reply("design", design()));
    expect(t.store.designBefore(1)).toBeUndefined();
    t.claude.reply("edit", shorter);
    t.renderer.failNext([broken]);
    await t.tg.text(t.editor, "اختصر العنوان", { replyTo: last(t).id });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "failed", draft: { templateId: "custom" } });
    expect(stored(t, "style.css")).toContain("green");
  });
});

describe("a design that the editor stops", () => {
  /** A previewed request whose change went to the designer, which has not answered yet. */
  async function designing(): Promise<Previewed & { gate: { release(): void } }> {
    const t = await previewed({
      env: ONE_SIZE,
      setup: (app) => {
        app.claude.reply("edit", needsDesigner);
        app.claude.reply("design", design());
      },
    });
    const gate = t.claude.hold("design");
    await t.tg.text(t.editor, "اجعل الشريط أخضر", { replyTo: t.preview.id });
    await t.claude.held("design");
    return { ...t, gate };
  }

  it("is given up while the designer writes: the request is where it was, and the late answer is dropped", async () => {
    const t = await designing();
    const card = last(t);
    expect(await t.tg.press(t.editor, card, B.stopDesign)).toBeUndefined();
    t.gate.release();
    await t.app.settled();

    expect(now(t, card)).toMatchObject({ text: M.designStopped(1), buttons: [] });
    untouched(t);
    expect(t.claude.inputs("design")).toHaveLength(1);
    expect(t.renderer.renders.map((render) => render.quality)).toEqual(["preview"]);
    // The preview from before the design can be acted on as before.
    await t.tg.press(t.editor, t.preview, B.approve);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("delivered");
  });

  it("is given up while its check is drawn", async () => {
    const t = await previewed({
      env: ONE_SIZE,
      setup: (app) => {
        app.claude.reply("edit", needsDesigner);
        app.claude.reply("design", design());
      },
    });
    const gate = t.renderer.hold();
    await t.tg.text(t.editor, "اجعل الشريط أخضر", { replyTo: t.preview.id });
    await t.renderer.held();
    expect(await t.app.engine.stopDesign(1, t.editor.id)).toBe(true);
    gate.release();
    await t.app.settled();
    untouched(t);
    expect(t.claude.inputs("design")).toHaveLength(1);
  });

  it("returns a request that had only its proposal to the proposal", async () => {
    const t = await requested({ env: ONE_SIZE, setup: (app) => app.claude.reply("design", design("black")) });
    const gate = t.claude.hold("design");
    await t.app.engine.requestStyle(1, { words: "نمط داكن" }, t.editor.id);
    await t.claude.held("design");
    expect(labels(now(t, t.card))).toEqual([B.stopDesign]);
    await t.tg.press(t.editor, now(t, t.card), B.stopDesign);
    gate.release();
    await t.app.settled();

    expect(t.store.getJob(1)).toMatchObject({
      state: "proposed",
      specRev: 1,
      draft: usualDraft,
      pending: null,
    });
    expect(now(t, t.card).text).toBe(`${M.designStopped(1)}\n\n${t.card.text}`);
    expect(datas(now(t, t.card))).toEqual(datas(t.card));
  });

  it("keeps its button through the correction rounds", async () => {
    let gate = { release: (): void => {} };
    const t = await previewed({
      env: ONE_SIZE,
      setup: (app) => {
        app.claude.reply("edit", needsDesigner);
        // The first design is answered at once; the correction that follows it is held.
        app.claude.reply("design", (input) => {
          gate = app.claude.hold("design");
          return design("green")(input);
        });
      },
    });
    t.renderer.failNext([broken]);
    await t.tg.text(t.editor, "اجعل الشريط أخضر", { replyTo: t.preview.id });
    await t.claude.held("design");
    expect(last(t).text).toBe(M.designRound(1, 1, t.config.design.rounds));
    expect(datas(last(t))).toEqual(["j:1:halt"]);
    gate.release();
    await t.app.settled();
  });

  it("is of no use once the design has come, and only its owner and the admins may press it", async () => {
    const t = await designing();
    const card = last(t);
    const other = { id: 2002, first_name: "هدى" };
    t.store.upsertUser({ telegramId: other.id, name: other.first_name, username: null });
    t.store.setUserStatus(other.id, "allowed", t.admin.id, t.clock.now());
    expect(await t.tg.pressData(other, card.id, "j:1:halt")).toBe(M.notYours);
    expect(t.store.getJob(1)?.state).toBe("designing");
    t.gate.release();
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });
    expect(await t.tg.pressData(t.editor, card.id, "j:1:halt")).toBe(M.stale);
    expect(await t.app.engine.stopDesign(1, t.editor.id)).toBe(false);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });
  });
});

describe("a design that is interrupted", () => {
  it("stops its check on a cancel, and drops the late answer", async () => {
    const t = await previewed({
      env: ONE_SIZE,
      setup: (app) => {
        app.claude.reply("edit", needsDesigner);
        app.claude.reply("design", design());
      },
    });
    const gate = t.renderer.hold();
    await t.tg.text(t.editor, "اجعل الشريط أخضر", { replyTo: t.preview.id });
    await t.renderer.held();
    expect(t.store.getJob(1)?.state).toBe("designing");
    expect(await t.app.engine.cancel(1, t.editor.id)).toBe(true);
    gate.release();
    await t.app.settled();

    expect(t.store.getJob(1)).toMatchObject({ state: "cancelled", specRev: 1, draft: usualDraft });
    expect(t.store.ownTemplate(1)).toBeUndefined();
    expect(photos(t)).toHaveLength(1);
    expect(t.claude.inputs("design")).toHaveLength(1);
    expect(last(t).text).toBe(M.cancelled(1));

    // Opened again, it is drawn as the database has it: nothing of the attempt is left.
    expect(await t.app.engine.reopen(1, t.editor.id)).toBe("queued");
    await t.app.settled();
    expect(t.renderer.renders.at(-1)).toMatchObject({ quality: "preview" });
    expect(t.renderer.renders.at(-1)?.spec.pieces[0]).toMatchObject({ templateId: "news" });
    expect(existsSync(path.join(dirOf(t), "custom"))).toBe(false);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", draft: usualDraft });
  });

  it("drops the answer of a designer that was still writing when the job was cancelled", async () => {
    const t = await previewed({
      env: ONE_SIZE,
      setup: (app) => {
        app.claude.reply("edit", needsDesigner);
        app.claude.reply("design", design());
      },
    });
    const gate = t.claude.hold("design");
    await t.tg.text(t.editor, "اجعل الشريط أخضر", { replyTo: t.preview.id });
    await t.claude.held("design");
    expect(t.claude.designSignals[0]?.aborted).toBe(false);
    await t.app.engine.cancel(1, t.editor.id);
    // The request is called off: the provider is no longer waited for.
    expect(t.claude.designSignals[0]?.aborted).toBe(true);
    gate.release();
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "cancelled", specRev: 1 });
    expect(t.renderer.renders.map((render) => render.quality)).toEqual(["preview"]);
    expect(existsSync(path.join(dirOf(t), "custom"))).toBe(false);
    expect(t.store.ownTemplate(1)).toBeUndefined();
  });

  it("is given up when the bot stops, and made again by the next run", async () => {
    const old = await previewed({
      env: ONE_SIZE,
      setup: (app) => {
        app.claude.reply("edit", needsDesigner);
        app.claude.reply("design", design("lost"));
      },
    });
    old.renderer.hold();
    await old.tg.text(old.editor, "اجعل الشريط أخضر", { replyTo: old.preview.id });
    await old.renderer.held();
    old.app.engine.stop();
    await old.app.settled();
    // Nothing was decided: the job waits as it is, and its folder holds what the database has.
    expect(old.store.getJob(1)).toMatchObject({ state: "designing", specRev: 1, draft: usualDraft });
    expect(old.claude.designSignals[0]?.aborted).toBe(true);
    expect(existsSync(path.join(dirOf(old), "custom"))).toBe(false);
    expect(photos(old)).toHaveLength(1);

    const claude = new FakeClaude();
    claude.reply("design", design());
    const t = await restarted(old, { claude });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({
      state: "preview_ready",
      specRev: 2,
      draft: { templateId: "custom" },
    });
    expect(stored(t, "style.css")).toContain("green");
  });

  it("starts again after a restart", async () => {
    const old = await previewed({ env: ONE_SIZE, setup: (app) => app.claude.reply("edit", needsDesigner) });
    old.claude.hold("design");
    await old.tg.text(old.editor, "اجعل الشريط أخضر", { replyTo: old.preview.id });
    await old.claude.held("design");
    expect(old.store.getJob(1)?.state).toBe("designing");

    const claude = new FakeClaude();
    claude.reply("design", design());
    const t = await restarted(old, { claude });
    await t.app.settled();
    expect(claude.inputs("design")[0]).toMatchObject({
      brief: "اجعل الشريط أخضر",
      base: { role: "current", files: await newsFiles() },
    });
    expect(t.tg.to(t.editor.id).some((message) => message.text === M.resumed(1))).toBe(true);
    expect(t.store.getJob(1)).toMatchObject({
      state: "preview_ready",
      specRev: 2,
      draft: { templateId: "custom" },
    });
    expect(stored(t, "style.css")).toContain("green");
    expect(last(t).method).toBe("sendPhoto");
  });

  it("leaves no trace of an attempt a restart cut off", async () => {
    const old = await previewed({
      env: ONE_SIZE,
      setup: (app) => {
        app.claude.reply("edit", needsDesigner);
        app.claude.reply("design", design("lost"));
      },
    });
    old.renderer.hold();
    await old.tg.text(old.editor, "اجعل الشريط أخضر", { replyTo: old.preview.id });
    await old.renderer.held();
    // The attempt is laid out for its check when the process dies.
    expect(readFileSync(own(old, "style.css"), "utf8")).toContain("lost");

    const claude = new FakeClaude();
    // What the designer finds in the job's folder when it is asked again.
    const found: boolean[] = [];
    claude.reply("design", () => {
      found.push(existsSync(path.join(dirOf(old), "custom")));
      return { outcome: "cannot", reason: "لا أستطيع." };
    });
    const t = await restarted(old, { claude });
    await t.app.settled();
    expect(found).toEqual([false]);
    expect(claude.inputs("design")).toHaveLength(1);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 1, draft: usualDraft });
    expect(existsSync(path.join(dirOf(t), "custom"))).toBe(false);
    expect(JSON.parse(readFileSync(path.join(dirOf(t), "job.json"), "utf8")).pieces[0].templateId).toBe(
      "news",
    );
  });
});
