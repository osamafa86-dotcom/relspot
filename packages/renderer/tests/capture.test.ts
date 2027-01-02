import { copyFile, link, mkdir, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { Piece } from "@relspot/core";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { JobCancelledError } from "../src/cancel.ts";
import { captureOverlay, type OverlayFrames } from "../src/capture.ts";
import type { PreparedVideo } from "../src/media.ts";
import { OverflowError, type RenderDeps, renderImage } from "../src/render-image.ts";
import { makeDeps } from "./helpers/deps.ts";
import { repoTemplates } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

const fps = { num: 30, den: 1 };
/** A clip of four seconds. Drawing the design layer never reads the footage. */
const video: PreparedVideo = {
  id: "m1",
  kind: "video",
  file: "/nowhere/clip.mp4",
  width: 1920,
  height: 1080,
  durationSec: 4,
  fps,
  hasAudio: true,
  hdr: false,
  matrix: "bt709",
};
const piece: Piece = {
  id: "p1",
  templateId: "moving",
  sizes: ["1:1"],
  fields: { headline: "Headline" },
  media: { main: [{ mediaId: "m1", fit: "contain" }] },
};

let deps: RenderDeps;
let whole: OverlayFrames;
const seen: [number, number][] = [];

async function capture(patch: Partial<Parameters<typeof captureOverlay>[1]> = {}): Promise<OverlayFrames> {
  const template = deps.catalog.get("moving");
  if (!template) throw new Error("the fixture is missing");
  return captureOverlay(deps, {
    template,
    piece,
    size: "1:1",
    media: [video],
    video,
    scale: 1,
    fps,
    dir: path.join(await tempDir("relspot-capture-"), "frames"),
    workers: 3,
    urgent: false,
    ...patch,
  });
}

const name = (frame: number): string => `f-${String(frame).padStart(6, "0")}.png`;

beforeAll(async () => {
  deps = await makeDeps();
  whole = await capture({ onFrame: (done, total) => seen.push([done, total]) });
}, 120_000);

describe("the design layer of a clip", () => {
  it("writes one picture for each frame of the clip, at the output's size", async () => {
    expect((await readdir(whole.dir)).sort()).toEqual(Array.from({ length: 120 }, (_, i) => name(i)));
    expect([whole.width, whole.height]).toEqual([1080, 1080]);
    for (const frame of [0, 40, 119]) {
      const meta = await sharp(path.join(whole.dir, name(frame))).metadata();
      expect([meta.width, meta.height, meta.hasAlpha]).toEqual([1080, 1080, true]);
    }
  });

  it("draws only the frames in which the page moves; the others are links to them", async () => {
    // The box and the text move from 1.0 to 1.5 s, the blur from 3 s to the end.
    expect(whole.plan.drawn).toHaveLength(51);
    const inodes = new Set<number>();
    for (let frame = 0; frame < 120; frame++) {
      inodes.add((await stat(path.join(whole.dir, name(frame)))).ino);
    }
    expect(inodes.size).toBe(51);
    expect(seen.at(-1)).toEqual([51, 51]);
    expect(seen).toHaveLength(51);
  });

  it("draws the same bytes with one page and with three", async () => {
    const single = await capture({ workers: 1 });
    for (let frame = 0; frame < 120; frame++) {
      const a = await readFile(path.join(whole.dir, name(frame)));
      const b = await readFile(path.join(single.dir, name(frame)));
      expect(a.equals(b), `frame ${frame}`).toBe(true);
    }
  });

  it("shows, in every frame, what drawing every frame would show", async () => {
    const every = await capture({ everyFrame: true });
    expect(every.plan.drawn).toHaveLength(120);
    for (let frame = 0; frame < 120; frame++) {
      const a = await sharp(path.join(whole.dir, name(frame)))
        .raw()
        .toBuffer();
      const b = await sharp(path.join(every.dir, name(frame)))
        .raw()
        .toBuffer();
      expect(a.equals(b), `frame ${frame}`).toBe(true);
    }
  });

  it("says how much the footage is blurred at each frame, in output pixels", async () => {
    expect(whole.blur).toHaveLength(120);
    expect(whole.blur[0]).toBe(0);
    expect(whole.blur[60]).toBe(0);
    // Half way through the last second: half of 20 px.
    expect(Math.abs((whole.blur[105] ?? 0) - 10)).toBeLessThan(1);
    expect(Math.abs((whole.blur[119] ?? 0) - 20)).toBeLessThan(1);
  });

  it("says where the footage goes, in output pixels", () => {
    expect(whole.slot).toEqual({
      slot: "main",
      mediaId: "m1",
      x: 0,
      y: 0,
      width: 1080,
      height: 540,
      fit: "contain",
      focusX: 0.5,
      focusY: 0.5,
      background: "#0000ff",
    });
  });

  it("draws a smaller layer for a preview", async () => {
    const half = await capture({ scale: 0.5 });
    expect([half.width, half.height]).toEqual([540, 540]);
    const meta = await sharp(path.join(half.dir, name(40))).metadata();
    expect([meta.width, meta.height]).toEqual([540, 540]);
    expect(half.slot).toMatchObject({ x: 0, y: 0, width: 540, height: 270 });
    expect(Math.abs((half.blur[105] ?? 0) - 5)).toBeLessThan(1);
  });

  it("draws into a folder that a killed render left behind as into an empty one", async () => {
    // The news design rests more than once over a clip of thirteen seconds: each rest is one picture
    // under many names, and an old folder's names must not be written through.
    const withNews = await makeDeps({ extraRoots: [repoTemplates] });
    const template = withNews.catalog.get("news");
    if (!template) throw new Error("the news template is missing");
    const clip: PreparedVideo = { ...video, durationSec: 13 };
    const input = {
      template,
      piece: {
        id: "p1",
        templateId: "news",
        sizes: ["1:1" as const],
        fields: { category: "World", headline: "Headline", highlight: "Highlight" },
        media: { main: [{ mediaId: "m1" }] },
      },
      size: "1:1" as const,
      media: [clip],
      video: clip,
      scale: 0.5,
      fps,
      workers: 3,
      urgent: false,
    };
    // What a render leaves when its process is killed: every frame a name of one old picture.
    const dir = path.join(await tempDir("relspot-capture-"), "frames");
    await mkdir(dir);
    await copyFile(path.join(whole.dir, name(0)), path.join(dir, name(0)));
    for (let frame = 1; frame < 500; frame++)
      await link(path.join(dir, name(0)), path.join(dir, name(frame)));

    const { plan } = await captureOverlay(withNews, { ...input, dir });
    // Thirteen seconds of footage and the 2.6 s the template adds, at 30 frames a second.
    const frames = 468;
    expect(plan.frames).toBe(frames);
    expect(plan.drawn.length).toBeGreaterThan(100);
    expect(await readdir(dir)).toHaveLength(frames);
    // Every frame is the picture it shows, and none is the old one, which was twice as wide.
    const inodes = await Promise.all(
      Array.from({ length: frames }, async (_, frame) => (await stat(path.join(dir, name(frame)))).ino),
    );
    expect(inodes.filter((inode, frame) => inode !== inodes[plan.shows[frame] as number])).toEqual([]);
    expect(new Set(inodes).size).toBe(plan.drawn.length);
    const widths = await Promise.all(
      Array.from({ length: frames }, async (_, frame) =>
        (await readFile(path.join(dir, name(frame)))).readUInt32BE(16),
      ),
    );
    expect(new Set(widths)).toEqual(new Set([540]));
  }, 120_000);

  it("stops when the render is cancelled, and leaves no page open", async () => {
    const stop = new AbortController();
    const dir = path.join(await tempDir("relspot-capture-"), "frames");
    const run = capture({
      dir,
      signal: stop.signal,
      onFrame: (done) => {
        if (done === 5) stop.abort();
      },
    });
    await expect(run).rejects.toBeInstanceOf(JobCancelledError);
    await deps.pool.run(async (browser) => {
      expect(browser.contexts()).toHaveLength(0);
    });
    expect(await stat(dir).catch(() => undefined)).toBeUndefined();
  });

  it("refuses text that does not fit, as a still render does", async () => {
    const long = { ...piece, fields: { headline: "A very long headline ".repeat(60) } };
    const still = await renderImage(deps, {
      piece: long,
      size: "1:1",
      media: [video],
      outFile: path.join(await tempDir("relspot-capture-"), "still.jpg"),
      scale: 1,
      format: "jpeg",
      jpegQuality: 90,
    }).catch((error: unknown) => error);
    const moving = await capture({ piece: long }).catch((error: unknown) => error);
    expect(still).toBeInstanceOf(OverflowError);
    expect(moving).toBeInstanceOf(OverflowError);
    expect((moving as OverflowError).issues).toEqual((still as OverflowError).issues);
  });

  it("refuses a template that has no place for the clip", async () => {
    const error = await capture({ piece: { ...piece, media: {} } }).catch((caught: unknown) => caught);
    expect(String(error)).toContain('has no place for the clip "m1"');
  });
});
