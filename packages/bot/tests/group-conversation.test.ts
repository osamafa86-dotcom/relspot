import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ChatState } from "../src/chat/state.ts";
import { ClaudeError } from "../src/claude/client.ts";
import { type ChatInput, chatRequest } from "../src/claude/prompts.ts";
import type { ChatAction, ChatAnswer, ChatDo } from "../src/claude/schemas.ts";
import { B, M } from "../src/messages.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import type { FakeGroup, Sent } from "./helpers/fake-telegram.ts";
import { ONE_SIZE, withHeadline } from "./helpers/flow.ts";
import { GROUP_ID, huda, lastIn, linkedGroup, salem } from "./helpers/group.ts";
import { photo } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";
import { voiceServer } from "./helpers/voice-server.ts";

const CHAT = { ...ONE_SIZE, RELSPOT_CHAT: "on" };

const say = (reply: string, ...actions: (Partial<ChatAction> & { do: ChatDo })[]): ChatAnswer => ({
  reply,
  actions: actions.map((action) => ({
    jobId: null,
    text: null,
    templateId: null,
    outlets: [],
    languages: [],
    look: null,
    ...action,
  })),
});
const asked = (t: TestApp): ChatInput[] => t.claude.inputs("chat");
const stateGiven = (input: ChatInput | undefined): ChatState => {
  if (input === undefined) throw new Error("the model was not asked");
  return input.state as ChatState;
};
const wording = (input: ChatInput | undefined): string => {
  if (input === undefined) throw new Error("the model was not asked");
  return chatRequest(input)
    .content.map((block) => (block.type === "text" ? block.text : ""))
    .join("\n");
};
const inGroup = (t: TestApp, group: FakeGroup): Sent[] => t.tg.to(group.id);
const said = (t: TestApp, group: FakeGroup): (string | undefined)[] =>
  inGroup(t, group).map((message) => message.text);

async function talking(
  opts: Parameters<typeof linkedGroup>[1] & { env?: Record<string, string>; voiceKey?: string } = {},
): Promise<TestApp & { group: FakeGroup }> {
  const { env, voiceKey, ...link } = opts;
  const t = await makeApp({ env: { ...CHAT, ...env }, ...(voiceKey === undefined ? {} : { voiceKey }) });
  return { ...t, group: linkedGroup(t, link) };
}

/** The same, with a request of Salem's at its preview. */
async function withPreview(
  opts: Parameters<typeof talking>[0] = {},
): Promise<Awaited<ReturnType<typeof talking>> & { asked: number; preview: Sent }> {
  const t = await talking(opts);
  const sent = await t.tg.photo(salem, {
    chat: t.group,
    file: photo,
    caption: "نص الخبر",
    ...(opts.threadId === undefined ? {} : { threadId: opts.threadId }),
  });
  await t.app.settled();
  expect(t.store.getJob(1)?.state).toBe("preview_ready");
  return { ...t, asked: sent, preview: lastIn(t, t.group) };
}

