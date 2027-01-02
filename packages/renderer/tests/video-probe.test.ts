import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { MediaItem } from "@relspot/core";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { loadRendererConfig } from "../src/config.ts";
import { MediaError } from "../src/media.ts";
import { createLocalRenderer } from "../src/port.ts";
import { probeVideo, snapshotVideo } from "../src/video-probe.ts";
import { type ClipOptions, makeClip } from "./helpers/clips.ts";
import { makeImage } from "./helpers/images.ts";
import { fixtures, repoBrand } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

const limits = { maxPixels: 7680 * 4320, timeoutMs: 60_000 };
let jobDir: string;

/** Writes a clip into the job's input folder and names it as a media item. */
async function clip(name: string, opts: ClipOptions = {}): Promise<MediaItem> {
  await makeClip(path.join(jobDir, "input", name), opts);
  return { id: name.replace(/\..*$/, ""), kind: "video", file: name };
}

beforeAll(async () => {
  jobDir = await tempDir("relspot-probe-");
  await mkdir(path.join(jobDir, "input"));
});

describe("reading a clip", () => {
  it("reads size, length, rate and sound", async () => {
    const video = await probeVideo(jobDir, await clip("plain.mp4"), limits);
    expect(video).toMatchObject({
      id: "plain",
      kind: "video",
      width: 1920,
      height: 1080,
      fps: { num: 30, den: 1 },
      hasAudio: true,
      hdr: false,
      matrix: "bt709",
    });
    expect(video.durationSec).toBeCloseTo(2, 1);
    expect(video.file).toBe(path.join(jobDir, "input", "plain.mp4"));
  });

  it("reads a clip a phone recorded sideways as upright", async () => {
    const video = await probeVideo(jobDir, await clip("sideways.mp4", { rotate: 90 }), limits);
    expect([video.width, video.height]).toEqual([1080, 1920]);
  });

  it("keeps a turn of 180 degrees as it is", async () => {
    const video = await probeVideo(jobDir, await clip("upside.mp4", { rotate: 180, seconds: 1 }), limits);
    expect([video.width, video.height]).toEqual([1920, 1080]);
  });

  it("keeps a fractional rate as a fraction", async () => {
    const video = await probeVideo(
      jobDir,
      await clip("ntsc.mp4", { fps: "30000/1001", width: 640, height: 360 }),
      limits,
    );
    expect(video.fps).toEqual({ num: 30000, den: 1001 });
  });

  it("knows the clock of a clip whose frames come at uneven times", async () => {
    const uneven = await probeVideo(
      jobDir,
      await clip("screen.mp4", { fps: "60", uneven: true, width: 640, height: 360, seconds: 2 }),
      limits,
    );
    expect(uneven.fps).toEqual({ num: 2160, den: 113 });
    expect(uneven.clockFps).toEqual({ num: 60, den: 1 });
    const even = await probeVideo(jobDir, await clip("even.mp4", { width: 640, height: 360 }), limits);
    expect(even.clockFps).toBeUndefined();
  });

  it("knows a clip without sound", async () => {
    const video = await probeVideo(
      jobDir,
      await clip("mute.mp4", { audio: false, width: 640, height: 360 }),
      limits,
    );
    expect(video.hasAudio).toBe(false);
  });

  it("knows HDR footage", async () => {
    const video = await probeVideo(
      jobDir,
      await clip("hdr.mp4", { hdr: true, width: 640, height: 360, seconds: 1 }),
      limits,
    );
    expect(video.hdr).toBe(true);
    expect(video.matrix).toBe("bt2020");
  });

  it("reads a small clip that does not say how its colours are stored as players do", async () => {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const file = path.join(jobDir, "input", "untagged.mp4");
    await promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=gray:size=320x240:rate=25:duration=0.4",
      "-pix_fmt",
      "yuv420p",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      file,
    ]);
    const small = await probeVideo(jobDir, { id: "untagged", kind: "video", file: "untagged.mp4" }, limits);
    expect(small.matrix).toBe("bt601");
  });

  it("reads WebM", async () => {
    const video = await probeVideo(
      jobDir,
      await clip("web.webm", { format: "webm", width: 640, height: 360, seconds: 1 }),
      limits,
    );
    expect([video.width, video.height]).toEqual([640, 360]);
    expect(video.durationSec).toBeCloseTo(1, 1);
    expect(video.hasAudio).toBe(true);
  });
});

