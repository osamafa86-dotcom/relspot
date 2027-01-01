import { existsSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ChatState } from "../src/chat/state.ts";
import type { ChatInput } from "../src/claude/prompts.ts";
import type { ChatAction, ChatAnswer, ChatDo } from "../src/claude/schemas.ts";
import { B, M } from "../src/messages.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import type { FakeUser } from "./helpers/fake-telegram.ts";
import { ONE_SIZE, previewed, requested } from "./helpers/flow.ts";
import { photo } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";
import { voiceServer } from "./helpers/voice-server.ts";

const KEY = "sk_TEST-key-of-the-voice-messages";
const SOUND = Buffer.from("OggS-what-an-editor-recorded");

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
const texts = (t: TestApp, user: FakeUser = t.editor): (string | undefined)[] =>
  t.tg.to(user.id).map((message) => message.text);
const asked = (t: TestApp): ChatInput[] => t.claude.inputs("chat");
/** What is left of the voice messages the bot fetched. */
const kept = (t: TestApp): string[] => {
  const dir = path.join(t.dataDir, "voice");
  return existsSync(dir) ? readdirSync(dir) : [];
};

/** The speech service, a recorded note, and the settings of a bot that talks and listens. */
async function listening(over: Record<string, string> = {}) {
  const server = await voiceServer();
  const note = path.join(await tempDir(), "note.oga");
  writeFileSync(note, SOUND);
  const env = { ...ONE_SIZE, RELSPOT_CHAT: "on", RELSPOT_ELEVENLABS_BASE_URL: server.url, ...over };
  return { server, note, env };
}

describe("a voice message", () => {
  it("is written out for the editor and then handled as if it had been typed", async () => {
    const { server, note, env } = await listening();
    const t = await previewed({ env, voiceKey: KEY });
    const before = t.tg.to(t.editor.id).length;
    server.hears("اعتمد المعاينة");
    t.claude.reply("chat", say("تم الاعتماد.", { do: "approve", jobId: 1 }));
    await t.tg.voice(t.editor, { file: note, seconds: 3 });
    await t.app.settled();

    const after = t.tg
      .to(t.editor.id)
      .slice(before)
      .map((message) => message.text);
    expect(after[0]).toBe(M.heard("اعتمد المعاينة"));
    expect(after).toContain("تم الاعتماد.");
    expect(t.store.getJob(1)?.state).toBe("delivered");

    expect(asked(t)).toHaveLength(1);
    expect(asked(t)[0]).toMatchObject({ said: "اعتمد المعاينة", heard: "voice" });
    expect((asked(t)[0]?.state as ChatState | undefined)?.voice).toBe(true);
    expect(t.store.turns(t.editor.id, 10)[0]).toMatchObject({ said: "اعتمد المعاينة", heard: "voice" });

    // The service was sent the very file the editor recorded, and the bot kept no copy.
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]?.file?.bytes.equals(SOUND)).toBe(true);
    expect(server.calls[0]?.headers["xi-api-key"]).toBe(KEY);
    expect(kept(t)).toEqual([]);
    expect(t.tg.calls("sendChatAction").length).toBeGreaterThan(0);
  });

  it("can be the text of a request that waits for one", async () => {
    const { server, note, env } = await listening();
    const t = await makeApp({ env, voiceKey: KEY });
    await t.tg.photo(t.editor, { file: photo });
    server.hears("افتتاح الجسر الجديد غداً");
    t.claude.reply("chat", say("", { do: "start", jobId: 1 }));
    await t.tg.voice(t.editor, { file: note });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", editorText: "افتتاح الجسر الجديد غداً" });
  });

  it("is handled by its place alone when the model cannot be asked", async () => {
    const { server, note, env } = await listening();
    const t = await makeApp({ env, voiceKey: KEY });
    await t.tg.photo(t.editor, { file: photo });
    server.hears("نص الخبر بالصوت");
    t.claude.fail("chat", "unavailable");
    await t.tg.voice(t.editor, { file: note });
    await t.app.settled();
    expect(texts(t)).toContain(M.heard("نص الخبر بالصوت"));
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", editorText: "نص الخبر بالصوت" });
  });

  it("does not approve a preview that appeared while it was being written out", async () => {
    const { server, note, env } = await listening();
    const t = await requested({ env, voiceKey: KEY });
    const rendering = t.renderer.hold();
    await t.tg.press(t.editor, t.card, B.go);
    server.hears("اعتمد");
    const hearing = server.hold();
    t.claude.reply(
      "chat",
      say("تم الاعتماد", { do: "approve", jobId: 1 }),
      say("ظهرت المعاينة للتو. انظر إليها ثم قل لي."),
    );
    await t.tg.voice(t.editor, { file: note });
    await hearing.reached;
    // The preview appears only now: the editor spoke before seeing it.
    rendering.release();
    for (let tries = 0; tries < 300 && t.store.getJob(1)?.state !== "preview_ready"; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
    hearing.release();
    await t.app.settled();

    expect(t.store.getJob(1)?.state).toBe("preview_ready");
    expect(texts(t)).not.toContain("تم الاعتماد");
    expect(texts(t)).toContain("ظهرت المعاينة للتو. انظر إليها ثم قل لي.");
  });

  it("is shown in pieces when it is a long one, and leaves no word of itself in the log", async () => {
    const { server, note, env } = await listening();
    const t = await makeApp({ env, voiceKey: KEY });
    const long = `${"كلمة مسموعة ".repeat(450)}انتهى`;
    server.hears(long);
    await t.tg.voice(t.editor, { file: note, seconds: 200 });
    await t.app.settled();
    const shown = texts(t).filter((text) => text?.includes("كلمة مسموعة"));
    expect(shown.length).toBe(2);
    expect(shown[0]?.startsWith("🎤")).toBe(true);
    expect(asked(t)[0]?.said).toBe(long);
    expect(t.logs.join("\n")).not.toContain("مسموعة");
    expect(t.logs.join("\n")).not.toContain(KEY);
  });
});