describe("who the bot talks with in a group", () => {
  it("answers a mention, its name and a reply to it, under the message", async () => {
    const t = await withPreview();
    t.claude.reply("chat", say("أهلاً"), say("طلب واحد"), say("هذه معاينة"));
    const first = await t.tg.text(salem, "@relspot_test_bot مرحبا", { chat: t.group });
    await t.app.settled();
    expect(lastIn(t, t.group)).toMatchObject({ text: "أهلاً", replyTo: first });
    const second = await t.tg.text(huda, "يا بوت، كم طلب عندنا؟", { chat: t.group });
    await t.app.settled();
    expect(lastIn(t, t.group)).toMatchObject({ text: "طلب واحد", replyTo: second });
    const third = await t.tg.text(huda, "ما هذا؟", { chat: t.group, replyTo: t.preview.id });
    await t.app.settled();
    expect(lastIn(t, t.group)).toMatchObject({ text: "هذه معاينة", replyTo: third });

    // The words without the call that made them the bot's.
    expect(asked(t).map((input) => [input.said, input.group, input.called])).toEqual([
      ["مرحبا", true, true],
      ["كم طلب عندنا؟", true, true],
      ["ما هذا؟", true, true],
    ]);
    expect(stateGiven(asked(t)[2]).repliesTo).toEqual({ jobId: 1, message: "preview", newestPreview: true });
    expect(t.tg.calls("sendChatAction").length).toBeGreaterThan(0);
  });

  it("answers in the topic, and remembers each topic by itself", async () => {
    const t = await talking({ threadId: 7 });
    linkedGroup(t, { threadId: 8 });
    t.claude.reply("chat", say("ك".repeat(5000)), say("أهلاً"));
    await t.tg.text(salem, "يا بوت مرحبا", { chat: t.group, threadId: 7 });
    await t.app.settled();
    expect(inGroup(t, t.group).map((message) => message.threadId)).toEqual([7, 7]);
    expect(t.tg.calls("sendChatAction")[0]).toMatchObject({ message_thread_id: 7 });
    await t.tg.text(salem, "يا بوت هل من جديد؟", { chat: t.group, threadId: 8 });
    await t.app.settled();
    expect(asked(t)[1]?.history).toEqual([]);
  });

  it("knows nothing of what the members say to each other", async () => {
    const t = await withPreview();
    const before = inGroup(t, t.group).length;
    const one = await t.tg.text(salem, "كلمة لا تخص أحداً", { chat: t.group });
    await t.tg.text(huda, "ولا هذه", { chat: t.group, replyTo: one });
    await t.app.settled();
    expect(asked(t)).toEqual([]);
    expect(inGroup(t, t.group)).toHaveLength(before);
    expect(t.store.turns({ chatId: t.group.id, threadId: 0 }, 10)).toEqual([]);
    expect(t.logs.join("\n")).not.toContain("كلمة لا تخص");
  });

  it("stays silent when the person it waits for writes to someone else, and goes on waiting", async () => {
    const t = await withPreview();
    await t.tg.press(huda, t.preview, B.edit);
    const typed = t.tg.calls("sendChatAction").length;
    const before = inGroup(t, t.group).length;
    t.claude.reply("chat", say(""));
    await t.tg.text(huda, "سالم، وين صرت؟", { chat: t.group });
    await t.app.settled();
    expect(asked(t)[0]).toMatchObject({ said: "سالم، وين صرت؟", called: false });
    expect(wording(asked(t)[0])).toMatch(/did not call/);
    expect(inGroup(t, t.group)).toHaveLength(before);
    // Nobody sees the bot write what may not come.
    expect(t.tg.calls("sendChatAction")).toHaveLength(typed);
    expect(t.store.turns({ chatId: t.group.id, threadId: 0 }, 10)).toEqual([]);
    expect(t.logs.join("\n")).not.toContain("وين صرت");

    t.claude.reply("chat", say("", { do: "edit", jobId: 1, text: "كبّر العنوان" }));
    t.claude.reply("edit", withHeadline("عنوان أكبر"));
    await t.tg.text(huda, "كبّر العنوان", { chat: t.group });
    await t.app.settled();
    expect(stateGiven(asked(t)[1]).waitingFor).toEqual({ what: "edit", jobId: 1 });
    expect(asked(t)[1]?.history).toEqual([]);
    expect(t.claude.inputs("edit")).toMatchObject([{ instruction: "كبّر العنوان" }]);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });
  });

  it("serves two people at once, and one person's messages in their order", async () => {
    const t = await talking();
    const long = t.claude.holdSaid("سؤال سالم الأول");
    t.claude.reply("chat", (input) => say(`جواب: ${input.said}`));
    t.claude.reply("chat", (input) => say(`جواب: ${input.said}`));
    t.claude.reply("chat", (input) => say(`جواب: ${input.said}`));
    await t.tg.text(salem, "يا بوت سؤال سالم الأول", { chat: t.group });
    await t.tg.text(salem, "يا بوت سؤال سالم الثاني", { chat: t.group });
    await long.reached;
    await t.tg.text(huda, "يا بوت سؤال هدى", { chat: t.group });
    await expect.poll(() => said(t, t.group)).toEqual(["جواب: سؤال هدى"]);
    expect(asked(t).map((input) => input.said)).toEqual(["سؤال سالم الأول", "سؤال هدى"]);
    long.release();
    await t.app.settled();
    expect(said(t, t.group)).toEqual(["جواب: سؤال هدى", "جواب: سؤال سالم الأول", "جواب: سؤال سالم الثاني"]);
  });
});

