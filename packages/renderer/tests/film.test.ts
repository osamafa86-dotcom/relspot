import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { aloneCut, type JobSpec, type SoundRules } from "@relspot/core";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { enoughOf, exposedTogether, exposures } from "../src/film.ts";
import { renderJob } from "../src/job-runner.ts";
import type { RenderDeps } from "../src/render-image.ts";
import { clipUnder, fitSound } from "../src/sound.ts";
import { loadCatalog } from "../src/templates.ts";
import { frameAt, makeClip, probeOutput, volumeAt } from "./helpers/clips.ts";
import { makeDeps } from "./helpers/deps.ts";
import { tempDir } from "./helpers/temp.ts";

const FILM = {
  fps: 30,
  grain: 3,
  blur: { exposures: 3, shutter: 0.6, from: [[0, 0.2]], untilEnd: [[0.3, 0.1]] },
} as const;
const manifest = {
  id: "reel",
  name: "ريلز",
  description: "فيلم للاختبار",
  version: 1,
  kinds: ["image", "video"],
  sizes: ["1:1"],
  fields: [{ key: "headline", label: "العنوان", type: "text", required: true, maxChars: 40 }],
  media: [
    {
      slot: "main",
      accepts: ["image", "video"],
      min: 0,
      max: 1,
      fits: ["cover"],
      defaultFit: "cover",
    },
  ],
  motion: { inSec: 0.3, outSec: 0.3, fullSec: 5, tailSec: 0.4, aloneSec: 1 },
  film: FILM,
  sound: { calmFromSec: 0.3, calmUntilEndSec: 0.3 },
  example: { fields: { headline: "خبر" } },
};
/**
 * The footage, a white square at the right over it, another at the left from half a second on, and one
 * between them while the footage comes blurred.
 */
const page = `<!doctype html><html><head><link rel="stylesheet" href="/shared/base.css" />
<style>#footage{position:absolute;inset:0;width:100%;height:100%}b{position:absolute;top:0;width:300px;height:300px}</style>
<script src="scene.js" defer></script><script src="/shared/runtime.js" defer></script></head>
<body><div data-slot="main" style="position:absolute;inset:0"></div><img id="footage" />
<b style="right:0;background:#fff"></b><b id="late" style="left:0;background:#fff"></b><b id="soft" style="left:390px;background:#fff"></b></body></html>`;
const scene = `window.RELSPOT_FILM = {
  lay: async () => [],
  rest: () => 0.8,
  blur: (t) => (t >= 0.3 && t < 0.5 ? 8 : 0),
  moves: () => 2,
  draw: async (t, footage) => {
    const url = footage?.url;
    const img = document.getElementById("footage");
    img.style.display = url ? "" : "none";
    if (url) { img.src = url; await img.decode(); }
    document.getElementById("soft").style.opacity = footage?.soft ? 1 : 0;
    document.getElementById("late").style.opacity = t >= 0.5 ? 1 : 0;
  },
};`;

async function templateRoot(): Promise<string> {
  const root = await tempDir("relspot-film-");
  await mkdir(path.join(root, "reel"));
  await writeFile(path.join(root, "reel", "template.json"), JSON.stringify(manifest));
  await writeFile(path.join(root, "reel", "index.html"), page);
  await writeFile(path.join(root, "reel", "scene.js"), scene);
  return root;
}

describe("the instants of a frame", () => {
  const at = (sec: number) => exposures(FILM as never, sec, 1, { num: 30, den: 1 });
  it("is one where the film is calm, and several within the time its shutter is open where it is fast", () => {
    expect(at(0.5)).toEqual([0.5]);
    expect(at(0.1).map((sec) => Number(sec.toFixed(4)))).toEqual([0.1, 0.1067, 0.1133]);
    expect(at(0.72)).toHaveLength(3);
    expect(at(0.9)).toEqual([0.9]);
  });

  it("is no more of them than what moves needs, over the same time", () => {
    const five = [0, 1, 2, 3, 4];
    expect(enoughOf(five, 0.2)).toEqual([2]);
    expect(enoughOf(five, 1)).toEqual([0, 4]);
    expect(enoughOf(five, 2)).toEqual([0, 2, 4]);
    expect(enoughOf(five, 40)).toEqual(five);
  });

  it("is put together as light is, and not as the numbers of colours are", async () => {
    const plain = (background: string) =>
      sharp({ create: { width: 16, height: 16, channels: 3, background } })
        .png()
        .toBuffer();
    const both = await exposedTogether([await plain("#000"), await plain("#fff")]);
    const { channels } = await sharp(both).stats();
    for (const { mean } of channels) expect(Math.abs(mean - 186)).toBeLessThan(3);
  });
});

