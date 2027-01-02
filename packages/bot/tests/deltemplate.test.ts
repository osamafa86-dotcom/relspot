import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ADMIN_COMMANDS, COMMANDS } from "../src/commands.ts";
import { B, M } from "../src/messages.ts";
import { teamTemplatesDir } from "../src/team-templates.ts";
import { askDeleteTemplate } from "../src/template-actions.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import type { Sent } from "./helpers/fake-telegram.ts";
import { datas, labels, last, now, SAVED_ID, SAVED_NAME, savedStyle, usualDraft } from "./helpers/flow.ts";
import { photo } from "./helpers/paths.ts";

const folder = (t: TestApp): string => path.join(teamTemplatesDir(t.dataDir), SAVED_ID);
const ids = (t: TestApp): string[] => t.renderer.templates().map((template) => template.manifest.id);

/** The admin's list of the team's templates. */
async function listed(t: TestApp): Promise<Sent> {
  await t.tg.text(t.admin, "/deltemplate");
  return last(t, t.admin);
}

/** The same, with the saved template pressed: the bot asks whether to delete it. */
async function asked(t: TestApp): Promise<Sent> {
  const list = await listed(t);
  expect(await t.tg.press(t.admin, list, SAVED_NAME)).toBeUndefined();
  return now(t, list);
}

/** Another request of the editor, proposed in the saved template. */
async function inSavedTemplate(t: TestApp): Promise<Sent> {
  t.claude.reply("understand", { ...usualDraft, templateId: SAVED_ID });
  await t.tg.photo(t.editor, { file: photo, caption: "خبر ثانٍ" });
  await t.app.settled();
  expect(t.store.getJob(2)).toMatchObject({ state: "proposed", draft: { templateId: SAVED_ID } });
  return last(t);
}