describe("what the model is told in a group", () => {
  it("the requests of this place, each with its owner, and nothing of a private chat", async () => {
    const t = await withPreview({ threadId: 7 });
    linkedGroup(t, { threadId: 8 });
    await t.tg.photo(huda, { chat: t.group, threadId: 8, file: photo, caption: "خبر الموضوع الآخر" });
    await t.tg.photo(t.admin, { file: photo, caption: "خبر المشرف الخاص" });
    await t.app.settled();
    await t.tg.text(t.admin, "يا بوت شو عندنا؟", { chat: t.group, threadId: 7 });
    await t.app.settled();
    const state = stateGiven(asked(t)[0]);
    expect(state.requests).toMatchObject([{ id: 1, owner: "سالم" }]);
    expect(state.requests[0]?.can).toContain("approve");
    expect(state.group).toEqual({ title: "أخبار", style: { id: "news", name: "خبر" } });
    expect(state).not.toHaveProperty("team");
    expect(state.editor.name).toBe(t.store.personName(t.admin.id));
    expect(JSON.stringify(state)).not.toContain("خبر المشرف الخاص");
    expect(JSON.stringify(state)).not.toContain("خبر الموضوع الآخر");
  });

  it("that the bot chooses the style where the group left it to it", async () => {
    const t = await talking({ templateId: null });
    await t.tg.text(salem, "يا بوت شو النمط هنا؟", { chat: t.group });
    await t.app.settled();
    expect(stateGiven(asked(t)[0]).group).toEqual({ title: "أخبار", style: null });
  });

  it("who said what earlier, those who hide included", async () => {
    const t = await talking();
    t.claude.reply("chat", say("وصل"), say("تمام"), say("نعم"));
    await t.tg.text(salem, "يا بوت الخبر عن المحطة الجديدة", { chat: t.group });
    await t.app.settled();
    await t.tg.text(huda, "يا بوت اعمل اللي قاله سالم", { chat: t.group });
    await t.app.settled();
    await t.tg.text(t.admin, "يا بوت تمام؟", { chat: t.group, anonymous: true });
    await t.app.settled();
    expect(asked(t)[1]?.history).toMatchObject([{ by: "سالم", said: "الخبر عن المحطة الجديدة" }]);
    expect(wording(asked(t)[1])).toContain('سالم wrote: "الخبر عن المحطة الجديدة"');
    expect(stateGiven(asked(t)[2]).editor.name).toBe(M.hiddenAdmin);
  });

  it("the colleague's message that the person points at", async () => {
    const t = await talking();
    const news = await t.tg.text(salem, "افتتاح المطار الجديد غداً", { chat: t.group });
    t.claude.reply("chat", say("حاضر"), say("أهلاً"));
    await t.tg.text(huda, "@relspot_test_bot اعمل هذا منشوراً", { chat: t.group, replyTo: news });
    await t.app.settled();
    expect(stateGiven(asked(t)[0]).quoted).toEqual({ by: "سالم", text: "افتتاح المطار الجديد غداً" });
    // What the bot itself said is no colleague's.
    await t.tg.text(huda, "شكراً", { chat: t.group, replyTo: lastIn(t, t.group).id });
    await t.app.settled();
    expect(stateGiven(asked(t)[1])).not.toHaveProperty("quoted");
  });

  it("in a private chat, which of the person's requests are in a group", async () => {
    const t = await talking();
    await t.tg.photo(t.editor, { chat: t.group, file: photo, caption: "خبر الجروب" });
    await t.tg.photo(t.editor, { file: photo, caption: "خبر الخاص" });
    await t.app.settled();
    t.claude.reply("chat", say("", { do: "approve", jobId: 1 }));
    await t.tg.text(t.editor, "اعتمد طلب الجروب");
    await t.app.settled();
    const state = stateGiven(asked(t)[0]);
    expect(state.requests.map((request) => [request.id, request.in])).toEqual([
      [2, undefined],
      [1, "أخبار"],
    ]);
    expect(state).not.toHaveProperty("group");
    expect(asked(t)[0]).toMatchObject({ group: false, called: true });
    expect(t.store.getJob(1)?.state).toBe("delivered");
    // Its files are in the group, and the person is told where.
    expect(inGroup(t, t.group).some((message) => message.method === "sendDocument")).toBe(true);
    expect(t.store.turns(t.editor.id, 1)[0]?.acts[0]?.result).toMatch(/«أخبار»/);
  });

  it("the group's own rules, which a private chat's model is not given", () => {
    const input: ChatInput = {
      state: {},
      history: [],
      said: "مرحبا",
      heard: "text",
      done: [],
      last: false,
      timeZone: "UTC",
      group: true,
      called: true,
    };
    const group = chatRequest(input).system;
    const alone = chatRequest({ ...input, group: false }).system;
    expect(group).toContain("## In this group");
    expect(alone).not.toContain("## In this group");
    expect(group).not.toMatch(/private chat with one member/);
    expect(wording(input)).not.toMatch(/did not call/);
  });
});

