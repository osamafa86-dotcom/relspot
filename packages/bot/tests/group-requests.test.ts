import { describe, expect, it, vi } from "vitest";
import { StatusMessage } from "../src/delivery.ts";
import { B, M } from "../src/messages.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import type { FakeGroup, Sent } from "./helpers/fake-telegram.ts";
import {
  datas,
  documents,
  labels,
  now,
  ONE_SIZE,
  restarted,
  usualDraft,
  withHeadline,
} from "./helpers/flow.ts";
import { GROUP_ID, huda, lastIn, linkedGroup, salem } from "./helpers/group.ts";
import { clip, photo } from "./helpers/paths.ts";

const inGroup = (t: TestApp, group: FakeGroup): Sent[] => t.tg.to(group.id);
const said = (t: TestApp, group: FakeGroup): (string | undefined)[] =>
  inGroup(t, group).map((message) => message.text ?? message.caption);
/** Every text the group was ever shown, those that were written over included. */
const everSaid = (t: TestApp): string =>
  JSON.stringify([...t.tg.calls("sendMessage"), ...t.tg.calls("editMessageText")]);

/** A linked group where Salem sent a picture with its text, worked on until its preview stands. */
async function previewedIn(
  opts: Parameters<typeof linkedGroup>[1] & { env?: Record<string, string> } = {},
): Promise<TestApp & { group: FakeGroup; asked: number; preview: Sent }> {
  const t = await makeApp({ env: { ...ONE_SIZE, ...opts.env } });
  const group = linkedGroup(t, opts);
  const asked = await t.tg.photo(salem, {
    chat: group,
    file: photo,
    caption: "نص الخبر",
    ...(opts.threadId === undefined ? {} : { threadId: opts.threadId }),
  });
  await t.app.settled();
  return { ...t, group, asked, preview: lastIn(t, group) };
}

describe("a request in a linked group", () => {
  it("is previewed at once in the group's style, in replies to what was sent", async () => {
    const t = await makeApp();
    const group = linkedGroup(t, { templateId: "frame" });
    t.claude.reply("understand", { ...usualDraft, templateId: "frame", fields: [] });
    const asked = await t.tg.video(salem, { chat: group, file: clip, seconds: 13, caption: "نص الخبر" });
    await t.app.settled();
    expect(t.claude.inputs("understand")).toMatchObject([
      { editorText: "نص الخبر", pinnedTemplateId: "frame" },
    ]);
    expect(t.store.getJob(1)).toMatchObject({
      ownerId: salem.id,
      chatId: group.id,
      threadId: 0,
      replyTo: asked,
      state: "preview_ready",
    });
    const messages = inGroup(t, group);
    expect(new Set(messages.map((message) => message.replyTo))).toEqual(new Set([asked]));
    expect(labels(lastIn(t, group))).toEqual([B.approve, B.edit, B.otherTemplate, B.newStyle]);
    // It was never stopped at a proposal.
    expect(everSaid(t)).not.toContain("j:1:go");
    // The members of a group are no users of the bot's private chat.
    expect(t.store.getUser(salem.id)).toBeUndefined();
    expect(t.tg.to(salem.id)).toEqual([]);
    expect(t.tg.to(t.admin.id)).toEqual([]);
  });

  it("leaves the style to the bot where the group does", async () => {
    const t = await previewedIn({ templateId: null });
    expect(t.claude.inputs("understand")[0]).not.toHaveProperty("pinnedTemplateId");
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
  });

  it("stays in its topic, to the last file", async () => {
    const t = await previewedIn({ threadId: 7 });
    await t.tg.press(salem, t.preview, B.approve);
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "delivered", threadId: 7 });
    const messages = inGroup(t, t.group);
    expect(new Set(messages.map((message) => message.threadId))).toEqual(new Set([7]));
    expect(new Set(messages.map((message) => message.replyTo))).toEqual(new Set([t.asked]));
    expect(messages.some((message) => message.method === "sendDocument")).toBe(true);
  });

  it("takes an album as one, and answers its first picture", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t);
    const first = await t.tg.photo(salem, { chat: group, file: photo, groupId: "a", caption: "نص" });
    await t.tg.photo(salem, { chat: group, file: photo, groupId: "a" });
    // Someone else's picture in between is a request of its own.
    await t.tg.photo(huda, { chat: group, file: photo, caption: "خبر هدى" });
    await t.tg.photo(salem, { chat: group, file: photo, groupId: "a" });
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    expect(t.store.listMedia(1)).toHaveLength(3);
    expect(t.store.getJob(1)).toMatchObject({ ownerId: salem.id, replyTo: first, state: "preview_ready" });
    expect(t.store.getJob(2)).toMatchObject({ ownerId: huda.id, editorText: "خبر هدى" });
  });

  it("is given its text without the call to the bot", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t);
    await t.tg.photo(salem, { chat: group, file: photo, caption: "@relspot_test_bot نص الخبر" });
    expect(t.store.getJob(1)?.editorText).toBe("نص الخبر");
  });

  it("can be text alone, in a style that does without a picture", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t, { templateId: "text" });
    const where = { chatId: group.id, threadId: 0, userId: salem.id };
    const asked = await t.tg.text(salem, "كلام", { chat: group });
    expect(await t.app.engine.fromText(salem.id, where, "نص الخبر", undefined, asked)).toBe(1);
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ ownerId: salem.id, chatId: group.id, replyTo: asked });
    expect(t.claude.inputs("understand")).toMatchObject([{ pinnedTemplateId: "text" }]);
    // In a group whose style needs a picture there is nothing to make.
    const news = linkedGroup(t, { group: { id: -1002000 } });
    expect(await t.app.engine.fromText(salem.id, { ...where, chatId: news.id }, "نص")).toBe("needs_picture");
  });
});

