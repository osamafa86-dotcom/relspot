import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { ChatState } from "../src/chat/state.ts";
import { ClaudeError } from "../src/claude/client.ts";
import type { ChatInput } from "../src/claude/prompts.ts";
import type { ChatAction, ChatAnswer, ChatDo } from "../src/claude/schemas.ts";
import { M } from "../src/messages.ts";
import { Store } from "../src/store/store.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import type { FakeUser } from "./helpers/fake-telegram.ts";
import { last, ONE_SIZE, previewed, requested, restarted, withHeadline } from "./helpers/flow.ts";
import { photo } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

/** The bot with its conversation on, as it is on a server. */
const CHAT = { ...ONE_SIZE, RELSPOT_CHAT: "on" };

/** What the model answers: a reply, and the actions it asks for. */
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
/** An answer for each message, whatever the order the model is asked in. */
const byWords =
  (answers: Record<string, ChatAnswer>) =>
  (input: ChatInput): ChatAnswer =>
    answers[input.said] ?? say("؟");

const texts = (t: TestApp, user: FakeUser = t.editor): (string | undefined)[] =>
  t.tg.to(user.id).map((message) => message.text);
const stateOf = (t: TestApp, id = 1): string | undefined => t.store.getJob(id)?.state;
const asked = (t: TestApp): ChatInput[] => t.claude.inputs("chat");
/** The state the model was given with a message. */
const stateGiven = (input: ChatInput | undefined): ChatState => {
  if (input === undefined) throw new Error("the model was not asked");
  return input.state as ChatState;
};

/** Waits, in real time, for something the bot does on its own. */
async function until(check: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 300; tries++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`it never happened: ${what}`);
}

describe("a message written to the bot", () => {
  it("gets the model's reply, after the bot showed that it is writing", async () => {
    const t = await makeApp({ env: CHAT });
    t.claude.reply("chat", say("أهلاً! أرسل صورة ونصاً وأجهّز لك التصميم."));
    await t.tg.text(t.editor, "مرحبا، كيف أستخدمك؟");
    await t.app.settled();

    expect(texts(t)).toEqual(["أهلاً! أرسل صورة ونصاً وأجهّز لك التصميم."]);
    expect(t.tg.calls("sendChatAction")[0]).toMatchObject({ chat_id: t.editor.id, action: "typing" });
    const [input] = asked(t);
    expect(input).toMatchObject({
      said: "مرحبا، كيف أستخدمك؟",
      heard: "text",
      history: [],
      done: [],
      last: false,
      timeZone: "UTC",
    });
    expect(stateGiven(input).editor).toEqual({ name: "سلمى", admin: false });
    expect(stateGiven(input).voice).toBe(false);
  });

  it("is kept with the reply and what the request cost", async () => {
    const t = await makeApp({ env: CHAT });
    t.claude.reply("chat", say("أهلاً"));
    await t.tg.text(t.editor, "مرحبا");
    await t.app.settled();
    const [turn] = t.store.turns(t.editor.id, 10);
    expect(turn).toMatchObject({
      chatId: t.editor.id,
      userId: t.editor.id,
      at: t.clock.now(),
      heard: "text",
      said: "مرحبا",
      reply: "أهلاً",
      acts: [],
    });
    expect(turn?.usage).toEqual([expect.objectContaining({ step: "chat", inputTokens: 100 })]);
  });

  it("names the request whose message it replies to", async () => {
    const t = await previewed({ env: CHAT });
    await t.tg.text(t.editor, "ما هذا؟", { replyTo: t.preview.id });
    await t.app.settled();
    expect(stateGiven(asked(t)[0]).repliesTo).toEqual({
      jobId: 1,
      message: "preview",
      newestPreview: true,
    });
  });

  it("is invited by the help, which says nothing of it while the conversation is off", async () => {
    const t = await makeApp({ env: CHAT });
    await t.tg.text(t.editor, "/help");
    expect(last(t).text).toBe(`${M.helpTalk}\n\n${M.help}`);
    expect(asked(t)).toHaveLength(0);

    const off = await makeApp({ env: ONE_SIZE });
    await off.tg.text(off.editor, "/help");
    expect(last(off).text).toBe(M.help);
  });

  it("is not asked about while the conversation is off", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    await t.tg.text(t.editor, "مرحبا");
    await t.app.settled();
    expect(asked(t)).toHaveLength(0);
    expect(texts(t)).toEqual([M.sendMedia]);
    expect(t.tg.calls("sendChatAction")).toHaveLength(0);
  });

  it("leaves no word of itself in the log, and a long reply arrives in pieces", async () => {
    const t = await makeApp({ env: CHAT });
    t.claude.reply("chat", say("ك".repeat(9000)), new ClaudeError("unavailable", "down", []));
    await t.tg.text(t.editor, "كلمة لا تُسجَّل أبداً");
    await t.app.settled();
    await t.tg.text(t.editor, "وكلمة ثانية لا تُسجَّل");
    await t.app.settled();

    const pieces = texts(t).filter((text) => text?.startsWith("ك"));
    expect(pieces).toHaveLength(3);
    expect(pieces.join("")).toBe("ك".repeat(9000));
    expect(texts(t).at(-1)).toBe(M.chatDown);
    const log = t.logs.join("\n");
    expect(log).not.toContain("لا تُسجَّل");
    expect(log).not.toContain("ككك");
  });
});

