import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { type Cut, cutFrames, cutSec, DISSOLVE_SEC, type Scene, sceneFrames } from "@relspot/core";
import { JobCancelledError } from "../cancel.ts";
import { FfmpegError, runFfmpeg } from "../ffmpeg.ts";
import { mapLimited } from "../limited.ts";
import type { CutSource, PreparedImage, PreparedVideo } from "../media.ts";
import { MIX_RATE, mixCut, soundMiB } from "./mix.ts";
import { type Frame, memoryOf, reading, type Taken } from "./scene-file.ts";

/** Said anew when the same scene would come out otherwise: what an older version made is not used. */
const RECIPE = 2;
/** Near lossless: what the final encode makes of it is what it would make of the source. */
const QUALITY = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "10", "-bf", "0"] as const;
const BT709 = [
  "-colorspace",
  "bt709",
  "-color_primaries",
  "bt709",
  "-color_trc",
  "bt709",
  "-color_range",
  "tv",
];
/** Where the scenes of a job's cuts lie, in its folder. */
export const SCENES_DIR = path.join("work", "scenes");

export interface AssembleOptions extends Frame {
  /** How many scenes are made at the same time, and the threads the encoder has for each. */
  jobs: number;
  threads: number;
  /** How much memory the scenes made at the same time may take together, in MiB. */
  memoryMiB?: number;
  timeoutMs: number;
  signal?: AbortSignal;
  onProgress?: (part: number) => void;
}

export interface Assembled {
  /** The cut as a clip: what a template is given. */
  video: PreparedVideo;
  /** Scenes that were made now, and those that lay there from before. */
  made: number;
  kept: number;
  /** What was wrong with the scenes that were made only at a second attempt. */
  again: string[];
  /** The files it stands on, by name, in the folder of scenes. */
  files: string[];
}

const hashOf = (value: unknown): string =>
  createHash("sha256")
    .update(JSON.stringify([RECIPE, value]))
    .digest("hex")
    .slice(0, 32);

/** What is seen of a scene. Its sound and its text change nothing in the picture. */
const seenOf = ({ mediaId, inSec, outSec, speed, focus, whole, tone, steady }: Scene) => ({
  ...{ mediaId, inSec, outSec, speed: speed ?? 1, focus: focus ?? [], whole: whole === true },
  ...{ tone: tone ?? null, steady: steady === true },
});

function pictureOf(scene: Scene, sources: ReadonlyMap<string, CutSource>): PreparedVideo | PreparedImage {
  const source = sources.get(scene.mediaId);
  if (source === undefined || source.kind === "audio") {
    throw new Error(`scene ${scene.id}: ${scene.mediaId} has no picture`);
  }
  return source;
}

/** One scene to be made: its own frames, and what is still seen of the one before while it dissolves in. */
interface Work {
  name: string;
  taken: Taken;
  before?: Taken;
}

async function sceneWorks(cut: Cut, sources: ReadonlyMap<string, CutSource>, frame: Frame): Promise<Work[]> {
  const sizes = new Map<string, number>();
  for (const { id, file } of sources.values()) sizes.set(id, (await stat(file)).size);
  return cut.scenes.map((scene, index) => {
    const whole = sceneFrames(scene, cut.fps);
    const taken: Taken = { scene, source: pictureOf(scene, sources), whole, from: 0, frames: whole };
    const earlier = cut.scenes[index - 1];
    const joined = Math.min(Math.round((DISSOLVE_SEC * cut.fps.num) / cut.fps.den), whole >> 1);
    let before: Taken | undefined;
    if (scene.join === "dissolve" && earlier !== undefined && joined > 1) {
      const frames = sceneFrames(earlier, cut.fps);
      const source = pictureOf(earlier, sources);
      before = { scene: earlier, source, whole: frames, from: frames, frames: joined };
    }
    const size = `${frame.width}x${frame.height}`;
    const name = hashOf([
      size,
      cut.fps,
      seenOf(scene),
      sizes.get(scene.mediaId),
      ...(before === undefined ? [] : [joined, seenOf(before.scene), sizes.get(before.scene.mediaId)]),
    ]);
    return { name: `${size}/${name}.mp4`, taken, ...(before === undefined ? {} : { before }) };
  });
}

