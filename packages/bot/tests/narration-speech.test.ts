import { describe, expect, it } from "vitest";
import { loadBotConfig } from "../src/config.ts";
import { spokenPieces } from "../src/narration/pronounce.ts";
import { createSpeaker } from "../src/narration/speech.ts";
import { VoiceError } from "../src/voice.ts";
import { voiceServer } from "./helpers/voice-server.ts";

const KEY = "sk-test-of-the-speech";
const settings = (baseUrl: string, more: Record<string, string> = {}) =>
  loadBotConfig(
    {
      RELSPOT_BOT_TOKEN: "1:x",
      RELSPOT_ADMIN_IDS: "1",
      RELSPOT_DATA_DIR: "/tmp/none",
      RELSPOT_ELEVENLABS_BASE_URL: baseUrl,
      ...more,
    },
    { renderConcurrency: 1 },
  ).voice;
const pieces = spokenPieces("من قباطية الآن.", [{ name: "قباطية", ipa: "qaˈbaːtˤja" }]);

describe("the speech service", () => {
  it("is given the text with the names as they are said, and gives the words their times", async () => {
    const server = await voiceServer();
    const speaker = createSpeaker({ apiKey: KEY, settings: settings(server.url) });
    const spoken = await speaker.speak("voice-1", pieces);
    const [call] = server.calls;
    expect(call?.path).toBe("/v1/text-to-speech/voice-1/with-timestamps?output_format=mp3_44100_128");
    expect(call?.headers["xi-api-key"]).toBe(KEY);
    expect(call?.json).toEqual({ text: "من /qaˈbaːtˤja/ الآن.", model_id: "eleven_v4" });
    expect(spoken.durationSec).toBeCloseTo(2.1, 1);
    expect(spoken.words.map(({ written }) => written)).toEqual(["من", "قباطية", "الآن."]);
    const [first, name, last] = spoken.words;
    expect(first?.from).toBe(0);
    expect(name?.from).toBeCloseTo(0.3, 5);
    expect(name?.to).toBeCloseTo(last?.from ?? 0, 0);
    expect(last?.to).toBeCloseTo(2.1, 5);
  });

  it("is believed without the times, which are then told by length", async () => {
    const server = await voiceServer();
    server.speaks(200, { audio_base64: Buffer.alloc(32_000).toString("base64"), alignment: null });
    const spoken = await createSpeaker({ apiKey: KEY, settings: settings(server.url) }).speak("v", pieces);
    expect(spoken.durationSec).toBe(2);
    expect(spoken.words.at(-1)?.to).toBeCloseTo(2, 5);
  });

  it.each([
    [401, "auth"],
    [403, "auth"],
    [429, "unavailable"],
    [500, "unavailable"],
    [422, "refused"],
  ] as const)("answers %i: %s, and the key is not in the message", async (status, code) => {
    const server = await voiceServer();
    server.speaks(status, { detail: { message: `no: ${KEY}` } });
    const error = await createSpeaker({ apiKey: KEY, settings: settings(server.url) })
      .speak("v", pieces)
      .catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(VoiceError);
    expect((error as VoiceError).code).toBe(code);
    expect((error as VoiceError).message).not.toContain(KEY);
  });

  it("is checked without making a sound", async () => {
    const server = await voiceServer();
    const speaker = createSpeaker({ apiKey: KEY, settings: settings(server.url) });
    server.speaks(404, { detail: { status: "voice_not_found" } });
    await expect(speaker.mayBeUsed()).resolves.toBeUndefined();
    server.speaks(401, { detail: { status: "missing_permissions" } });
    await expect(speaker.mayBeUsed()).rejects.toMatchObject({ code: "auth" });
  });

  it("stops when it is told to", async () => {
    const server = await voiceServer();
    const held = server.hold();
    const stop = new AbortController();
    const asked = createSpeaker({ apiKey: KEY, settings: settings(server.url) }).speak(
      "v",
      pieces,
      stop.signal,
    );
    await held.reached;
    stop.abort(new Error("enough"));
    await expect(asked).rejects.toThrow("enough");
  });
});