describe("a picture without its text", () => {
  it("is asked for it, and the sender's next words are it, not a colleague's", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t);
    const asked = await t.tg.photo(salem, { chat: group, file: photo });
    expect(lastIn(t, group)).toMatchObject({ text: M.sendText(1, "anyone"), replyTo: asked });
    await t.tg.text(huda, "صورة حلوة", { chat: group });
    // What Salem answers a colleague is for the colleague.
    const other = await t.tg.text(huda, "متى صوّرتها؟", { chat: group });
    await t.tg.text(salem, "أمس", { chat: group, replyTo: other });
    expect(t.store.getJob(1)).toMatchObject({ state: "collecting", editorText: "" });
    await t.tg.text(salem, "نص الخبر", { chat: group });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", editorText: "نص الخبر" });
  });

  it("takes any member's reply to the question", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t);
    await t.tg.photo(salem, { chat: group, file: photo });
    await t.tg.text(huda, "نص الخبر", { chat: group, replyTo: lastIn(t, group).id });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ ownerId: salem.id, editorText: "نص الخبر" });
  });

  it("keeps two people's requests apart", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t);
    const one = await t.tg.photo(salem, { chat: group, file: photo });
    const two = await t.tg.photo(huda, { chat: group, file: photo });
    await t.tg.text(huda, "خبر هدى", { chat: group });
    await t.tg.text(salem, "خبر سالم", { chat: group });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ editorText: "خبر سالم", replyTo: one, ownerId: salem.id });
    expect(t.store.getJob(2)).toMatchObject({ editorText: "خبر هدى", replyTo: two, ownerId: huda.id });
  });

  it("waits no longer than the setting says", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t);
    await t.tg.photo(salem, { chat: group, file: photo });
    t.clock.advance(t.config.pendingTextMs + 1);
    const before = inGroup(t, group).length;
    await t.tg.text(salem, "صباح الخير", { chat: group });
    await t.app.settled();
    expect(inGroup(t, group)).toHaveLength(before);
    expect(t.store.getJob(1)?.editorText).toBe("");
  });
});