/** The filter that makes frames of nothing. */
const nothing = (frame: Frame, fps: Cut["fps"]): string =>
  `color=c=black:s=${frame.width}x${frame.height}:r=${fps.num}/${fps.den},format=yuv444p`;

interface Run {
  timeoutMs: number;
  signal?: AbortSignal;
}

async function makeScene(
  file: string,
  work: Work,
  frame: Frame,
  fps: Cut["fps"],
  threads: number,
  run: Run & { onProgress?: (part: number) => void; asFilmed?: boolean },
): Promise<void> {
  const { taken, before } = work;
  const { onProgress, asFilmed, ...rest } = run;
  const ffmpeg = { mediaId: taken.scene.mediaId, ...rest };
  const shaken = `${file}.partial.trf`;
  const partial = `${file}.partial`;
  const { steady: shakes, whole } = taken.scene;
  const steady = shakes === true && asFilmed !== true && taken.source.kind === "video" && whole !== true;
  try {
    if (steady) {
      const look = reading(taken, frame, fps, { pass: "measure", file: shaken });
      const graph = look.graph(0, "[v]").join(";");
      const sink = ["-map", "[v]", "-f", "null", "-"];
      await runFfmpeg(["-v", "error", ...look.args, "-filter_complex", graph, ...sink], ffmpeg);
    }
    const own = reading(taken, frame, fps, steady ? { pass: "undo", file: shaken } : undefined);
    const old = before === undefined ? undefined : reading(before, frame, fps);
    const pixels = frame.width % 2 || frame.height % 2 ? "yuv444p" : "yuv420p";
    const graph = [
      ...own.graph(0, "[own]"),
      ...(old === undefined || before === undefined
        ? [`[own]format=${pixels}[v]`]
        : [
            ...old.graph(1, "[old]"),
            `[old][own]xfade=transition=fade:offset=0:duration=${((before.frames * fps.den) / fps.num).toFixed(5)},format=${pixels}[v]`,
          ]),
    ];
    await runFfmpeg(
      [
        ...["-v", "error", ...own.args, ...(old?.args ?? [])],
        ...["-filter_complex", graph.join(";"), "-map", "[v]", "-an", "-frames:v", String(taken.frames)],
        ...[...QUALITY, "-threads", String(threads), "-pix_fmt", pixels],
        ...["-g", String(Math.max(1, Math.round(fps.num / fps.den)))],
        ...[...BT709, "-map_metadata", "-1", "-f", "mp4", "-y", partial],
      ],
      { ...ffmpeg, durationSec: (taken.frames * fps.den) / fps.num, ...(onProgress ? { onProgress } : {}) },
    );
    await rename(partial, file);
  } finally {
    await rm(partial, { force: true });
    await rm(shaken, { force: true });
  }
}

/** Makes the one file of a blank cut, where it does not lie there yet, and gives its name. */
async function blankOf(folder: string, cut: Cut, frame: Frame, run: Run): Promise<string> {
  const frames = cutFrames(cut);
  const name = `${frame.width}x${frame.height}/blank-${hashOf([cut.fps, frames])}.mp4`;
  const file = path.join(folder, name);
  if (existsSync(file)) return name;
  const partial = `${file}.partial`;
  const pixels = frame.width % 2 || frame.height % 2 ? "yuv444p" : "yuv420p";
  try {
    await runFfmpeg(
      [
        ...["-v", "error", "-f", "lavfi", "-i", nothing(frame, cut.fps), "-frames:v", String(frames)],
        ...[...QUALITY, "-pix_fmt", pixels, ...BT709, "-f", "mp4", "-y", partial],
      ],
      { mediaId: cut.id, ...run },
    );
    await rename(partial, file);
  } finally {
    await rm(partial, { force: true });
  }
  return name;
}

/**
 * Makes the clip a cut stands for, at the size of the place it goes to: each scene into a
 * file of its own, several at a time, then all of them one after another without encoding
 * them again, with one sound under the whole. A scene that lies there from an earlier time
 * is used as it is, so a small change costs a small part of the work. One that could not be
 * made is tried once more after the others, by itself: a machine that had no room for it
 * beside them has room for it alone.
 */
