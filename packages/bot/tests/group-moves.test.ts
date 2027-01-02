import { describe, expect, it } from "vitest";
import { StatusMessage } from "../src/delivery.ts";
import { B, M } from "../src/messages.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import type { FakeGroup, Sent } from "./helpers/fake-telegram.ts";
import { datas, documents, labels, ONE_SIZE, usualDraft, withHeadline } from "./helpers/flow.ts";
import { GROUP_ID, huda, lastIn, linkedGroup, salem } from "./helpers/group.ts";
import { clip, photo } from "./helpers/paths.ts";

/** The number the group has once Telegram made a supergroup of it. */
const NEW_ID = -1001234567890;

const basic = (extra: Partial<FakeGroup> = {}): FakeGroup => ({
  id: GROUP_ID,
  title: "أخبار",
  type: "group",
  ...extra,
});
const inGroup = (t: TestApp, group: FakeGroup): Sent[] => t.tg.to(group.id);
const said = (t: TestApp, group: FakeGroup): (string | undefined)[] =>
  inGroup(t, group).map((message) => message.text);

async function working(env: Record<string, string> = ONE_SIZE): Promise<TestApp & { group: FakeGroup }> {
  const t = await makeApp({ env });
  return { ...t, group: linkedGroup(t, { group: basic() }) };
}