describe("a voice message the bot cannot hear", () => {
  it("is told that voice is not set up when the bot has no key, and the model knows it", async () => {
    const { server, note, env } = await listening();
    const t = await makeApp({ env });
    await t.tg.voice(t.editor, { file: note });
    await t.app.settled();
    expect(texts(t)).toEqual([M.voiceOff]);
    expect(asked(t)).toHaveLength(0);
    expect(server.calls).toHaveLength(0);
    expect(t.tg.calls("getFile")).toHaveLength(0);

    await t.tg.text(t.editor, "هل تسمع الصوت؟");
    await t.app.settled();
    expect((asked(t)[0]?.state as ChatState | undefined)?.voice).toBe(false);
  });

  it("is turned away when it is longer than the limit, before it is fetched", async () => {
    const { server, note, env } = await listening();
    const t = await makeApp({ env, voiceKey: KEY });
    await t.tg.voice(t.editor, { file: note, seconds: 301 });
    await t.app.settled();
    expect(texts(t)).toEqual([M.voiceTooLong(300)]);
    expect(M.voiceTooLong(300)).toContain("5 دقائق");
    expect(asked(t)).toHaveLength(0);
    expect(server.calls).toHaveLength(0);
    expect(t.tg.calls("getFile")).toHaveLength(0);

    await t.tg.voice(t.editor, { file: note, seconds: 300 });
    await t.app.settled();
    expect(server.calls).toHaveLength(1);
  });

  it("keeps the limit of the settings", async () => {
    const { server, note, env } = await listening({ RELSPOT_VOICE_MAX_SECONDS: "20" });
    const t = await makeApp({ env, voiceKey: KEY });
    await t.tg.voice(t.editor, { file: note, seconds: 21 });
    await t.app.settled();
    expect(texts(t)).toEqual([M.voiceTooLong(20)]);
    expect(server.calls).toHaveLength(0);
  });

  it("is told so when nothing was heard in it", async () => {
    const { server, note, env } = await listening();
    const t = await makeApp({ env, voiceKey: KEY });
    server.hears("   ");
    await t.tg.voice(t.editor, { file: note });
    await t.app.settled();
    expect(texts(t)).toEqual([M.voiceEmpty]);
    expect(asked(t)).toHaveLength(0);
    expect(kept(t)).toEqual([]);
  });

  it("is told to write instead when the service fails, and nothing of it is kept", async () => {
    const { server, note, env } = await listening();
    const t = await makeApp({ env, voiceKey: KEY });
    server.answers(500, { detail: "down" });
    await t.tg.voice(t.editor, { file: note });
    await t.app.settled();
    expect(texts(t)).toEqual([M.voiceFailed]);
    expect(asked(t)).toHaveLength(0);
    expect(kept(t)).toEqual([]);
    // A service that is down is no news for the admins.
    expect(texts(t, t.admin)).toEqual([]);
  });

  it("is told to write instead when Telegram does not hand the file out", async () => {
    const { server, env } = await listening();
    const t = await makeApp({ env, voiceKey: KEY });
    await t.tg.voice(t.editor, {});
    await t.app.settled();
    expect(texts(t)).toEqual([M.voiceFailed]);
    expect(asked(t)).toHaveLength(0);
    expect(server.calls).toHaveLength(0);
  });

  it("tells the admins once when the service refuses the key", async () => {
    const { server, note, env } = await listening();
    const t = await makeApp({ env, voiceKey: KEY });
    server.answers(401, { detail: { status: "invalid_api_key", message: "Invalid API key" } });
    await t.tg.voice(t.editor, { file: note });
    await t.app.settled();
    await t.tg.voice(t.editor, { file: note });
    await t.app.settled();
    // Sending it again would change nothing, and the person is not told to.
    expect(texts(t)).toEqual([M.voiceDown, M.voiceDown]);
    expect(M.voiceDown).not.toBe(M.voiceFailed);
    expect(texts(t, t.admin)).toEqual([M.adminVoiceAuth]);
    expect(texts(t, t.admin2)).toEqual([M.adminVoiceAuth]);
    expect(t.logs.join("\n")).not.toContain(KEY);
  });

  it("is told that the service would not take the sound, which is not the same as a service that is down", async () => {
    const { server, note, env } = await listening();
    const t = await makeApp({ env, voiceKey: KEY });
    server.answers(422, { detail: { status: "invalid_content", message: "The audio could not be decoded" } });
    await t.tg.voice(t.editor, { file: note });
    await t.app.settled();
    expect(texts(t)).toEqual([M.voiceRefused]);
    expect(M.voiceRefused).not.toBe(M.voiceFailed);
    expect(asked(t)).toHaveLength(0);
    expect(kept(t)).toEqual([]);
    // One sound that was not taken is no news for the admins.
    expect(texts(t, t.admin)).toEqual([]);
    // The log says what the service said: that is how a wrong setting is found.
    expect(t.logs.join("\n")).toContain("The audio could not be decoded");
  });

  it("tells the admins once when the service refuses one sound after another", async () => {
    const { server, note, env } = await listening();
    const t = await makeApp({ env, voiceKey: KEY });
    server.answers(422, { detail: { status: "invalid_model_id", message: "Model scribe_v9 was not found" } });
    for (let i = 0; i < 5; i++) {
      await t.tg.voice(t.editor, { file: note });
      await t.app.settled();
    }
    expect(texts(t)).toEqual(Array(5).fill(M.voiceRefused));
    const notice = M.adminVoiceRefused(
      "the voice service refused the sound (422): Model scribe_v9 was not found",
    );
    expect(texts(t, t.admin)).toEqual([notice]);
    expect(texts(t, t.admin2)).toEqual([notice]);
    expect(notice).toContain("RELSPOT_VOICE_MODEL");

    // A message that is heard starts the count again.
    server.answers(200, { language_code: "ara", text: "مرحبا", words: [] });
    await t.tg.voice(t.editor, { file: note });
    await t.app.settled();
    server.answers(422, { detail: "no" });
    await t.tg.voice(t.editor, { file: note });
    await t.tg.voice(t.editor, { file: note });
    await t.app.settled();
    expect(texts(t, t.admin)).toEqual([notice]);
  });

  it("is answered as any other file while the conversation is off", async () => {
    const { server, note, env } = await listening({ RELSPOT_CHAT: "off" });
    const t = await makeApp({ env, voiceKey: KEY });
    await t.tg.voice(t.editor, { file: note });
    await t.app.settled();
    expect(texts(t)).toEqual([M.unsupportedKind]);
    expect(server.calls).toHaveLength(0);
  });
});
