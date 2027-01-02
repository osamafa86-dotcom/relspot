import { describe, expect, it } from "vitest";
import { keptDraftSchema } from "../src/claude/schemas.ts";
import { B, M } from "../src/messages.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import type { FakeClaude } from "./helpers/fake-claude.ts";
import { labels, last, now } from "./helpers/flow.ts";
import { clip } from "./helpers/paths.ts";
import { voiceServer } from "./helpers/voice-server.ts";

const TEXT = "اقتحمت قوات الاحتلال بلدة قباطية فجر اليوم، وانسحبت بعد ساعتين.";
const KEY = "sk-test-of-a-narration";

/** A bot that reads aloud, with a voice, and a clip sent with this text. */
async function narrated(
  text = `بصوت مراسل جنين\n${TEXT}`,
  opts: {
    env?: Record<string, string>;
    voice?: boolean;
    names?: string[];
    claude?: (c: FakeClaude) => void;
  } = {},
) {
  const server = await voiceServer();
  const t = await makeApp({
    voiceKey: KEY,
    env: { RELSPOT_ELEVENLABS_BASE_URL: server.url, ...opts.env },
  });
  if (opts.voice !== false) t.store.setVoice({ name: "مراسل جنين", voiceId: "voice-1", by: 1001 }, 1);
  if (opts.names !== undefined) {
    const { names } = opts;
    t.claude.reply("reading", (input) => ({ script: input.text, names }));
  }
  await t.tg.video(t.editor, { file: clip, caption: text });
  await t.app.settled();
  return { ...t, server };
}
const sounds = (t: TestApp) => t.tg.to(t.editor.id).filter((message) => message.method === "sendAudio");
const sound = (t: TestApp) => {
  const found = sounds(t).at(-1);
  if (found === undefined) throw new Error(`no sound was sent; the last message: ${last(t).text}`);
  return found;
};