describe("what is not a clip", () => {
  const refused = async (item: MediaItem): Promise<string> => {
    const error = await probeVideo(jobDir, item, limits).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MediaError);
    return (error as MediaError).code;
  };

  it("refuses a playlist that points at another file", async () => {
    await clip("target.mp4", { width: 320, height: 240, seconds: 1 });
    await writeFile(
      path.join(jobDir, "input", "list.mp4"),
      "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\ntarget.mp4\n#EXT-X-ENDLIST\n",
    );
    expect(await refused({ id: "list", kind: "video", file: "list.mp4" })).toBe("corrupt");
  });

  it("refuses a script that names other files", async () => {
    await writeFile(path.join(jobDir, "input", "script.mp4"), "ffconcat version 1.0\nfile target.mp4\n");
    expect(await refused({ id: "script", kind: "video", file: "script.mp4" })).toBe("corrupt");
  });

  it("refuses text under a clip's name as damaged, and under another name as not a clip", async () => {
    await writeFile(path.join(jobDir, "input", "words.mp4"), "not a clip at all\n".repeat(50));
    await writeFile(path.join(jobDir, "input", "words.bin"), "not a clip at all\n".repeat(50));
    expect(await refused({ id: "words", kind: "video", file: "words.mp4" })).toBe("corrupt");
    expect(await refused({ id: "words", kind: "video", file: "words.bin" })).toBe("unsupported");
  });

  it("refuses a file that holds sound only", async () => {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    await promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=duration=1",
      "-c:a",
      "aac",
      path.join(jobDir, "input", "sound.mp4"),
    ]);
    expect(await refused({ id: "sound", kind: "video", file: "sound.mp4" })).toBe("unsupported");
  });

  it("refuses a file that is not there, and one outside the input folder", async () => {
    expect(await refused({ id: "gone", kind: "video", file: "gone.mp4" })).toBe("missing");
    await writeFile(path.join(jobDir, "secret.mp4"), "x");
    expect(await refused({ id: "out", kind: "video", file: "../secret.mp4" })).toBe("outside");
  });

  it("refuses a clip with more pixels than the machine is set to read", async () => {
    const item = await clip("big.mp4", { width: 640, height: 360, seconds: 1 });
    const error = await probeVideo(jobDir, item, { ...limits, maxPixels: 640 * 360 - 1 }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(MediaError);
    expect((error as MediaError).code).toBe("too_large");
    expect((error as MediaError).message).toContain("RELSPOT_VIDEO_MAX_PIXELS");
  });
});

