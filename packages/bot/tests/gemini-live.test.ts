import { readFileSync } from "node:fs";
import type { MediaItem } from "@relspot/core";
import { describe, expect, it } from "vitest";
import type { UnderstandInput } from "../src/claude/prompts.ts";
import { loadBotConfig } from "../src/config.ts";
import { buildJobSpec } from "../src/draft.ts";
import { createGemini } from "../src/gemini/client.ts";
import { builtinManifests, catalogOf } from "./helpers/catalog.ts";
import { photo, repoRoot } from "./helpers/paths.ts";

// Talks to the real API. Runs only where a key is set: on pushes in CI, never for a
// pull request from a fork, and not on a machine without one.
const key = process.env.GEMINI_API_KEY ?? "";
const live = key !== "";

const NEWS = `افتتحت بلدية المدينة اليوم خط المترو الجديد الذي يربط وسط المدينة بالمطار.
يبلغ طول الخط 24 كيلومترًا ويضم 14 محطة، وتتوقع البلدية أن ينقل 300 ألف راكب يوميًا.
المصدر: المكتب الإعلامي للبلدية`;

describe.skipIf(!live)("Gemini, for real", () => {
  const config = loadBotConfig(
    {
      RELSPOT_BOT_TOKEN: "unused",
      RELSPOT_ADMIN_IDS: "1",
      RELSPOT_AI_PROVIDER: "gemini",
      GEMINI_API_KEY: live ? key : "unused",
      ...(process.env.RELSPOT_GEMINI_MODEL ? { RELSPOT_GEMINI_MODEL: process.env.RELSPOT_GEMINI_MODEL } : {}),
    },
    { renderConcurrency: 1 },
  );
  const gemini = createGemini({ apiKey: key, settings: config.gemini, design: config.design });
  const templates = builtinManifests();
  const media: MediaItem[] = [{ id: "m1", kind: "image", file: "m1.jpg" }];

  it("turns an Arabic news text and a photo into a proposal the builder accepts", {
    timeout: 180_000,
  }, async () => {
    const input: UnderstandInput = {
      editorText: NEWS,
      media: [
        {
          id: "m1",
          kind: "image",
          width: 1280,
          height: 853,
          sentAsFile: false,
          snapshot: { mediaType: "image/jpeg", base64: readFileSync(photo).toString("base64") },
        },
      ],
      templates,
      defaultSizes: config.defaultSizes,
    };
    const catalog = catalogOf(templates);
    let { output: draft } = await gemini.understand(input);
    let built = buildJobSpec(draft, media, catalog, { sizes: config.defaultSizes });
    if (!built.ok) {
      // What the bot does: one corrective round with the problems named.
      ({ output: draft } = await gemini.understand({ ...input, problems: built.problems }));
      built = buildJobSpec(draft, media, catalog, { sizes: config.defaultSizes });
    }
    expect(built.ok, built.ok ? "" : built.problems.join("; ")).toBe(true);
    expect(draft.outcome).toBe("proposal");
    expect(draft.language.toLowerCase().startsWith("ar")).toBe(true);
  });

  it("writes a text for each default platform, each within its limit", { timeout: 180_000 }, async () => {
    const voice = readFileSync(`${repoRoot}/brand/voice.md`, "utf8");
    const { output: texts, usage } = await gemini.platformTexts({
      editorText: NEWS,
      voice,
      platforms: config.platforms,
    });
    expect(usage.length).toBeGreaterThan(0);
    for (const platform of config.platforms) {
      const text = texts.find((t) => t.platform === platform.id)?.text ?? "";
      expect(text.trim(), platform.id).not.toBe("");
      expect(platform.count(text), platform.id).toBeLessThanOrEqual(platform.maxChars);
    }
  });
});