describe("a narration that is asked for", () => {
  it("is heard first, and the montage begins once it is approved", async () => {
    const t = await narrated();
    expect(t.server.texts()).toEqual([TEXT.replace("قباطية", "/qaˈbaːtˤja/")]);
    const sent = sound(t);
    expect(sent.caption).toContain("صوت مولّد: مراسل جنين");
    expect(sent.caption).toContain("تجربة داخلية");
    expect(sent.caption).toContain("أسماء من القاموس: قباطية");
    expect(sent.audio?.performer).toBe("صوت مولّد · مراسل جنين");
    expect(labels(sent)).toEqual([B.approveVoice, B.noVoice]);
    expect(t.store.getJob(1)).toMatchObject({ state: "collecting", kind: "montage", editorText: TEXT });
    expect(t.claude.calls.some(({ step }) => step === "story")).toBe(false);

    await t.tg.press(t.editor, sent, B.approveVoice);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
    const [, voice] = t.store.listMedia(1);
    expect(voice).toMatchObject({ kind: "audio", mime: "audio/mpeg", narration: { name: "مراسل جنين" } });
    expect(voice?.narration?.lines.map(({ text }) => text).join(" ")).toBe(TEXT);
    expect(now(t, sent).buttons).toEqual([]);
    expect(now(t, sent).caption).toBe(M.narrationApproved(1, "مراسل جنين"));
  });

  it("is made for nobody who did not ask for one", async () => {
    const t = await narrated(TEXT);
    expect(t.server.calls).toEqual([]);
    expect(t.store.getJob(1)?.kind).toBe("post");
  });

  it("does not guess a name: it is asked for, and kept for the whole team", async () => {
    const t = await narrated(`بصوت مراسل جنين\n${TEXT.replace("قباطية", "رابا")}`, { names: ["رابا"] });
    expect(t.server.calls).toEqual([]);
    expect(last(t).text).toBe(M.narrationNames(1, ["رابا"]));
    expect(labels(last(t))).toEqual([B.readAsIs, B.noVoice]);

    await t.tg.text(t.editor, "رَابَا");
    await t.app.settled();
    expect(t.store.pronunciations().find(({ name }) => name === "رابا")).toMatchObject({
      marked: "رَابَا",
      ipa: "ˈraːba",
      byUser: t.editor.id,
    });
    expect(t.server.texts().at(-1)).toContain("/ˈraːba/");
    expect(labels(sound(t))).toContain(B.approveVoice);
  });

  it("reads a name as it stands when it is told to", async () => {
    const t = await narrated(`بصوت مراسل جنين\n${TEXT.replace("قباطية", "رابا")}`, { names: ["رابا"] });
    await t.tg.press(t.editor, last(t), B.readAsIs);
    await t.app.settled();
    expect(t.server.texts().at(-1)).toContain("بلدة رابا فجر");
    expect(sound(t).caption).toContain("أسماء قُرئت كما هي: رابا");
  });

  it("is made again with a name that was corrected, and only the newest sound can be approved", async () => {
    const t = await narrated();
    const before = sound(t);
    const [approve] = before.buttons.flat();
    await t.tg.text(t.editor, "قَبَاطِيَّة");
    await t.app.settled();
    expect(t.server.texts().at(-1)).toContain("/qabaːˈtˤijja/");
    expect(now(t, before)).toMatchObject({ caption: M.narrationOld(1), buttons: [] });
    expect(await t.tg.pressData(t.editor, before.id, approve?.data ?? "")).toBe(M.narrationStale);
    expect(t.store.getJob(1)?.state).toBe("collecting");
    await t.tg.press(t.editor, sound(t), B.approveVoice);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });

  it("says which letter of a name lacks its mark", async () => {
    const t = await narrated();
    await t.tg.text(t.editor, "قبَاطْيَة");
    await t.app.settled();
    expect(last(t).text).toBe(M.nameLacks("قباطية", "ق"));
    expect(sounds(t)).toHaveLength(1);
  });

  it("is given up for a montage without one", async () => {
    const t = await narrated();
    await t.tg.press(t.editor, sound(t), B.noVoice);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(t.store.listMedia(1)).toHaveLength(1);
  });

  it("takes a new text as a reply to the sound", async () => {
    const t = await narrated();
    await t.tg.text(t.editor, "انسحبت قوات الاحتلال من بلدة قباطية بعد ساعتين.", { replyTo: sound(t).id });
    await t.app.settled();
    expect(t.server.texts().at(-1)).toBe("انسحبت قوات الاحتلال من بلدة /qaˈbaːtˤja/ بعد ساعتين.");
    expect(sounds(t)).toHaveLength(2);
  });

  it("asks for the text when there is none", async () => {
    const t = await narrated("بصوت مراسل جنين");
    expect(last(t).text).toBe(M.narrationScript(1, "مراسل جنين"));
    await t.tg.text(t.editor, TEXT, { replyTo: last(t).id });
    await t.app.settled();
    expect(sounds(t)).toHaveLength(1);
  });

  it("does not read words that want no voice, nor take every word with a mark for a name", async () => {
    const t = await narrated("بصوت مراسل جنين", { env: { RELSPOT_CHAT: "on" } });
    const asked = last(t).id;
    await t.tg.text(t.editor, "لا خلص بدي الفيديو بدون صوت", { replyTo: asked });
    await t.tg.text(t.editor, "هذا كلام عن شيء آخر");
    await t.app.settled();
    expect(t.server.calls).toEqual([]);
    expect(t.claude.inputs("chat")).toHaveLength(2);
    await t.tg.text(t.editor, TEXT, { replyTo: asked });
    await t.app.settled();
    expect(sounds(t)).toHaveLength(1);
    await t.tg.text(t.editor, "ممتاز جداً", { replyTo: sound(t).id });
    await t.app.settled();
    expect(t.claude.inputs("chat")).toHaveLength(3);
  });

  it("takes the text by its place when no model can understand the message", async () => {
    const t = await narrated("بصوت مراسل جنين", { env: { RELSPOT_CHAT: "on" } });
    t.claude.fail("chat", "unavailable");
    await t.tg.text(t.editor, TEXT);
    await t.app.settled();
    expect(sounds(t)).toHaveLength(1);
  });

  it("says what of the text it does not read", async () => {
    const server = await voiceServer();
    const t = await makeApp({ voiceKey: KEY, env: { RELSPOT_ELEVENLABS_BASE_URL: server.url } });
    t.store.setVoice({ name: "مراسل جنين", voiceId: "voice-1", by: 1001 }, 1);
    t.claude.reply("reading", () => ({ script: "اقتحمت قوات الاحتلال بلدة قباطية فجر اليوم", names: [] }));
    await t.tg.video(t.editor, { file: clip, caption: `بصوت مراسل جنين\n${TEXT}` });
    await t.app.settled();
    expect(sound(t).caption).toContain("لم أقرأ من نصك: «وانسحبت بعد ساعتين»");
  });

  it("is read in the voice a new text names", async () => {
    const t = await narrated(undefined, { env: { RELSPOT_CHAT: "off" } });
    t.store.setVoice({ name: "مراسل نابلس", voiceId: "voice-2", by: 1001 }, 1);
    await t.tg.text(t.editor, `بصوت مراسل نابلس\n${TEXT}`, { replyTo: sound(t).id });
    await t.app.settled();
    expect(sound(t).caption).toContain("صوت مولّد: مراسل نابلس");
    expect(t.server.calls.filter(({ path }) => path.includes("voice-2"))).toHaveLength(1);
  });

  it("gives a request its text and its kind back when nobody had asked for a voice", async () => {
    const text = `${TEXT}\nبصوت المذيعة هدى سالم`;
    const t = await narrated(text, { voice: false });
    expect(t.store.getJob(1)).toMatchObject({ kind: "montage", editorText: TEXT });
    await t.tg.press(t.editor, last(t), B.noVoice);
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ kind: "post", editorText: text });
    expect(t.store.getJob(1)?.state).not.toBe("collecting");
  });

  it("asks whose voice is meant, and says when there is none", async () => {
    const t = await narrated(`بصوت مراسل نابلس\n${TEXT}`);
    expect(last(t).text).toBe(M.narrationWhose(1, "مراسل نابلس", 1));
    expect(labels(last(t))).toEqual(["مراسل جنين", B.noVoice]);
    await t.tg.press(t.editor, last(t), "مراسل جنين");
    await t.app.settled();
    expect(sounds(t)).toHaveLength(1);
    const none = await narrated(`بصوت مراسل نابلس\n${TEXT}`, { voice: false });
    expect(labels(last(none))).toEqual([B.noVoice]);
  });
});