describe("what a member can have done by words", () => {
  it("is done to a colleague's request, and names who did it", async () => {
    const t = await withPreview();
    t.claude.reply("chat", say("تم الاعتماد", { do: "approve", jobId: 1 }));
    const words = await t.tg.text(huda, "اعتمد", { chat: t.group, replyTo: t.preview.id });
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("delivered");
    expect(said(t, t.group)).toContain(M.delivered(1, 1, { approvedBy: "هدى" }));
    expect(inGroup(t, t.group).find((message) => message.text === "تم الاعتماد")?.replyTo).toBe(words);
    // What is said of the request still answers the request.
    expect(inGroup(t, t.group).find((message) => message.method === "sendDocument")?.replyTo).toBe(t.asked);

    await t.tg.photo(salem, { chat: t.group, file: photo, caption: "خبر ثانٍ" });
    await t.app.settled();
    t.claude.reply("chat", say("", { do: "cancel", jobId: 2 }));
    await t.tg.text(huda, "يا بوت ألغِ طلب سالم الأخير", { chat: t.group });
    await t.app.settled();
    expect(said(t, t.group)).toContain(`${M.byMember("هدى")}\n${M.cancelled(2)}`);
  });

  it("reaches no request of another chat", async () => {
    const t = await talking();
    await t.tg.photo(t.editor, { file: photo, caption: "خبر خاص" });
    await t.app.settled();
    for (const by of [salem, t.editor, t.admin]) {
      t.claude.reply("chat", say("ألغيته", { do: "cancel", jobId: 1 }), say("لا يوجد هنا"));
      await t.tg.text(by, "يا بوت ألغِ الطلب 1", { chat: t.group });
      await t.app.settled();
      expect(lastIn(t, t.group).text).toBe("لا يوجد هنا");
      expect(asked(t).at(-1)?.done[0]).toMatchObject({ do: "cancel", jobId: 1, done: false });
      expect(JSON.stringify(asked(t).at(-1)?.done)).not.toContain("proposal");
    }
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });

  it("makes a post of words in the group's style, under the message that asked", async () => {
    const t = await talking({ templateId: "text" });
    t.claude.reply("chat", say("حاضر", { do: "create", text: "نص الخبر" }, { do: "go" }));
    const words = await t.tg.text(salem, "يا بوت اعمل: نص الخبر", { chat: t.group });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({
      ownerId: salem.id,
      chatId: t.group.id,
      replyTo: words,
      editorText: "نص الخبر",
      state: "preview_ready",
    });
    expect(t.claude.inputs("understand")).toMatchObject([{ pinnedTemplateId: "text" }]);
    // The preview comes by itself: asking for it too is no mistake.
    expect(asked(t)).toHaveLength(1);
    expect(said(t, t.group)).toContain("حاضر");
  });

  it("is told that the group's style cannot do without a picture", async () => {
    const t = await talking({ templateId: "news" });
    t.claude.reply("chat", say("", { do: "create", text: "نص الخبر" }), say("أرسل صورة معه"));
    await t.tg.text(salem, "يا بوت اعمل: نص الخبر", { chat: t.group });
    await t.app.settled();
    expect(t.store.getJob(1)).toBeUndefined();
    expect(asked(t)[1]?.done[0]?.result).toMatch(/style of this group.*picture/);
    linkedGroup(t, { templateId: "team-9" });
    t.claude.reply("chat", say("", { do: "create", text: "نص الخبر" }), say("النمط محذوف"));
    await t.tg.text(salem, "يا بوت اعمل: نص الخبر", { chat: t.group });
    await t.app.settled();
    expect(asked(t).at(-1)?.done[0]?.result).toMatch(/style of this group.*deleted.*\/link/);
  });

  it("gives a colleague's waiting request its text, by a reply to it or to its picture", async () => {
    const t = await talking();
    const first = await t.tg.photo(salem, { chat: t.group, file: photo });
    t.claude.reply("chat", say("", { do: "start", jobId: 1 }), say("", { do: "start", jobId: 2 }));
    await t.tg.text(huda, "نص الخبر", { chat: t.group, replyTo: lastIn(t, t.group).id });
    await t.app.settled();
    expect(stateGiven(asked(t)[0])).toMatchObject({
      repliesTo: { jobId: 1 },
      requests: [{ id: 1, can: ["start", "cancel"] }],
    });
    expect(t.store.getJob(1)).toMatchObject({
      ownerId: salem.id,
      replyTo: first,
      editorText: "نص الخبر",
      state: "preview_ready",
    });
    const second = await t.tg.photo(salem, { chat: t.group, file: photo });
    await t.tg.text(huda, "يا بوت خبر ثانٍ", { chat: t.group, replyTo: second });
    await t.app.settled();
    expect(stateGiven(asked(t)[1]).repliesTo).toMatchObject({ jobId: 2, message: "material" });
    expect(t.store.getJob(2)).toMatchObject({ editorText: "خبر ثانٍ", state: "preview_ready" });
  });

  it("gives a colleague's waiting request no text of someone who did not reply to it", async () => {
    const t = await talking({ templateId: null });
    await t.tg.photo(salem, { chat: t.group, file: photo });
    t.claude.reply("chat", say("", { do: "start", jobId: 1 }), say("هذه لسالم"));
    await t.tg.text(huda, "يا بوت اعمل منشور: افتتاح الخط الجديد", { chat: t.group });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "collecting", editorText: "" });
    expect(asked(t).at(-1)?.done[0]).toMatchObject({ do: "start", done: false });
    expect(asked(t).at(-1)?.done[0]?.result).toMatch(/سالم.*reply.*`create`/s);
    // Nor of one hidden administrator to another's.
    await t.tg.photo(t.admin, { chat: t.group, file: photo, anonymous: true });
    t.claude.reply("chat", say("", { do: "start" }), say("ردّ على الصورة"));
    await t.tg.text(salem, "يا بوت خبر مشرف آخر", { chat: t.group, anonymous: true });
    await t.app.settled();
    expect(t.store.getJob(2)).toMatchObject({ state: "collecting", editorText: "" });
  });

  it("asks the one who spoke for what is missing, and takes a wait back for them alone", async () => {
    const t = await withPreview();
    await t.tg.press(salem, t.preview, B.edit);
    t.claude.reply("chat", say("", { do: "style", jobId: 1 }));
    await t.tg.text(huda, "بدي نمط جديد", { chat: t.group, replyTo: t.preview.id });
    await t.app.settled();
    expect(lastIn(t, t.group).text).toBe(M.toPerson("هدى", M.typeStyle(1)));
    t.claude.reply("chat", say("خلص", { do: "withdraw", jobId: 1 }));
    await t.tg.text(huda, "خلص بلاه", { chat: t.group });
    await t.app.settled();
    const seat = (userId: number) => ({ chatId: t.group.id, threadId: 0, userId });
    expect(t.store.awaiting(seat(huda.id))).toBeUndefined();
    expect(t.store.awaiting(seat(salem.id))).toMatchObject({ kind: "edit", jobId: 1 });
  });

  it("shows the templates in the topic, and deletes none of them there", async () => {
    const t = await talking({ threadId: 7 });
    t.claude.reply("chat", say("تفضل", { do: "templates" }));
    const words = await t.tg.text(salem, "يا بوت ورجيني القوالب", { chat: t.group, threadId: 7 });
    await t.app.settled();
    const shown = inGroup(t, t.group);
    expect(shown.length).toBeGreaterThan(1);
    expect(new Set(shown.map((message) => message.threadId))).toEqual(new Set([7]));
    expect(shown[0]?.replyTo).toBe(words);
    t.claude.reply("chat", say("", { do: "delete_template", templateId: "news" }), say("في الخاص"));
    await t.tg.text(t.admin, "يا بوت احذف قالب", { chat: t.group, threadId: 7 });
    await t.app.settled();
    expect(asked(t).at(-1)?.done[0]).toMatchObject({ done: false });
    expect(asked(t).at(-1)?.done[0]?.result).toMatch(/private chat/);
  });
});