describe("what the model asks the bot to do", () => {
  it("is done first, and the reply follows", async () => {
    const t = await previewed({ env: CHAT });
    const before = t.tg.to(t.editor.id).length;
    t.claude.reply("chat", say("تم الاعتماد، الملفات في الطريق.", { do: "approve", jobId: 1 }));
    await t.tg.text(t.editor, "اعتمد");
    await t.app.settled();

    expect(stateOf(t)).toBe("delivered");
    const after = t.tg
      .to(t.editor.id)
      .slice(before)
      .map((message) => message.text);
    expect(after).toContain("تم الاعتماد، الملفات في الطريق.");
    // The bot's own word that the files are being made came before the reply.
    expect(after[0]).not.toBe("تم الاعتماد، الملفات في الطريق.");
    expect(t.store.turns(t.editor.id, 10)[0]?.acts).toEqual([
      { do: "approve", jobId: 1, done: true, result: expect.any(String) },
    ]);
  });

  it("needs no reply when the bot's own message says it all", async () => {
    const t = await requested({ env: CHAT });
    t.claude.reply("chat", say("", { do: "go", jobId: 1 }));
    await t.tg.text(t.editor, "نفّذ");
    await t.app.settled();
    expect(stateOf(t)).toBe("preview_ready");
    expect(texts(t)).not.toContain("");
    expect(texts(t)).not.toContain(M.chatCut);
    expect(t.store.turns(t.editor.id, 10)[0]).toMatchObject({ reply: "", acts: [{ do: "go", done: true }] });
  });

  it("is not claimed when it was turned away: the model is asked again and answers anew", async () => {
    const t = await requested({ env: CHAT });
    t.claude.reply(
      "chat",
      say("تم الاعتماد ✅", { do: "approve", jobId: 1 }),
      say("لا توجد معاينة بعد. أنفّذ التصميم أولاً؟"),
    );
    await t.tg.text(t.editor, "اعتمد");
    await t.app.settled();

    expect(texts(t)).not.toContain("تم الاعتماد ✅");
    expect(last(t).text).toBe("لا توجد معاينة بعد. أنفّذ التصميم أولاً؟");
    expect(stateOf(t)).toBe("proposed");
    expect(asked(t)).toHaveLength(2);
    expect(asked(t)[1]?.done).toEqual([
      { do: "approve", jobId: 1, done: false, result: expect.stringMatching(/no preview/) },
    ]);
    const [turn] = t.store.turns(t.editor.id, 10);
    expect(turn).toMatchObject({ reply: "لا توجد معاينة بعد. أنفّذ التصميم أولاً؟", acts: [{ done: false }] });
    expect(turn?.usage).toHaveLength(2);
  });

  it("is not approved on a reply to a preview that a newer one replaced", async () => {
    const t = await previewed({ env: CHAT });
    t.claude.reply("edit", withHeadline("عنوان آخر"));
    await t.app.engine.requestEdit(1, "غيّر العنوان", t.editor.id);
    await t.app.settled();
    expect(stateOf(t)).toBe("preview_ready");

    t.claude.reply(
      "chat",
      say("تم الاعتماد ✅", { do: "approve", jobId: 1 }),
      say("هذه معاينة قديمة وحلّت محلها معاينة أحدث. أيهما تقصد؟"),
    );
    await t.tg.text(t.editor, "اعتمد هذه", { replyTo: t.preview.id });
    await t.app.settled();

    expect(stateOf(t)).toBe("preview_ready");
    expect(texts(t)).not.toContain("تم الاعتماد ✅");
    expect(last(t).text).toBe("هذه معاينة قديمة وحلّت محلها معاينة أحدث. أيهما تقصد؟");
    expect(stateGiven(asked(t)[0]).repliesTo).toEqual({ jobId: 1, message: "preview", newestPreview: false });
    expect(asked(t)[1]?.done).toEqual([
      { do: "approve", jobId: 1, done: false, result: expect.stringMatching(/replied to an older preview/) },
    ]);
  });

  it("stops at the first action that was turned away, and says which were not tried", async () => {
    const t = await requested({ env: CHAT });
    t.claude.reply(
      "chat",
      say("تم", { do: "approve", jobId: 1 }, { do: "cancel", jobId: 1 }),
      say("لم أعتمد شيئاً ولم ألغِ شيئاً."),
    );
    await t.tg.text(t.editor, "اعتمد ثم ألغِ");
    await t.app.settled();
    expect(stateOf(t)).toBe("proposed");
    expect(asked(t)[1]?.done).toEqual([
      { do: "approve", jobId: 1, done: false, result: expect.stringMatching(/no preview/) },
      { do: "cancel", jobId: 1, done: false, result: expect.stringMatching(/Not tried/) },
    ]);
  });

  it("is not done in the last round, which only tells where things stand", async () => {
    const t = await requested({ env: { ...CHAT, RELSPOT_CHAT_ROUNDS: "2" } });
    t.claude.reply(
      "chat",
      say("تم الاعتماد", { do: "approve", jobId: 1 }),
      say("لم أستطع اعتماده.", { do: "cancel", jobId: 1 }),
    );
    await t.tg.text(t.editor, "اعتمد");
    await t.app.settled();
    expect(asked(t).map((input) => input.last)).toEqual([false, true]);
    expect(stateOf(t)).toBe("proposed");
    expect(last(t).text).toBe("لم أستطع اعتماده.");
  });

  it("is carried out at most eight at a time", async () => {
    const t = await makeApp({ env: CHAT });
    const many = Array.from({ length: 9 }, () => ({ do: "templates" as const }));
    t.claude.reply("chat", say("هذه القوالب", ...many), say("أرسلتها أكثر من مرة."));
    await t.tg.text(t.editor, "أرني القوالب");
    await t.app.settled();
    expect(asked(t)[1]?.done.filter((act) => act.done)).toHaveLength(8);
    expect(asked(t)[1]?.done[8]).toMatchObject({ done: false, result: expect.stringMatching(/Not tried/) });
    expect(last(t).text).toBe("أرسلتها أكثر من مرة.");
  });

  it("makes a request and draws it in one go", async () => {
    const t = await makeApp({ env: CHAT });
    t.claude.reply(
      "chat",
      say(
        "حاضر",
        { do: "create", text: "«المدينة تستحق أفضل» — رئيس البلدية", templateId: "quote" },
        { do: "go" },
      ),
    );
    await t.tg.text(t.editor, "اعمل اقتباساً من هذا ونفّذه: «المدينة تستحق أفضل» — رئيس البلدية");
    await t.app.settled();
    expect(stateOf(t)).toBe("preview_ready");
    expect(asked(t)).toHaveLength(1);
    expect(texts(t)).toContain("حاضر");
    expect(t.store.turns(t.editor.id, 10)[0]?.acts).toEqual([
      { do: "create", jobId: 1, done: true, result: expect.any(String) },
      { do: "go", jobId: 1, done: true, result: expect.any(String) },
    ]);
  });

  it("draws a proposal but does not approve what the person has not seen", async () => {
    const t = await requested({ env: CHAT });
    t.claude.reply(
      "chat",
      say("تم الاعتماد", { do: "go", jobId: 1 }, { do: "approve", jobId: 1 }),
      say("أنفّذ المعاينة الآن، واعتمدها بعد أن تراها."),
    );
    await t.tg.text(t.editor, "نفّذ واعتمد");
    await t.app.settled();
    expect(stateOf(t)).toBe("preview_ready");
    expect(texts(t)).not.toContain("تم الاعتماد");
    expect(texts(t)).toContain("أنفّذ المعاينة الآن، واعتمدها بعد أن تراها.");
    expect(asked(t)[1]?.done).toMatchObject([
      { do: "go", done: true },
      { do: "approve", done: false },
    ]);
  });

  it("takes a first part of a long text, and begins the request only with the rest", async () => {
    const t = await makeApp({ env: CHAT });
    await t.tg.photo(t.editor, { file: photo });
    t.claude.reply("chat", say("", { do: "start", jobId: 1 }));
    const first = "ن".repeat(2000);
    await t.tg.text(t.editor, first);
    await t.app.settled();
    expect(stateOf(t)).toBe("collecting");
    expect(t.claude.inputs("understand")).toHaveLength(0);

    await t.tg.text(t.editor, "تتمة النص");
    await t.app.settled();
    // The rest belongs to the request: the model is not asked about it.
    expect(asked(t)).toHaveLength(1);
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", editorText: `${first}\nتتمة النص` });
  });

  it("gives the rest of a long text to its request even when it arrived before the first part was read", async () => {
    const t = await makeApp({ env: CHAT });
    await t.tg.photo(t.editor, { file: photo });
    const first = "ن".repeat(2000);
    const gate = t.claude.holdSaid(first);
    t.claude.reply("chat", say("", { do: "start", jobId: 1 }));
    await t.tg.text(t.editor, first);
    await gate.reached;
    await t.tg.text(t.editor, "تتمة النص");
    gate.release();
    await t.app.settled();
    expect(asked(t)).toHaveLength(1);
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", editorText: `${first}\nتتمة النص` });
  });
});

