import { describe, expect, it } from "vitest";
import { type ChatState, chatState } from "../src/chat/state.ts";
import { M } from "../src/messages.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import { run, say } from "./helpers/chat.ts";
import { clip } from "./helpers/paths.ts";
import { voiceServer } from "./helpers/voice-server.ts";

const TEXT = "اقتحمت قوات الاحتلال بلدة قباطية فجر اليوم، وانسحبت بعد ساعتين.";

/** A montage whose sound waits to be approved, or that only gathers. */
async function waiting(text = `بصوت مراسل جنين\n${TEXT}`, env: Record<string, string> = {}) {
  const server = await voiceServer();
  const t = await makeApp({
    voiceKey: "sk-test-of-a-narration",
    env: { RELSPOT_ELEVENLABS_BASE_URL: server.url, ...env },
  });
  t.store.setVoice({ name: "مراسل جنين", voiceId: "voice-1", by: 1001 }, 1);
  await t.tg.text(t.editor, "/montage");
  await t.tg.video(t.editor, { file: clip, caption: text });
  t.clock.advance(t.config.albumWaitMs);
  await t.app.settled();
  if (text !== TEXT) await t.app.intake.begin(1, t.editor.id);
  await t.app.settled();
  return { ...t, server };
}
const state = (t: TestApp): ChatState =>
  chatState(t, t.app.engine, { chatId: t.editor.id, by: t.editor.id, voice: false });
const request = (t: TestApp) => state(t).requests[0];
const sounds = (t: TestApp) => t.tg.to(t.editor.id).filter((message) => message.method === "sendAudio");

describe("a narration in conversation", () => {
  it("is told of while it waits, with what can be done", async () => {
    const t = await waiting();
    expect(state(t)).toMatchObject({
      narrators: ["مراسل جنين"],
      waitingFor: { what: "narration", jobId: 1 },
    });
    expect(request(t)).toMatchObject({
      can: ["approve", "narrate", "say", "no_voice", "cancel"],
      narration: { voice: "مراسل جنين", script: TEXT, state: expect.stringContaining("approved") },
    });
  });

  it("keeps the montage from beginning until it is approved in words", async () => {
    const t = await waiting();
    expect(await run(t, { do: "go", jobId: 1 })).toMatchObject({ done: false });
    expect(t.store.getJob(1)?.state).toBe("collecting");
    expect(await run(t, { do: "approve", jobId: 1 }, { said: "ممتاز اعتمد" })).toMatchObject({ done: true });
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(request(t)?.narration?.script).toBeUndefined();
  });

  it("approves no sound that came after the person wrote", async () => {
    const t = await waiting();
    const before = { sounds: new Map([[1, 0]]) };
    expect(await run(t, { do: "approve", jobId: 1 }, before)).toMatchObject({ done: false });
    expect(t.store.getJob(1)?.state).toBe("collecting");
  });

  it("is asked for in passing, and read in the voice that is named", async () => {
    const t = await waiting(TEXT);
    expect(request(t)?.can).toContain("narrate");
    const done = await run(t, { do: "narrate", jobId: 1 }, { said: "خلي مراسل جنين يقرأ النص" });
    expect(done.done).toBe(true);
    await t.app.settled();
    expect(sounds(t)).toHaveLength(1);
  });

  it("reads another text of the same words, and none the team did not write", async () => {
    const t = await waiting();
    const invented = { do: "narrate" as const, jobId: 1, text: "قتل الاحتلال شابين في بلدة قباطية" };
    expect(await run(t, invented, { said: "خليه أقوى" })).toMatchObject({ done: false });
    expect(sounds(t)).toHaveLength(1);
    const shorter = { do: "narrate" as const, jobId: 1, text: "اقتحمت قوات الاحتلال بلدة قباطية فجر اليوم." };
    expect(await run(t, shorter, { said: "احذف الانسحاب" })).toMatchObject({ done: true });
    await t.app.settled();
    expect(sounds(t)).toHaveLength(2);
    expect(t.server.texts().at(-1)).not.toContain("وانسحبت");
  });

  it("takes the marks of a name from the person and never from the model", async () => {
    const t = await waiting();
    const name = { do: "say" as const, jobId: 1, text: "قَبَاطِيَّة" };
    expect(await run(t, name, { said: "قباطية غلط" })).toMatchObject({ done: false });
    expect(await run(t, name, { said: "لا، اسمها قَبَاطِيَّة" })).toMatchObject({ done: true });
    await t.app.settled();
    expect(sounds(t)).toHaveLength(2);
  });

  it("is given up in words", async () => {
    const t = await waiting();
    expect(await run(t, { do: "no_voice", jobId: 1 })).toMatchObject({ done: true });
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });

  it("is refused once the montage is past it", async () => {
    const t = await waiting();
    await run(t, { do: "no_voice", jobId: 1 });
    await t.app.settled();
    expect(await run(t, { do: "narrate", jobId: 1 })).toMatchObject({ done: false });
    expect(await run(t, { do: "no_voice", jobId: 1 })).toMatchObject({ done: false });
  });

  it("is approved by a message as a colleague would write it", async () => {
    const t = await waiting(undefined, { RELSPOT_CHAT: "on" });
    t.claude.reply("chat", say("تمام، بدأت.", { do: "approve", jobId: 1 }));
    await t.tg.text(t.editor, "تمام الصوت، امشي فيه");
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(JSON.stringify(t.tg.calls("editMessageCaption"))).toContain(
      M.narrationApproved(1, "مراسل جنين").split("\n")[1],
    );
  });

  it("is made anew after it was approved, as long as there is nothing to show with it", async () => {
    const server = await voiceServer();
    const t = await makeApp({
      voiceKey: "sk-test-of-a-narration",
      env: { RELSPOT_ELEVENLABS_BASE_URL: server.url },
    });
    t.store.setVoice({ name: "مراسل جنين", voiceId: "voice-1", by: 1001 }, 1);
    await t.tg.text(t.editor, "/montage");
    await t.tg.text(t.editor, `بصوت مراسل جنين\n${TEXT}`);
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    await run(t, { do: "narrate", jobId: 1 }, { said: "بصوت مراسل جنين" });
    await t.app.settled();
    await run(t, { do: "approve", jobId: 1 });
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("collecting");
    const shorter = "اقتحمت قوات الاحتلال بلدة قباطية فجر اليوم.";
    await run(t, { do: "narrate", jobId: 1, text: shorter }, { said: "أقصر" });
    await t.app.settled();
    await run(t, { do: "approve", jobId: 1 });
    await t.app.settled();
    const kept = t.store.listMedia(1).flatMap(({ narration }) => narration?.lines ?? []);
    expect(kept.map(({ text }) => text)).toEqual([shorter]);
  });

  it("leaves no sound in the material that was approved before and then given up", async () => {
    const t = await waiting(TEXT);
    const kept = { voice: 1, name: "مراسل جنين", lines: [] };
    t.store.addMedia({
      ...{ jobId: 1, chatId: t.editor.id, messageId: 9999, kind: "audio", fileId: "old", file: null },
      ...{ fileName: "narration-1.mp3", mime: "audio/mpeg", sentAsFile: true, width: null, height: null },
      ...{ bytes: 1, narration: kept },
    });
    await run(t, { do: "narrate", jobId: 1 }, { said: "بصوت مراسل جنين" });
    await t.app.settled();
    await run(t, { do: "no_voice", jobId: 1 });
    await t.app.settled();
    expect(t.store.listMedia(1).some(({ narration }) => narration !== undefined)).toBe(false);
  });
});
