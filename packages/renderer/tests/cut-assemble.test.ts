import { execFile } from "node:child_process";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { type Cut, cutFrames, type Scene } from "@relspot/core";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { JobCancelledError } from "../src/cancel.ts";
import { assembleCut, cutPicture } from "../src/cut/assemble.ts";
import { along, cropPath, growthOf } from "../src/cut/framing.ts";
import { soundMiB } from "../src/cut/mix.ts";
import { memoryOf, reading, type Taken } from "../src/cut/scene-file.ts";
import { FfmpegError } from "../src/ffmpeg.ts";
import { type CutSource, type PreparedVideo, prepareImage } from "../src/media.ts";
import { probeVideo } from "../src/video-probe.ts";
import { frameAt, makeClip, probeOutput, volumeAt } from "./helpers/clips.ts";
import { makeSound, scenePicture, speaking } from "./helpers/footage.ts";
import { tempDir } from "./helpers/temp.ts";

const run = promisify(execFile);
const limits = { maxPixels: 7680 * 4320, timeoutMs: 60_000 };
const frame = { width: 360, height: 640 };
const fps = { num: 25, den: 1 };

/** Six seconds, each of one colour, with a tone that is a step higher each second. */
const COLOURS = ["red", "lime", "blue", "yellow", "cyan", "magenta"] as const;
const RGB: Record<(typeof COLOURS)[number], [number, number, number]> = {
  red: [255, 0, 0],
  lime: [0, 255, 0],
  blue: [0, 0, 255],
  yellow: [255, 255, 0],
  cyan: [0, 255, 255],
  magenta: [255, 0, 255],
};
async function makeColours(file: string): Promise<void> {
  const inputs = COLOURS.flatMap((colour) => ["-f", "lavfi", "-i", `color=c=${colour}:s=640x360:r=25:d=1`]);
  const graph = `${COLOURS.map((_, i) => `[${i}:v]`).join("")}concat=n=6:v=1:a=0,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p[v]`;
  await run("ffmpeg", [
    ...["-v", "error", "-nostdin", "-y", ...inputs],
    ...["-f", "lavfi", "-i", "aevalsrc=exprs='0.3*sin(2*PI*(300+200*floor(t))*t)':s=48000:d=6"],
    ...["-filter_complex", graph, "-map", "[v]", "-map", "6:a", "-c:a", "aac", "-b:a", "160k"],
    ...["-c:v", "libx264", "-crf", "8", "-preset", "ultrafast", "-colorspace", "bt709"],
    ...["-color_primaries", "bt709", "-color_trc", "bt709", file],
  ]);
}

let input: string;
let sources: Map<string, CutSource>;
let jobDir: string;
beforeAll(async () => {
  jobDir = await tempDir("relspot-cut-");
  input = path.join(jobDir, "input");
  await mkdir(input, { recursive: true });
  await Promise.all([
    makeColours(path.join(input, "colours.mp4")),
    makeClip(path.join(input, "bands.mp4"), {
      width: 1280,
      height: 720,
      seconds: 4,
      fps: "25",
      audio: false,
    }),
    scenePicture(3, 1200, 900).then((png) => writeFile(path.join(input, "photo.png"), png)),
    makeClip(path.join(input, "phone.mov"), {
      ...{ width: 720, height: 1280, seconds: 2, fps: "30", hdr: true },
    }),
    makeSound(path.join(input, "talk.wav"), 8, speaking([[2, 6]])),
    makeSound(path.join(input, "music.wav"), 5, "0.25*sin(2*PI*90*t)"),
  ]);
  sources = new Map<string, CutSource>([
    ["m1", await probeVideo(jobDir, { id: "m1", kind: "video", file: "colours.mp4" }, limits)],
    ["m2", await probeVideo(jobDir, { id: "m2", kind: "video", file: "bands.mp4" }, limits)],
    [
      "m3",
      await prepareImage({ id: "m3", kind: "image", file: "photo.png" }, jobDir, {
        ...limits,
        maxEdge: 4096,
      }),
    ],
    ["m4", { id: "m4", kind: "audio", file: path.join(input, "talk.wav"), durationSec: 8 }],
    ["m5", { id: "m5", kind: "audio", file: path.join(input, "music.wav"), durationSec: 5 }],
    ["m6", await probeVideo(jobDir, { id: "m6", kind: "video", file: "phone.mov" }, limits)],
  ]);
}, 60_000);

