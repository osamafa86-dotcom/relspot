import { execFile } from "node:child_process";
import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { Piece } from "@relspot/core";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { JobCancelledError } from "../src/cancel.ts";
import { captureOverlay, frameFile, type OverlayFrames } from "../src/capture.ts";
import {
  composeStill,
  composeVideo,
  type EncodeSettings,
  filterGraph,
  h264Level,
  leastRate,
  longestUnder,
  rateUnder,
} from "../src/compose.ts";
import { MediaError, type PreparedVideo } from "../src/media.ts";
import type { VideoSlot } from "../src/page.ts";
import type { RenderDeps } from "../src/render-image.ts";
import { probeVideo } from "../src/video-probe.ts";
import { type ClipOptions, frameAt, loudnessOf, makeClip, probeOutput, volumeAt } from "./helpers/clips.ts";
import { makeDeps } from "./helpers/deps.ts";
import { tempDir } from "./helpers/temp.ts";

const run = promisify(execFile);
const settings: EncodeSettings = {
  crf: 16,
  preset: "ultrafast",
  audioKbps: 256,
  loudness: -14,
  threads: 4,
  minKbps: 2500,
};
const piece: Piece = {
  id: "p1",
  templateId: "moving",
  sizes: ["1:1"],
  fields: { headline: "Headline" },
  media: { main: [{ mediaId: "m1", fit: "contain" }] },
};
/** The brand's accent, which the fixture's box is filled with. */
const RED = [246, 75, 48] as const;
/** Inside the fixture's box, which stands still from 1.5 s on: left 100, top 648, 400 by 100. */
const BOX = [300, 698] as const;

let deps: RenderDeps;
let jobDir: string;
let count = 0;

/** Writes a clip into the job's input folder and reads it as the renderer does. */
async function clip(opts: ClipOptions = {}): Promise<PreparedVideo> {
  const name = `clip-${++count}.${opts.format ?? "mp4"}`;
  await makeClip(path.join(jobDir, "input", name), opts);
  return probeVideo(
    jobDir,
    { id: "m1", kind: "video", file: name },
    { maxPixels: 7680 * 4320, timeoutMs: 60_000 },
  );
}

/** The fixture's design layer for a clip: 1080x1080, the clip's place is the upper half. */
async function layer(
  video: PreparedVideo,
  fps = video.fps,
  scale = 1,
  tailSec?: number,
): Promise<OverlayFrames> {
  const template = deps.catalog.get("moving");
  if (!template) throw new Error("the fixture is missing");
  const motion = { inSec: 1.5, outSec: 1, ...(tailSec === undefined ? {} : { tailSec }) };
  return captureOverlay(deps, {
    template: { ...template, manifest: { ...template.manifest, motion } },
    piece,
    size: "1:1",
    media: [video],
    video,
    scale,
    fps,
    dir: path.join(jobDir, "work", `frames-${++count}`),
    workers: 3,
    urgent: false,
  });
}

async function compose(
  video: PreparedVideo,
  frames: OverlayFrames,
  patch: Partial<Parameters<typeof composeVideo>[0]> & { slot?: Partial<VideoSlot> } = {},
): Promise<{ out: string; bytes: number; limited: boolean; durationSec: number }> {
  const { slot, ...rest } = patch;
  const out = path.join(jobDir, "output", `out-${++count}.mp4`);
  const done = await composeVideo({
    video,
    frames: slot ? { ...frames, slot: { ...frames.slot, ...slot } } : frames,
    out,
    settings,
    timeoutMs: 120_000,
    ...rest,
  });
  return { out, ...done };
}

const near = (colour: readonly number[], wanted: readonly number[], by: number): boolean =>
  colour.every((value, channel) => Math.abs(value - (wanted[channel] ?? 0)) <= by);

let wide: PreparedVideo;
let frames: OverlayFrames;
/** The colours of the test clip as a player shows them: its left band, its right band, its top left corner. */
let band: { red: number[]; blue: number[]; green: number[] };