describe("when the model cannot be asked", () => {
  const down = () => new ClaudeError("unavailable", "down", []);

  it("a reply to a request changes it, and who called the bot is told", async () => {
    const t = await withPreview();
    t.claude.reply("chat", down());
    t.claude.reply("edit", withHeadline("عنوان أكبر"));
    await t.tg.text(huda, "كبّر العنوان", { chat: t.group, replyTo: t.preview.id });
    await t.app.settled();
    expect(t.claude.inputs("edit")).toMatchObject([{ instruction: "كبّر العنوان" }]);
    t.claude.reply("chat", down());
    const words = await t.tg.text(huda, "يا بوت مرحبا", { chat: t.group });
    await t.app.settled();
    expect(lastIn(t, t.group)).toMatchObject({ text: M.chatDown, replyTo: words });
  });

  it("a remark of someone the bot waits for is no change, and is met with silence", async () => {
    const t = await withPreview();
    await t.tg.press(huda, t.preview, B.edit);
    const question = lastIn(t, t.group);
    const before = inGroup(t, t.group).length;
    t.claude.reply("chat", down());
    await t.tg.text(huda, "سالم، وين صرت؟", { chat: t.group });
    await t.app.settled();
    expect(t.claude.inputs("edit")).toEqual([]);
    expect(inGroup(t, t.group)).toHaveLength(before);
    // A reply to the question is an answer to it, with or without the model.
    t.claude.reply("chat", down());
    t.claude.reply("edit", withHeadline("عنوان أكبر"));
    await t.tg.text(huda, "كبّر العنوان", { chat: t.group, replyTo: question.id });
    await t.app.settled();
    expect(t.claude.inputs("edit")).toMatchObject([{ instruction: "كبّر العنوان" }]);
  });

  it("the next words of who sent a picture are still its text", async () => {
    const t = await talking();
    await t.tg.photo(salem, { chat: t.group, file: photo });
    t.claude.reply("chat", down());
    await t.tg.text(salem, "نص الخبر", { chat: t.group });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ editorText: "نص الخبر", state: "preview_ready" });
  });

  it("a colleague's reply still gives a request its text", async () => {
    const t = await talking();
    await t.tg.photo(salem, { chat: t.group, file: photo });
    t.claude.reply("chat", down());
    await t.tg.text(huda, "نص الخبر", { chat: t.group, replyTo: lastIn(t, t.group).id });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ editorText: "نص الخبر", state: "preview_ready" });
  });
});