const assemble = (cut: Cut, more: Partial<Parameters<typeof assembleCut>[3]> = {}) =>
  assembleCut(jobDir, cut, sources, { ...frame, jobs: 2, threads: 2, timeoutMs: 120_000, ...more });
const scene = (
  id: string,
  mediaId: string,
  inSec: number,
  outSec: number,
  more: Partial<Scene> = {},
): Scene => ({
  id,
  mediaId,
  inSec,
  outSec,
  ...more,
});
/** How far apart two colours are, 0..255 in the channel that differs most. */
const apart = (a: readonly number[], b: readonly number[]): number =>
  Math.max(...a.map((value, i) => Math.abs(value - (b[i] as number))));
const middle = async (file: string, atSec: number): Promise<[number, number, number]> =>
  (await frameAt(file, atSec)).mean(170, 310, 20, 20);

describe("the path of a crop", () => {
  const cover = { width: 1138, height: 640 };
  it("rests in the middle without a focus, and never leaves the footage", () => {
    expect(cropPath({ inSec: 0 }, cover, frame)).toEqual([{ at: 0, x: 389, y: 0 }]);
    expect(cropPath({ inSec: 0, focus: [{ at: 0, x: 0.02, y: 0.5 }] }, cover, frame)).toEqual([
      { at: 0, x: 0, y: 0 },
    ]);
  });
  it("counts its points in the scene's own time, and holds still for a small difference", () => {
    const focus = [
      { at: 10, x: 0.3, y: 0.5 },
      { at: 11, x: 0.305, y: 0.5 },
      { at: 12, x: 0.8, y: 0.5 },
    ];
    expect(cropPath({ inSec: 10, speed: 2, focus }, cover, frame).map((key) => key.at)).toEqual([0, 1]);
  });
  it("is one number for a crop that stands", () => {
    expect(along([{ at: 0, x: 12, y: 3 }], "x")).toBe("12");
  });
  it("moves in on a picture slowly, and not without end", () => {
    expect(growthOf(4)).toBeGreaterThan(0.04);
    expect(growthOf(60)).toBeLessThanOrEqual(0.12);
  });
});