beforeAll(async () => {
  deps = await makeDeps();
  jobDir = await tempDir("relspot-compose-");
  await mkdir(path.join(jobDir, "input"));
  await mkdir(path.join(jobDir, "output"));
  // 1920x1080, four seconds, 30 frames a second, with a tone.
  wide = await clip({ seconds: 4 });
  frames = await layer(wide);
  const source = await frameAt(wide.file, 2);
  band = {
    red: source.mean(100, 600, 40, 40),
    blue: source.mean(1780, 600, 40, 40),
    green: source.mean(100, 60, 40, 40),
  };
  // Three colours that cannot be taken for one another.
  expect(band.red[0]).toBeGreaterThan(200);
  expect(band.blue[2]).toBeGreaterThan(200);
  expect(band.green[1]).toBeGreaterThan(90);
}, 120_000);

describe("the design over the footage", () => {
  it("writes a clip that every platform takes", async () => {
    // The fastest preset writes a simpler stream than any preset that is used for publishing.
    const { out, bytes, limited, durationSec } = await compose(wide, frames, {
      settings: { ...settings, preset: "veryfast" },
    });
    const facts = await probeOutput(out);
    expect(facts).toMatchObject({
      videoCodec: "h264",
      profile: "High",
      pixFmt: "yuv420p",
      colorSpace: "bt709",
      width: 1080,
      height: 1080,
      frames: 120,
      frameRate: "30/1",
      audioCodec: "aac",
      sampleRate: 48000,
      channels: 2,
      faststart: true,
    });
    expect(Math.abs(facts.durationSec - 4)).toBeLessThanOrEqual(1 / 30 + 0.001);
    expect(bytes).toBe((await stat(out)).size);
    expect(limited).toBe(false);
    expect(durationSec).toBe(4);
    expect(await stat(`${out}.partial`).catch(() => undefined)).toBeUndefined();
  });

  it("keeps the design's colours and the footage's, and is black around the clip's place", async () => {
    const { out } = await compose(wide, frames);
    const frame = await frameAt(out, 2);
    expect(near(frame.mean(BOX[0] - 20, BOX[1] - 20, 40, 40), RED, 6)).toBe(true);
    // The clip is whole in its place: 960 wide from x 60. Its left fifth is red, its right fifth blue.
    expect(near(frame.mean(60 + 96 - 20, 300, 40, 40), band.red, 4)).toBe(true);
    expect(near(frame.mean(1020 - 96 - 20, 300, 40, 40), band.blue, 4)).toBe(true);
    // Its top left corner is green.
    expect(near(frame.mean(60 + 40, 30, 40, 40), band.green, 4)).toBe(true);
    // Under the clip's place, away from the design.
    expect(near(frame.mean(980, 580, 40, 40), [0, 0, 0], 3)).toBe(true);
  });

  it("shows footage that is whole on the colour of its place", async () => {
    const { out } = await compose(wide, frames);
    const frame = await frameAt(out, 2);
    expect(near(frame.mean(10, 250, 40, 40), [0, 0, 255], 6)).toBe(true);
    expect(near(frame.mean(1030, 250, 40, 40), [0, 0, 255], 6)).toBe(true);
  });

  it("shows footage that is whole on a blurred, darker copy of itself", async () => {
    const { out } = await compose(wide, frames, { slot: { fit: "contain-blur" } });
    const frame = await frameAt(out, 2);
    const [r, g, b] = frame.mean(10, 250, 40, 40);
    // The copy's left edge is the footage's red band, at three quarters of its brightness.
    expect(r).toBeGreaterThan(120);
    expect(r).toBeLessThan(215);
    expect(b).toBeLessThan(90);
    expect(g).toBeLessThan(90);
    expect(frame.variance(10, 250, 40, 40)).toBeLessThan(20);
    // The footage itself is as sharp as ever.
    expect(near(frame.mean(60 + 96 - 20, 300, 40, 40), band.red, 4)).toBe(true);
  });

  it("crops footage that covers its place around the focus", async () => {
    // Twice as wide as its place is: only half of it shows.
    const strip = await clip({ width: 1280, height: 320, seconds: 1 });
    const strips = await layer(strip);
    const left = await frameAt(
      (await compose(strip, strips, { slot: { fit: "cover", focusX: 0 } })).out,
      0.5,
    );
    expect(near(left.mean(40, 300, 40, 40), band.red, 4)).toBe(true);
    expect(near(left.mean(1000, 300, 40, 40), band.blue, 40)).toBe(false);
    const right = await frameAt(
      (await compose(strip, strips, { slot: { fit: "cover", focusX: 1 } })).out,
      0.5,
    );
    expect(near(right.mean(1000, 300, 40, 40), band.blue, 4)).toBe(true);
    expect(near(right.mean(40, 300, 40, 40), band.red, 40)).toBe(false);
  });

  it("blurs the footage when the design asks for it, and leaves the design sharp", async () => {
    const { out } = await compose(wide, frames);
    const sharp2 = await frameAt(out, 2);
    const late = await frameAt(out, 3.9);
    // A patch of the footage's grid.
    const before = sharp2.variance(440, 200, 120, 120);
    const after = late.variance(440, 200, 120, 120);
    expect(before).toBeGreaterThan(200);
    expect(after).toBeLessThan(before / 3);
    // The box's upper edge: red below it, black above.
    expect(near(late.mean(BOX[0], 652, 20, 6), RED, 8)).toBe(true);
    expect(near(late.mean(BOX[0], 638, 20, 6), [0, 0, 0], 4)).toBe(true);
  });

  it("lets the blur grow, instead of fading a blurred copy in over the sharp one", async () => {
    // The fixture's blur grows evenly over the last second, from 3 s on, to 20 pixels.
    const { out } = await compose(wide, frames);
    const grid = async (at: number) => (await frameAt(out, at)).variance(440, 200, 120, 120);
    const [before, early, middle] = [await grid(2.5), await grid(3.2), await grid(3.5)];
    // At a fifth of the way a faded copy would leave two thirds of the grid; four pixels of blur leave none.
    expect(early).toBeLessThan(before / 20);
    expect(middle).toBeLessThanOrEqual(early + 1);
  });

  it("blurs as far down as across while it grows", async () => {
    const { out } = await compose(wide, frames);
    // Down the red band, over the edge of the green corner above it: the rows between the two colours.
    const edge = async (at: number) => {
      const frame = await frameAt(out, at);
      const share = Array.from({ length: 200 }, (_, y) => {
        const [red] = frame.mean(75, 10 + y, 10, 1);
        return ((red ?? 0) - (band.green[0] ?? 0)) / ((band.red[0] ?? 0) - (band.green[0] ?? 0));
      });
      return share.filter((part) => part > 0.1 && part < 0.9).length;
    };
    // From a tenth to nine tenths an edge blurred by sigma takes 2.56 times sigma.
    const early = await edge(3.2);
    expect(early).toBeGreaterThan(6);
    expect(early).toBeLessThan(16);
    expect(await edge(3.9)).toBeGreaterThan(35);
  });

  it("turns a clip a phone recorded sideways upright", async () => {
    const phone = await clip({ rotate: 90, seconds: 1 });
    expect([phone.width, phone.height]).toEqual([1080, 1920]);
    // Where the green marker is once the clip is upright, as FFmpeg itself shows it.
    const upright = await frameAt(phone.file, 0.5);
    const corners = [
      [100, 100],
      [980, 100],
      [100, 1820],
      [980, 1820],
    ] as const;
    const marker = corners.findIndex(([x, y]) => near(upright.mean(x - 20, y - 20, 40, 40), band.green, 6));
    expect(marker).toBeGreaterThanOrEqual(0);
    const atTop = marker < 2;
    const { out } = await compose(phone, await layer(phone), {
      slot: { fit: "cover", focusY: atTop ? 0 : 1 },
    });
    const frame = await frameAt(out, 0.5);
    const x = marker % 2 === 0 ? 100 : 980;
    const y = atTop ? 100 : 440;
    expect(near(frame.mean(x - 20, y - 20, 40, 40), band.green, 4)).toBe(true);
    // The marker is in one corner only: the picture is neither mirrored nor stretched over the place.
    const across = marker % 2 === 0 ? 980 : 100;
    expect(near(frame.mean(across - 20, y - 20, 40, 40), band.green, 60)).toBe(false);
  });

  it("brings HDR footage to ordinary colours", async () => {
    const hdr = await clip({ hdr: true, width: 1280, height: 720, seconds: 1 });
    const plain = await clip({ width: 1280, height: 720, seconds: 1 });
    expect(hdr.hdr).toBe(true);
    const a = await compose(hdr, await layer(hdr), { slot: { fit: "cover" } });
    const b = await compose(plain, await layer(plain), { slot: { fit: "cover" } });
    expect((await probeOutput(a.out)).colorSpace).toBe("bt709");
    const one = (await frameAt(a.out, 0.5)).mean(440, 200, 200, 200);
    const other = (await frameAt(b.out, 0.5)).mean(440, 200, 200, 200);
    for (let channel = 0; channel < 3; channel++) {
      expect(Math.abs((one[channel] ?? 0) - (other[channel] ?? 0))).toBeLessThan(25);
    }
  });

  it("keeps the source's rate up to the output's", async () => {
    const sixty = await clip({ fps: "60", width: 640, height: 360, seconds: 1 });
    const sixties = await layer(sixty);
    const fast = await probeOutput((await compose(sixty, sixties)).out);
    expect([fast.frameRate, fast.frames]).toEqual(["60/1", 60]);

    // A clip of 120 frames a second is drawn and written at 60.
    const hundred = await clip({ fps: "120", width: 640, height: 360, seconds: 1 });
    const halved = await probeOutput((await compose(hundred, sixties)).out);
    expect([halved.frameRate, halved.frames]).toEqual(["60/1", 60]);

    const ntsc = await clip({ fps: "30000/1001", width: 640, height: 360, seconds: 1 });
    const kept = await probeOutput((await compose(ntsc, await layer(ntsc))).out);
    expect(kept.frameRate).toBe("30000/1001");
  });
});