describe("whoever is in the group", () => {
  it("can approve, and the delivery says who did", async () => {
    const t = await previewedIn();
    expect(await t.tg.press(huda, t.preview, B.approve)).toBeUndefined();
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("delivered");
    expect(documents(t, t.group as never)).toHaveLength(1);
    expect(said(t, t.group)).toContain(M.delivered(1, 1, { approvedBy: "هدى" }));
    expect(M.delivered(1, 1, { approvedBy: "هدى" })).toContain("اعتمده: هدى");
  });

  it("can ask for a change: it is that person who is waited for, by name", async () => {
    const t = await previewedIn();
    await t.tg.press(huda, t.preview, B.edit);
    const question = lastIn(t, t.group);
    expect(question).toMatchObject({ text: M.toPerson("هدى", M.typeEdit(1)), replyTo: t.asked });
    expect(question.text).toMatch(/^هدى، ردًّا على هذه الرسالة: /);
    expect(t.tg.calls("sendMessage").at(-1)).toMatchObject({
      entities: [{ type: "text_mention", offset: 0, length: 3, user: { id: huda.id } }],
    });
    await t.tg.text(salem, "شو رأيكم بالغداء؟", { chat: t.group });
    expect(t.claude.inputs("edit")).toEqual([]);
    t.claude.reply("edit", withHeadline("عنوان أكبر"));
    // Nothing here can tell what is meant for the bot and what for a colleague: it takes a reply.
    const before = t.tg.to(t.group.id).length;
    await t.tg.text(huda, "سالم، وين صرت؟", { chat: t.group });
    await t.app.settled();
    expect(t.claude.inputs("edit")).toEqual([]);
    expect(t.tg.to(t.group.id)).toHaveLength(before);
    await t.tg.text(huda, "غيّر العنوان", { chat: t.group, replyTo: question.id });
    await t.app.settled();
    expect(t.claude.inputs("edit")).toMatchObject([{ instruction: "غيّر العنوان" }]);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });
  });

  it("is waited for no longer than the setting says", async () => {
    const t = await previewedIn();
    await t.tg.press(huda, t.preview, B.edit);
    t.clock.advance(t.config.pendingTextMs + 1);
    await t.tg.text(huda, "طيب", { chat: t.group });
    await t.app.settled();
    expect(t.claude.inputs("edit")).toEqual([]);
    expect(lastIn(t, t.group).text).toBe(M.toPerson("هدى", M.typeEdit(1)));
  });

  it("changes the design by a reply to the preview, and a colleague's open question stays theirs", async () => {
    const t = await previewedIn();
    await t.tg.press(huda, t.preview, B.edit);
    const question = lastIn(t, t.group);
    t.claude.reply("edit", withHeadline("عنوان سالم"), withHeadline("عنوان هدى"));
    await t.tg.text(salem, "غيّر العنوان", { chat: t.group, replyTo: t.preview.id });
    await t.app.settled();
    await t.tg.text(huda, "عنوان آخر", { chat: t.group, replyTo: question.id });
    await t.app.settled();
    expect(t.claude.inputs("edit").map((input) => input.instruction)).toEqual(["غيّر العنوان", "عنوان آخر"]);
  });

  it("is named when they cancel a colleague's request", async () => {
    const t = await previewedIn();
    expect(await t.tg.pressData(huda, t.preview.id, "j:1:cancel", t.group.id)).toBeUndefined();
    expect(lastIn(t, t.group).text).toBe(`${M.byMember("هدى")}\n${M.cancelled(1)}`);
    // The owner of a request is not told their own name.
    await t.tg.photo(salem, { chat: t.group, file: photo, caption: "خبر" });
    await t.app.settled();
    await t.tg.pressData(salem, lastIn(t, t.group).id, "j:2:cancel", t.group.id);
    expect(lastIn(t, t.group).text).toBe(M.cancelled(2));
  });

  it("gives another style to this request alone, and sees it at once", async () => {
    const t = await previewedIn();
    await t.tg.press(huda, t.preview, B.otherTemplate);
    t.claude.reply("understand", { ...usualDraft, templateId: "frame", fields: [] });
    const frame = t.renderer.templates().find((template) => template.manifest.id === "frame");
    await t.tg.press(huda, lastIn(t, t.group), frame?.manifest.name ?? "");
    await t.app.settled();
    expect(t.claude.inputs("understand").at(-1)).toMatchObject({ pinnedTemplateId: "frame" });
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });
    expect(everSaid(t)).not.toContain("j:1:go");
    expect(t.store.groups()).toMatchObject([{ templateId: "news" }]);
  });

  it("answers the question for a new style with a picture; a colleague's picture is a request", async () => {
    const t = await previewedIn();
    await t.tg.press(huda, t.preview, B.newStyle);
    const question = lastIn(t, t.group);
    expect(question.text).toBe(M.toPerson("هدى", M.typeStyle(1)));
    await t.tg.photo(salem, { chat: t.group, file: photo, caption: "خبر آخر" });
    expect(t.store.getJob(2)).toMatchObject({ ownerId: salem.id });
    await t.tg.photo(huda, { chat: t.group, file: photo });
    await t.app.settled();
    expect(t.store.getJob(3)).toBeUndefined();
    expect(t.claude.inputs("design")[0]).toHaveProperty("reference");
  });

  it("answers the bot's question about a colleague's request by a reply", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t);
    t.claude.reply("understand", { ...usualDraft, outcome: "question", question: "أي محطة؟" });
    await t.tg.photo(salem, { chat: group, file: photo, caption: "نص" });
    await t.app.settled();
    const question = lastIn(t, group);
    expect(question.text).toBe(M.question(1, "أي محطة؟", true));
    await t.tg.text(huda, "المركزية", { chat: group, replyTo: question.id });
    await t.app.settled();
    expect(t.claude.inputs("understand").at(-1)).toMatchObject({
      exchange: { question: "أي محطة؟", answer: "المركزية" },
      pinnedTemplateId: "news",
    });
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
  });

  it("reaches no request of another place", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    await t.tg.photo(t.editor, { file: photo, caption: "خبر خاص" });
    await t.app.settled();
    const group = linkedGroup(t);
    for (const by of [salem, t.editor, t.admin]) {
      expect(await t.tg.pressData(by, 1, "j:1:cancel", group.id)).toBe(M.stale);
    }
    const topics = linkedGroup(t, { group: { id: -1002000 }, threadId: 7 });
    linkedGroup(t, { group: { id: topics.id }, threadId: 8 });
    await t.tg.photo(salem, { chat: topics, threadId: 7, file: photo, caption: "خبر" });
    await t.app.settled();
    await t.tg.text(t.admin, "/link", { chat: topics, threadId: 8 });
    expect(await t.tg.pressData(salem, lastIn(t, topics).id, "j:2:cancel", topics.id)).toBe(M.stale);
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(t.store.getJob(2)?.state).toBe("preview_ready");
    // Nor does a member of the group reach the bot's private chat.
    expect(await t.tg.pressData(huda, 1, "j:2:cancel")).toBe(M.notAllowed);
  });
});