describe("/deltemplate", () => {
  it("is in the admins' menu and not in the editors'", () => {
    expect(ADMIN_COMMANDS.map((entry) => entry.command)).toContain("deltemplate");
    expect(COMMANDS.map((entry) => entry.command)).not.toContain("deltemplate");
    expect(M.commands.deltemplate).toBe("حذف قالب من قوالب الفريق");
    expect(M.help).toContain("/deltemplate");
  });

  it("is refused to an editor like the other commands of the admins", async () => {
    const t = await savedStyle();
    await t.tg.text(t.editor, "/deltemplate");
    expect(last(t)).toMatchObject({ text: M.adminsOnly, buttons: [] });
  });

  it("says so when the team saved no template", async () => {
    const t = await makeApp();
    const list = await listed(t);
    expect(list).toMatchObject({ text: M.noTeamTemplates, buttons: [] });
  });

  it("shows an admin one button for each saved template", async () => {
    const t = await savedStyle();
    const list = await listed(t);
    expect(list.text).toBe(M.chooseTemplateToDelete);
    expect(labels(list)).toEqual([SAVED_NAME]);
    expect(datas(list)).toEqual([`t:del:${SAVED_ID}`]);
  });

  it("asks the same question when the template was named in words, and deletes nothing", async () => {
    const t = await savedStyle();
    expect(await askDeleteTemplate(t.app.bot.api, t.store, t.admin.id, SAVED_ID)).toBe(true);
    const question = last(t, t.admin);
    expect(question.text).toBe(`حذف القالب «${SAVED_NAME}»؟`);
    expect(datas(question)).toEqual([`t:delok:${SAVED_ID}`, "t:back"]);
    expect(t.store.teamTemplate(SAVED_ID)).toBeDefined();
    // Its buttons are the command's: the confirmation deletes the template.
    expect(await t.tg.press(t.admin, question, B.deleteTemplate)).toBeUndefined();
    expect(t.store.teamTemplate(SAVED_ID)).toBeUndefined();
    expect(now(t, question).text).toBe(M.templateDeleted(SAVED_NAME));
  });

  it("asks nothing for a template the team did not save", async () => {
    const t = await savedStyle();
    const before = t.tg.to(t.admin.id).length;
    expect(await askDeleteTemplate(t.app.bot.api, t.store, t.admin.id, "news")).toBe(false);
    expect(await askDeleteTemplate(t.app.bot.api, t.store, t.admin.id, "team-99")).toBe(false);
    expect(t.tg.to(t.admin.id)).toHaveLength(before);
  });

  it("asks before it deletes", async () => {
    const t = await savedStyle();
    const question = await asked(t);
    expect(question.text).toBe(`حذف القالب «${SAVED_NAME}»؟`);
    expect(labels(question)).toEqual([B.deleteTemplate, B.back]);
    expect(B.deleteTemplate).toBe("حذف");
    expect(datas(question)).toEqual([`t:delok:${SAVED_ID}`, "t:back"]);
    expect(t.store.teamTemplate(SAVED_ID)).toBeDefined();
    expect(existsSync(folder(t))).toBe(true);
  });

  it("goes back to the list on [رجوع]", async () => {
    const t = await savedStyle();
    const question = await asked(t);
    expect(await t.tg.press(t.admin, question, B.back)).toBeUndefined();
    expect(now(t, question)).toMatchObject({ text: M.chooseTemplateToDelete });
    expect(datas(now(t, question))).toEqual([`t:del:${SAVED_ID}`]);
    expect(t.store.teamTemplate(SAVED_ID)).toBeDefined();
  });

  it("deletes on the confirmation: the row, the folder and the renderer's copy, and says so", async () => {
    const t = await savedStyle();
    const question = await asked(t);
    const reloads = t.renderer.reloads;
    expect(await t.tg.press(t.admin, question, B.deleteTemplate)).toBeUndefined();

    expect(t.store.teamTemplates()).toEqual([]);
    expect(existsSync(folder(t))).toBe(false);
    expect(t.renderer.reloads).toBe(reloads + 1);
    // The templates the bot ships with are all that is left.
    expect([...ids(t)].sort()).toEqual(["breaking", "frame", "news", "quote", "speech", "subtitles", "text"]);
    expect(now(t, question)).toMatchObject({ text: M.templateDeleted(SAVED_NAME), buttons: [] });
    expect(M.templateDeleted(SAVED_NAME)).toContain(SAVED_NAME);

    // No menu offers it any more.
    await t.tg.photo(t.editor, { file: photo, caption: "خبر ثانٍ" });
    await t.app.settled();
    const card = last(t);
    await t.tg.press(t.editor, card, B.otherTemplate);
    expect(labels(now(t, card))).not.toContain(SAVED_NAME);
    expect(
      t.claude
        .inputs("understand")
        .at(-1)
        ?.templates.map((manifest) => manifest.id),
    ).not.toContain(SAVED_ID);
    // The request whose style it was keeps that style as its own.
    expect(t.store.ownTemplate(1)).toBeDefined();
  });

  it("finds nothing to delete at a second confirmation", async () => {
    const t = await savedStyle();
    const question = await asked(t);
    await t.tg.press(t.admin, question, B.deleteTemplate);
    const reloads = t.renderer.reloads;
    expect(await t.tg.pressData(t.admin, question.id, `t:delok:${SAVED_ID}`)).toBe(M.stale);
    expect(await t.tg.pressData(t.admin, question.id, `t:del:${SAVED_ID}`)).toBe(M.stale);
    expect(t.renderer.reloads).toBe(reloads);
  });

  it("refuses while an unfinished request uses the template, and says how many do", async () => {
    const t = await savedStyle();
    await inSavedTemplate(t);
    const question = await asked(t);
    expect(await t.tg.press(t.admin, question, B.deleteTemplate)).toBe(M.templateInUse(SAVED_NAME, 1));
    expect(M.templateInUse(SAVED_NAME, 1)).toContain("1");
    expect(t.store.teamTemplate(SAVED_ID)).toBeDefined();
    expect(existsSync(folder(t))).toBe(true);
    expect(ids(t)).toContain(SAVED_ID);

    // Once that request is over, the template can go.
    await t.app.engine.cancel(2, t.editor.id);
    await t.app.settled();
    expect(await t.tg.press(t.admin, now(t, question), B.deleteTemplate)).toBeUndefined();
    expect(t.store.teamTemplates()).toEqual([]);
  });

  it("counts a request that is being understood again with the template chosen", async () => {
    const t = await savedStyle();
    await t.tg.photo(t.editor, { file: photo, caption: "خبر ثانٍ" });
    await t.app.settled();
    const card = last(t);
    await t.tg.press(t.editor, card, B.otherTemplate);
    const gate = t.claude.hold("understand");
    await t.tg.press(t.editor, now(t, card), SAVED_NAME);
    await t.claude.held("understand");
    // Its draft still names the template it had; the one it is moving to is the saved one.
    expect(t.store.getJob(2)).toMatchObject({ state: "understanding", draft: { templateId: "news" } });
    expect(t.store.jobsUsingTemplate(SAVED_ID)).toBe(1);
    const question = await asked(t);
    expect(await t.tg.press(t.admin, question, B.deleteTemplate)).toBe(M.templateInUse(SAVED_NAME, 1));
    gate.release();
    await t.app.settled();
  });

  it("refuses a template the bot ships with, whatever the button's data names", async () => {
    const t = await savedStyle();
    const list = await listed(t);
    const reloads = t.renderer.reloads;
    expect(await t.tg.pressData(t.admin, list.id, "t:del:news")).toBe(M.stale);
    expect(await t.tg.pressData(t.admin, list.id, "t:delok:news")).toBe(M.stale);
    expect(await t.tg.pressData(t.admin, list.id, "t:delok:../news")).toBe(M.stale);
    expect(ids(t)).toContain("news");
    expect(t.renderer.reloads).toBe(reloads);
    expect(t.store.teamTemplate(SAVED_ID)).toBeDefined();
  });

  it("takes the buttons from the admins only", async () => {
    const t = await savedStyle();
    const question = await asked(t);
    expect(await t.tg.pressData(t.editor, question.id, `t:delok:${SAVED_ID}`)).toBe(M.adminsOnly);
    expect(await t.tg.pressData(t.editor, question.id, `t:del:${SAVED_ID}`)).toBe(M.adminsOnly);
    expect(await t.tg.pressData(t.editor, question.id, "t:back")).toBe(M.adminsOnly);
    expect(t.store.teamTemplate(SAVED_ID)).toBeDefined();
  });

  it("leaves a delivered request of the deleted template closed, and /history says the template is gone", async () => {
    const t = await savedStyle();
    const card = await inSavedTemplate(t);
    await t.tg.press(t.editor, card, B.go);
    await t.app.settled();
    await t.tg.press(t.editor, last(t), B.approve);
    await t.app.settled();
    expect(t.store.getJob(2)).toMatchObject({ state: "delivered", draft: { templateId: SAVED_ID } });

    // While the template is there the request can be opened again, and /history names it.
    await t.tg.text(t.editor, "/history");
    const before = last(t);
    expect(before.text).toContain(`#2 · «${SAVED_NAME}»`);
    expect(datas(before)).toEqual(["j:2:reopen", "j:1:reopen"]);

    const question = await asked(t);
    expect(await t.tg.press(t.admin, question, B.deleteTemplate)).toBeUndefined();

    await t.tg.text(t.editor, "/history");
    const history = last(t);
    expect(history.text).toContain(`#2 · «${M.templateGone}»`);
    expect(M.templateGone).toBe("قالب محذوف");
    // The request whose style is its own names that, not the folder it is kept under.
    expect(history.text).toContain(`#1 · «${M.ownStyle}»`);
    expect(history.text).not.toContain("custom");
    expect(datas(history)).toEqual(["j:1:reopen"]);
    // The button of the list sent before the deletion opens nothing, says why, and goes.
    expect(await t.tg.pressData(t.editor, before.id, "j:2:reopen")).toBe(M.reopenTemplateGone);
    expect(M.reopenTemplateGone).toContain("حُذف القالب");
    expect(await t.app.engine.reopen(2, t.editor.id)).toBe("template_gone");
    expect(datas(now(t, before))).toEqual(["j:1:reopen"]);
    expect(t.store.getJob(2)).toMatchObject({ state: "delivered" });
  });
});
