import { type Cut, cutSec, DISSOLVE_SEC, sceneStarts } from "@relspot/core";
import { runFfmpeg } from "../ffmpeg.ts";
import { mapLimited } from "../limited.ts";
import type { CutSource } from "../media.ts";
import { SOUND_FORMATS } from "../video-probe.ts";

/** A mix is stereo, in numbers from -1 to 1, at this many a second for each side. */
export const MIX_RATE = 48_000;
const SIDES = 2;
/** Two sounds change places over this long at a cut: short enough to be one, long enough not to click. */
const SEAM_SEC = 0.012;
/** How far a scene's own sound goes down when it is only there for the air of the place. */
const LOW_DB = -18;
/** How far music goes down under what is said, how soon before it, and how slowly it comes back. */
const DUCK = { db: -12, aheadSec: 0.16, downSec: 0.14, holdSec: 0.55, upSec: 0.6 };
/** Sound of a scene above this level, in decibels under full scale, is something to listen to. */
const HEARD_DB = -42;
const STEP_SEC = 0.02;
/** Music ends over this long, and starts again from its beginning over that long when it is too short. */
const MUSIC_END_SEC = 1.8;
const MUSIC_SEAM_SEC = 1;
/** So close, two stretches of one file are one. */
const SAME_SEC = 0.03;
const MOST_PEAK = 0.97;

const gainOf = (db: number): number => 10 ** (db / 20);
const sampleAt = (seconds: number): number => Math.round(seconds * MIX_RATE);

/** One stretch of one file's sound, and where it is heard. */
interface Heard {
  file: string;
  mediaId: string;
  /** Seconds in the file. */
  fromSec: number;
  speed: number;
  db: number;
  /** Music gives way to it. */
  matters: boolean;
  /** Samples of the mix. */
  start: number;
  end: number;
  /** It comes in over this many samples, and goes on past its end for so many, going out. */
  fadeIn: number;
  tail: number;
}

type Sources = ReadonlyMap<string, CutSource>;

/** What is heard of each scene. Scenes that go on with the same sound make one stretch. */
export function heardOf(cut: Cut, sources: Sources): Heard[] {
  const starts = sceneStarts(cut);
  const all: Heard[] = [];
  cut.scenes.forEach((scene, index) => {
    const sound = scene.sound ?? "full";
    const source = sources.get(scene.voice?.mediaId ?? scene.mediaId);
    if (source === undefined || source.kind === "image") return;
    if (source.kind === "video" && !source.hasAudio) return;
    if (scene.voice === undefined && sound === "off") return;
    const start = sampleAt(starts[index] as number);
    const end = sampleAt(starts[index + 1] ?? cutSec(cut));
    const fromSec = scene.voice?.inSec ?? scene.inSec;
    const speed = scene.voice === undefined ? (scene.speed ?? 1) : 1;
    const low = scene.voice === undefined && sound === "low";
    const db = (scene.gainDb ?? 0) + (low ? LOW_DB : 0);
    const before = all.at(-1);
    const goesOn =
      before !== undefined &&
      before.end === start &&
      before.mediaId === source.id &&
      before.speed === speed &&
      before.db === db &&
      Math.abs(before.fromSec + ((before.end - before.start) / MIX_RATE) * speed - fromSec) < SAME_SEC;
    if (goesOn) {
      before.end = end;
      return;
    }
    const dissolves = scene.join === "dissolve" && index > 0;
    const seam = sampleAt(dissolves ? Math.min(DISSOLVE_SEC, (end - start) / MIX_RATE / 2) : SEAM_SEC);
    if (before !== undefined && before.end === start) before.tail = seam;
    all.push({
      ...{ file: source.file, mediaId: source.id, fromSec, speed, db, matters: !low, start, end },
      ...{ fadeIn: start === 0 ? sampleAt(SEAM_SEC) : seam, tail: sampleAt(SEAM_SEC) },
    });
  });
  return all;
}