export async function assembleCut(
  jobDir: string,
  cut: Cut,
  sources: ReadonlyMap<string, CutSource>,
  opts: AssembleOptions,
): Promise<Assembled> {
  const frame = { width: opts.width, height: opts.height };
  const folder = path.join(jobDir, SCENES_DIR);
  await mkdir(path.join(folder, `${frame.width}x${frame.height}`), { recursive: true });
  const works = await sceneWorks(cut, sources, frame);
  const frames = cutFrames(cut);

  // One that fails, or a listener that calls it off, stops all of them.
  const stop = new AbortController();
  const onAbort = (): void => stop.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  if (opts.signal?.aborted) throw new JobCancelledError();
  const run: Run = { timeoutMs: opts.timeoutMs, signal: stop.signal };

  const parts = works.map(() => 0);
  const tell = (): void => {
    const done = parts.reduce((sum, part, i) => sum + part * (works[i]?.taken.frames ?? 0), 0);
    opts.onProgress?.((done / frames) * 0.97);
  };
  // The same scene twice is one file, made once.
  const missing = [...new Map(works.map((work) => [work.name, work])).values()].filter(
    (work) => !existsSync(path.join(folder, work.name)),
  );
  const make = (work: Work, asFilmed: boolean): Promise<void> =>
    makeScene(path.join(folder, work.name), work, frame, cut.fps, opts.threads, {
      ...run,
      asFilmed,
      onProgress: (part) => {
        parts[works.indexOf(work)] = part;
        tell();
      },
    });
  const again: string[] = [];
  const makeAll = async (): Promise<void> => {
    const failed: { work: Work; error: FfmpegError }[] = [];
    const first = async (work: Work): Promise<void> => {
      try {
        await make(work, false);
      } catch (error) {
        if (!(error instanceof FfmpegError)) throw error;
        failed.push({ work, error });
      }
    };
    // The sound is mixed at the same time: of an hour it takes as much as several scenes.
    const room = (opts.memoryMiB ?? Number.POSITIVE_INFINITY) - soundMiB(cut);
    await mapLimited(missing, opts.jobs, first, { of: (work) => memoryOf(work, frame), room });
    for (const { work, error } of failed) {
      // Steadying is a finish: a scene that cannot be given it is shown as it was filmed.
      await make(work, !error.killed);
      again.push(`scene ${work.taken.scene.id}: ${error.message}`);
    }
  };
  try {
    const making = makeAll();
    const mixing = soundOf(folder, cut, sources, run);
    let first: unknown;
    const settled = await Promise.allSettled(
      [making, mixing].map((one) =>
        (one as Promise<unknown>).catch((error: unknown) => {
          first ??= error;
          stop.abort();
          throw error;
        }),
      ),
    );
    if (opts.signal?.aborted) throw new JobCancelledError();
    if (settled.some((one) => one.status === "rejected")) throw first;
    const sound = await mixing;

    const names =
      cut.blankSec === undefined ? works.map((work) => work.name) : [await blankOf(folder, cut, frame, run)];
    const joined = `${frame.width}x${frame.height}/cut-${hashOf([names, sound ?? null])}.mov`;
    const file = path.join(folder, joined);
    if (!existsSync(file)) await join(folder, names, sound, file, cut, run);
    opts.onProgress?.(1);
    return {
      video: {
        ...{ id: cut.id, kind: "video", file, ...frame, durationSec: cutSec(cut), fps: cut.fps },
        ...{ hasAudio: sound !== undefined, hdr: false, matrix: "bt709" },
      },
      made: missing.length,
      again,
      kept: works.length - missing.length,
      files: [...new Set([...names, ...(sound === undefined ? [] : [sound]), joined])],
    };
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

/** Mixes the sound of a cut into a file, once for all the sizes it is made in. Undefined: nothing is heard. */
async function soundOf(
  folder: string,
  cut: Cut,
  sources: ReadonlyMap<string, CutSource>,
  run: Run,
): Promise<string | undefined> {
  const heard = cut.scenes.map(({ mediaId, inSec, outSec, speed, sound, gainDb, voice, join }) => [
    ...[mediaId, inSec, outSec, speed ?? 1, sound ?? "full", gainDb ?? 0, voice ?? null, join ?? "cut"],
  ]);
  const name = `mix-${hashOf([cut.fps, heard, cut.music ?? null])}.f32`;
  const file = path.join(folder, name);
  if (existsSync(file)) return name;
  const mix = await mixCut(cut, sources, run);
  if (mix === undefined) return undefined;
  // Two sizes of one cut may be made at the same time: each writes its own, and one stays.
  const partial = `${file}.${process.hrtime.bigint()}.partial`;
  try {
    await writeFile(partial, new Uint8Array(mix.buffer, mix.byteOffset, mix.byteLength));
    await rename(partial, file);
  } finally {
    await rm(partial, { force: true });
  }
  return name;
}

async function join(
  folder: string,
  names: readonly string[],
  sound: string | undefined,
  file: string,
  cut: Cut,
  run: Run,
): Promise<void> {
  const list = `${file}.partial.ffconcat`;
  const partial = `${file}.partial`;
  const lengths =
    cut.blankSec === undefined ? cut.scenes.map((scene) => sceneFrames(scene, cut.fps)) : [cutFrames(cut)];
  const seconds = (frames: number): string => ((frames * cut.fps.den) / cut.fps.num).toFixed(6);
  try {
    const lines = names.map(
      (name, i) => `file ${path.basename(name)}\nduration ${seconds(lengths[i] as number)}\n`,
    );
    await writeFile(list, `ffconcat version 1.0\n${lines.join("")}`);
    await runFfmpeg(
      [
        ...["-v", "error", "-protocol_whitelist", "file", "-f", "concat", "-safe", "0", "-i", list],
        ...(sound === undefined
          ? ["-map", "0:v"]
          : [
              ...["-f", "f32le", "-ar", String(MIX_RATE), "-ac", "2", "-i", path.join(folder, sound)],
              ...["-map", "0:v", "-map", "1:a", "-c:a", "copy"],
            ]),
        ...["-c:v", "copy", ...BT709, "-f", "mov", "-y", partial],
      ],
      { mediaId: cut.id, ...run },
    );
    await rename(partial, file);
  } finally {
    await rm(partial, { force: true });
    await rm(list, { force: true });
  }
}

/** Removes what no cut of this render stands on, in the sizes it was made in and in every other. */
export async function forgetScenes(jobDir: string, used: ReadonlySet<string>): Promise<void> {
  const folder = path.join(jobDir, SCENES_DIR);
  const names = await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => []);
  for (const entry of names) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    if (!used.has(path.relative(folder, file))) await rm(file, { force: true });
  }
}