describe("a narration in trouble", () => {
  it("is made once more when words are missing, and says so when they still are", async () => {
    const server = await voiceServer();
    const t = await makeApp({ voiceKey: KEY, env: { RELSPOT_ELEVENLABS_BASE_URL: server.url } });
    t.store.setVoice({ name: "مراسل جنين", voiceId: "voice-1", by: 1001 }, 1);
    server.hears("اقتحمت قوات الاحتلال بلدة قباطية فجر اليوم");
    await t.tg.video(t.editor, { file: clip, caption: `بصوت مراسل جنين\n${TEXT}` });
    await t.app.settled();
    expect(server.texts()).toHaveLength(2);
    expect(sound(t).caption).toContain("لم أسمع هذه الكلمات في التسجيل: «وانسحبت بعد ساعتين»");
  });

  it("says what the service said, and tries again", async () => {
    const server = await voiceServer();
    const t = await makeApp({ voiceKey: KEY, env: { RELSPOT_ELEVENLABS_BASE_URL: server.url } });
    t.store.setVoice({ name: "مراسل جنين", voiceId: "voice-1", by: 1001 }, 1);
    server.speaks(401, { detail: { status: "missing_permissions" } });
    await t.tg.video(t.editor, { file: clip, caption: `بصوت مراسل جنين\n${TEXT}` });
    await t.app.settled();
    expect(last(t).text).toBe(M.narrationFailed(1, "auth"));
    server.speaks();
    await t.tg.press(t.editor, last(t), B.voiceAgain);
    await t.app.settled();
    expect(sounds(t)).toHaveLength(1);
  });

  it("is said to be off without a key", async () => {
    const t = await makeApp();
    t.store.setVoice({ name: "مراسل جنين", voiceId: "voice-1", by: 1001 }, 1);
    await t.tg.video(t.editor, { file: clip, caption: `بصوت مراسل جنين\n${TEXT}` });
    await t.app.settled();
    expect(last(t).text).toBe(M.narrationOff(1));
    await t.tg.press(t.editor, last(t), B.noVoice);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });

  it("goes on without the names when no model could look for them", async () => {
    const server = await voiceServer();
    const t = await makeApp({ voiceKey: KEY, env: { RELSPOT_ELEVENLABS_BASE_URL: server.url } });
    t.store.setVoice({ name: "مراسل جنين", voiceId: "voice-1", by: 1001 }, 1);
    t.claude.fail("reading", "unavailable");
    await t.tg.video(t.editor, { file: clip, caption: `بصوت مراسل جنين\n${TEXT}` });
    await t.app.settled();
    expect(sound(t).caption).toContain("لم أستطع فرز أسماء البلدات");
  });

  it("is made again by the next run when the bot stopped in the middle", async () => {
    const server = await voiceServer();
    const env = { RELSPOT_ELEVENLABS_BASE_URL: server.url };
    const t = await makeApp({ voiceKey: KEY, env });
    t.store.setVoice({ name: "مراسل جنين", voiceId: "voice-1", by: 1001 }, 1);
    const held = server.hold();
    await t.tg.video(t.editor, { file: clip, caption: `بصوت مراسل جنين\n${TEXT}` });
    await held.reached;
    t.drop();
    held.release();
    const again = await makeApp({
      voiceKey: KEY,
      env,
      store: t.store,
      tg: t.tg,
      clock: t.clock,
      dataDir: t.dataDir,
    });
    await again.app.start();
    await again.app.settled();
    expect(sounds(again).length).toBeGreaterThan(0);
    await again.app.stop();
  });
});