describe("a group that Telegram made a supergroup", () => {
  it("keeps its link, its memory, and has what waits for people shown again, once", async () => {
    const t = await working();
    await t.tg.photo(salem, { chat: t.group, file: photo, caption: "خبر أول" });
    await t.app.settled();
    t.claude.reply("understand", { ...usualDraft, outcome: "question", question: "أي محطة؟" });
    await t.tg.photo(huda, { chat: t.group, file: photo, caption: "خبر ثانٍ" });
    await t.app.settled();
    t.store.addTurn({
      chatId: t.group.id,
      userId: salem.id,
      at: t.clock.now(),
      heard: "text",
      said: "قديم",
      reply: "نعم",
      acts: [],
      usage: [],
    });
    const group = await t.tg.upgrade(t.group, NEW_ID);
    await t.app.settled();

    expect(t.store.groups()).toMatchObject([{ chatId: NEW_ID, templateId: "news", title: "أخبار" }]);
    expect(t.store.turns({ chatId: NEW_ID, threadId: 0 }, 5)).toMatchObject([{ said: "قديم" }]);
    expect(t.store.getJob(1)).toMatchObject({ chatId: NEW_ID, replyTo: null, state: "preview_ready" });
    expect(t.store.getJob(2)).toMatchObject({ chatId: NEW_ID, state: "asking" });
    const previews = inGroup(t, group).filter((message) => labels(message).includes(B.approve));
    expect(previews).toHaveLength(1);
    expect(said(t, group).filter((text) => text === M.question(2, "أي محطة؟", true))).toHaveLength(1);
    // Nothing of the old chat's numbers is used in the new one.
    expect(inGroup(t, group).every((message) => message.replyTo === undefined)).toBe(true);

    // And both go on from there.
    const question = inGroup(t, group).find((message) => message.text === M.question(2, "أي محطة؟", true));
    await t.tg.text(salem, "المركزية", { chat: group, replyTo: question?.id ?? 0 });
    await t.app.settled();
    expect(t.store.getJob(2)?.state).toBe("preview_ready");
    await t.tg.press(huda, previews[0] as Sent, B.approve);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("delivered");
    expect(documents(t, group as never)).toHaveLength(1);
  });

  it("is followed by a message that was on its way when it changed", async () => {
    const t = await working();
    const held = t.claude.hold("understand");
    await t.tg.photo(salem, { chat: t.group, file: photo, caption: "نص الخبر" });
    await t.claude.held("understand");
    const group = await t.tg.upgrade(t.group, NEW_ID, { silently: true });
    held.release();
    await t.app.settled();
    expect(t.store.groups()).toMatchObject([{ chatId: NEW_ID }]);
    expect(t.store.getJob(1)).toMatchObject({ chatId: NEW_ID, state: "preview_ready" });
    const preview = lastIn(t, group);
    expect(labels(preview)).toContain(B.approve);
    // The preview is known for what it is under its new number.
    t.claude.reply("edit", withHeadline("عنوان أكبر"));
    await t.tg.text(huda, "كبّر العنوان", { chat: group, replyTo: preview.id });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });
  });

  it("whose request asks its question afterwards still waits for the answer", async () => {
    const t = await working();
    const held = t.claude.hold("understand");
    t.claude.reply("understand", { ...usualDraft, outcome: "question", question: "أي محطة؟" });
    await t.tg.photo(salem, { chat: t.group, file: photo, caption: "نص الخبر" });
    await t.claude.held("understand");
    const group = await t.tg.upgrade(t.group, NEW_ID, { silently: true });
    held.release();
    await t.app.settled();
    expect(said(t, group)).toEqual([M.question(1, "أي محطة؟", true)]);
    await t.tg.text(salem, "يا بوت المركزية", { chat: group });
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
  });

  it("is told of the finals' progress in a new line, the old one being out of reach", async () => {
    const t = await working();
    await t.tg.photo(salem, { chat: t.group, file: photo, caption: "نص الخبر" });
    await t.app.settled();
    const job = t.store.getJob(1);
    if (job === undefined) throw new Error("no job");
    const errors: unknown[] = [];
    const line = new StatusMessage(
      t.app.bot.api,
      t.store,
      t.clock,
      { ...job, statusMessageId: inGroup(t, t.group)[0]?.id ?? 0 },
      { onError: (error) => errors.push(error) },
    );
    const group = await t.tg.upgrade(t.group, NEW_ID, { silently: true });
    t.clock.advance(4000);
    await line.set("1/4");
    t.clock.advance(4000);
    await line.set("2/4");
    await t.app.settled();
    expect(errors).toEqual([]);
    expect(said(t, group)).toContain("2/4");
    expect(said(t, group)).not.toContain("1/4");
  });

  it("gets the whole preview under its new number when it changed in the middle of a clip", async () => {
    const t = await working();
    const clips = t.renderer.holdClips();
    await t.tg.video(salem, { chat: t.group, file: clip, seconds: 13, caption: "نص الخبر" });
    await expect.poll(() => t.store.messagesOf(1, "still").length).toBe(1);
    const group = await t.tg.upgrade(t.group, NEW_ID, { silently: true });
    // The bot hears of the new number while the clip is made.
    await t.tg.text(salem, "/groups", { chat: group });
    t.store.moveChat(t.group.id, NEW_ID);
    t.clock.advance(4000);
    clips.release();
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ chatId: NEW_ID, state: "preview_ready" });
    const sent = inGroup(t, group).filter((m) => ["sendPhoto", "sendVideo"].includes(m.method));
    expect(sent.map((m) => m.method)).toEqual(["sendPhoto", "sendVideo"]);
    // Only messages of the chat as it is now lead to the request.
    const ids = inGroup(t, group).map((m) => m.id);
    expect(t.store.messagesOf(1, "preview").every((m) => ids.includes(m.messageId))).toBe(true);
    expect(said(t, group).some((text) => text?.includes("٪"))).toBe(false);
  });

  it("is offered the styles again when it had not chosen yet, and only then", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const old = basic();
    await t.tg.place(t.admin, old, "member");
    const group = await t.tg.upgrade(old, NEW_ID);
    const offers = () => said(t, group).filter((text) => text === M.groupChoose({ topic: false }));
    expect(offers()).toHaveLength(1);
    await t.tg.press(t.admin, lastIn(t, group), B.anyTemplate);
    expect(t.store.groups()).toMatchObject([{ chatId: NEW_ID, templateId: null }]);

    // One that was linked, and one that an admin took the bot out of, are asked nothing.
    const linked = basic({ id: -2002 });
    linkedGroup(t, { group: linked });
    const second = await t.tg.upgrade(linked, NEW_ID - 1);
    expect(inGroup(t, second)).toEqual([]);
    const left = basic({ id: -3003 });
    await t.tg.place(t.admin, left, "member");
    await t.tg.press(t.admin, lastIn(t, left), B.anyTemplate);
    await t.tg.text(t.admin, "/link", { chat: left });
    await t.tg.press(t.admin, lastIn(t, left), B.unlink);
    const third = await t.tg.upgrade(left, NEW_ID - 2);
    expect(inGroup(t, third)).toEqual([]);
  });

  it("keeps its link whatever order Telegram tells of it in", async () => {
    const t = await working();
    await t.tg.photo(salem, { chat: t.group, file: photo, caption: "نص الخبر" });
    await t.app.settled();
    // The bot is told that it left the old chat before it is told that the chat has moved.
    const group = await t.tg.upgrade(t.group, NEW_ID, { silently: true });
    await t.tg.place(t.admin, t.group, "left");
    await t.app.settled();
    expect(t.store.groups()).toMatchObject([{ chatId: NEW_ID, templateId: "news" }]);
    expect(t.store.getJob(1)).toMatchObject({ chatId: NEW_ID, state: "preview_ready" });
    // And that it is in the new one, which is no news by then.
    const before = inGroup(t, group).length;
    t.tg.settle(group, "left");
    await t.tg.place(t.admin, group, "administrator");
    expect(inGroup(t, group)).toHaveLength(before);
  });

  it("takes back an offer it made before it knew the group", async () => {
    const t = await working();
    const next: FakeGroup = { ...t.group, id: NEW_ID, type: "supergroup" };
    await t.tg.place(t.admin, next, "administrator");
    expect(said(t, next)).toEqual([M.groupChoose({ topic: false })]);
    await t.tg.upgrade(t.group, NEW_ID);
    await t.app.settled();
    expect(t.store.groups()).toMatchObject([{ chatId: NEW_ID, templateId: "news" }]);
    expect(said(t, next)).toEqual([]);
  });
});