/**
 * One instant of a cut as a clip of a single frame, without making the rest: what a still
 * is drawn over. While a scene dissolves in, the scene itself is shown.
 */
export async function cutPicture(
  cut: Cut,
  sources: ReadonlyMap<string, CutSource>,
  opts: Frame & { atSec: number; file: string } & Run,
): Promise<PreparedVideo> {
  const frame = { width: opts.width, height: opts.height };
  const sink = [
    ...["-an", "-frames:v", "1", "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0"],
    ...["-pix_fmt", "yuv444p", ...BT709, "-f", "mov", "-y", opts.file],
  ];
  const run = { timeoutMs: opts.timeoutMs, ...(opts.signal ? { signal: opts.signal } : {}) };
  const shown: PreparedVideo = {
    ...{ id: cut.id, kind: "video", file: opts.file, ...frame, durationSec: cut.fps.den / cut.fps.num },
    ...{ fps: cut.fps, hasAudio: false, hdr: false, matrix: "bt709" },
  };
  await mkdir(path.dirname(opts.file), { recursive: true });
  if (cut.blankSec !== undefined) {
    const input = ["-v", "error", "-f", "lavfi", "-i", nothing(frame, cut.fps)];
    await runFfmpeg([...input, ...sink], { mediaId: cut.id, ...run });
    return shown;
  }
  const last = cutFrames(cut) - 1;
  let left = Math.max(0, Math.min(last, Math.round((opts.atSec * cut.fps.num) / cut.fps.den)));
  const scene = cut.scenes.find((one) => {
    const frames = sceneFrames(one, cut.fps);
    if (left < frames) return true;
    left -= frames;
    return false;
  }) as Scene;
  const source = pictureOf(scene, sources);
  const whole = sceneFrames(scene, cut.fps);
  const one = reading({ scene, source, whole, from: left, frames: 1 }, frame, cut.fps);
  await runFfmpeg(
    [
      ...["-v", "error", ...one.args, "-filter_complex", one.graph(0, "[v]").join(";"), "-map", "[v]"],
      ...sink,
    ],
    { mediaId: scene.mediaId, ...run },
  );
  return shown;
}