describe("a narration that lost its way", () => {
  it("is not brought back by a message that was under way when it was given up", async () => {
    const t = await narrated(`بصوت مراسل جنين\n${TEXT.replace("قباطية", "رابا")}`, { names: ["رابا"] });
    const asked = last(t);
    const reading = t.tg.press(t.editor, asked, B.readAsIs);
    await t.app.narration.decline(1, t.editor.id);
    await reading;
    await t.app.settled();
    expect(t.store.narration(1)).toMatchObject({ state: "declined" });
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });

  it("is taken up again when the montage is told to begin and nobody is at work for it", async () => {
    const t = await narrated();
    const kept = t.store.narration(1) as object;
    t.store.setNarration(1, { ...kept, state: "making" }, t.clock.now());
    expect(await t.app.intake.begin(1, t.editor.id)).toBe("voice");
    await t.app.settled();
    expect(sounds(t)).toHaveLength(2);
    expect(t.store.narration(1)).toMatchObject({ state: "shown" });
  });

  it("is made after a long stop as well, and the request does not count as left", async () => {
    const t = await narrated();
    const kept = t.store.narration(1) as object;
    t.store.setNarration(1, { ...kept, state: "making" }, t.clock.now());
    t.drop();
    t.clock.advance(5 * 3_600_000);
    const again = await makeApp({
      ...{ voiceKey: KEY, env: { RELSPOT_ELEVENLABS_BASE_URL: t.server.url } },
      ...{ store: t.store, tg: t.tg, clock: t.clock, dataDir: t.dataDir },
    });
    await again.app.start();
    await again.app.settled();
    expect(again.store.getJob(1)?.state).toBe("collecting");
    expect(sounds(again)).toHaveLength(2);
    await again.app.stop();
  });
});

describe("what comes while a narration waits", () => {
  it("joins the montage, which goes on waiting", async () => {
    const t = await narrated();
    await t.tg.video(t.editor, { file: clip });
    await t.app.settled();
    expect(last(t).text).toBe(M.narrationWaits(1));
    expect(t.store.getJob(1)?.state).toBe("collecting");
    expect(sounds(t)).toHaveLength(1);
  });
});

describe("a video with a narration", () => {
  const made = async () => {
    const t = await narrated();
    await t.tg.press(t.editor, sound(t), B.approveVoice);
    await t.app.settled();
    return t;
  };
  const chosen = async (t: TestApp) => {
    await t.tg.press(t.editor, last(t), B.story(1));
    await t.app.settled();
    return last(t);
  };
  const cutOf = (t: TestApp) => keptDraftSchema.parse(t.store.getJob(1)?.draft).cut;

  it("tells its stories from the words that are heard, which nobody writes out again", async () => {
    const t = await made();
    const [told] = t.claude.inputs("story");
    expect(told?.material).toContain("the narration");
    expect(told?.material).toContain("narrator:");
    expect(told?.editorText).toBe(TEXT);
    // Once for the check of the sound, and once for what is said in the clip.
    expect(t.server.calls.filter((call) => call.path.includes("speech-to-text"))).toHaveLength(2);
  });

  it("is cut to it, marked as generated, and is for a trial until its owner agrees", async () => {
    const t = await made();
    const preview = await chosen(t);
    expect(cutOf(t)).toMatchObject({ generatedVoice: true });
    expect(cutOf(t)?.scenes[0]?.voice).toEqual({ mediaId: "m2", inSec: 0 });
    expect(preview.caption ?? preview.text).toContain(M.internalTrial("مراسل جنين"));
    await t.tg.press(t.editor, preview, B.approve);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("delivered");
    const said = t.tg.to(t.editor.id).map((message) => message.text);
    expect(said.filter((text) => text === M.internalTrial("مراسل جنين"))).toHaveLength(1);
  });

  it("says nothing of a trial once its owner has agreed", async () => {
    const t = await made();
    t.store.setVoiceAgreed(1, true);
    const preview = await chosen(t);
    expect(preview.caption ?? preview.text).not.toContain("تجربة داخلية");
  });
});