describe("the administrators who hide, whom nobody can tell apart", () => {
  const hidden = { anonymous: true } as const;

  it("give a picture its text by a reply, and by nothing else", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t);
    const material = await t.tg.photo(salem, { chat: group, file: photo, ...hidden });
    expect(lastIn(t, group).text).toBe(M.sendText(1, "reply"));
    const before = inGroup(t, group).length;
    // Another of them, to the others.
    await t.tg.text(huda, "كلام مشرف آخر لزملائه", { chat: group, ...hidden });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "collecting", editorText: "" });
    expect(inGroup(t, group)).toHaveLength(before);
    await t.tg.text(salem, "نص الخبر", { chat: group, replyTo: material, ...hidden });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", editorText: "نص الخبر" });
  });

  it("have a request of its own for each picture", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t);
    await t.tg.photo(salem, { chat: group, file: photo, ...hidden });
    await t.tg.photo(huda, { chat: group, file: photo, caption: "خبر هدى", ...hidden });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "collecting" });
    expect(t.store.getJob(2)).toMatchObject({ state: "preview_ready", editorText: "خبر هدى" });
    expect(t.store.listMedia(2)).toHaveLength(1);
  });
});

describe("a place whose link is taken back", () => {
  it("has its unfinished requests called off, and is told which", async () => {
    const t = await previewedIn();
    linkedGroup(t, { threadId: 7, templateId: "news" });
    await t.tg.photo(salem, { chat: t.group, threadId: 7, file: photo, caption: "خبر الموضوع" });
    await t.app.settled();
    const gate = t.renderer.hold();
    await t.tg.photo(huda, { chat: t.group, file: photo, caption: "خبر ثانٍ" });
    await expect.poll(() => t.store.getJob(3)?.state).toBe("previewing");
    await t.tg.text(t.admin, "/link", { chat: t.group });
    await t.tg.press(t.admin, lastIn(t, t.group), B.unlink);
    const told = lastIn(t, t.group);
    expect(told.text).toBe(M.groupUnlinked({ cancelled: [3, 1] }));
    expect(told.text).toMatch(/#1/);
    gate.release();
    await t.app.settled();
    // The topic has a link of its own, and goes on.
    expect([1, 2, 3].map((id) => t.store.getJob(id)?.state)).toEqual([
      "cancelled",
      "preview_ready",
      "cancelled",
    ]);
    expect(lastIn(t, t.group).id).toBe(told.id);
  });

  it("from the private list too; a topic that follows its group's style then keeps its requests", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t, { group: { forum: true } });
    linkedGroup(t, { threadId: 7, templateId: "news" });
    await t.tg.photo(salem, { chat: group, threadId: 7, file: photo, caption: "خبر الموضوع" });
    await t.app.settled();
    await t.tg.text(t.admin, "/groups");
    const list = t.tg.to(t.admin.id).at(-1) as Sent;
    expect(await t.tg.pressData(t.admin, list.id, `gx:${group.id}:7`)).toBeUndefined();
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
    await t.tg.pressData(t.admin, list.id, `gx:${group.id}:0`);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("cancelled");
    expect(lastIn(t, group).text).toBe(M.groupUnlinked({ cancelled: [1] }));
  });
});