describe("assembling a cut", () => {
  it("puts a telephone's HDR beside ordinary footage in ordinary colours", async () => {
    expect(sources.get("m6")).toMatchObject({ kind: "video", hdr: true });
    const made = await assemble({
      id: "phone",
      fps,
      scenes: [scene("a", "m6", 0.2, 1.2), scene("b", "m1", 0.15, 0.95)],
    });
    expect(made.video).toMatchObject({ hdr: false, matrix: "bt709" });
    const facts = await probeOutput(made.video.file);
    expect(facts.frames).toBe(25 + 20);
    const phone = await frameAt(made.video.file, 0.5);
    const [red, grey, blue] = [20, 170, 320].map((x) => phone.mean(x, 400, 20, 20)) as [
      [number, number, number],
      [number, number, number],
      [number, number, number],
    ];
    expect(red[0]).toBeGreaterThan(Math.max(red[1], red[2]) + 80);
    expect(blue[2]).toBeGreaterThan(Math.max(blue[0], blue[1]) + 80);
    expect(Math.max(...grey) - Math.min(...grey)).toBeLessThan(8);
    expect(apart(await middle(made.video.file, 1.4), RGB.red)).toBeLessThan(8);
  });

  it("shows each scene's own stretch, for exactly its frames, and reads a scene again only when it changed", async () => {
    const cut: Cut = {
      id: "cut",
      fps,
      scenes: [
        scene("a", "m1", 2.2, 2.8),
        scene("b", "m1", 0.1, 0.9),
        scene("c", "m1", 4.1, 4.9, { speed: 2 }),
      ],
    };
    const made = await assemble(cut);
    expect(made).toMatchObject({ made: 3, kept: 0 });
    expect(made.video).toMatchObject({ id: "cut", kind: "video", ...frame, fps, hasAudio: true, hdr: false });
    const facts = await probeOutput(made.video.file);
    expect(facts.frames).toBe(cutFrames(cut));
    expect(facts.frames).toBe(15 + 20 + 10);
    expect([facts.width, facts.height]).toEqual([360, 640]);
    expect(made.video.durationSec).toBeCloseTo(1.8, 5);
    const seen = [0, 0.56, 0.6, 1.36, 1.4, 1.76];
    const expected = ["blue", "blue", "red", "red", "cyan", "cyan"] as const;
    for (const [i, at] of seen.entries()) {
      expect(apart(await middle(made.video.file, at), RGB[expected[i] as "red"]), `at ${at}`).toBeLessThan(8);
    }

    const again = await assemble(cut);
    expect(again).toMatchObject({ made: 0, kept: 3 });
    const edited = { ...cut, scenes: cut.scenes.map((s) => (s.id === "b" ? { ...s, inSec: 0.3 } : s)) };
    const other = await assemble(edited);
    expect(other).toMatchObject({ made: 1, kept: 2 });
    expect((await probeOutput(other.video.file)).frames).toBe(40);
  });

  it("follows what the scene looks at, and shows a picture or a clip whole when asked", async () => {
    const at = async (focus: Scene["focus"], whole = false) => {
      const cut: Cut = { id: "cut", fps, scenes: [scene("a", "m2", 1, 3, { focus, whole, sound: "off" })] };
      return (await assemble(cut)).video;
    };
    const moving = await at([
      { at: 1.4, x: 0.05, y: 0.5 },
      { at: 2.6, x: 0.95, y: 0.5 },
    ]);
    expect(moving.hasAudio).toBe(false);
    const bands = await frameAt(path.join(input, "bands.mp4"), 1);
    const red = bands.mean(40, 500, 20, 20);
    const blue = bands.mean(1200, 500, 20, 20);
    const start = await frameAt(moving.file, 0);
    const end = await frameAt(moving.file, 1.9);
    expect(apart(start.mean(20, 400, 20, 20), red)).toBeLessThan(6);
    expect(apart(end.mean(320, 400, 20, 20), blue)).toBeLessThan(6);
    const whole = await frameAt((await at(undefined, true)).file, 1);
    // 1280x720 in 360 pixels across: 202 high in the middle, its two bands at the sides.
    expect(apart(whole.mean(10, 330, 20, 20), red)).toBeLessThan(6);
    expect(apart(whole.mean(330, 330, 20, 20), blue)).toBeLessThan(6);
    expect(whole.variance(100, 100, 160, 60)).toBeLessThan(30);
  });

  it("moves in on a picture evenly, without a jump", async () => {
    const cut: Cut = {
      id: "cut",
      fps,
      scenes: [scene("a", "m3", 0, 3, { focus: [{ at: 0, x: 0.4, y: 0.4 }] })],
    };
    const { video } = await assemble(cut);
    const { stdout } = await run(
      "ffmpeg",
      [
        "-v",
        "error",
        "-nostdin",
        "-i",
        video.file,
        "-vf",
        "scale=180:320,format=gray",
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
    );
    const size = 180 * 320;
    expect(stdout.length).toBe(size * 75);
    const between = (a: number, b: number): number => {
      let total = 0;
      for (let i = 0; i < size; i++) {
        total += Math.abs((stdout[a * size + i] as number) - (stdout[b * size + i] as number));
      }
      return total / size;
    };
    const steps = Array.from({ length: 74 }, (_, i) => between(i, i + 1));
    const usual = [...steps].sort((a, b) => a - b)[37] as number;
    expect(usual).toBeGreaterThan(0.02);
    expect(Math.max(...steps)).toBeLessThan(usual * 2.5);
    expect(between(0, 74)).toBeGreaterThan(usual * 8);
  });

  it("dissolves out of the scene before: half of each in the middle, and no frame longer", async () => {
    const cut: Cut = {
      id: "cut",
      fps,
      scenes: [scene("a", "m1", 0, 0.4), scene("b", "m1", 2.1, 2.9, { join: "dissolve" })],
    };
    const { video } = await assemble(cut);
    expect((await probeOutput(video.file)).frames).toBe(30);
    const seen = await middle(video.file, 0.4 + 0.24);
    expect(seen[0]).toBeGreaterThan(90);
    expect(seen[0]).toBeLessThan(170);
    expect(seen[2]).toBeGreaterThan(90);
    expect(seen[2]).toBeLessThan(170);
    expect(apart(await middle(video.file, 1.1), RGB.blue)).toBeLessThan(8);
  });

  it("brings a colour cast back, steadies a shaking scene, and holds footage that ends early", async () => {
    const tone = { gamma: 1.2, red: 0.8, blue: 1.25, saturation: 1 };
    const cut: Cut = {
      id: "cut",
      fps,
      scenes: [scene("a", "m2", 0, 0.4, { tone }), scene("b", "m2", 3.6, 4.4, { steady: true })],
    };
    const { video } = await assemble(cut);
    expect((await probeOutput(video.file)).frames).toBe(30);
    const plain = await frameAt(
      (await assemble({ ...cut, scenes: [scene("a", "m2", 0, 0.4)] })).video.file,
      0.2,
    );
    const [r0, g0, b0] = plain.mean(100, 200, 160, 160);
    const [r1, g1, b1] = (await frameAt(video.file, 0.2)).mean(100, 200, 160, 160);
    expect(g1).toBeGreaterThan(g0 + 5);
    expect(r1 - g1).toBeLessThan(r0 - g0 - 8);
    expect(b1 - g1).toBeGreaterThan(b0 - g0 + 8);
  });

  it("steadies footage of any size, also where the size that covers the frame is an odd number", async () => {
    const file = "chat.mp4";
    // What a chat app makes of a telephone's clip: 360 pixels across, it is 641 high.
    await makeClip(path.join(input, file), { width: 478, height: 850, seconds: 2, fps: "25", audio: false });
    const clip = await probeVideo(jobDir, { id: "m7", kind: "video", file }, limits);
    const scenes = [
      scene("a", "m7", 0.1, 0.9, { steady: true }),
      scene("b", "m7", 1, 1.8, { steady: true, join: "dissolve" }),
    ];
    const { video, again } = await assembleCut(jobDir, { id: "cut", fps, scenes }, new Map([["m7", clip]]), {
      ...{ ...frame, jobs: 2, threads: 2, timeoutMs: 60_000 },
    });
    expect((await probeOutput(video.file)).frames).toBe(40);
    expect(again).toEqual([]);
  });

  it("gives one picture of a cut without making the rest", async () => {
    const cut: Cut = {
      id: "cut",
      fps,
      scenes: [scene("a", "m1", 0.1, 0.9), scene("b", "m3", 0, 2), scene("c", "m1", 3.1, 3.9)],
    };
    const file = path.join(jobDir, "work", "one.mov");
    const picture = await cutPicture(cut, sources, { ...frame, atSec: 3.2, file, timeoutMs: 60_000 });
    expect(picture).toMatchObject({ kind: "video", ...frame });
    expect(apart(await middle(file, 0), RGB.yellow)).toBeLessThan(6);
  });

  it("counts the sound of a long video, which lies in the memory beside the scenes", () => {
    const scenes = Array.from(
      { length: 100 },
      (_, i): Scene => ({ id: `s${i}`, mediaId: "m1", inSec: 0, outSec: 6 }),
    );
    const ten = { id: "cut", fps, scenes };
    expect(soundMiB(ten)).toBeCloseTo(219.7, 1);
    expect(soundMiB({ ...ten, music: { mediaId: "m5" } })).toBeCloseTo(439.5, 1);
  });

  it("puts music under speech, and lets it rise when nobody speaks", async () => {
    const base = [scene("a", "m3", 0, 8, { voice: { mediaId: "m4", inSec: 0 } })];
    const music = { mediaId: "m5" };
    const only = async (cut: Cut): Promise<string> => (await assemble(cut)).video.file;
    // The music alone is a low tone, the voice a higher one: a filter tells them apart.
    const low = async (file: string, from: number): Promise<number> => {
      const out = `${file}.${from}.wav`;
      const filter = "lowpass=f=110:p=2,lowpass=f=110:p=2,lowpass=f=110:p=2,lowpass=f=110:p=2";
      await run("ffmpeg", ["-v", "error", "-y", "-i", file, "-af", filter, "-c:a", "pcm_f32le", out]);
      return volumeAt(out, from, 1);
    };
    const file = await only({ id: "cut", fps, scenes: base, music });
    const under = await low(file, 3.5);
    const free = await low(file, 0.3);
    expect(free - under).toBeGreaterThan(8);
    expect(free - under).toBeLessThan(18);
    // Shorter than the video, the music goes on from its start; at the end it fades.
    expect(Math.abs((await low(file, 5.6)) - under)).toBeLessThan(3);
    expect(await volumeAt(file, 7.9, 0.1)).toBeLessThan((await volumeAt(file, 0.3, 1)) - 8);
  });

  it("joins sounds without a click, and a voice that goes on over a cut without a gap", async () => {
    const samples = async (cut: Cut): Promise<Float32Array> => {
      const { video } = await assemble(cut);
      const { stdout } = await run(
        "ffmpeg",
        ["-v", "error", "-i", video.file, "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1"],
        { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
      );
      return new Float32Array(new Uint8Array(stdout).buffer);
    };
    const steepest = (sound: Float32Array): number => {
      let most = 0;
      for (let i = 1; i < sound.length; i++) {
        most = Math.max(most, Math.abs((sound[i] as number) - (sound[i - 1] as number)));
      }
      return most;
    };
    const jumping = await samples({
      id: "cut",
      fps,
      scenes: [scene("a", "m1", 0.21, 0.73), scene("b", "m1", 1.13, 1.69), scene("c", "m1", 0.33, 0.89)],
    });
    // The steepest step of a 700 Hz tone of this level, and a little.
    expect(steepest(jumping)).toBeLessThan(0.3 * 2 * Math.PI * (700 / 48_000) * 1.35);
    const over = (from: number, to: number, id: string, media: string): Scene =>
      scene(id, media, 0, to - from, { voice: { mediaId: "m4", inSec: from } });
    const spoken = await samples({ id: "cut", fps, scenes: [over(3, 4, "a", "m3"), over(4, 5, "b", "m2")] });
    const level = (from: number): number => {
      const part = spoken.subarray(Math.round(from * 48_000), Math.round((from + 0.02) * 48_000));
      return Math.sqrt(part.reduce((sum, value) => sum + value * value, 0) / part.length);
    };
    expect(level(0.99) / level(0.95)).toBeGreaterThan(0.85);
  });

  it("stops when it is called off, and leaves no half-made file", async () => {
    const abort = new AbortController();
    const dir = await tempDir("relspot-cut-");
    const cut: Cut = { id: "cut", fps, scenes: [scene("a", "m3", 0, 20), scene("b", "m1", 0, 5)] };
    const working = assembleCut(dir, cut, sources, {
      ...{ width: 1080, height: 1920, jobs: 2, threads: 2, timeoutMs: 60_000 },
      signal: abort.signal,
    });
    setTimeout(() => abort.abort(), 300);
    await expect(working).rejects.toBeInstanceOf(JobCancelledError);
    const left = await readdir(path.join(dir, "work", "scenes"), { recursive: true });
    expect(left.filter((name) => /\.partial|cut-/.test(name))).toEqual([]);
  });
});

describe("what a cut takes of the machine", () => {
  const phone = (width: number, height: number, hdr: boolean): PreparedVideo => ({
    ...{ id: "m1", kind: "video", file: "/a.mov", width, height, durationSec: 9, fps: { num: 30, den: 1 } },
    ...{ hasAudio: true, hdr, matrix: hdr ? "bt2020" : "bt709" },
  });
  const slot = { width: 1080, height: 1920 };
  const taken = (source: PreparedVideo): Taken => ({
    ...{ scene: scene("a", "m1", 0, 2), source, whole: 50, from: 0, frames: 50 },
  });

  it("tone-maps HDR footage at the size it is shown in, not at the size it was filmed in", () => {
    const graph = reading(taken(phone(2160, 3840, true)), slot, fps)
      .graph(0, "[v]")
      .join(";");
    expect(graph.indexOf("scale=1080:1920")).toBeGreaterThan(0);
    expect(graph.indexOf("scale=1080:1920")).toBeLessThan(graph.indexOf("tonemap"));
  });

  it("knows a 4K scene from a small one, and a dissolve reads two", () => {
    const large = memoryOf({ taken: taken(phone(2160, 3840, true)) }, slot);
    const small = memoryOf({ taken: taken(phone(720, 1280, false)) }, slot);
    const two = memoryOf(
      { taken: taken(phone(2160, 3840, true)), before: taken(phone(2160, 3840, true)) },
      slot,
    );
    expect(small).toBeLessThan(450);
    expect(large).toBeGreaterThan(600);
    expect(two).toBeGreaterThan(large * 1.5);
  });

  /** An ffmpeg before the real one: what it does is up to `script`. */
  const standIn = async (script: string, work: (dir: string) => Promise<void>): Promise<void> => {
    const dir = await tempDir("relspot-ffmpeg-");
    const { stdout } = await run("which", ["ffmpeg"]);
    const body = script.replaceAll("REAL", stdout.trim()).replaceAll("DIR", dir);
    await writeFile(path.join(dir, "ffmpeg"), `#!/bin/bash\n${body}\n`);
    await chmod(path.join(dir, "ffmpeg"), 0o755);
    const before = process.env.PATH;
    process.env.PATH = `${dir}:${before}`;
    try {
      await work(dir);
    } finally {
      process.env.PATH = before;
    }
  };
  const makesScene = '[[ "$*" == *filter_complex* && "$*" == *libx264* ]]';

  it("makes a scene again by itself when the machine had no room for it", async () => {
    // Each scene is stopped the first time, as the system stops what takes too much memory.
    const script = `if ${makesScene}; then
  echo start >> DIR/log
  if mkdir "DIR/$(echo "\${@: -1}" | md5sum | cut -c1-32)" 2>/dev/null; then sleep 0.2; kill -9 $$; fi
  REAL "$@"; code=$?; echo end >> DIR/log; exit $code
fi
exec REAL "$@"`;
    await standIn(script, async (dir) => {
      const own = await tempDir("relspot-cut-");
      const scenes = [scene("a", "m1", 0.13, 0.53), scene("b", "m1", 2.13, 2.53), scene("c", "m2", 1, 1.4)];
      const made = await assembleCut(own, { id: "cut", fps, scenes }, sources, {
        ...{ ...frame, jobs: 2, threads: 2, timeoutMs: 60_000 },
      });
      expect((await probeOutput(made.video.file)).frames).toBe(30);
      expect(made.again).toHaveLength(3);
      const log = (await readFile(path.join(dir, "log"), "utf8")).trim().split("\n");
      // The second time nothing is made beside it.
      expect(log.slice(-6)).toEqual(["start", "end", "start", "end", "start", "end"]);
    });
  });

  it("shows a scene as it was filmed when it cannot be steadied", async () => {
    await standIn('[[ "$*" == *vidstab* ]] && exit 1; exec REAL "$@"', async () => {
      const cut: Cut = { id: "cut", fps, scenes: [scene("a", "m2", 0.3, 1.1, { steady: true })] };
      const made = await assemble(cut);
      expect((await probeOutput(made.video.file)).frames).toBe(20);
      expect(made.again).toHaveLength(1);
    });
  });

  it("says what was wrong with a scene that cannot be made at all", async () => {
    await standIn(`if ${makesScene}; then echo "no such thing" >&2; exit 1; fi; exec REAL "$@"`, async () => {
      const cut: Cut = { id: "cut", fps, scenes: [scene("a", "m2", 0.7, 1.5)] };
      const failed = await assemble(cut).catch((error: unknown) => error);
      expect(failed).toBeInstanceOf(FfmpegError);
      expect((failed as Error).message).toContain("no such thing");
    });
  });
});

it("a picture in the cut may have a see-through background", async () => {
  const logo = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><circle cx="200" cy="200" r="60" fill="red"/></svg>`;
  await writeFile(path.join(input, "logo.png"), await sharp(Buffer.from(logo)).png().toBuffer());
  const logoSource = await prepareImage({ id: "m6", kind: "image", file: "logo.png" }, jobDir, {
    ...limits,
    maxEdge: 4096,
  });
  const cut: Cut = { id: "cut", fps, scenes: [scene("a", "m6", 0, 0.4)] };
  const { video } = await assembleCut(jobDir, cut, new Map([["m6", logoSource]]), {
    ...{ ...frame, jobs: 2, threads: 2, timeoutMs: 60_000 },
  });
  expect(apart((await frameAt(video.file, 0.1)).mean(5, 5, 10, 10), [255, 255, 255])).toBeLessThan(6);
});