/** A tempo FFmpeg takes: it knows no less than half of it in one step. */
function tempo(speed: number): string[] {
  const steps: string[] = [];
  for (let left = speed; Math.abs(left - 1) > 1e-6; ) {
    const step = Math.max(0.5, left);
    steps.push(`atempo=${step.toFixed(6)}`);
    left /= step;
  }
  return steps;
}

/**
 * What the sound of a cut takes of the memory while it is mixed, in MiB: the whole of it,
 * and as much again for the music, which is read from end to end.
 */
export const soundMiB = (cut: Cut): number =>
  (cutSec(cut) * MIX_RATE * SIDES * 4 * (cut.music === undefined ? 1 : 2)) / 1024 ** 2;

interface Run {
  timeoutMs: number;
  signal?: AbortSignal;
}

/** Reads a stretch of a file's sound: at most `length` samples, fewer where the file ends. */
export async function samplesOf(
  from: { file: string; mediaId: string; fromSec: number; speed: number },
  length: number,
  run: Run,
): Promise<Float32Array> {
  const samples = new Float32Array(length * SIDES);
  const bytes = new Uint8Array(samples.buffer);
  let filled = 0;
  const filters = [
    `aresample=${MIX_RATE}:async=1:first_pts=0`,
    "aformat=sample_fmts=flt:channel_layouts=stereo",
    ...tempo(from.speed),
  ];
  await runFfmpeg(
    [
      ...["-v", "error", "-ss", Math.max(0, from.fromSec).toFixed(4)],
      ...["-protocol_whitelist", "file,pipe", "-format_whitelist", SOUND_FORMATS],
      ...["-t", ((length / MIX_RATE) * from.speed + 0.1).toFixed(4), "-i", from.file],
      ...["-map", "0:a:0", "-vn", "-sn", "-dn", "-af", filters.join(",")],
      ...["-ar", String(MIX_RATE), "-ac", String(SIDES), "-f", "f32le", "pipe:3"],
    ],
    {
      mediaId: from.mediaId,
      ...run,
      pipes: [
        (chunk) => {
          const part = chunk.subarray(0, bytes.length - filled);
          bytes.set(part, filled);
          filled += part.length;
        },
      ],
    },
  );
  return samples.subarray(0, Math.floor(filled / 4 / SIDES) * SIDES);
}

/** How strong what is said is at each step: the mean of its squares. */
const loudnessFor = (mix: Float32Array): Float32Array =>
  new Float32Array(Math.ceil(mix.length / (sampleAt(STEP_SEC) * SIDES)));

/**
 * Adds a stretch to the mix with its level and its two fades, which keep the loudness of two
 * that change places. With `loud`, how strong it is there is added to that.
 */
function lay(mix: Float32Array, heard: Heard, sound: Float32Array, loud?: Float32Array): void {
  const gain = gainOf(heard.db);
  const length = Math.min(sound.length / SIDES, mix.length / SIDES - heard.start);
  const body = heard.end - heard.start;
  const step = sampleAt(STEP_SEC);
  // A file that ends before its stretch does goes out at its own end.
  const out = Math.min(body, Math.max(0, length - heard.tail));
  for (let i = 0; i < length; i++) {
    let by = gain;
    if (i < heard.fadeIn) by *= Math.sin(((i + 0.5) / heard.fadeIn) * (Math.PI / 2));
    if (i >= out) {
      if (i >= out + heard.tail) break;
      by *= Math.cos(((i - out + 0.5) / heard.tail) * (Math.PI / 2));
    }
    const cell = Math.floor((heard.start + i) / step);
    for (let side = 0; side < SIDES; side++) {
      const at = (heard.start + i) * SIDES + side;
      const value = (sound[i * SIDES + side] as number) * by;
      mix[at] = (mix[at] as number) + value;
      if (loud !== undefined) loud[cell] = (loud[cell] as number) + value ** 2 / (step * SIDES);
    }
  }
}

