import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { appendFile, cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { JobSpec, MediaItem, Piece } from "@relspot/core";
import sharp from "sharp";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { JobCancelledError } from "../src/cancel.ts";
import { loadRendererConfig } from "../src/config.ts";
import { type JobResult, type RenderProgress, renderJob } from "../src/job-runner.ts";
import { MediaError } from "../src/media.ts";
import { createLocalRenderer } from "../src/port.ts";
import { connectRenderer } from "../src/remote.ts";
import type { RenderDeps } from "../src/render-image.ts";
import { renderVideo, renderVideoStill } from "../src/render-video.ts";
import { startRendererServer } from "../src/server.ts";
import { probeVideo } from "../src/video-probe.ts";
import { cli } from "./helpers/cli.ts";
import { frameAt, loudnessOf, makeClip, pixelAt, probeOutput } from "./helpers/clips.ts";
import { makeDeps } from "./helpers/deps.ts";
import { makeJob } from "./helpers/jobs.ts";
import { fixtures, repoBrand } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

const run = promisify(execFile);
const clipItem = (id: string): MediaItem => ({ id, kind: "video", file: `${id}.mp4` });
const moving = (patch: Partial<Piece> = {}): Piece => ({
  id: "p1",
  templateId: "moving",
  fields: { headline: "Headline" },
  media: { main: [{ mediaId: "v1" }] },
  sizes: ["1:1"],
  ...patch,
});
const job = (pieces: Piece[], media: MediaItem[] = [clipItem("v1")]): JobSpec => ({
  version: 1,
  media,
  pieces,
});
const limits = { maxPixels: 7680 * 4320, timeoutMs: 60_000 };

let deps: RenderDeps;
beforeAll(async () => {
  deps = await makeDeps({ concurrency: 2 });
});

/** Renders one size of the moving fixture over the job's clip, as the job runner would. */
async function one(
  dir: string,
  given: RenderDeps = deps,
  patch: Partial<Parameters<typeof renderVideo>[1]> = {},
): Promise<Awaited<ReturnType<typeof renderVideo>> & { out: string }> {
  const template = given.catalog.get("moving");
  if (!template) throw new Error("the fixture is missing");
  const video = await probeVideo(dir, clipItem("v1"), limits);
  const out = path.join(dir, "output", "one.mp4");
  await mkdir(path.dirname(out), { recursive: true });
  const done = await renderVideo(given, {
    jobDir: dir,
    template,
    piece: moving(),
    size: "1:1",
    media: [video],
    quality: "final",
    out,
    ...patch,
  });
  return { ...done, out };
}

describe("one clip at one size", () => {
  it("writes the final clip and clears its frames away", async () => {
    const dir = await makeJob(job([moving()]), { clip: { seconds: 3 } });
    const done = await one(dir);
    expect(done).toMatchObject({ width: 1080, height: 1080, lowResolution: false, limited: false });
    expect(done.durationSec).toBeCloseTo(3, 1);
    const facts = await probeOutput(done.out);
    expect([facts.width, facts.height, facts.frames, facts.audioCodec]).toEqual([1080, 1080, 90, "aac"]);
    expect(await readdir(path.join(dir, "work")).catch(() => [])).toEqual([]);
  });

  it("clears away the frames a killed render of the same piece and size left behind", async () => {
    const dir = await makeJob(job([moving()]), { clip: { seconds: 1 } });
    const work = path.join(dir, "work");
    for (const left of ["frames-p1-1x1-final", "frames-p1-1x1-final-Ab3dEf"]) {
      await mkdir(path.join(work, left), { recursive: true });
      await writeFile(path.join(work, left, "f-000000.png"), "old");
    }
    // Another piece's frames, and another quality's, are not this render's to remove.
    await mkdir(path.join(work, "frames-p10-1x1-final-Zz9"), { recursive: true });
    await mkdir(path.join(work, "frames-p1-1x1-preview-Zz9"), { recursive: true });
    await one(dir);
    expect((await readdir(work)).sort()).toEqual(["frames-p1-1x1-preview-Zz9", "frames-p10-1x1-final-Zz9"]);
  });

  it("writes a clip whose frames come at uneven times at a steady rate, and a slow one at twice its own", async () => {
    // A screen recording timed by a clock of 60: about eighteen frames a second on average.
    const screen = await makeJob(job([moving()]), { clip: { fps: "60", uneven: true, seconds: 2 } });
    const steady = await probeOutput((await one(screen)).out);
    expect(steady.frameRate).toBe("60/1");
    expect(steady.frames).toBeGreaterThan(105);

    const slow = await makeJob(job([moving()]), { clip: { fps: "15", seconds: 2 } });
    const doubled = await probeOutput((await one(slow)).out);
    expect([doubled.frameRate, doubled.frames]).toEqual(["30/1", 60]);
  });

  it("writes twice the size when it is set to and the footage has the pixels", async () => {
    const big = { ...deps, config: { ...deps.config, video: { ...deps.config.video, scale: 2 as const } } };
    const dir = await makeJob(job([moving()]), { clip: { width: 3840, height: 2160, seconds: 1 } });
    const done = await one(dir, big);
    expect([done.width, done.height, done.lowResolution]).toEqual([2160, 2160, false]);
    const facts = await probeOutput(done.out);
    expect([facts.width, facts.height]).toEqual([2160, 2160]);
  });

  it("stays at the base size for footage that has not the pixels for twice it", async () => {
    const big = { ...deps, config: { ...deps.config, video: { ...deps.config.video, scale: 2 as const } } };
    const dir = await makeJob(job([moving()]), { clip: { seconds: 1 } });
    const done = await one(dir, big);
    // 1280x720 covers its place, 1080x540, with pixels to spare: nothing to warn of.
    expect([done.width, done.height, done.lowResolution]).toEqual([1080, 1080, false]);
  });

  it("says when the footage has fewer pixels than its place", async () => {
    const dir = await makeJob(job([moving()]), { clip: { width: 640, height: 360, seconds: 1 } });
    const done = await one(dir);
    expect([done.width, done.height, done.lowResolution]).toEqual([1080, 1080, true]);
  });

  it("holds the file under a size limit", async () => {
    const dir = await makeJob(job([moving()]), { clip: { noisy: true, seconds: 3 } });
    const done = await one(dir, deps, { maxFileBytes: 1_200_000 });
    expect(done.limited).toBe(true);
    expect((await probeOutput(done.out)).bytes).toBeLessThanOrEqual(1_200_000);
  });

  it("refuses a clip that is too long for the limit before a frame is drawn", async () => {
    const dir = await makeJob(job([moving()]), { clip: { noisy: true, seconds: 3 } });
    const heard: number[] = [];
    // 600 kB over three seconds leave 1.1 Mbit/s: 1080x1080 is worth 1.4 at the least.
    const error = await one(dir, deps, {
      maxFileBytes: 600_000,
      onProgress: (part) => heard.push(part),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MediaError);
    expect(error).toMatchObject({ code: "too_large", mediaId: "v1", maxSec: 2 });
    expect(heard).toEqual([]);
    expect(existsSync(path.join(dir, "work"))).toBe(false);
    expect(existsSync(path.join(dir, "output", "one.mp4"))).toBe(false);
  });

  it("counts what a design adds after the footage: in the file's length, its size and its refusal", async () => {
    const given = deps.catalog.get("moving");
    if (!given) throw new Error("the fixture is missing");
    const motion = { inSec: 1.5, outSec: 1, tailSec: 2 };
    const template = { ...given, manifest: { ...given.manifest, motion } };
    const dir = await makeJob(job([moving()]), { clip: { noisy: true, seconds: 3 } });
    const done = await one(dir, deps, { template });
    expect(done.durationSec).toBe(5);
    expect((await probeOutput(done.out)).frames).toBe(150);
    // 1.25 MB take five seconds at 1.4 Mbit/s and its sound, less the two that the design adds.
    const small = await one(dir, deps, { template, maxFileBytes: 1_250_000 });
    expect((await probeOutput(small.out)).bytes).toBeLessThanOrEqual(1_250_000);
    const error = await one(dir, deps, { template, maxFileBytes: 900_000 }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "too_large", mediaId: "v1", maxSec: 1 });
    expect((error as Error).message).toContain("the clip is 3 s long");
    // The same clip under the same limit is taken by a design without a tail.
    expect((await one(dir, deps, { maxFileBytes: 900_000 })).durationSec).toBe(3);
  });

  it("writes the base size when the limit cannot take twice it", async () => {
    const big = { ...deps, config: { ...deps.config, video: { ...deps.config.video, scale: 2 as const } } };
    const dir = await makeJob(job([moving()]), { clip: { width: 3840, height: 2160, seconds: 1 } });
    // 520 kB over one second leave 3 Mbit/s: enough for 1080x1080, not for 2160x2160.
    const done = await one(dir, big, { maxFileBytes: 520_000 });
    expect([done.width, done.height]).toEqual([1080, 1080]);
    expect((await probeOutput(done.out)).bytes).toBeLessThanOrEqual(520_000);
  });

  it("writes a still with the design at rest over a frame of the clip", async () => {
    const dir = await makeJob(job([moving()]), { clip: { seconds: 3 } });
    const template = deps.catalog.get("moving");
    if (!template) throw new Error("the fixture is missing");
    const video = await probeVideo(dir, clipItem("v1"), limits);
    const out = path.join(dir, "output", "still.jpg");
    await mkdir(path.dirname(out), { recursive: true });
    const done = await renderVideoStill(deps, {
      jobDir: dir,
      template,
      piece: moving(),
      size: "1:1",
      media: [video],
      quality: "preview",
      out,
    });
    expect(done).toEqual({ width: 1080, height: 1080, lowResolution: false });
    const { data, info } = await sharp(out).raw().toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual([1080, 1080]);
    const at = (x: number, y: number): [number, number, number] => {
      const i = (y * info.width + x) * info.channels;
      return [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0];
    };
    // The box is where it rests, in the brand's red; the clip's left band is red, its right band blue.
    const [r, g, b] = at(300, 698);
    expect([Math.abs(r - 246) < 8, Math.abs(g - 75) < 8, Math.abs(b - 48) < 8]).toEqual([true, true, true]);
    expect(at(60, 300)[0]).toBeGreaterThan(200);
    expect(at(1020, 300)[2]).toBeGreaterThan(200);
    expect(await readdir(path.join(dir, "work")).catch(() => [])).toEqual([]);
  });
});

describe("clips of several requests", () => {
  it("are rendered one at a time, a preview ahead of the finals that wait", async () => {
    const dir = await makeJob(job([moving()]), { clip: { seconds: 1 } });
    const template = deps.catalog.get("moving");
    if (!template) throw new Error("the fixture is missing");
    const video = await probeVideo(dir, clipItem("v1"), limits);
    await mkdir(path.join(dir, "output"), { recursive: true });
    const log: string[] = [];
    const render = (name: string, quality: "preview" | "final"): Promise<unknown> => {
      let started = false;
      return renderVideo(deps, {
        jobDir: dir,
        template,
        piece: moving({ id: name }),
        size: "1:1",
        media: [video],
        quality,
        out: path.join(dir, "output", `${name}.mp4`),
        onProgress: () => {
          if (!started) log.push(`start ${name}`);
          started = true;
        },
      }).then(() => log.push(`end ${name}`));
    };
    const a = render("a", "final");
    await vi.waitFor(() => expect(log).toEqual(["start a"]), { timeout: 10_000, interval: 5 });
    await Promise.all([a, render("b", "final"), render("c", "preview")]);
    expect(log).toEqual(["start a", "end a", "start c", "end c", "start b", "end b"]);
  });
});

describe("a job with a clip", () => {
  it("renders a clip shorter than the design's motion, with the design at rest", async () => {
    const dir = await makeJob(job([moving({ sizes: ["1:1"] })]), { clip: { seconds: 0.5 } });
    const final = await renderJob(deps, dir, { quality: "final" });
    expect(final.failures).toEqual([]);
    expect(final.outputs[0]).toMatchObject({ kind: "video", durationSec: 0.5 });
    const file = path.join(dir, "output/final/p1-1x1.mp4");
    expect((await probeOutput(file)).frames).toBe(15);
    // The box rests where it ends, from the first frame on.
    const first = await pixelAt(file, 0, 300, 698);
    expect([first[0] > 220, first[1] < 110, first[2] < 90]).toEqual([true, true, true]);
    const preview = await renderJob(deps, dir, { quality: "preview" });
    expect(preview.failures).toEqual([]);
    expect(preview.outputs.map((o) => o.kind)).toEqual(["image", "video"]);
  });

  it("writes no sound for a clip that has none", async () => {
    const dir = await makeJob(job([moving()]), { clip: { seconds: 1, audio: false } });
    const result = await renderJob(deps, dir, { quality: "final" });
    expect(result.failures).toEqual([]);
    expect((await probeOutput(path.join(dir, "output/final/p1-1x1.mp4"))).audioCodec).toBeUndefined();
  });

  it("renders the final clip at every size, and says how far each has come", async () => {
    const dir = await makeJob(job([moving({ sizes: ["9:16", "1:1"] })]));
    const steps: RenderProgress[] = [];
    const result = await renderJob(deps, dir, { quality: "final", onProgress: (p) => steps.push(p) });
    expect(result).toMatchObject({ ok: true, quality: "final", failures: [] });
    expect(result.outputs).toEqual([
      {
        pieceId: "p1",
        size: "9:16",
        file: "output/final/p1-9x16.mp4",
        width: 1080,
        height: 1920,
        lowResolution: true,
        kind: "video",
        durationSec: 2,
        limited: false,
        took: { drawSec: expect.any(Number), encodeSec: expect.any(Number) },
      },
      {
        pieceId: "p1",
        size: "1:1",
        file: "output/final/p1-1x1.mp4",
        width: 1080,
        height: 1080,
        lowResolution: false,
        kind: "video",
        durationSec: 2,
        limited: false,
        took: { drawSec: expect.any(Number), encodeSec: expect.any(Number) },
      },
    ]);
    for (const output of result.outputs) {
      const facts = await probeOutput(path.join(dir, output.file));
      expect([facts.width, facts.height, facts.frames]).toEqual([output.width, output.height, 60]);
    }
    expect(steps.at(-1)).toEqual({ done: 2, total: 2 });
    expect(steps.some((p) => p.part !== undefined && p.part > 0 && p.part < 1)).toBe(true);
    // How far a step has come only ever grows.
    const first = steps.filter((p) => p.done === 0 && p.part !== undefined).map((p) => p.part as number);
    expect(first).toEqual([...first].sort((a, b) => a - b));
    expect(JSON.parse(readFileSync(path.join(dir, "output/final/result.json"), "utf8"))).toEqual(result);
    expect(readdirSync(path.join(dir, "output/final")).sort()).toEqual([
      "p1-1x1.mp4",
      "p1-9x16.mp4",
      "result.json",
    ]);
  });

  it("previews it as a still for each size and one moving clip as large as the final", async () => {
    const dir = await makeJob(job([moving({ sizes: ["9:16", "1:1"] })]), { clip: { fps: "60" } });
    const steps: RenderProgress[] = [];
    const result = await renderJob(deps, dir, { quality: "preview", onProgress: (p) => steps.push(p) });
    expect(result.failures).toEqual([]);
    expect(result.outputs.map((o) => [o.kind, o.size, o.file, o.width, o.height])).toEqual([
      ["image", "9:16", "output/preview/p1-9x16.jpg", 1080, 1920],
      ["image", "1:1", "output/preview/p1-1x1.jpg", 1080, 1080],
      ["video", "9:16", "output/preview/p1-9x16.mp4", 1080, 1920],
    ]);
    const still = await sharp(path.join(dir, "output/preview/p1-9x16.jpg")).metadata();
    expect([still.format, still.width, still.height]).toEqual(["jpeg", 1080, 1920]);
    const facts = await probeOutput(path.join(dir, "output/preview/p1-9x16.mp4"));
    expect([facts.width, facts.height, facts.frameRate, facts.audioCodec]).toEqual([
      1080,
      1920,
      "60/1",
      "aac",
    ]);
    expect(result.outputs[2]).toMatchObject({ durationSec: 2, limited: false });
    expect(steps.at(-1)).toEqual({ done: 3, total: 3 });
  });

  it("says once that the stills are written, before the clip is begun", async () => {
    const dir = await makeJob(job([moving({ sizes: ["9:16", "1:1"] })]), { clip: { seconds: 1 } });
    const steps: (RenderProgress & { there?: boolean[] })[] = [];
    const result = await renderJob(deps, dir, {
      quality: "preview",
      onProgress: (p) =>
        steps.push({
          ...p,
          ...(p.stills && { there: p.stills.map((o) => existsSync(path.join(dir, o.file))) }),
        }),
    });
    const told = steps.filter((p) => p.stills !== undefined);
    expect(told).toHaveLength(1);
    expect(told[0]?.stills).toEqual(result.outputs.slice(0, 2));
    expect(told[0]?.there).toEqual([true, true]);
    expect(steps.findIndex((p) => p.stills !== undefined)).toBeLessThan(
      steps.findIndex((p) => p.part !== undefined),
    );
  });

  it("does not say so of stills that are not all there, of pictures alone, or of a check", async () => {
    const heard = async (spec: JobSpec, quality: "preview" | "check" | "final"): Promise<number> => {
      const steps: RenderProgress[] = [];
      const dir = await makeJob(spec, { clip: { seconds: 1 } });
      await renderJob(deps, dir, { quality, onProgress: (p) => steps.push(p) });
      return steps.filter((p) => p.stills !== undefined).length;
    };
    const long = { headline: "A very long headline ".repeat(60) };
    expect(await heard(job([moving({ fields: long })]), "preview")).toBe(0);
    expect(await heard(job([moving()]), "check")).toBe(0);
    expect(await heard(job([moving()]), "final")).toBe(0);
    const picture = moving({ media: { main: [{ mediaId: "m1" }] } });
    expect(await heard(job([picture], [{ id: "m1", kind: "image", file: "m1.jpg" }]), "preview")).toBe(0);
  });

  describe("after its preview", () => {
    const two = (patch: Partial<Piece> = {}): JobSpec => job([moving({ sizes: ["1:1", "4:5"], ...patch })]);
    const bytes = (dir: string, file: string): Promise<Buffer> => readFile(path.join(dir, "output", file));
    /** The sizes of a final render for which frames were drawn, counted by the step in hand. */
    const finals = async (dir: string, given = deps): Promise<{ result: JobResult; drawn: number[] }> => {
      const drawn = new Set<number>();
      const result = await renderJob(given, dir, {
        quality: "final",
        onProgress: (p) => {
          if (p.part !== undefined) drawn.add(p.done);
        },
      });
      return { result, drawn: [...drawn] };
    };

    it("is that preview at its size, and is rendered at the others", async () => {
      const dir = await makeJob(two(), { clip: { seconds: 1 } });
      const preview = await renderJob(deps, dir, { quality: "preview" });
      const { result, drawn } = await finals(dir);
      expect(result.ok).toBe(true);
      expect((await bytes(dir, "final/p1-1x1.mp4")).equals(await bytes(dir, "preview/p1-1x1.mp4"))).toBe(
        true,
      );
      expect(drawn).toEqual([1]);
      const shown = preview.outputs.find((output) => output.kind === "video");
      expect(result.outputs[0]).toEqual({
        ...shown,
        file: "output/final/p1-1x1.mp4",
        took: { drawSec: 0, encodeSec: 0 },
      });
      expect(result.outputs[1]?.took?.drawSec).toBeGreaterThan(0);
      // Nothing half written is left beside them, and the preview is still there.
      expect(readdirSync(path.join(dir, "output/final")).sort()).toEqual([
        "p1-1x1.mp4",
        "p1-4x5.mp4",
        "result.json",
      ]);
      expect(existsSync(path.join(dir, "output/preview/p1-1x1.mp4"))).toBe(true);
    });

    it("does not wait for the clip of another request that is being made", async () => {
      const dir = await makeJob(two({ sizes: ["1:1"] }), { clip: { seconds: 1 } });
      await renderJob(deps, dir, { quality: "preview" });
      let release: () => void = () => {};
      const busy = deps.clipTurns.run(() => new Promise<void>((resolve) => (release = resolve)));
      const { result, drawn } = await finals(dir);
      release();
      await busy;
      expect([result.ok, drawn]).toEqual([true, []]);
    });

    it("is rendered anew when the text, the clip, the size limit or the preview's file is another", async () => {
      const dir = await makeJob(two({ sizes: ["1:1"] }), { clip: { seconds: 1 } });
      const again = async (change: () => Promise<unknown>, given = deps): Promise<number[]> => {
        await writeFile(path.join(dir, "job.json"), JSON.stringify(two({ sizes: ["1:1"] })));
        await renderJob(given, dir, { quality: "preview" });
        await change();
        return (await finals(dir, given)).drawn;
      };
      expect(await again(async () => {})).toEqual([]);
      const text = two({ sizes: ["1:1"], fields: { headline: "Another" } });
      expect(await again(() => writeFile(path.join(dir, "job.json"), JSON.stringify(text)))).toEqual([0]);
      const clip = path.join(dir, "input", "v1.mp4");
      expect(await again(() => makeClip(clip, { width: 1280, height: 720, seconds: 1.5 }))).toEqual([0]);
      const shown = path.join(dir, "output/preview/p1-1x1.mp4");
      expect(await again(() => writeFile(shown, "half a file"))).toEqual([0]);
    });

    it("is rendered anew when the design has changed under the same name", async () => {
      const root = await tempDir("relspot-templates-");
      await cp(path.join(fixtures, "moving"), path.join(root, "moving"), { recursive: true });
      const given = await makeDeps({ roots: [root] });
      const dir = await makeJob(two({ sizes: ["1:1"] }), { clip: { seconds: 1 } });
      await renderJob(given, dir, { quality: "preview" });
      await appendFile(path.join(root, "moving", "style.css"), "\n/* another design */\n");
      expect((await finals(dir, given)).drawn).toEqual([0]);
    });

    it("is rendered anew when previews are set to be lighter than finals", async () => {
      const light = await makeDeps({ env: { RELSPOT_VIDEO_PREVIEW_CRF: "30" } });
      const dir = await makeJob(two({ sizes: ["1:1"] }), { clip: { seconds: 1 } });
      await renderJob(light, dir, { quality: "preview" });
      expect((await finals(dir, light)).drawn).toEqual([0]);
    });

    it("has the sound of a final in its preview already", async () => {
      const dir = await makeJob(two({ sizes: ["1:1"] }), { clip: { seconds: 4 } });
      await renderJob(deps, dir, { quality: "preview" });
      expect(Math.abs((await loudnessOf(path.join(dir, "output/preview/p1-1x1.mp4"))) + 14)).toBeLessThan(
        1.5,
      );
    });
  });

  it("renders a piece of pictures and a piece with a clip, each by its kind", async () => {
    const spec = job(
      [
        moving(),
        {
          id: "p2",
          templateId: "rt-basic",
          fields: { headline: "A picture" },
          media: { main: [{ mediaId: "m1" }] },
          sizes: ["1:1"],
        },
      ],
      [clipItem("v1"), { id: "m1", kind: "image", file: "m1.jpg" }],
    );
    const result = await renderJob(deps, await makeJob(spec, { clip: { seconds: 1 } }), { quality: "final" });
    expect(result.failures).toEqual([]);
    expect(result.outputs.map((o) => [o.pieceId, o.kind, path.extname(o.file)])).toEqual([
      ["p1", "video", ".mp4"],
      ["p2", "image", ".jpg"],
    ]);
    expect(result.outputs[1]).not.toHaveProperty("durationSec");
  });

  it("refuses a clip on a template that takes pictures only, and renders the rest", async () => {
    const spec = job([
      {
        id: "p0",
        templateId: "rt-own-text",
        fields: { headline: "A clip where a picture goes" },
        media: { main: [{ mediaId: "v1" }] },
        sizes: ["9:16"],
      },
      moving(),
    ]);
    const result = await renderJob(deps, await makeJob(spec, { clip: { seconds: 1 } }), { quality: "final" });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([
      expect.objectContaining({ pieceId: "p0", code: "unsupported_media_kind", details: ["v1"] }),
    ]);
    expect(result.outputs.map((o) => o.pieceId)).toEqual(["p1"]);
  });

  it("refuses a piece with two clips", async () => {
    const two = moving({ media: { main: [{ mediaId: "v1" }, { mediaId: "v2" }] } });
    const result = await renderJob(
      deps,
      await makeJob(job([two], [clipItem("v1"), clipItem("v2")]), { clip: { seconds: 1 } }),
      { quality: "final" },
    );
    expect(result.failures.map((f) => f.code)).toEqual(["invalid_piece"]);
  });

  it("names a clip that cannot be read", async () => {
    const dir = await makeJob(job([moving()]), { without: ["v1"] });
    await writeFile(path.join(dir, "input", "v1.mp4"), "not a clip");
    const result = await renderJob(deps, dir, { quality: "final" });
    expect(result.failures).toEqual([
      expect.objectContaining({
        pieceId: "p1",
        code: "media_error",
        details: { mediaId: "v1", code: "corrupt" },
      }),
    ]);
  });

  it("refuses at the preview a clip whose finals the limit cannot take, and draws nothing", async () => {
    const dir = await makeJob(job([moving({ sizes: ["9:16", "1:1"] })]), {
      clip: { noisy: true, seconds: 3 },
    });
    const seen: RenderProgress[] = [];
    // 1.05 MB over three seconds leave 2 Mbit/s: enough for 1080x1080, not for 1080x1920.
    for (const quality of ["preview", "final"] as const) {
      const result = await renderJob(deps, dir, {
        quality,
        maxFileBytes: 1_050_000,
        onProgress: (p) => seen.push(p),
      });
      expect(result.ok).toBe(false);
      expect(result.outputs).toEqual([]);
      expect(result.failures).toEqual([
        expect.objectContaining({
          pieceId: "p1",
          size: "9:16",
          code: "media_error",
          details: { mediaId: "v1", code: "too_large", maxSec: 2 },
        }),
      ]);
      expect(readdirSync(path.join(dir, "output", quality))).toEqual(["result.json"]);
    }
    expect(seen.at(-1)).toEqual({ done: 2, total: 2 });
    expect(existsSync(path.join(dir, "work"))).toBe(false);
  });

  it("holds every clip under the size limit it is given", async () => {
    const dir = await makeJob(job([moving()]), { clip: { noisy: true, seconds: 3 } });
    const result = await renderJob(deps, dir, { quality: "final", maxFileBytes: 1_200_000 });
    expect(result.outputs[0]).toMatchObject({ kind: "video", limited: true });
    expect((await probeOutput(path.join(dir, "output/final/p1-1x1.mp4"))).bytes).toBeLessThanOrEqual(
      1_200_000,
    );
  });

  it("stops in the middle of a clip when the render is cancelled, and leaves nothing half written", async () => {
    const dir = await makeJob(job([moving({ sizes: ["9:16", "1:1"] })]), { clip: { seconds: 4 } });
    const stop = new AbortController();
    const rendering = renderJob(deps, dir, {
      quality: "final",
      signal: stop.signal,
      onProgress: (p) => {
        if (p.part !== undefined && p.part > 0.5) stop.abort();
      },
    });
    await expect(rendering).rejects.toBeInstanceOf(JobCancelledError);
    expect(readdirSync(path.join(dir, "output/final"))).toEqual([]);
    expect(await readdir(path.join(dir, "work")).catch(() => [])).toEqual([]);
    expect(existsSync(path.join(dir, "output/final/result.json"))).toBe(false);
  });
});

describe("clips through the renderer service", () => {
  it("reports how far a clip has come, honours the size limit, and stops FFmpeg when the caller leaves", async () => {
    const dataDir = await tempDir("relspot-data-");
    const jobDir = path.join(dataDir, "jobs", "1");
    await mkdir(path.join(jobDir, "input"), { recursive: true });
    await makeClip(path.join(jobDir, "input", "v1.mp4"), {
      noisy: true,
      width: 1280,
      height: 720,
      seconds: 3,
    });
    await writeFile(path.join(jobDir, "job.json"), JSON.stringify(job([moving()])));
    const local = await createLocalRenderer(
      loadRendererConfig({
        RELSPOT_TEMPLATE_ROOTS: fixtures,
        RELSPOT_BRAND_DIR: repoBrand,
        RELSPOT_RENDER_CONCURRENCY: "2",
        RELSPOT_VIDEO_PRESET: "ultrafast",
        ...(process.env.RELSPOT_CHROMIUM_PATH
          ? { RELSPOT_CHROMIUM_PATH: process.env.RELSPOT_CHROMIUM_PATH }
          : {}),
      }),
    );
    onTestFinished(() => local.close());
    const server = await startRendererServer({
      service: local,
      dataDir,
      version: "1.0.0",
      host: "127.0.0.1",
      port: 0,
    });
    onTestFinished(() => server.close());
    const remote = await connectRenderer({ url: server.url, version: "1.0.0" });

    const seen: RenderProgress[] = [];
    const result: JobResult = await remote.render(jobDir, "final", {
      maxFileBytes: 1_200_000,
      onProgress: (p) => seen.push(p),
    });
    expect(result.outputs[0]).toMatchObject({
      kind: "video",
      limited: true,
      file: "output/final/p1-1x1.mp4",
    });
    expect(seen.some((p) => p.part !== undefined && p.part > 0 && p.part < 1)).toBe(true);
    expect(seen.at(-1)).toEqual({ done: 1, total: 1 });

    // The caller leaves while the clip is being encoded.
    const stop = new AbortController();
    const again = remote.render(jobDir, "final", {
      signal: stop.signal,
      onProgress: (p) => {
        if (p.part !== undefined && p.part > 0.45) stop.abort();
      },
    });
    await expect(again).rejects.toBeInstanceOf(JobCancelledError);
    const gone = async (): Promise<boolean> =>
      (await run("pgrep", ["-f", `ffmpeg.*${jobDir}`]).then(
        (found) => found.stdout.trim(),
        () => "",
      )) === "";
    const until = Date.now() + 3000;
    while (!(await gone()) && Date.now() < until) await new Promise((wake) => setTimeout(wake, 100));
    expect(await gone()).toBe(true);
  });
});

describe("the command line", () => {
  it("renders a job with a clip and prints the file", async () => {
    const dir = await makeJob(job([moving()]), { clip: { seconds: 1 } });
    const ran = await cli(["job", dir], {
      RELSPOT_TEMPLATE_ROOTS: fixtures,
      RELSPOT_VIDEO_PRESET: "ultrafast",
    });
    expect(ran.stderr).toBe("");
    expect(ran.exitCode).toBe(0);
    expect(ran.stdout).toContain("output/final/p1-1x1.mp4  1080x1080  1.0 s");
    expect((await frameAt(path.join(dir, "output/final/p1-1x1.mp4"), 0.5)).width).toBe(1080);
  });
});