describe("what the bot remembers of a conversation", () => {
  it("is given with the next message, and survives a restart", async () => {
    const t = await makeApp({ env: CHAT });
    t.claude.reply("chat", say("أهلاً"), say("بخير"));
    await t.tg.text(t.editor, "مرحبا");
    await t.app.settled();
    t.clock.advance(60_000);
    await t.tg.text(t.editor, "كيف الحال؟");
    await t.app.settled();
    expect(asked(t)[1]?.history).toEqual([
      { at: t.clock.now() - 60_000, said: "مرحبا", heard: "text", reply: "أهلاً", acts: [] },
    ]);

    const next = await restarted(t);
    await next.tg.text(next.editor, "أتذكرني؟");
    await next.app.settled();
    expect(asked(next)[0]?.history.map((turn) => [turn.said, turn.reply])).toEqual([
      ["مرحبا", "أهلاً"],
      ["كيف الحال؟", "بخير"],
    ]);
  });

  it("is as long as the setting says, and is one chat's alone", async () => {
    const t = await makeApp({ env: { ...CHAT, RELSPOT_CHAT_MEMORY: "1" } });
    for (const said of ["أولى", "ثانية"]) {
      await t.tg.text(t.editor, said);
      await t.app.settled();
    }
    await t.tg.text(t.admin, "مرحبا");
    await t.app.settled();
    await t.tg.text(t.editor, "ثالثة");
    await t.app.settled();
    expect(asked(t).map((input) => input.history.map((turn) => turn.said))).toEqual([
      [],
      ["أولى"],
      [],
      ["ثانية"],
    ]);
  });

  it("goes with the retention, at the hourly round", async () => {
    const t = await makeApp({ env: CHAT });
    const day = 86_400_000;
    const turn = {
      chatId: t.editor.id,
      userId: t.editor.id,
      heard: "text" as const,
      reply: "",
      acts: [],
      usage: [],
    };
    t.store.addTurn({ ...turn, at: t.clock.now() - 31 * day, said: "قديمة" });
    t.store.addTurn({ ...turn, at: t.clock.now() - 29 * day, said: "حديثة" });
    await t.app.start();
    onTestFinished(() => t.app.stop());
    await t.app.settled();
    expect(t.store.turns(t.editor.id, 10).map((kept) => kept.said)).toEqual(["حديثة"]);
  });
});