/** How much of the music is left at each step, in decibels, for what is said over it. */
function duckingOf(loud: Float32Array): Float32Array {
  const steps = loud.length;
  const wanted = new Float32Array(steps);
  const ahead = Math.round(DUCK.aheadSec / STEP_SEC);
  const hold = Math.round(DUCK.holdSec / STEP_SEC);
  for (let i = 0; i < steps; i++) {
    if (10 * Math.log10((loud[i] as number) + 1e-12) < HEARD_DB) continue;
    wanted.fill(DUCK.db, Math.max(0, i - ahead), Math.min(steps, i + hold));
  }
  const down = (DUCK.db * STEP_SEC) / DUCK.downSec;
  const up = (DUCK.db * STEP_SEC) / DUCK.upSec;
  let level = wanted[0] ?? 0;
  return wanted.map((to) => {
    level = to < level ? Math.max(to, level + down) : Math.min(to, level - up);
    return level;
  });
}

/** Adds the music: as long as the mix, under what is said, and out at the end. */
async function layMusic(
  mix: Float32Array,
  loud: Float32Array,
  music: NonNullable<Cut["music"]>,
  file: string,
  run: Run,
): Promise<void> {
  const total = mix.length / SIDES;
  const level = music.level ?? 1;
  if (level <= 0) return;
  const gain = gainOf(music.gainDb ?? 0) * level;
  const ducking = duckingOf(loud);
  const step = sampleAt(STEP_SEC);
  const end = Math.min(sampleAt(MUSIC_END_SEC), Math.floor(total / 4));
  const seam = sampleAt(MUSIC_SEAM_SEC);
  const from = { file, mediaId: music.mediaId, speed: 1 };
  let at = 0;
  let sound = await samplesOf({ ...from, fromSec: music.inSec ?? 0 }, total, run);
  while (at < total && sound.length > 0) {
    const length = sound.length / SIDES;
    const more = at + length < total;
    const fadeIn = at === 0 ? sampleAt(SEAM_SEC) : Math.min(seam, length >> 1);
    const fadeOut = more ? Math.min(seam, length >> 1) : 0;
    for (let i = 0; i < length && at + i < total; i++) {
      const now = at + i;
      const cell = now / step;
      const left = ducking[Math.floor(cell)] ?? 0;
      const right = ducking[Math.min(ducking.length - 1, Math.floor(cell) + 1)] ?? left;
      let by = gain * gainOf(left + (right - left) * (cell % 1));
      if (i < fadeIn) by *= Math.sin(((i + 0.5) / fadeIn) * (Math.PI / 2));
      if (i >= length - fadeOut) by *= Math.sin(((length - i - 0.5) / fadeOut) * (Math.PI / 2));
      if (now >= total - end) by *= (total - now - 0.5) / end;
      for (let side = 0; side < SIDES; side++) {
        const place = now * SIDES + side;
        mix[place] = (mix[place] as number) + (sound[i * SIDES + side] as number) * by;
      }
    }
    if (!more) return;
    at += length - fadeOut;
    // Shorter than the video: again from its beginning.
    sound = await samplesOf({ ...from, fromSec: 0 }, total - at, run);
  }
}

/** The whole sound of a cut, both sides in turn, or undefined when nothing of it is heard. */
export async function mixCut(cut: Cut, sources: Sources, run: Run): Promise<Float32Array | undefined> {
  const heard = heardOf(cut, sources);
  const music = cut.music === undefined ? undefined : sources.get(cut.music.mediaId);
  const plays = music !== undefined && music.kind !== "image" && (music.kind === "audio" || music.hasAudio);
  if (heard.length === 0 && !plays) return undefined;
  const mix = new Float32Array(sampleAt(cutSec(cut)) * SIDES);
  const loud = plays ? loudnessFor(mix) : undefined;
  await mapLimited(heard, 4, async (one) => {
    const sound = await samplesOf(one, one.end - one.start + one.tail, run);
    lay(mix, one, sound, one.matters ? loud : undefined);
  });
  if (loud !== undefined && music !== undefined && cut.music !== undefined)
    await layMusic(mix, loud, cut.music, music.file, run);
  let peak = 0;
  for (const value of mix) peak = Math.max(peak, Math.abs(value));
  if (peak > MOST_PEAK) {
    const by = MOST_PEAK / peak;
    for (let i = 0; i < mix.length; i++) mix[i] = (mix[i] as number) * by;
  }
  return mix;
}