describe("a style that cannot be used", () => {
  it("is said, and nothing is made in another", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t, { templateId: "text" });
    const asked = await t.tg.photo(salem, { chat: group, file: photo, caption: "نص الخبر" });
    await t.app.settled();
    const name = t.renderer.templates().find((x) => x.manifest.id === "text")?.manifest.name ?? "";
    expect(lastIn(t, group)).toMatchObject({
      text: M.groupStyleMisfit(1, name, "no_place_for_picture"),
      replyTo: asked,
      buttons: [],
    });
    expect(t.claude.calls).toEqual([]);
    expect(t.store.getJob(1)?.state).toBe("failed");
  });

  it("is kept to when the model answers in another: it is told, and asked once more", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t);
    t.claude.reply("understand", { ...usualDraft, templateId: "quote" }, usualDraft);
    await t.tg.photo(salem, { chat: group, file: photo, caption: "استخدم قالب الاقتباس: نص الخبر" });
    await t.app.settled();
    expect(t.claude.inputs("understand")).toHaveLength(2);
    expect(t.claude.inputs("understand")[1]?.problems?.join()).toMatch(/"news".*"quote"/);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", draft: { templateId: "news" } });

    t.claude.reply(
      "understand",
      { ...usualDraft, templateId: "quote" },
      { ...usualDraft, templateId: "quote" },
    );
    await t.tg.photo(salem, { chat: group, file: photo, caption: "خبر ثانٍ" });
    await t.app.settled();
    expect(t.store.getJob(2)?.state).toBe("failed");
    expect(lastIn(t, group).text).toBe(M.failed.understanding(2));
  });

  it("was deleted since: it is said, and tried again once an admin chose another", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t, { templateId: "team-9" });
    await t.tg.photo(salem, { chat: group, file: photo, caption: "نص الخبر" });
    await t.app.settled();
    const told = lastIn(t, group);
    expect(told.text).toBe(M.groupStyleGone(1));
    expect(t.claude.calls).toEqual([]);
    linkedGroup(t, { templateId: "news" });
    await t.tg.press(huda, told, B.retry);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
  });
});