describe("messages that come close together", () => {
  it("are answered one after the other in a chat, and no chat waits for another", async () => {
    const t = await requested({ env: CHAT });
    const gate = t.claude.holdSaid("نفّذ");
    const answer = byWords({
      نفّذ: say("أنفّذه الآن", { do: "go", jobId: 1 }),
      "وأين وصل؟": say("المعاينة في الطريق"),
      مرحبا: say("أهلاً ريم"),
    });
    t.claude.reply("chat", answer, answer, answer);

    await t.tg.text(t.editor, "نفّذ");
    await gate.reached;
    await t.tg.text(t.editor, "وأين وصل؟");
    await t.tg.text(t.admin, "مرحبا");
    await until(() => texts(t, t.admin).includes("أهلاً ريم"), "the other chat is answered");
    // The editor's second message waits for the first: the model has not been asked about it.
    expect(asked(t).map((input) => input.said)).toEqual(["نفّذ", "مرحبا"]);
    expect(stateOf(t)).toBe("proposed");

    gate.release();
    await t.app.settled();
    const second = asked(t).find((input) => input.said === "وأين وصل؟");
    expect(second?.history.map((turn) => turn.said)).toEqual(["نفّذ"]);
    expect(stateGiven(second).requests[0]?.state).not.toMatch(/proposal shown/);
    const said = texts(t);
    expect(said.indexOf("أنفّذه الآن")).toBeGreaterThan(-1);
    expect(said.indexOf("المعاينة في الطريق")).toBeGreaterThan(said.indexOf("أنفّذه الآن"));
  });

  it("are not kept without end: the sixth that waits is turned away", async () => {
    const t = await makeApp({ env: CHAT });
    const gate = t.claude.holdSaid("أولى");
    await t.tg.text(t.editor, "أولى");
    await gate.reached;
    for (const said of ["2", "3", "4", "5", "6"]) await t.tg.text(t.editor, said);
    expect(texts(t)).toEqual([]);
    await t.tg.text(t.editor, "7");
    await until(() => texts(t).includes(M.chatBusy), "the seventh is turned away");
    gate.release();
    await t.app.settled();
    expect(asked(t).map((input) => input.said)).toEqual(["أولى", "2", "3", "4", "5", "6"]);
    expect(texts(t).filter((text) => text === M.chatBusy)).toHaveLength(1);
  });

  it("leave what the cut turn did not do to the next one, which is told of it and can do it", async () => {
    const t = await makeApp({ env: CHAT });
    const understanding = t.claude.hold("understand");
    await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
    await t.claude.held("understand");
    const answer = byWords({
      "نفّذه فور جهوزه": say("أنفّذه الآن", { do: "go", jobId: 1 }),
      "بسرعة لو سمحت": say("حالاً، أنفّذه فور جهوزه.", { do: "go", jobId: 1 }),
    });
    t.claude.reply("chat", answer, answer);

    await t.tg.text(t.editor, "نفّذه فور جهوزه");
    await until(() => asked(t).length === 1, "the first message is asked about");
    await new Promise((resolve) => setTimeout(resolve, 30));
    // A second message that takes nothing back.
    await t.tg.text(t.editor, "بسرعة لو سمحت");
    await until(() => asked(t).length === 2, "the second message is asked about");
    expect(asked(t)[1]?.history).toEqual([
      expect.objectContaining({
        said: "نفّذه فور جهوزه",
        reply: "",
        acts: [{ do: "go", jobId: 1, done: false, result: expect.stringMatching(/wrote again/) }],
      }),
    ]);

    // Nothing else is written: the second turn waits for the request, and draws it.
    understanding.release();
    await t.app.settled();
    expect(stateOf(t)).toBe("preview_ready");
    expect(texts(t)).toContain("حالاً، أنفّذه فور جهوزه.");
    expect(texts(t)).not.toContain("أنفّذه الآن");
  });

  it("end the wait of the turn in hand, which says nothing and is remembered as it stopped", async () => {
    const t = await makeApp({ env: CHAT });
    const understanding = t.claude.hold("understand");
    await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
    await t.claude.held("understand");
    const answer = byWords({
      "نفّذه فور جهوزه": say("أنفّذه الآن", { do: "go", jobId: 1 }),
      "لا، انتظر": say("تمام، لن أنفّذه."),
    });
    t.claude.reply("chat", answer, answer);

    await t.tg.text(t.editor, "نفّذه فور جهوزه");
    await until(() => asked(t).length === 1, "the first message is asked about");
    // The turn now waits for the request to be understood.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(texts(t)).not.toContain("أنفّذه الآن");

    await t.tg.text(t.editor, "لا، انتظر");
    await until(() => texts(t).includes("تمام، لن أنفّذه."), "the second message is answered");
    expect(texts(t)).not.toContain("أنفّذه الآن");
    expect(stateOf(t)).toBe("understanding");
    const stopped = {
      said: "نفّذه فور جهوزه",
      reply: "",
      acts: [{ do: "go", jobId: 1, done: false, result: expect.stringMatching(/wrote again/) }],
    };
    expect(t.store.turns(t.editor.id, 10)[0]).toMatchObject(stopped);
    expect(asked(t)[1]?.history).toEqual([expect.objectContaining(stopped)]);

    understanding.release();
    await t.app.settled();
    expect(stateOf(t)).toBe("proposed");
  });
});