describe("the sound", () => {
  it("writes none for a clip that has none", async () => {
    const mute = await clip({ audio: false, width: 640, height: 360, seconds: 1 });
    const facts = await probeOutput((await compose(mute, await layer(mute))).out);
    expect(facts.audioCodec).toBeUndefined();
    expect(facts.frames).toBe(30);
  });

  it("takes silence as it is", async () => {
    const quiet = await clip({ audio: "silent", width: 640, height: 360, seconds: 1 });
    const facts = await probeOutput((await compose(quiet, await layer(quiet))).out);
    expect(facts.audioCodec).toBe("aac");
  });

  it("brings the sound to the loudness it is set to", async () => {
    const source = await loudnessOf(wide.file);
    expect(source).toBeLessThan(-18);
    const { out } = await compose(wide, frames);
    expect(Math.abs((await loudnessOf(out)) - -14)).toBeLessThan(1.5);
  });

  it("leaves the sound as it came when loudness is off", async () => {
    const source = await loudnessOf(wide.file);
    const { loudness: _, ...asItCame } = settings;
    const { out } = await compose(wide, frames, { settings: asItCame });
    expect(Math.abs((await loudnessOf(out)) - source)).toBeLessThan(1);
  });
});

describe("a limit on the file's size", () => {
  let noisy: PreparedVideo;
  let noise: OverlayFrames;
  beforeAll(async () => {
    noisy = await clip({ noisy: true, width: 1280, height: 720, seconds: 4 });
    noise = await layer(noisy);
  }, 60_000);

  it("holds the file under the limit and says that it cost quality", async () => {
    const free = await compose(noisy, noise, { slot: { fit: "cover" } });
    expect(free.limited).toBe(false);
    expect(free.bytes).toBeGreaterThan(3_000_000);
    const held = await compose(noisy, noise, { slot: { fit: "cover" }, maxBytes: 1_500_000 });
    expect(held.bytes).toBeLessThanOrEqual(1_500_000);
    expect(held.bytes).toBeGreaterThan(700_000);
    expect(held.limited).toBe(true);
    expect((await probeOutput(held.out)).frames).toBe(120);
  });

  it("does not hold a file that is under the limit anyway", async () => {
    const { limited, bytes } = await compose(wide, frames, { maxBytes: 40_000_000 });
    expect(limited).toBe(false);
    expect(bytes).toBeLessThan(40_000_000);
  });

  it("writes a short clip with its sound under a limit far above what it needs", async () => {
    // What Telegram's cloud takes from a bot, and what a local Bot API server takes.
    const short = await clip({ seconds: 1, width: 640, height: 360 });
    const overlay = await layer(short);
    for (const maxBytes of [49 * 1024 * 1024, 1999 * 1024 * 1024]) {
      const done = await compose(short, overlay, { maxBytes });
      expect(done.limited).toBe(false);
      const { stdout } = await run("ffprobe", [
        "-v",
        "error",
        "-show_entries",
        "stream=codec_name",
        "-of",
        "csv=p=0",
        done.out,
      ]);
      expect(stdout.trim().split("\n")).toEqual(["h264", "aac"]);
    }
    const long = await compose(wide, frames, { maxBytes: 1999 * 1024 * 1024 });
    expect(long.limited).toBe(false);
  });

  it("spends what the limit allows when the clip needs more than that", async () => {
    // Noise needs far more than any limit gives: under a wide limit the file must come out
    // just under it, not far below.
    const free = await compose(noisy, noise, { slot: { fit: "cover" } });
    const maxBytes = Math.max(12_500_000, Math.round(free.bytes * 0.6));
    expect(free.bytes).toBeGreaterThan(maxBytes);
    const held = await compose(noisy, noise, { slot: { fit: "cover" }, maxBytes });
    expect(held.bytes).toBeLessThanOrEqual(maxBytes);
    expect(held.bytes).toBeGreaterThan(maxBytes * 0.7);
    expect(held.limited).toBe(true);
  });

  it("says the level its picture needs, whatever the limit and the scale", async () => {
    // 1080x1080 at 30 frames a second is level 3.2; twice the size is level 5.0.
    expect((await probeOutput((await compose(wide, frames)).out)).level).toBe(32);
    const wideLimit = await compose(wide, frames, { maxBytes: 1999 * 1024 * 1024 });
    expect((await probeOutput(wideLimit.out)).level).toBe(32);

    const short = await clip({ seconds: 1, width: 640, height: 360 });
    const doubled = await layer(short, short.fps, 2);
    expect([doubled.width, doubled.height]).toEqual([2160, 2160]);
    // A limit that allows 250 Mbit/s: more than level 5.0 says a stream may spend.
    const done = await compose(short, doubled, { maxBytes: 41_500_000 });
    expect(done.limited).toBe(false);
    expect((await probeOutput(done.out)).level).toBe(50);
  });

  it("knows the level of the sizes the bot writes", () => {
    const at = (rate: number) => ({ num: rate, den: 1 });
    expect(h264Level(540, 960, at(30))).toBe("3.1");
    expect(h264Level(1080, 1350, at(30))).toBe("4.0");
    expect(h264Level(1080, 1920, at(30))).toBe("4.0");
    expect(h264Level(1920, 1080, { num: 60_000, den: 1001 })).toBe("4.2");
    expect(h264Level(2160, 3840, at(30))).toBe("5.1");
    expect(h264Level(3840, 2160, at(60))).toBe("5.2");
    expect(h264Level(7680, 4320, at(60))).toBe("6.1");
    expect(h264Level(16_000, 9000, at(60))).toBeUndefined();
  });

  it("knows the least a picture is worth sending at, by its size", () => {
    expect(leastRate(1080, 1920, 2500)).toBe(2_500_000);
    expect(leastRate(1920, 1080, 2500)).toBe(2_500_000);
    expect(leastRate(1080, 1080, 2500)).toBe(1_406_250);
    expect(leastRate(540, 960, 2500)).toBe(625_000);
    expect(leastRate(2160, 3840, 2500)).toBe(10_000_000);
    // Never nothing, however small the picture or the setting.
    expect(leastRate(64, 64, 1)).toBe(50_000);
  });

  it("knows what a limit leaves for the picture, and lets the sound give way first", () => {
    // What Telegram's cloud takes from a bot.
    const cloud = 49 * 1024 * 1024;
    const short = rateUnder(cloud, 20, true, 256, 2_500_000);
    expect(short.audioKbps).toBe(256);
    expect(short.videoBps).toBeGreaterThan(15_000_000);
    // 256 kbit/s of sound would leave the picture of 140 seconds under its least.
    const long = rateUnder(cloud, 140, true, 256, 2_500_000);
    expect(long.audioKbps).toBe(128);
    expect(long.videoBps).toBeGreaterThan(2_500_000);
    expect(rateUnder(cloud, 200, true, 256, 2_500_000).videoBps).toBeLessThan(2_500_000);
  });

  it("knows the longest clip a limit takes", () => {
    const cloud = 49 * 1024 * 1024;
    expect(longestUnder(cloud, true, 2_500_000)).toBe(146);
    expect(rateUnder(cloud, 146, true, 256, 2_500_000).videoBps).toBeGreaterThanOrEqual(2_500_000);
    expect(rateUnder(cloud, 147, true, 256, 2_500_000).videoBps).toBeLessThan(2_500_000);
    expect(longestUnder(cloud, false, 2_500_000)).toBe(153);
    expect(longestUnder(cloud, true, 1_406_250)).toBe(250);
    // Under four seconds the encoder's buffer is a quarter of the clip.
    expect(longestUnder(1_050_000, true, 2_500_000)).toBe(2);
    expect(longestUnder(100_000, true, 2_500_000)).toBe(0);
  });

  it("refuses a limit that leaves the picture less than it is worth sending at", async () => {
    // 1080x1080 is worth 1.4 Mbit/s at the least; 600 kB over four seconds leave 0.8.
    const error = await compose(noisy, noise, { maxBytes: 600_000 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MediaError);
    expect(error).toMatchObject({ code: "too_large", mediaId: "m1", maxSec: 2 });
    // A machine that is set to send less takes it.
    const low = await compose(noisy, noise, {
      maxBytes: 600_000,
      settings: { ...settings, minKbps: 300 },
    });
    expect(low.bytes).toBeLessThanOrEqual(600_000);
    expect(low.limited).toBe(true);
  });

  it("refuses a limit that leaves the picture nothing", async () => {
    const error = await compose(noisy, noise, { maxBytes: 150_000 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MediaError);
    expect((error as MediaError).code).toBe("too_large");
    expect((error as MediaError).mediaId).toBe("m1");
  });
});

describe("a design that ends after the footage", () => {
  it("holds the footage's last frame under it, and the sound fades out with the footage", async () => {
    const short = await clip({ seconds: 2 });
    const longer = await layer(short, short.fps, 1, 1.5);
    expect(longer.plan.frames).toBe(105);
    const { out, durationSec } = await compose(short, longer);
    expect(durationSec).toBe(3.5);
    const facts = await probeOutput(out);
    expect(facts.frames).toBe(105);
    expect(Math.abs(facts.durationSec - 3.5)).toBeLessThanOrEqual(1 / 30 + 0.001);
    const held = await frameAt(out, 2.4);
    expect(near(held.mean(60 + 96 - 20, 300, 40, 40), band.red, 4)).toBe(true);
    expect(near(held.mean(1020 - 96 - 20, 300, 40, 40), band.blue, 4)).toBe(true);
    const loud = await Promise.all([1, 1.8, 2.2, 3.1].map((at) => volumeAt(out, at, 0.15)));
    expect(loud[0]).toBeGreaterThan(-25);
    expect(loud[1]).toBeLessThan((loud[0] ?? 0) - 3);
    expect(loud[1]).toBeGreaterThan(-40);
    expect(loud[2]).toBeLessThan(-60);
    expect(loud[3]).toBeLessThan(-60);
  });

  it("holds HDR footage and footage without sound just as well", async () => {
    const short = await clip({ seconds: 1, hdr: true, width: 1280, height: 720, audio: false });
    const { out } = await compose(short, await layer(short, short.fps, 1, 1.5));
    const facts = await probeOutput(out);
    expect(facts.frames).toBe(75);
    expect(facts.audioCodec).toBeUndefined();
    const [last, held] = [await frameAt(out, 0.9), await frameAt(out, 1.4)];
    expect(near(held.mean(140, 300, 40, 40), last.mean(140, 300, 40, 40), 3)).toBe(true);
  });

  it("leaves the sound of a design without a tail alone to its end", async () => {
    const { out } = await compose(wide, frames);
    expect(await volumeAt(out, 3.8, 0.15)).toBeGreaterThan(-25);
  });
});

describe("stopping", () => {
  it("stops at once when the render is cancelled, and leaves neither a process nor a file", async () => {
    const stop = new AbortController();
    const out = path.join(jobDir, "output", "cancelled.mp4");
    const slow = { ...settings, preset: "veryslow" };
    const started = Date.now();
    const error = await composeVideo({
      video: wide,
      frames,
      out,
      settings: slow,
      timeoutMs: 120_000,
      signal: stop.signal,
      onProgress: () => stop.abort(),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(JobCancelledError);
    expect(Date.now() - started).toBeLessThan(20_000);
    const running = await run("pgrep", ["-f", out]).then(
      (found) => found.stdout.trim(),
      () => "",
    );
    expect(running).toBe("");
    expect(await stat(out).catch(() => undefined)).toBeUndefined();
    expect(await stat(`${out}.partial`).catch(() => undefined)).toBeUndefined();
  });

  it("gives up a clip that takes longer than it is allowed", async () => {
    const error = await compose(wide, frames, { timeoutMs: 1 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MediaError);
    expect((error as MediaError).code).toBe("timeout");
    expect((error as MediaError).message).toContain("RELSPOT_VIDEO_PATIENCE");
  });
});

describe("a design that rests", () => {
  it.each([
    ["30", { num: 30, den: 1 }],
    ["30000/1001", { num: 30_000, den: 1001 }],
    ["60", { num: 60, den: 1 }],
  ])("shows each drawn picture for as long as it stands, to the frame, at %s", async (rate, fps) => {
    const footage = await clip({ seconds: 1, fps: rate });
    const total = 28;
    // Pictures stand for 7, 6, 1, 13 and 1 frames. Only those that were drawn are there.
    const drawn = [0, 7, 13, 14, 27];
    const colours = [
      [200, 30, 30],
      [30, 200, 30],
      [30, 30, 200],
      [200, 200, 30],
      [200, 30, 200],
    ];
    const dir = path.join(jobDir, "work", `rest-${++count}`);
    await mkdir(dir, { recursive: true });
    for (const [i, frame] of drawn.entries()) {
      const [r = 0, g = 0, b = 0] = colours[i] ?? [];
      await sharp({ create: { width: 320, height: 320, channels: 4, background: { r, g, b, alpha: 1 } } })
        .png()
        .toFile(path.join(dir, frameFile(frame)));
    }
    const shows = Array.from({ length: total }, (_, i) => drawn.findLast((frame) => frame <= i) ?? 0);
    const { out } = await compose(footage, {
      ...frames,
      dir,
      plan: { frames: total, fps, shows, drawn },
      blur: new Array<number>(total).fill(0),
      slot: { ...frames.slot, x: 0, y: 0, width: 320, height: 320 },
      width: 320,
      height: 320,
    });
    const raw = path.join(dir, "frames.rgb");
    await run("ffmpeg", [
      ...["-v", "error", "-i", out, "-vf", "scale=1:1:flags=area,format=rgb24"],
      ...["-fps_mode", "passthrough", "-f", "rawvideo", raw],
    ]);
    const pixels = await readFile(raw);
    expect(pixels.length).toBe(total * 3);
    // Which of the five a frame shows: the nearest. That a colour is exact is another test's matter.
    const far = (a: readonly number[], b: readonly number[]): number =>
      a.reduce((sum, value, channel) => sum + (value - (b[channel] ?? 0)) ** 2, 0);
    const seen = Array.from({ length: total }, (_, i) => {
      const shown = [...pixels.subarray(i * 3, i * 3 + 3)];
      const distances = colours.map((colour) => far(shown, colour));
      return drawn[distances.indexOf(Math.min(...distances))];
    });
    expect(seen).toEqual(shows);
  });
});

describe("one frame with the design over it", () => {
  it("writes a JPEG of the page's size with the footage in its place", async () => {
    const out = path.join(jobDir, "output", "still.jpg");
    await composeStill({
      video: wide,
      overlayPng: path.join(frames.dir, frameFile(60)),
      slot: frames.slot,
      width: frames.width,
      height: frames.height,
      scale: 1,
      atSec: 2,
      out,
      quality: 92,
      timeoutMs: 60_000,
    });
    const meta = await sharp(out).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(["jpeg", 1080, 1080]);
    const { data, info } = await sharp(out).raw().toBuffer({ resolveWithObject: true });
    const at = (x: number, y: number): number[] => {
      const i = (y * info.width + x) * info.channels;
      return [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0];
    };
    expect(near(at(BOX[0], BOX[1]), RED, 6)).toBe(true);
    expect(near(at(60 + 96, 300), band.red, 8)).toBe(true);
    expect(near(at(20, 250), [0, 0, 255], 8)).toBe(true);
    expect(near(at(1000, 600), [0, 0, 0], 4)).toBe(true);
  });

  it("shows the clip's last frame for an instant past its end", async () => {
    const out = path.join(jobDir, "output", "late.jpg");
    await composeStill({
      video: wide,
      overlayPng: path.join(frames.dir, frameFile(60)),
      slot: frames.slot,
      width: frames.width,
      height: frames.height,
      scale: 1,
      atSec: 99,
      out,
      quality: 92,
      timeoutMs: 60_000,
    });
    expect((await readFile(out)).length).toBeGreaterThan(10_000);
  });
});

describe("the filter graph", () => {
  const video: PreparedVideo = {
    id: "m1",
    kind: "video",
    file: "/nowhere/clip.mp4",
    width: 1920,
    height: 1080,
    durationSec: 4,
    fps: { num: 30, den: 1 },
    hasAudio: true,
    hdr: false,
    matrix: "bt709",
  };
  const slot: VideoSlot = {
    slot: "main",
    mediaId: "m1",
    x: 0,
    y: 0,
    width: 1080,
    height: 1920,
    fit: "cover",
    focusX: 0.5,
    focusY: 0.5,
    background: "#112233",
  };
  const base = {
    video,
    slot,
    width: 1080,
    height: 1920,
    scale: 1,
    fps: { num: 30, den: 1 },
    as: "video" as const,
  };

  it("neither pads nor draws a ground for footage that covers the whole page", () => {
    const graph = filterGraph(base);
    expect(graph).not.toContain("pad=");
    expect(graph).not.toContain("color=c=");
    // 1920x1080 covers 1080x1920 at 3414x1920, cropped around its middle.
    expect(graph).toContain("scale=3414:1920:");
    expect(graph).toContain("crop=1080:1920:1167:0");
  });

  it("pads a place that is smaller than the page, at its place", () => {
    const graph = filterGraph({ ...base, slot: { ...slot, y: 300, height: 608 } });
    expect(graph).toContain("pad=1080:1920:0:300:color=black");
  });

  it("draws the ground of footage that is whole in the place's own colour", () => {
    const graph = filterGraph({ ...base, slot: { ...slot, fit: "contain" } });
    expect(graph).toContain("color=c=0x112233:s=1080x1920:r=30/1");
    expect(graph).toContain("overlay=0:656:");
  });

  it("tone-maps HDR footage after bringing it to the size it is needed at", () => {
    const graph = filterGraph({
      ...base,
      video: { ...video, width: 3840, height: 2160, hdr: true, matrix: "bt2020" },
    });
    expect(graph).toMatch(
      /^sws_flags=[^;]+;\[0:v\]fps=fps=30\/1:start_time=0,scale=3414:1920:flags=lanczos,zscale=/,
    );
    expect(graph).toContain("tonemap=tonemap=hable");
    expect(graph).toContain("in_color_matrix=bt709");
  });

  it("reads footage with the matrix it was stored with", () => {
    expect(filterGraph({ ...base, video: { ...video, matrix: "bt601" } })).toContain("in_color_matrix=bt601");
  });

  it("crops an odd size to an even one for the encoder, and not for a still", () => {
    const odd = { ...base, width: 540, height: 675, slot: { ...slot, width: 540, height: 675 } };
    expect(filterGraph(odd)).toContain("crop=540:674:0:0,format=yuv420p");
    const { fps: _, ...single } = odd;
    const still = filterGraph({ ...single, as: "still" });
    expect(still).not.toContain("crop=540:674");
    expect(still).toContain("format=rgb24[v]");
    expect(still).not.toContain("fps=");
  });

  it("maps the sound only when there is some", () => {
    expect(filterGraph(base)).not.toContain("[a]");
    expect(filterGraph({ ...base, audio: "aresample=48000" })).toContain("[0:a:0]aresample=48000[a]");
  });
});