describe("the picture a model is shown of a clip", () => {
  it("puts three moments of an upright clip side by side", async () => {
    const video = await probeVideo(
      jobDir,
      await clip("tall.mp4", { width: 1080, height: 1920, seconds: 1 }),
      limits,
    );
    await snapshotVideo(jobDir, video, { edge: 1568, file: "work/snap-tall.jpg", timeoutMs: 60_000 });
    const meta = await sharp(path.join(jobDir, "work/snap-tall.jpg")).metadata();
    expect(meta.format).toBe("jpeg");
    // Three frames across, each a whole number of pixels wide: the edge, give or take two.
    expect(meta.width).toBeGreaterThan(1565);
    expect(meta.width).toBeLessThan(1571);
    expect(meta.width / 3 / meta.height).toBeCloseTo(1080 / 1920, 2);
  });

  it("stacks three moments of a wide clip", async () => {
    const video = await probeVideo(jobDir, { id: "plain", kind: "video", file: "plain.mp4" }, limits);
    await snapshotVideo(jobDir, video, { edge: 1568, file: "work/snap-plain.jpg", timeoutMs: 60_000 });
    const meta = await sharp(path.join(jobDir, "work/snap-plain.jpg")).metadata();
    expect(meta.height).toBeGreaterThan(1565);
    expect(meta.height).toBeLessThan(1571);
    expect(meta.width / (meta.height / 3)).toBeCloseTo(1920 / 1080, 2);
  });

  it("shows a sideways clip upright", async () => {
    const video = await probeVideo(jobDir, { id: "sideways", kind: "video", file: "sideways.mp4" }, limits);
    await snapshotVideo(jobDir, video, { edge: 900, file: "work/snap-sideways.jpg", timeoutMs: 60_000 });
    const meta = await sharp(path.join(jobDir, "work/snap-sideways.jpg")).metadata();
    // Upright: three across.
    expect(meta.width).toBeGreaterThan(896);
    expect(meta.width).toBeLessThan(904);
    expect(meta.height).toBeGreaterThan(500);
  });

  it("shows HDR footage in ordinary colours", async () => {
    const mean = async (id: string, opts: ClipOptions): Promise<number[]> => {
      const video = await probeVideo(
        jobDir,
        await clip(`${id}.mp4`, { width: 640, height: 360, seconds: 1, ...opts }),
        limits,
      );
      await snapshotVideo(jobDir, video, { edge: 900, file: `work/snap-${id}.jpg`, timeoutMs: 60_000 });
      const stats = await sharp(path.join(jobDir, `work/snap-${id}.jpg`)).stats();
      return stats.channels.map((channel) => channel.mean);
    };
    const ordinary = await mean("same-sdr", {});
    const hdr = await mean("same-hdr", { hdr: true });
    // The same picture, recorded both ways, looks alike: neither washed out nor dark.
    for (let channel = 0; channel < 3; channel++) {
      expect(Math.abs((hdr[channel] ?? 0) - (ordinary[channel] ?? 0))).toBeLessThan(40);
    }
  });

  it("takes a clip of a single frame's length", async () => {
    const video = await probeVideo(
      jobDir,
      await clip("blink.mp4", { width: 640, height: 360, seconds: 0.1 }),
      limits,
    );
    await snapshotVideo(jobDir, video, { edge: 600, file: "work/snap-blink.jpg", timeoutMs: 60_000 });
    const height = (await sharp(path.join(jobDir, "work/snap-blink.jpg")).metadata()).height;
    expect(height).toBeGreaterThan(596);
    expect(height).toBeLessThan(604);
  });
});

describe("inspection by the renderer", () => {
  it("answers for pictures and clips, each by its kind", async () => {
    const dir = await tempDir("relspot-inspect-");
    await mkdir(path.join(dir, "input"));
    await makeImage(path.join(dir, "input", "p.jpg"), 800, 600);
    await makeClip(path.join(dir, "input", "c.mp4"), { width: 640, height: 360, seconds: 1 });
    await writeFile(path.join(dir, "input", "bad.mp4"), "nothing");
    const renderer = await createLocalRenderer(
      loadRendererConfig({
        RELSPOT_TEMPLATE_ROOTS: fixtures,
        RELSPOT_BRAND_DIR: repoBrand,
        ...(process.env.RELSPOT_CHROMIUM_PATH
          ? { RELSPOT_CHROMIUM_PATH: process.env.RELSPOT_CHROMIUM_PATH }
          : {}),
      }),
    );
    try {
      const seen = await renderer.inspect(dir, [
        { id: "p", kind: "image", file: "p.jpg" },
        { id: "c", kind: "video", file: "c.mp4" },
        { id: "bad", kind: "video", file: "bad.mp4" },
      ]);
      expect(seen[0]).toEqual({
        id: "p",
        ok: true,
        kind: "image",
        width: 800,
        height: 600,
        snapshot: "work/snap-p.jpg",
      });
      expect(seen[1]).toMatchObject({
        id: "c",
        ok: true,
        kind: "video",
        width: 640,
        height: 360,
        snapshot: "work/snap-c.jpg",
        hasAudio: true,
      });
      expect((seen[1] as { durationSec: number }).durationSec).toBeCloseTo(1, 1);
      expect(seen[2]).toMatchObject({ id: "bad", ok: false, code: "corrupt" });
      expect((await sharp(path.join(dir, "work/snap-c.jpg")).metadata()).format).toBe("jpeg");
    } finally {
      await renderer.close();
    }
  });
});