describe("when the model cannot be asked", () => {
  it("a text after a picture still begins its request", async () => {
    const t = await makeApp({ env: CHAT });
    await t.tg.photo(t.editor, { file: photo });
    t.claude.fail("chat", "unavailable");
    await t.tg.text(t.editor, "نص الخبر");
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", editorText: "نص الخبر" });
    expect(texts(t)).not.toContain(M.chatDown);
    expect(t.store.turns(t.editor.id, 10)).toHaveLength(0);
  });

  it("a reply to a preview is still a change to make", async () => {
    const t = await previewed({ env: CHAT });
    t.claude.reply("chat", new ClaudeError("bad_output", "not the shape", []));
    t.claude.reply("edit", withHeadline("عنوان آخر"));
    await t.tg.text(t.editor, "غيّر العنوان", { replyTo: t.preview.id });
    await t.app.settled();
    expect(t.claude.inputs("edit")[0]).toMatchObject({ instruction: "غيّر العنوان" });
    expect(stateOf(t)).toBe("preview_ready");
    expect(texts(t)).not.toContain(M.chatDown);
  });

  it("a plain question is told that the bot cannot read it now", async () => {
    const t = await makeApp({ env: CHAT });
    t.claude.fail("chat", "unavailable");
    await t.tg.text(t.editor, "كيف الحال؟");
    await t.app.settled();
    expect(texts(t)).toEqual([M.chatDown]);
    expect(t.store.listJobs({})).toHaveLength(0);
  });

  it("a refused key is told to the admins, once", async () => {
    const t = await makeApp({ env: CHAT });
    t.claude.fail("chat", "auth");
    t.claude.fail("chat", "auth");
    await t.tg.text(t.editor, "مرحبا");
    await t.app.settled();
    await t.tg.text(t.editor, "مرحبا؟");
    await t.app.settled();
    const notice = M.adminProvider("auth", t.config.aiName);
    expect(texts(t, t.admin).filter((text) => text === notice)).toHaveLength(1);
    expect(texts(t, t.admin2).filter((text) => text === notice)).toHaveLength(1);
    expect(texts(t)).toEqual([M.chatDown, M.chatDown]);
  });

  it("a turn that had already done something says that it was cut, and is not handled again", async () => {
    const t = await requested({ env: CHAT });
    const before = t.tg.to(t.editor.id).length;
    t.claude.reply("chat", say("تم الاعتماد", { do: "go", jobId: 1 }, { do: "approve", jobId: 1 }));
    t.claude.fail("chat", "unavailable");
    await t.tg.text(t.editor, "نفّذ واعتمد");
    await t.app.settled();

    const after = t.tg
      .to(t.editor.id)
      .slice(before)
      .map((message) => message.text);
    expect(after).toContain(M.chatCut);
    expect(after).not.toContain(M.chatDown);
    expect(after).not.toContain(M.sendMedia);
    expect(stateOf(t)).toBe("preview_ready");
    expect(t.claude.inputs("edit")).toHaveLength(0);
    expect(t.store.listJobs({})).toHaveLength(1);
    expect(t.store.turns(t.editor.id, 10)[0]).toMatchObject({
      reply: M.chatCut,
      acts: [
        { do: "go", done: true },
        { do: "approve", done: false },
      ],
    });
  });
});

