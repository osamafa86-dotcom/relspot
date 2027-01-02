import { existsSync, readdirSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { loadRendererConfig } from "@relspot/renderer";
import { describe, expect, it } from "vitest";
import type { DesignInput } from "../src/claude/prompts.ts";
import type { DesignOutcome } from "../src/claude/schemas.ts";
import { B, M } from "../src/messages.ts";
import {
  checkTemplateName,
  layOutTeamTemplates,
  localRendererEnv,
  teamTemplatesDir,
} from "../src/team-templates.ts";
import type { TestApp } from "./helpers/app.ts";
import type { Sent } from "./helpers/fake-telegram.ts";
import {
  datas,
  delivered,
  labels,
  last,
  now,
  ONE_SIZE,
  previewed,
  restarted,
  usualDraft,
} from "./helpers/flow.ts";
import { photo } from "./helpers/paths.ts";

/** A designer that gives the present template back with a rule of its own. */
const design =
  (mark = "teal") =>
  (input: DesignInput): DesignOutcome => ({
    outcome: "design",
    files: input.base.files.map((file) =>
      file.name === "style.css" ? { ...file, content: `${file.content}\n.band { color: ${mark}; }\n` } : file,
    ),
    fields: input.current.fields,
    note: "",
  });

type Styled = TestApp & { card: Sent; preview: Sent; done: Sent };
const folder = (t: TestApp, id = "team-1"): string => path.join(teamTemplatesDir(t.dataDir), id);
const manifestOf = (t: TestApp, id = "team-1"): { id: string; name: string } =>
  JSON.parse(readFileSync(path.join(folder(t, id), "template.json"), "utf8"));
/** The message that says the request was delivered. */
const doneCard = (t: TestApp, jobId = 1): Sent => {
  const card = t.tg.to(t.editor.id).find((message) => message.text?.startsWith(`✅ الطلب #${jobId} `));
  if (card === undefined) throw new Error(`no delivery of the request #${jobId} was announced`);
  return card;
};

/** Gives the request #1 a style of its own and approves its preview. */
async function restyle(t: TestApp, words = "بطاقة داكنة"): Promise<void> {
  await t.app.engine.requestStyle(1, { words }, t.editor.id);
  await t.app.settled();
  await t.tg.press(t.editor, last(t), B.approve);
  await t.app.settled();
}

/** A request that was given a style of its own and delivered with it. */
async function styled(script: (t: TestApp) => void = () => undefined): Promise<Styled> {
  const t = await previewed({
    env: ONE_SIZE,
    setup: (app) => {
      app.claude.reply("design", design());
      script(app);
    },
  });
  await restyle(t);
  expect(t.store.getJob(1)).toMatchObject({ state: "delivered", draft: { templateId: "custom" } });
  return { ...t, done: doneCard(t) };
}

/** The same, with the button pressed: the bot waits for the template's name. */
async function asked(script?: (t: TestApp) => void): Promise<Styled & { ask: Sent }> {
  const t = await styled(script);
  expect(await t.tg.press(t.editor, t.done, B.saveStyle)).toBeUndefined();
  return { ...t, ask: last(t) };
}

/** Another request of the same editor, up to its proposal. */
async function another(t: TestApp, text = "خبر ثانٍ"): Promise<Sent> {
  await t.tg.photo(t.editor, { file: photo, caption: text });
  await t.app.settled();
  return last(t);
}

describe("the renderer inside the bot's process", () => {
  it("reads the team's templates from where the bot lays them out, also in the default data folder", () => {
    const dataDir = path.resolve("somewhere", "data");
    // No RELSPOT_DATA_DIR is named: the bot's folder is its default one.
    const roots = loadRendererConfig(localRendererEnv({}, dataDir)).templateRoots;
    expect(roots).toHaveLength(2);
    expect(roots[0]?.builtin).toBe(true);
    expect(roots[1]).toEqual({ dir: teamTemplatesDir(dataDir), builtin: false });
    // What the environment names besides is kept.
    expect(localRendererEnv({ RELSPOT_RENDER_CONCURRENCY: "3" }, dataDir)).toEqual({
      RELSPOT_RENDER_CONCURRENCY: "3",
      RELSPOT_DATA_DIR: dataDir,
    });
  });
});

describe("a name for a template", () => {
  it("is one line of 1 to 40 characters that no other template has", () => {
    expect(checkTemplateName("قالب داكن", ["خبر"])).toBe("ok");
    expect(checkTemplateName("", [])).toBe("empty");
    expect(checkTemplateName("   ", [])).toBe("empty");
    expect(checkTemplateName("س".repeat(40), [])).toBe("ok");
    expect(checkTemplateName("س".repeat(41), [])).toBe("long");
    // Counted as a reader counts: a character outside the basic plane is one.
    expect(checkTemplateName("😀".repeat(40), [])).toBe("ok");
    expect(checkTemplateName("خبر", ["اقتباس", "خبر"])).toBe("taken");
    expect(checkTemplateName("News", ["news"])).toBe("taken");
    expect(checkTemplateName("  خبر  ", ["خبر"])).toBe("taken");
  });
});

describe("the button that saves a style", () => {
  it("is under the delivery of a request whose style is its own", async () => {
    const t = await styled();
    expect(labels(t.done)).toEqual([B.saveStyle]);
    expect(datas(t.done)).toEqual(["j:1:save"]);
    expect(B.saveStyle).toBe("حفظ النمط كقالب");
  });

  it("is not under the delivery of a request made in a template of the team", async () => {
    const t = await delivered({ env: ONE_SIZE });
    expect(doneCard(t).buttons).toEqual([]);
    expect(await t.app.engine.askTemplateName(1)).toBe(false);
  });

  it("asks for the template's name", async () => {
    const t = await asked();
    expect(t.ask).toMatchObject({ text: M.typeTemplateName(1), buttons: [] });
    expect(t.store.awaiting(t.editor.id)).toEqual({ kind: "name", jobId: 1 });
    expect(t.store.teamTemplates()).toEqual([]);
  });

  it("is of no use before the request is delivered", async () => {
    const t = await previewed({ env: ONE_SIZE, setup: (app) => app.claude.reply("design", design()) });
    await t.app.engine.requestStyle(1, { words: "بطاقة داكنة" }, t.editor.id);
    await t.app.settled();
    expect(await t.app.engine.askTemplateName(1)).toBe(false);
    expect(await t.app.engine.nameTemplate(1, "قالب", t.editor.id)).toBe("gone");
  });
});

describe("a name given to a delivered style", () => {
  it("saves it as a template of the team", async () => {
    const t = await asked();
    const reloads = t.renderer.reloads;
    await t.tg.text(t.editor, "  بطاقة\nداكنة  ");
    await t.app.settled();

    // The row: the style's files as the request has them, under an id of the request's.
    expect(t.store.teamTemplates()).toEqual([
      {
        id: "team-1",
        name: "بطاقة داكنة",
        files: t.store.ownTemplate(1),
        jobId: 1,
        savedBy: t.editor.id,
        savedAt: t.clock.now(),
      },
    ]);
    // The folder: the same files, under the new id and name.
    expect(manifestOf(t)).toMatchObject({ id: "team-1", name: "بطاقة داكنة" });
    expect(readFileSync(path.join(folder(t), "style.css"), "utf8")).toContain(".band { color: teal; }");
    // The renderer read its folders again, once, and knows the template.
    expect(t.renderer.reloads).toBe(reloads + 1);
    expect(t.renderer.templates().map((template) => template.manifest.id)).toContain("team-1");
    expect(t.renderer.templates().find((template) => template.manifest.id === "team-1")).toMatchObject({
      builtin: false,
      dir: folder(t),
    });

    expect(last(t).text).toBe(M.templateSaved("بطاقة داكنة"));
    expect(last(t).text).toContain("بطاقة داكنة");
    expect(t.store.awaiting(t.editor.id)).toBeUndefined();
    // The button did its work.
    expect(now(t, t.done).buttons).toEqual([]);
    // The request is as it was delivered.
    expect(t.store.getJob(1)).toMatchObject({ state: "delivered", draft: { templateId: "custom" } });
  });

  it("is the name also when it answers the question by a reply", async () => {
    const t = await asked();
    await t.tg.text(t.editor, "بطاقة داكنة", { replyTo: t.ask.id });
    await t.app.settled();
    expect(t.store.teamTemplates().map((saved) => saved.name)).toEqual(["بطاقة داكنة"]);
  });

  it("is asked for again when it is empty, too long, or another template's", async () => {
    const t = await asked();
    await t.tg.text(t.editor, " \n ");
    expect(last(t).text).toBe(M.templateNameEmpty);
    await t.tg.text(t.editor, "س".repeat(41));
    expect(last(t).text).toBe(M.templateNameLong(40));
    // "خبر" is a template the bot ships with.
    await t.tg.text(t.editor, "خبر");
    expect(last(t).text).toBe(M.templateNameTaken("خبر"));
    expect(t.store.teamTemplates()).toEqual([]);
    expect(t.store.awaiting(t.editor.id)).toEqual({ kind: "name", jobId: 1 });
    expect(existsSync(folder(t))).toBe(false);

    await t.tg.text(t.editor, "س".repeat(40));
    await t.app.settled();
    expect(t.store.teamTemplates().map((saved) => saved.name)).toEqual(["س".repeat(40)]);
  });

  it("is refused when the team already saved a template of that name", async () => {
    const t = await asked();
    await t.tg.text(t.editor, "بطاقة داكنة");
    await t.app.settled();
    expect(await t.app.engine.nameTemplate(1, "بطاقة داكنة", t.editor.id)).toBe("gone");
    expect(
      checkTemplateName(
        "بطاقة داكنة",
        t.renderer.templates().map((x) => x.manifest.name),
      ),
    ).toBe("taken");
  });

  it("cannot be given twice for one delivery", async () => {
    const t = await asked();
    await t.tg.text(t.editor, "بطاقة داكنة");
    await t.app.settled();
    // The button as it was before it went.
    expect(await t.tg.press(t.editor, t.done, B.saveStyle)).toBe(M.stale);
    expect(await t.app.engine.askTemplateName(1)).toBe(false);
    expect(await t.app.engine.nameTemplate(1, "اسم آخر", t.editor.id)).toBe("gone");
    expect(t.store.teamTemplates()).toHaveLength(1);
    expect(t.store.awaiting(t.editor.id)).toBeUndefined();
  });

  it("is not taken from the text of a request that began meanwhile", async () => {
    const t = await asked();
    const card = await another(t);
    expect(card.text).toContain("#2");
    expect(t.store.awaiting(t.editor.id)).toBeUndefined();
    await t.tg.text(t.editor, "ليس اسماً");
    await t.app.settled();
    expect(t.store.teamTemplates()).toEqual([]);
  });

  it("leaves nothing behind when the renderer cannot load the template", async () => {
    const t = await asked();
    t.renderer.refuseTeamTemplates();
    await t.tg.text(t.editor, "بطاقة داكنة");
    await t.app.settled();
    expect(last(t).text).toBe(M.templateSaveFailed(1));
    expect(t.store.teamTemplates()).toEqual([]);
    expect(existsSync(folder(t))).toBe(false);
    expect(t.renderer.templates().map((template) => template.manifest.id)).not.toContain("team-1");
    // The button is still there: it can be tried again.
    expect(labels(now(t, t.done))).toEqual([B.saveStyle]);
    expect(t.store.awaiting(t.editor.id)).toBeUndefined();
  });
});

describe("a saved template", () => {
  /** The request #1's style, saved as «بطاقة داكنة». */
  async function saved(): Promise<Styled> {
    const t = await asked();
    await t.tg.text(t.editor, "بطاقة داكنة");
    await t.app.settled();
    return t;
  }

  it("is listed by /templates after those the bot ships with, marked as the team's", async () => {
    const t = await saved();
    const before = t.tg.to(t.editor.id).length;
    await t.tg.text(t.editor, "/templates");
    const captions = t.tg
      .to(t.editor.id)
      .slice(before)
      .map((message) => message.caption);
    expect(captions).toHaveLength(7);
    expect(captions.at(-1)).toMatch(/^«بطاقة داكنة» — /);
    expect(captions.at(-1)).toContain(M.teamTemplate);
    expect(M.teamTemplate).toBe("قالب الفريق");
    expect(captions.slice(0, 6).some((caption) => caption?.includes(M.teamTemplate))).toBe(false);
  });

  it("is offered to every request, and draws the one that takes it", async () => {
    const t = await saved();
    const card = await another(t);
    // The understanding step is told of it like any template.
    expect(
      t.claude
        .inputs("understand")
        .at(-1)
        ?.templates.map((manifest) => manifest.id),
    ).toContain("team-1");
    await t.tg.press(t.editor, card, B.otherTemplate);
    const menu = now(t, card);
    expect(labels(menu)).toContain("بطاقة داكنة");
    expect(datas(menu)).toContain("j:2:set:team-1");
    // The request is understood again with the chosen template: its fields are those of «خبر».
    t.claude.reply("understand", { ...usualDraft, templateId: "team-1" });
    await t.tg.press(t.editor, menu, "بطاقة داكنة");
    await t.app.settled();
    expect(t.store.getJob(2)).toMatchObject({ state: "proposed", draft: { templateId: "team-1" } });
    expect(now(t, card).text).toContain("«بطاقة داكنة»");
    await t.tg.press(t.editor, now(t, card), B.go);
    await t.app.settled();
    // The stand-in renderer checks the piece against the saved template, as the real one does.
    expect(t.renderer.renders.at(-1)?.spec.pieces[0]).toMatchObject({ templateId: "team-1" });
    expect(t.store.getJob(2)).toMatchObject({ state: "preview_ready" });
    // A request made in a template of the team has no style of its own to save.
    await t.tg.press(t.editor, last(t), B.approve);
    await t.app.settled();
    expect(doneCard(t, 2).buttons).toEqual([]);
  });

  it("is laid out again at the next start when its folder was removed", async () => {
    const old = await saved();
    await rm(folder(old), { recursive: true, force: true });
    const t = await restarted(old);
    expect(manifestOf(t)).toMatchObject({ id: "team-1", name: "بطاقة داكنة" });
    expect(t.renderer.reloads).toBe(1);
    expect(t.renderer.templates().map((template) => template.manifest.id)).toContain("team-1");
  });

  it("is laid out from the database: a folder of no saved template goes, and a preview stays", async () => {
    const t = await saved();
    const preview = path.join(folder(t), "preview.jpg");
    expect(existsSync(preview)).toBe(true);
    const before = readFileSync(preview);
    await layOutTeamTemplates(t.store, t.dataDir);
    expect(readFileSync(preview).equals(before)).toBe(true);

    t.store.deleteTeamTemplate("team-1");
    await layOutTeamTemplates(t.store, t.dataDir);
    expect(readdirSync(teamTemplatesDir(t.dataDir))).toEqual([]);
  });

  it("gets another id when the same request saves a second style", async () => {
    const t = await saved();
    t.claude.reply("design", design("navy"));
    await t.app.engine.reopen(1, t.editor.id);
    await t.app.settled();
    // Delivered again in the style that is already saved: there is nothing to save.
    await t.tg.press(t.editor, last(t), B.approve);
    await t.app.settled();
    const again = t.tg.to(t.editor.id).filter((message) => message.text?.startsWith("✅ الطلب #1 "));
    expect(again).toHaveLength(2);
    expect(again[1]?.buttons).toEqual([]);

    // A new style of the same request can be saved beside the first.
    await t.app.engine.reopen(1, t.editor.id);
    await t.app.settled();
    await restyle(t, "بطاقة كحلية");
    const third = t.tg.to(t.editor.id).filter((message) => message.text?.startsWith("✅ الطلب #1 "))[2];
    expect(labels(third as Sent)).toEqual([B.saveStyle]);
    await t.tg.press(t.editor, third as Sent, B.saveStyle);
    await t.tg.text(t.editor, "بطاقة كحلية");
    await t.app.settled();
    expect(t.store.teamTemplates().map((row) => [row.id, row.name])).toEqual([
      ["team-1", "بطاقة داكنة"],
      ["team-1-2", "بطاقة كحلية"],
    ]);
    expect(manifestOf(t, "team-1-2")).toMatchObject({ id: "team-1-2", name: "بطاقة كحلية" });
    expect(readFileSync(path.join(folder(t, "team-1-2"), "style.css"), "utf8")).toContain("navy");
    expect(readFileSync(path.join(folder(t), "style.css"), "utf8")).not.toContain("navy");
  });
});