describe("a kept sound at another length", () => {
  const RATE = 48_000;
  const rules: SoundRules = { calmFromSec: 2, calmUntilEndSec: 2 };
  /** Every sample its own place, so that what is moved can be told. */
  const source = Float32Array.from(
    { length: 10 * RATE * 2 },
    (_, i) => 0.2 + Math.floor(i / 2) / (100 * RATE),
  );
  const side = (samples: Float32Array, sec: number) => samples[Math.round(sec * RATE) * 2] as number;

  it("is itself at its own length", () => {
    expect(fitSound(source, 10 * RATE, rules)).toBe(source);
  });

  it.each([7, 14, 40])("keeps its opening and its close, and is never silent between them: %i s", (sec) => {
    const fitted = fitSound(source, sec * RATE, rules);
    expect(fitted).toHaveLength(sec * RATE * 2);
    for (const t of [0, 1, 1.9]) expect(side(fitted, t)).toBe(side(source, t));
    for (const t of [0.01, 1, 1.9]) expect(side(fitted, sec - t)).toBe(side(source, 10 - t));
    for (let t = 0; t < sec - 0.01; t += 0.05) expect(side(fitted, t), `at ${t} s`).toBeGreaterThan(0.19);
  });

  it("has a clip's own sound give way to its opening and its close", () => {
    expect(clipUnder(20, rules)).toContain("(18.0000-t)");
  });
});

describe("a template that draws its videos whole", () => {
  let deps: RenderDeps;
  let root: string;
  beforeAll(async () => {
    root = await templateRoot();
    deps = await makeDeps({ roots: [root] });
  });

  const job = async (kind: "ground" | "clip") => {
    const dir = await tempDir("relspot-film-job-");
    await mkdir(path.join(dir, "input"));
    await makeClip(path.join(dir, "input", "g.mp4"), {
      width: 540,
      height: 540,
      seconds: 2,
      audio: kind === "clip",
    });
    await makeClip(path.join(dir, "input", "s.mp4"), {
      width: 64,
      height: 64,
      seconds: 1,
      audio: true,
    });
    const cut = aloneCut("alone-p1", 1, { mediaId: "g", clipSec: 2 }, FILM as never);
    const spec: JobSpec = {
      version: 1,
      media: [
        { id: "g", kind: "video", file: "g.mp4" },
        { id: "s", kind: "audio", file: "s.mp4" },
      ],
      ...(kind === "ground" ? { cuts: [cut] } : {}),
      pieces: [
        {
          id: "p1",
          templateId: "reel",
          lang: "ar",
          fields: { headline: "خبر" },
          media: { main: [{ mediaId: kind === "ground" ? cut.id : "g" }] },
          sound: { mediaId: "s" },
          sizes: ["1:1"],
        },
      ],
    };
    await writeFile(path.join(dir, "job.json"), JSON.stringify(spec));
    const made = await renderJob(deps, dir, { quality: "preview" });
    expect(made.failures).toEqual([]);
    return { dir, outputs: made.outputs, file: path.join(dir, made.outputs[1]?.file as string) };
  };

  it("is as long as it plays, over its ground, with the sound it was given", {
    timeout: 120_000,
  }, async () => {
    const { dir, outputs, file } = await job("ground");
    expect(outputs.map(({ kind }) => kind)).toEqual(["image", "video"]);
    const facts = await probeOutput(file);
    expect(facts.durationSec).toBeCloseTo(1, 1);
    expect(await volumeAt(file, 0.2, 0.6)).toBeGreaterThan(-40);
    const [early, late] = [await frameAt(file, 0.35), await frameAt(file, 0.75)];
    // The ground's own blue band, the square that is always there, and the one that comes.
    const [r = 0, , b = 0] = early.mean(900, 600, 120, 200);
    expect(b).toBeGreaterThan(r + 120);
    expect(Math.min(...early.mean(860, 20, 200, 200))).toBeGreaterThan(220);
    expect(Math.min(...early.mean(20, 20, 200, 200))).toBeLessThan(60);
    expect(Math.min(...late.mean(20, 20, 200, 200))).toBeGreaterThan(220);
    // Where the page blurs it, the ground comes blurred, and as sharp as it is where it does not.
    expect(Math.min(...early.mean(440, 20, 200, 200))).toBeGreaterThan(220);
    expect(Math.min(...late.mean(440, 20, 200, 200))).toBeLessThan(200);
    const [, , after = 0] = late.mean(900, 600, 120, 200);
    expect(Math.abs(after - b)).toBeLessThan(12);
    // Its picture is the instant the film calls its rest: the late square is there.
    const still = sharp(path.join(dir, outputs[0]?.file as string)).extract({
      left: 20,
      top: 20,
      width: 200,
      height: 200,
    });
    expect((await sharp(await still.toBuffer()).stats()).channels[2]?.mean).toBeGreaterThan(220);
  });

  it("plays its close after a clip, whose own sound is heard with the kept one", {
    timeout: 120_000,
  }, async () => {
    const { file } = await job("clip");
    const facts = await probeOutput(file);
    expect(facts.durationSec).toBeCloseTo(2.4, 2);
    expect(await volumeAt(file, 0.8, 0.6)).toBeGreaterThan(-40);
    // The clip's last frame stands under the close.
    const [r = 0, , b = 0] = (await frameAt(file, 2.25)).mean(900, 600, 120, 200);
    expect(b).toBeGreaterThan(r + 120);
    // Heard from one end to the other, with no stretch of it lost.
    for (const from of [0.1, 0.5, 1, 1.5, 2]) expect(await volumeAt(file, from, 0.3)).toBeGreaterThan(-40);
  });

  it("is a built-in one only, for it has a script of its own", async () => {
    const built = await tempDir("relspot-none-");
    const { problems, templates } = await loadCatalog([
      { dir: built, builtin: true },
      { dir: root, builtin: false },
    ]);
    expect(templates.size).toBe(0);
    expect(problems).toHaveLength(1);
  });
});
