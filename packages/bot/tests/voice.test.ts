import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createTranscriber, testTone, VoiceError } from "../src/voice.ts";
import { tempDir } from "./helpers/temp.ts";
import { voiceServer } from "./helpers/voice-server.ts";

const KEY = "sk_TEST-key-of-the-voice-service";
const SOUND = Buffer.from("OggS-a-voice-note-that-nobody-decodes");

async function setup(over: { timeoutMs?: number; model?: string; trailingSlash?: boolean } = {}) {
  const server = await voiceServer();
  const dir = await tempDir();
  const file = path.join(dir, "note.oga");
  writeFileSync(file, SOUND);
  const transcriber = createTranscriber({
    apiKey: KEY,
    settings: {
      model: over.model ?? "scribe_v3",
      maxSeconds: 300,
      timeoutMs: over.timeoutMs ?? 5000,
      speechModel: "eleven_v4",
      speechTimeoutMs: 5000,
      speechMaxChars: 3000,
      baseUrl: over.trailingSlash === true ? `${server.url}/` : server.url,
    },
  });
  return { server, file, transcriber };
}

/** The failure of a transcription that must fail. */
async function failure(work: Promise<unknown>): Promise<VoiceError> {
  try {
    await work;
  } catch (error) {
    if (error instanceof VoiceError) return error;
    throw new Error(`not a VoiceError: ${String(error)}`);
  }
  throw new Error("the transcription did not fail");
}

describe("the transcriber", () => {
  it("posts the sound as a form with the model, under the key's header, and returns what was heard", async () => {
    const { server, file, transcriber } = await setup();
    server.hears("  اعتمد المعاينة  ", "ara");
    expect(await transcriber.transcribe(file, "audio/ogg")).toEqual({
      text: "اعتمد المعاينة",
      language: "ara",
    });

    expect(server.calls).toHaveLength(1);
    const [call] = server.calls;
    expect(call).toMatchObject({ method: "POST", path: "/v1/speech-to-text" });
    expect(call?.headers["xi-api-key"]).toBe(KEY);
    expect(call?.headers.authorization).toBeUndefined();
    expect(call?.fields).toEqual({ model_id: "scribe_v3", tag_audio_events: "false" });
    expect(call?.file).toMatchObject({ name: "note.oga", type: "audio/ogg" });
    expect(call?.file?.bytes.equals(SOUND)).toBe(true);
  });

  it("uses the model of the settings, and an address that ends with a slash", async () => {
    const { server, file, transcriber } = await setup({ model: "scribe_v2", trailingSlash: true });
    await transcriber.transcribe(file, "audio/ogg");
    expect(server.calls[0]).toMatchObject({ path: "/v1/speech-to-text", fields: { model_id: "scribe_v2" } });
  });

  it("says nothing was heard when the answer has no words, and no language when none is given", async () => {
    const { server, file, transcriber } = await setup();
    server.answers(200, { text: "" });
    expect(await transcriber.transcribe(file, "audio/ogg")).toEqual({ text: "", language: null });
  });

  it("tells a refused key from a service that is down and from a sound it will not take", async () => {
    const { server, file, transcriber } = await setup();
    const code = async (status: number): Promise<string> => {
      server.answers(status, { detail: { status: "some_reason", message: "Something about the request." } });
      return (await failure(transcriber.transcribe(file, "audio/ogg"))).code;
    };
    expect(await code(401)).toBe("auth");
    expect(await code(403)).toBe("auth");
    expect(await code(422)).toBe("refused");
    expect(await code(400)).toBe("refused");
    expect(await code(429)).toBe("unavailable");
    expect(await code(500)).toBe("unavailable");
    expect(await code(503)).toBe("unavailable");
  });

  it("names the status and the service's reason in the failure", async () => {
    const { server, file, transcriber } = await setup();
    server.answers(422, { detail: { status: "invalid_model_id", message: "The model does not exist." } });
    const error = await failure(transcriber.transcribe(file, "audio/ogg"));
    expect(error.message).toContain("422");
    expect(error.message).toContain("The model does not exist.");
  });

  it("is unavailable when the connection drops, when the answer is not what it should be, and when the file is gone", async () => {
    const { server, file, transcriber } = await setup();
    server.answers(200, { words: [] });
    expect((await failure(transcriber.transcribe(file, "audio/ogg"))).code).toBe("unavailable");
    expect((await failure(transcriber.transcribe(`${file}.missing`, "audio/ogg"))).code).toBe("unavailable");
    server.unplug();
    expect((await failure(transcriber.transcribe(file, "audio/ogg"))).code).toBe("unavailable");
  });

  it("never puts the key in a failure, whatever the service answers", async () => {
    const { server, file, transcriber } = await setup();
    server.answers(401, { detail: { status: "invalid_api_key", message: `Invalid API key: ${KEY}` } });
    const refused = await failure(transcriber.transcribe(file, "audio/ogg"));
    expect(refused.code).toBe("auth");
    expect(refused.message).not.toContain(KEY);
    expect(String(refused.stack)).not.toContain(KEY);
  });

  it("gives up when the service takes longer than the settings allow", async () => {
    const { server, file, transcriber } = await setup({ timeoutMs: 150 });
    const held = server.hold();
    const started = Date.now();
    const error = await failure(transcriber.transcribe(file, "audio/ogg"));
    held.release();
    expect(error.code).toBe("unavailable");
    expect(error.message).toContain("150 ms");
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe("the test tone", () => {
  it("is one second of sound in a WAV file", () => {
    const tone = testTone();
    expect(tone.subarray(0, 4).toString("latin1")).toBe("RIFF");
    expect(tone.subarray(8, 12).toString("latin1")).toBe("WAVE");
    // 16 kHz, 16 bits, one channel.
    expect(tone.readUInt32LE(24)).toBe(16000);
    expect(tone.readUInt16LE(22)).toBe(1);
    expect(tone.readUInt16LE(34)).toBe(16);
    expect(tone.length).toBe(44 + 16000 * 2);
    expect(tone.readUInt32LE(4)).toBe(tone.length - 8);
    // It is a sound, not silence.
    const samples = Array.from({ length: 16000 }, (_, i) => Math.abs(tone.readInt16LE(44 + i * 2)));
    expect(Math.max(...samples)).toBeGreaterThan(5000);
  });
});