describe("in a group, too", () => {
  it("a text that does not fit goes back to a proposal, with its button", async () => {
    const t = await makeApp({ env: { ...ONE_SIZE, RELSPOT_FIT_ATTEMPTS: "0" } });
    const group = linkedGroup(t);
    t.renderer.failNext([
      {
        pieceId: "p1",
        size: "1:1",
        code: "overflow",
        message: "too long",
        details: [{ field: "headline", kind: "clipped", ratio: 1.4 }],
      },
    ]);
    await t.tg.photo(salem, { chat: group, file: photo, caption: "نص الخبر" });
    await t.app.settled();
    const card = lastIn(t, group);
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(datas(card)).toContain("j:1:go");
    // Made shorter by hand, it is shown at once.
    t.claude.reply("edit", withHeadline("أقصر"));
    await t.tg.text(huda, "اختصر العنوان", { chat: group, replyTo: card.id });
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
  });

  it("a round note, and a moving picture without a word, are talk between people", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t);
    await t.tg.message(
      salem,
      { video_note: { file_id: "n1", file_unique_id: "n1", length: 240, duration: 3 } },
      { chat: group },
    );
    await t.tg.message(
      salem,
      {
        animation: { file_id: "g1", file_unique_id: "g1", width: 320, height: 240, duration: 2 },
        document: { file_id: "g1", file_unique_id: "g1", mime_type: "video/mp4" },
      },
      { chat: group },
    );
    await t.app.settled();
    expect(t.store.listJobs({})).toEqual([]);
    expect(inGroup(t, group)).toEqual([]);
  });

  it("a picture under another bot's command is that bot's", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t);
    await t.tg.photo(salem, { chat: group, file: photo, caption: "/post@some_other_bot نص الخبر" });
    await t.app.settled();
    expect(t.store.listJobs({})).toEqual([]);
    expect(inGroup(t, group)).toEqual([]);
  });

  it("a file the bot does not take is passed over in silence", async () => {
    const t = await makeApp();
    const group = linkedGroup(t);
    const file = { file_id: "d", file_unique_id: "d", file_name: "تقرير.pdf", mime_type: "application/pdf" };
    await t.tg.message(salem, { document: file }, { chat: group });
    await t.tg.message(salem, { voice: { file_id: "v", file_unique_id: "v", duration: 3 } }, { chat: group });
    expect(inGroup(t, group)).toEqual([]);
  });

  it("the work goes on after a restart, in its place", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t, { threadId: 7 });
    t.claude.hold("understand");
    const asked = await t.tg.photo(salem, { chat: group, threadId: 7, file: photo, caption: "نص الخبر" });
    await t.claude.held("understand");
    const next = await restarted(t);
    await next.app.settled();
    expect(next.store.getJob(1)?.state).toBe("preview_ready");
    const resumed = inGroup(next, group).find((message) => message.text === M.resumed(1));
    expect(resumed).toMatchObject({ threadId: 7, replyTo: asked });
    expect(next.claude.inputs("understand")).toMatchObject([{ pinnedTemplateId: "news" }]);
  });

  it("the line that tells how far the finals are changes less often: a group takes few messages a minute", async () => {
    const t = await previewedIn();
    const job = t.store.getJob(1);
    if (job === undefined) throw new Error("no job");
    const line = inGroup(t, t.group)[0]?.id ?? 0;
    const status = new StatusMessage(t.app.bot.api, t.store, t.clock, { ...job, statusMessageId: line });
    const shown = (): string | undefined => now(t, { ...(inGroup(t, t.group)[0] as Sent) }).text;
    const before = shown();
    await status.set("1/4");
    t.clock.advance(1500);
    await status.set("2/4");
    expect(shown()).toBe(before);
    t.clock.advance(2500);
    await vi.waitFor(() => expect(shown()).toBe("2/4"));
    await status.stop();
  });

  it("a request there is no part of the sender's private chat", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t);
    await t.tg.photo(t.editor, { file: photo });
    await t.tg.photo(t.editor, { chat: group, file: photo });
    await t.tg.text(t.editor, "نص الجروب", { chat: group });
    await t.tg.text(t.editor, "نص الخاص");
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({
      chatId: t.editor.id,
      editorText: "نص الخاص",
      state: "proposed",
    });
    expect(t.store.getJob(2)).toMatchObject({
      chatId: GROUP_ID,
      editorText: "نص الجروب",
      state: "preview_ready",
    });
  });
});