describe("an answer with nothing in it", () => {
  it("does not leave the person without a word: the message is handled as before", async () => {
    const t = await makeApp({ env: CHAT });
    t.claude.reply("chat", say(""), say("   "));
    await t.tg.text(t.editor, "مرحبا");
    await t.app.settled();
    expect(texts(t)).toEqual([M.chatDown]);
    expect(t.store.turns(t.editor.id, 10)).toEqual([]);

    // A text that the bot was waiting for is taken, as it was before the bot could talk.
    await t.tg.photo(t.editor, { file: photo });
    await t.app.settled();
    await t.tg.text(t.editor, "نص الخبر العاجل");
    await t.app.settled();
    expect(stateOf(t)).toBe("proposed");
  });
});

describe("a turn that waits for a request", () => {
  it("shows that the bot is writing for as long as it waits, and no longer", async () => {
    const t = await makeApp({ env: CHAT });
    const understanding = t.claude.hold("understand");
    await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
    await t.claude.held("understand");
    t.claude.reply("chat", say("أنفّذه الآن", { do: "go", jobId: 1 }));
    await t.tg.text(t.editor, "نفّذه فور جهوزه");
    await until(() => asked(t).length === 1, "the message is asked about");
    await new Promise((resolve) => setTimeout(resolve, 30));

    // The model has answered and the turn waits for the request: the person still sees it.
    const typing = (): number => t.tg.calls("sendChatAction").length;
    const before = typing();
    t.clock.advance(4000);
    await until(() => typing() > before, "the bot still shows that it is writing");

    understanding.release();
    await t.app.settled();
    expect(texts(t)).toContain("أنفّذه الآن");
    const after = typing();
    t.clock.advance(60_000);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(typing()).toBe(after);
  });
});

