import { readFileSync } from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import type { MediaItem } from "@relspot/core";
import { loadRendererConfig } from "@relspot/renderer";
import { describe, expect, it, onTestFinished } from "vitest";
import { createClaude } from "../src/claude/client.ts";
import type { UnderstandInput } from "../src/claude/prompts.ts";
import { loadBotConfig } from "../src/config.ts";
import { buildJobSpec } from "../src/draft.ts";
import { createLocalRenderer } from "../src/renderer-port.ts";
import { builtinManifests, catalogOf } from "./helpers/catalog.ts";
import { approvesByWord, knowsWhomAGroupSpeaksTo } from "./helpers/live-chat.ts";
import { designsANewStyle } from "./helpers/live-designer.ts";
import { tellsAtLength } from "./helpers/live-length.ts";
import { cutsAMontage } from "./helpers/live-montage.ts";
import { addsAPage, knowsWhichPage, speaksOfPages } from "./helpers/live-outlets.ts";
import { knowsWhatIsAsked, subtitlesAClip, translatesAPost } from "./helpers/live-translation.ts";
import { photo, repoRoot } from "./helpers/paths.ts";

// Talks to the real API. Runs only where a key is set: on pushes in CI, never for a
// pull request from a fork, and not on a machine without one.
const live = Boolean(process.env.ANTHROPIC_API_KEY);

const NEWS = `افتتحت بلدية المدينة اليوم خط المترو الجديد الذي يربط وسط المدينة بالمطار.
يبلغ طول الخط 24 كيلومترًا ويضم 14 محطة، وتتوقع البلدية أن ينقل 300 ألف راكب يوميًا.
المصدر: المكتب الإعلامي للبلدية`;

describe.skipIf(!live)("Claude, for real", () => {
  const config = loadBotConfig(
    // A designer's request that takes longer than this is given up: the case below has four of them at most.
    { RELSPOT_BOT_TOKEN: "unused", RELSPOT_ADMIN_IDS: "1", RELSPOT_DESIGN_TIMEOUT_MS: "300000" },
    { renderConcurrency: 1 },
  );
  const claude = live
    ? createClaude({
        client: new Anthropic(),
        settings: config.claude,
        design: config.design,
        chat: config.chat,
      })
    : undefined;
  const templates = builtinManifests();
  const media: MediaItem[] = [{ id: "m1", kind: "image", file: "m1.jpg" }];

  it("turns an Arabic news text and a photo into a proposal the builder accepts", {
    timeout: 180_000,
  }, async () => {
    if (!claude) throw new Error("no client");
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
    let { output: draft } = await claude.understand(input);
    let built = buildJobSpec(draft, media, catalog, { sizes: config.defaultSizes });
    if (!built.ok) {
      // What the bot does: one corrective round with the problems named.
      ({ output: draft } = await claude.understand({ ...input, problems: built.problems }));
      built = buildJobSpec(draft, media, catalog, { sizes: config.defaultSizes });
    }
    expect(built.ok, built.ok ? "" : built.problems.join("; ")).toBe(true);
    expect(draft.outcome).toBe("proposal");
    expect(draft.language.toLowerCase().startsWith("ar")).toBe(true);
  });

  it("writes a text for each default platform, each within its limit", { timeout: 180_000 }, async () => {
    if (!claude) throw new Error("no client");
    const voice = readFileSync(`${repoRoot}/brand/voice.md`, "utf8");
    const { output: texts, usage } = await claude.platformTexts({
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

  it("takes «اعتمد» at a preview for the approval of that request", { timeout: 180_000 }, async () => {
    if (!claude) throw new Error("no client");
    console.info(await approvesByWord(claude));
  });

  it("knows in a group what is said to it and what to a colleague", { timeout: 300_000 }, async () => {
    if (!claude) throw new Error("no client");
    console.info(await knowsWhomAGroupSpeaksTo(claude));
  });

  it("tells a request for a page from news that speaks of one", { timeout: 300_000 }, async () => {
    if (!claude) throw new Error("no client");
    console.info(await knowsWhichPage(claude));
  });

  it("speaks of pages in a conversation: a post for one, and one that is added", {
    timeout: 300_000,
  }, async () => {
    if (!claude) throw new Error("no client");
    console.info(await speaksOfPages(claude));
  });

  it("tells a request for another language from news that speaks of a people", {
    timeout: 300_000,
  }, async () => {
    if (!claude) throw new Error("no client");
    console.info(await knowsWhatIsAsked(claude));
  });

  it("translates a post into Turkish and English, and has it read against the original", {
    timeout: 600_000,
  }, async () => {
    if (!claude) throw new Error("no client");
    console.info(await translatesAPost(claude));
  });

  it("writes what people say in a clip as lines in another language", { timeout: 600_000 }, async () => {
    if (!claude) throw new Error("no client");
    console.info(await subtitlesAClip(claude));
  });

  // What was understood of a page, and the samples drawn of it, are kept to be looked at.
  it("writes a page's identity down from its logo, a post and a few words", {
    timeout: 600_000,
  }, async () => {
    if (!claude) throw new Error("no client");
    const renderer = await createLocalRenderer(loadRendererConfig({}));
    onTestFinished(() => renderer.close());
    const keep = process.env.RELSPOT_LIVE_KEEP || undefined;
    console.info(
      await addsAPage({ provider: claude, renderer, model: config.claude.models.understand, keep }),
    );
  });

  // The steps of a montage, each on the model the bot would ask: what was told is printed.
  it("makes a montage of two clips and a picture, and changes it as a sentence says", {
    timeout: 900_000,
  }, async () => {
    if (!claude) throw new Error("no client");
    const renderer = await createLocalRenderer(loadRendererConfig({}));
    onTestFinished(() => renderer.close());
    const report = await cutsAMontage({
      provider: claude,
      renderer,
      model: config.claude.models.story,
      keep: process.env.RELSPOT_LIVE_KEEP || undefined,
    });
    console.info(report);
  });

  // How long a video becomes: by what the material has to say, and by the editor's word.
  it("tells a long interview at length, and in two minutes where two are asked for", {
    timeout: 900_000,
  }, async () => {
    if (!claude) throw new Error("no client");
    console.info(await tellsAtLength({ provider: claude, model: config.claude.models.story }));
  });

  // The designer on the model in use: what it took is printed, request by request.
  it("designs a new style for a sample request: checked and drawn in every size within the rounds", {
    timeout: 1_500_000,
  }, async () => {
    if (!claude) throw new Error("no client");
    const renderer = await createLocalRenderer(loadRendererConfig({}));
    onTestFinished(() => renderer.close());
    const report = await designsANewStyle({
      provider: claude,
      renderer,
      model: config.claude.models.design,
      // Where CI names a folder, what was designed is kept there to be looked at.
      keep: process.env.RELSPOT_LIVE_KEEP || undefined,
    });
    console.info(report);
  });
});
