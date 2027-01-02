import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { loadBotConfig } from "../src/config.ts";
import { createTranscriber, testTone } from "../src/voice.ts";

// Talks to the real speech-to-text service. Runs only where a key is set: on pushes in CI,
// never for a pull request from a fork, and not on a machine without one.
const key = (process.env.ELEVENLABS_API_KEY ?? "").trim();
const live = key !== "";

describe.skipIf(!live)("the speech-to-text service, for real", () => {
  const config = loadBotConfig(
    { RELSPOT_BOT_TOKEN: "unused", RELSPOT_ADMIN_IDS: "1" },
    { renderConcurrency: 1 },
  );

  // What `doctor --live` does: the key, the model and the upload are taken, whatever is heard.
  it("takes the key and the doctor's test sound, and answers in the shape the bot reads", {
    timeout: 180_000,
  }, async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "relspot-voice-live-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "tone.wav");
    writeFileSync(file, testTone());

    const heard = await createTranscriber({ apiKey: key, settings: config.voice }).transcribe(
      file,
      "audio/wav",
    );
    expect(typeof heard.text).toBe("string");
    console.info(
      `a tone was written out as ${JSON.stringify(heard.text)} (${heard.language ?? "no language"})`,
    );
  });
});