/** The log's lines about turns, as the objects they are. */
const turnLines = (t: TestApp): Record<string, unknown>[] =>
  t.logs
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.msg === "a turn of a conversation");

describe("the log of a conversation", () => {
  it("has one line for each turn: its rounds, its actions and what it cost, and none of its words", async () => {
    const t = await requested({ env: CHAT });
    t.claude.reply(
      "chat",
      say("تم الاعتماد ✅", { do: "approve", jobId: 1 }),
      say("لا توجد معاينة بعد. أنفّذ التصميم أولاً؟"),
    );
    await t.tg.text(t.editor, "اعتمد الطلب لو سمحت");
    await t.app.settled();

    expect(turnLines(t)).toEqual([
      expect.objectContaining({
        level: "info",
        chatId: t.editor.id,
        userId: t.editor.id,
        heard: "text",
        rounds: 2,
        ended: "answered",
        actions: [{ do: "approve", jobId: 1, done: false }],
        inputTokens: 200,
        outputTokens: 40,
      }),
    ]);
    const log = t.logs.join("\n");
    for (const said of ["اعتمد الطلب", "تم الاعتماد", "لا توجد معاينة", "no preview"]) {
      expect(log).not.toContain(said);
    }
  });

  it("has a line also for a turn the model never answered, with what asking cost", async () => {
    const t = await makeApp({ env: CHAT });
    t.claude.fail("chat", "unavailable");
    await t.tg.text(t.editor, "مرحبا");
    await t.app.settled();
    expect(texts(t)).toEqual([M.chatDown]);
    expect(turnLines(t)).toEqual([
      expect.objectContaining({
        rounds: 1,
        ended: "as before",
        actions: [],
        inputTokens: 100,
        outputTokens: 20,
      }),
    ]);
  });

  it("says how a turn ended that the person cut short, and one that did what it was asked", async () => {
    const t = await makeApp({ env: CHAT });
    const understanding = t.claude.hold("understand");
    await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
    await t.claude.held("understand");
    const answer = byWords({
      "نفّذه فور جهوزه": say("أنفّذه الآن", { do: "go", jobId: 1 }),
      "بسرعة لو سمحت": say("حالاً.", { do: "go", jobId: 1 }),
    });
    t.claude.reply("chat", answer, answer);
    await t.tg.text(t.editor, "نفّذه فور جهوزه");
    await until(() => asked(t).length === 1, "the first message is asked about");
    await new Promise((resolve) => setTimeout(resolve, 30));
    await t.tg.text(t.editor, "بسرعة لو سمحت");
    await until(() => asked(t).length === 2, "the second message is asked about");
    understanding.release();
    await t.app.settled();

    expect(turnLines(t).map((line) => [line.ended, line.actions])).toEqual([
      ["the person wrote again", [{ do: "go", jobId: 1, done: false }]],
      ["answered", [{ do: "go", jobId: 1, done: true }]],
    ]);
  });

  it("holds no word of it when Telegram refuses the reply", async () => {
    const t = await makeApp({ env: CHAT });
    t.claude.reply("chat", say("ردّ خاصّ لا يُكتب في السجل"));
    t.tg.failNext("sendMessage", { code: 400, description: "Bad Request: message is too long" });
    await t.tg.text(t.editor, "رسالة خاصّة من المحرّر");
    await t.app.settled();

    expect(last(t).text).toBe(M.unexpected);
    const log = t.logs.join("\n");
    expect(log).toContain("a turn of a conversation failed");
    expect(log).toContain("Bad Request: message is too long");
    expect(log).not.toContain("ردّ خاصّ");
    expect(log).not.toContain("رسالة خاصّة");
  });
});