describe("a voice message in a group", () => {
  const SOUND = Buffer.from("OggS-what-a-member-recorded");

  async function listening() {
    const server = await voiceServer();
    const note = path.join(await tempDir(), "note.oga");
    writeFileSync(note, SOUND);
    const t = await withPreview({
      env: { RELSPOT_ELEVENLABS_BASE_URL: server.url },
      voiceKey: "sk_TEST-key-of-a-group",
    });
    return { ...t, server, note };
  }

  it("is taken when it answers the bot, and shown as it was heard", async () => {
    const t = await listening();
    t.server.hears("اعتمد");
    t.claude.reply("chat", say("تم", { do: "approve", jobId: 1 }));
    const spoken = await t.tg.voice(huda, { file: t.note, seconds: 2, chat: t.group, replyTo: t.preview.id });
    await t.app.settled();
    expect(inGroup(t, t.group).find((message) => message.text === M.heard("اعتمد"))?.replyTo).toBe(spoken);
    expect(asked(t)[0]).toMatchObject({ said: "اعتمد", heard: "voice", called: true });
    expect(t.store.getJob(1)?.state).toBe("delivered");
  });

  it("is not written out before everyone when it was for a colleague", async () => {
    const t = await listening();
    await t.tg.press(huda, t.preview, B.edit);
    const before = inGroup(t, t.group).length;
    t.server.hears("سالم اتصل بي");
    t.claude.reply("chat", say(""));
    await t.tg.voice(huda, { file: t.note, seconds: 2, chat: t.group });
    await t.app.settled();
    expect(inGroup(t, t.group)).toHaveLength(before);

    t.server.hears("كبر العنوان");
    t.claude.reply("chat", say("حاضر", { do: "edit", jobId: 1, text: "كبر العنوان" }));
    t.claude.reply("edit", withHeadline("عنوان أكبر"));
    await t.tg.voice(huda, { file: t.note, seconds: 2, chat: t.group });
    await t.app.settled();
    expect(said(t, t.group)).toContain(M.heard("كبر العنوان"));
    expect(t.store.getJob(1)?.specRev).toBe(2);
  });

  it("is not written out when no model could tell whom it was for", async () => {
    const t = await listening();
    await t.tg.press(huda, t.preview, B.edit);
    const before = inGroup(t, t.group).length;
    t.server.hears("سالم اتصل بي");
    t.claude.reply("chat", new ClaudeError("unavailable", "down", []));
    await t.tg.voice(huda, { file: t.note, seconds: 2, chat: t.group });
    await t.app.settled();
    expect(inGroup(t, t.group)).toHaveLength(before);
    expect(t.store.getJob(1)?.specRev).toBe(1);
  });

  it("is nothing to the bot when nobody meant it", async () => {
    const t = await listening();
    const before = inGroup(t, t.group).length;
    await t.tg.voice(salem, { file: t.note, seconds: 2, chat: t.group });
    await t.app.settled();
    expect(t.server.calls).toEqual([]);
    expect(inGroup(t, t.group)).toHaveLength(before);
  });
});

it("a bot that stops tells whoever called it that their message was not read, in its place", async () => {
  const t = await talking();
  const first = t.claude.holdSaid("الأولى");
  await t.tg.text(salem, "يا بوت الأولى", { chat: t.group });
  await first.reached;
  const second = await t.tg.text(salem, "يا بوت الثانية", { chat: t.group });
  const stopping = t.app.stop();
  first.release();
  await stopping;
  expect(inGroup(t, t.group).find((message) => message.text === M.chatDown)).toMatchObject({
    replyTo: second,
    chatId: GROUP_ID,
  });
});