describe("a question for a style, when the group changes its number", () => {
  it("is let go: no message of the new chat is taken for it", async () => {
    const t = await working();
    await t.tg.photo(salem, { chat: t.group, file: photo, caption: "نص الخبر" });
    await t.app.settled();
    await t.tg.press(huda, lastIn(t, t.group), B.newStyle);
    expect(lastIn(t, t.group).text).toContain(M.typeStyle(1));
    const group = await t.tg.upgrade(t.group, NEW_ID);
    await t.app.settled();
    await t.tg.press(huda, lastIn(t, group), B.approve);
    t.clock.advance(t.config.pendingTextMs + 1);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("delivered");
    // The question was number 4 of the old chat. Number 4 of the new one is another message.
    expect(t.tg.calls("deleteMessage")).toEqual([]);
    expect(t.tg.calls("editMessageText").map((call) => call.text)).not.toContain(M.styleAskOver(1));
  });
});

describe("a group the bot was put out of", () => {
  it("has its unfinished requests called off without a word, and loses its link", async () => {
    const t = await working();
    await t.tg.photo(salem, { chat: t.group, file: photo, caption: "خبر أول" });
    await t.app.settled();
    await t.tg.press(huda, lastIn(t, t.group), B.edit);
    const held = t.claude.hold("understand");
    await t.tg.photo(huda, { chat: t.group, file: photo, caption: "خبر ثانٍ" });
    await t.claude.held("understand");
    await t.tg.photo(t.editor, { file: photo });
    const before = inGroup(t, t.group).length;
    await t.tg.place(salem, t.group, "kicked");
    held.release();
    await t.app.settled();
    expect(t.store.groups()).toEqual([]);
    expect([1, 2, 3].map((id) => t.store.getJob(id)?.state)).toEqual([
      "cancelled",
      "cancelled",
      "collecting",
    ]);
    expect(t.store.isAwaited(1)).toBe(false);
    expect(inGroup(t, t.group)).toHaveLength(before);
    expect(t.store.events(1).at(-1)).toMatchObject({ to: "cancelled", actor: "bot" });
  });

  it("has a rendering stopped, and every topic is let go", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t, { threadId: 7 });
    linkedGroup(t, { threadId: 8, templateId: "frame" });
    const gate = t.renderer.hold();
    await t.tg.photo(salem, { chat: group, threadId: 7, file: photo, caption: "خبر" });
    t.claude.reply("understand", { ...usualDraft, templateId: "frame", fields: [] });
    await t.tg.video(huda, { chat: group, threadId: 8, file: clip, seconds: 13, caption: "خبر" });
    await expect.poll(() => t.store.getJob(1)?.state).toBe("previewing");
    await t.tg.place(salem, group, "left");
    gate.release();
    await t.app.settled();
    expect(t.store.groups()).toEqual([]);
    expect([1, 2].map((id) => t.store.getJob(id)?.state)).toEqual(["cancelled", "cancelled"]);
  });

  it("begins anew when the bot comes back: an old button does nothing", async () => {
    const t = await working();
    await t.tg.photo(salem, { chat: t.group, file: photo, caption: "خبر" });
    await t.app.settled();
    const preview = lastIn(t, t.group);
    await t.tg.place(salem, t.group, "left");
    await t.app.settled();
    await t.tg.place(t.admin, t.group, "administrator");
    const offer = lastIn(t, t.group);
    expect(offer.text).toBe(M.groupChoose({ topic: false }));
    await t.tg.press(t.admin, offer, B.anyTemplate);
    expect(await t.tg.pressData(salem, preview.id, datas(preview)[0] ?? "", t.group.id)).toBe(M.stale);
    expect(t.store.getJob(1)?.state).toBe("cancelled");
  });
});