describe("a bot that stops", () => {
  it("lets go of what waits in a chat, and tells it that it was not read", async () => {
    const t = await makeApp({ env: CHAT });
    const gate = t.claude.holdSaid("أولى");
    t.claude.reply("chat", say("جواب الأولى"));
    await t.tg.text(t.editor, "أولى");
    await gate.reached;
    await t.tg.text(t.editor, "ثانية");
    const stopping = t.app.stop();
    gate.release();
    await stopping;
    expect(asked(t).map((input) => input.said)).toEqual(["أولى"]);
    // The message in hand is answered, and the one that waited is not left without a word.
    expect(texts(t)).toEqual(expect.arrayContaining(["جواب الأولى", M.chatDown]));
    expect(texts(t).filter((text) => text === M.chatDown)).toHaveLength(1);
  });

  it("tells a turn that was waiting for a request that it did not finish, and remembers why", async () => {
    const dataDir = await tempDir();
    const file = path.join(dataDir, "relspot.db");
    const t = await makeApp({ env: CHAT, dataDir, store: new Store(file) });
    const understanding = t.claude.hold("understand");
    await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
    await t.claude.held("understand");
    t.claude.reply("chat", say("أنفّذه الآن", { do: "go", jobId: 1 }));
    await t.tg.text(t.editor, "نفّذه فور جهوزه");
    await until(() => asked(t).length === 1, "the message is asked about");
    // The turn now waits for the request to be understood.
    await new Promise((resolve) => setTimeout(resolve, 30));

    const stopping = t.app.stop();
    understanding.release();
    await stopping;

    expect(texts(t)).not.toContain("أنفّذه الآن");
    expect(texts(t)).toContain(M.chatCut);
    // The bot closed its database: what it remembered is read from the file.
    const after = new Store(file);
    onTestFinished(() => after.close());
    const [kept] = after.turns(t.editor.id, 10);
    expect(kept).toMatchObject({
      said: "نفّذه فور جهوزه",
      reply: M.chatCut,
      acts: [{ do: "go", jobId: 1, done: false, result: expect.stringMatching(/The bot was stopped/) }],
    });
    // Nobody wrote again: the memory does not say so.
    expect(kept?.acts[0]?.result).not.toMatch(/wrote again/);
  });
});
