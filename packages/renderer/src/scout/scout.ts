import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { MediaItem } from "@relspot/core";
import sharp from "sharp";
import { JobCancelledError } from "../cancel.ts";
import type { RendererConfig } from "../config.ts";
import { FfmpegError, runFfmpeg } from "../ffmpeg.ts";
import { locate, MediaError, type MediaErrorCode, type PreparedVideo, prepareImage } from "../media.ts";
import { outputFps } from "../timeline.ts";
import { probeVideo, SOUND_FORMATS, TONEMAP, VIDEO_FORMATS } from "../video-probe.ts";
import {
  difference,
  fitted,
  lumaOf,
  meansOf,
  movement,
  type Profiles,
  printDistance,
  printOf,
  profilesOf,
  type Size,
  sharpnessOf,
} from "./picture.ts";
import { type FrameTrack, factsOf, type ShotFacts, stretchesOf } from "./shots.ts";
import { beatsOf, levelsOf, pausesOf, SOUND_RATE } from "./sound.ts";

/** A stretch of a clip that can be used by itself, and what was measured of it. */
export interface Shot extends ShotFacts {
  inSec: number;
  outSec: number;
  /** 0..1: a sharp picture has about two thirds, a blurred one under three tenths. */
  sharpness: number;
  /** Pictures of it, one or two, in order. `file` is relative to the job folder. */
  frames: { atSec: number; file: string; width: number; height: number }[];
}

/** A small file with a stretch of a clip's sound, for whoever writes speech out. */
export interface SpeechPart {
  file: string;
  fromSec: number;
  toSec: number;
}

export interface SoundFacts {
  /** Where nobody speaks. */
  pauses: [number, number][];
  /** LUFS, or null for silence. */
  loudness: number | null;
  speech: SpeechPart[];
}

/** What was read of one file. */
export type Scouting =
  | ({
      id: string;
      ok: true;
      kind: "video";
      width: number;
      height: number;
      durationSec: number;
      hasAudio: boolean;
      fps: { num: number; den: number };
      shots: Shot[];
    } & SoundFacts)
  | { id: string; ok: true; kind: "image"; width: number; height: number; shots: Shot[] }
  | ({
      id: string;
      ok: true;
      kind: "audio";
      durationSec: number;
      /** When music beats, and how sure that is, 0..1. */
      beats: number[];
      pulse: number;
    } & SoundFacts)
  /** "left_out": nothing is wrong with it, and it goes beyond what may be read. */
  | { id: string; ok: false; code: MediaErrorCode | "left_out"; message: string };

export interface ScoutSettings {
  maxPixels: number;
  /** For a picture, and for reading what a file is. */
  timeoutMs: number;
  /** Seconds of work one second of a file may take. */
  patience: number;
  maxEdge: number;
  maxInputPixels: number;
}

/** What of the renderer's settings scouting is held to. */
export const scoutSettings = (config: RendererConfig): ScoutSettings => ({
  maxPixels: config.video.maxPixels,
  timeoutMs: config.mediaTimeoutMs,
  patience: config.video.patience,
  maxEdge: config.maxInputEdge,
  maxInputPixels: config.maxInputPixels,
});

/** Frames are compared at this size, and looked at and shown at that one. */
const SMALL_EDGE = 128;
const SHOWN_EDGE = 640;
/** No clip is read at more frames a second than this. */
const MOST_FPS = 30;
/** How often a frame is kept to look at: twice a second, and in a long clip once. */
const LOOKS = { usual: 2, long: 1, longSec: 180, least: 8 };
/** The sound goes to whoever writes it out in parts of about this length. */
const SPEECH_PART_SEC = 300;
const SPEECH_KBPS = 32;
const SILENT_LUFS = -60;
const SOUND_INPUT = ["-protocol_whitelist", "file", "-format_whitelist", SOUND_FORMATS] as const;
const LEAST_PATIENCE_MS = 5 * 60 * 1000;

const round = (value: number, by = 1000): number => Math.round(value * by) / by;

/** Cuts a stream of bytes into frames of one size. */
function framer(bytes: number, take: (frame: Uint8Array, index: number) => void): (chunk: Buffer) => void {
  let frame = new Uint8Array(bytes);
  let filled = 0;
  let index = 0;
  return (chunk) => {
    for (let at = 0; at < chunk.length; ) {
      const part = Math.min(bytes - filled, chunk.length - at);
      frame.set(chunk.subarray(at, at + part), filled);
      filled += part;
      at += part;
      if (filled < bytes) continue;
      take(frame, index++);
      frame = new Uint8Array(bytes);
      filled = 0;
    }
  };
}

interface Look {
  atSec: number;
  sharpness: number;
  jpeg: Promise<Buffer>;
}

const jpegOf = (rgb: Uint8Array, size: Size): Promise<Buffer> =>
  sharp(rgb, { raw: { ...size, channels: 3 } })
    .jpeg({ quality: 82 })
    .toBuffer();

interface Run {
  signal?: AbortSignal;
  onProgress?: (part: number) => void;
}

export interface ScoutRun extends Run {
  /** A clip is only heard: none of its frames is read, and no shot of it is told. */
  soundOnly?: true;
}

/** Reads every frame of a clip once: how they differ and move, and a few of them to look at. */
async function watch(
  video: PreparedVideo,
  settings: ScoutSettings,
  run: Run,
): Promise<{ track: FrameTrack; looks: Look[]; shown: Size }> {
  const fps = outputFps(video.fps, MOST_FPS, video.clockFps);
  const rate = fps.num / fps.den;
  const small = fitted(video, SMALL_EDGE);
  const shown = fitted(video, SHOWN_EDGE);
  const usual = video.durationSec > LOOKS.longSec ? LOOKS.long : LOOKS.usual;
  const looksASec = Math.min(rate, Math.max(usual, LOOKS.least / video.durationSec));
  const track: FrameTrack = {
    rate,
    changed: [],
    moved: [],
    red: [],
    green: [],
    blue: [],
    light: [],
    print: [],
  };
  const looks: Look[] = [];
  let before: { luma: Uint8Array; profiles: Profiles } | undefined;
  const compare = framer(small.width * small.height * 3, (rgb) => {
    const luma = lumaOf(rgb);
    const profiles = profilesOf(luma, small);
    const { red, green, blue } = meansOf(rgb);
    track.changed.push(before === undefined ? 0 : difference(before.luma, luma));
    track.moved.push(before === undefined ? { x: 0, y: 0 } : movement(before.profiles, profiles));
    track.red.push(red);
    track.green.push(green);
    track.blue.push(blue);
    track.light.push(0.2126 * red + 0.7152 * green + 0.0722 * blue);
    track.print.push(printOf(luma, small));
    before = { luma, profiles };
  });
  const look = framer(shown.width * shown.height * 3, (rgb, index) => {
    looks.push({
      atSec: index / looksASec,
      sharpness: sharpnessOf(lumaOf(rgb), shown),
      jpeg: jpegOf(rgb, shown),
    });
  });
  const tone = video.hdr ? `${TONEMAP},` : "";
  const sized = (size: Size, flags: string): string =>
    `scale=${size.width}:${size.height}:flags=${flags},${tone}format=rgb24`;
  const graph = [
    `[0:v]fps=fps=${fps.num}/${fps.den}:start_time=0,split[all][some]`,
    `[all]${sized(small, "fast_bilinear")}[small]`,
    `[some]fps=fps=${looksASec.toFixed(6)}:start_time=0:round=down,${sized(shown, "bilinear")}[shown]`,
  ].join(";");
  const raw = ["-f", "rawvideo", "-pix_fmt", "rgb24"];
  await runFfmpeg(
    [
      "-v",
      "error",
      "-protocol_whitelist",
      "file,pipe",
      "-format_whitelist",
      VIDEO_FORMATS,
      "-i",
      video.file,
      "-filter_complex",
      graph,
      ...["-map", "[small]", ...raw, "pipe:3"],
      ...["-map", "[shown]", ...raw, "pipe:4"],
    ],
    {
      mediaId: video.id,
      timeoutMs: Math.max(LEAST_PATIENCE_MS, video.durationSec * settings.patience * 1000),
      durationSec: video.durationSec,
      pipes: [compare, look],
      ...run,
    },
  );
  if (track.changed.length === 0)
    throw new MediaError("corrupt", video.id, "none of its frames could be read");
  return { track, looks, shown };
}

/** Reads a file's sound once: its level, its silences, and its samples for whoever looks for a beat. */
async function hear(
  file: { id: string; source: string; durationSec: number },
  settings: ScoutSettings,
  run: Run,
): Promise<{ samples: Int16Array; pauses: [number, number][]; loudness: number | null }> {
  const chunks: Buffer[] = [];
  const { stderr } = await runFfmpeg(
    [
      "-v",
      "info",
      "-protocol_whitelist",
      "file,pipe",
      "-format_whitelist",
      SOUND_FORMATS,
      "-i",
      file.source,
      "-map",
      "0:a:0",
      "-vn",
      "-sn",
      "-dn",
      "-af",
      // A track that begins after the picture is silent until then.
      `aresample=async=1:first_pts=0,ebur128=framelog=quiet,aresample=${SOUND_RATE}`,
      "-ac",
      "1",
      "-f",
      "s16le",
      "pipe:3",
    ],
    {
      mediaId: file.id,
      timeoutMs: Math.max(LEAST_PATIENCE_MS, file.durationSec * settings.patience * 1000),
      durationSec: file.durationSec,
      pipes: [(chunk) => chunks.push(chunk)],
      ...run,
    },
  );
  const bytes = Buffer.concat(chunks);
  const samples = new Int16Array(bytes.length >> 1);
  for (let i = 0; i < samples.length; i++) samples[i] = bytes.readInt16LE(i * 2);
  const measured = Number(/Integrated loudness:\s+I:\s+(-?[\d.]+) LUFS/.exec(stderr)?.[1] ?? Number.NaN);
  const loudness = Number.isFinite(measured) && measured > SILENT_LUFS ? measured : null;
  return { samples, pauses: loudness === null ? [] : pausesOf(levelsOf(samples)), loudness };
}

/** Writes a file's sound, small, in parts that end in a silence. */
async function writeSpeech(
  jobDir: string,
  file: { id: string; source: string; durationSec: number },
  pauses: readonly (readonly [number, number])[],
  settings: ScoutSettings,
  signal: AbortSignal | undefined,
): Promise<SpeechPart[]> {
  const count = Math.max(1, Math.round(file.durationSec / SPEECH_PART_SEC));
  const edges = [0];
  for (let part = 1; part < count; part++) {
    const ideal = (file.durationSec * part) / count;
    const [best] = pauses
      .map(([from, to]) => (from + to) / 2)
      .filter((at) => Math.abs(at - ideal) < SPEECH_PART_SEC / 3)
      .sort((a, b) => Math.abs(a - ideal) - Math.abs(b - ideal));
    edges.push(round(best ?? ideal));
  }
  edges.push(file.durationSec);
  const parts: SpeechPart[] = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const fromSec = edges[i] as number;
    const toSec = edges[i + 1] as number;
    const name = `work/scout/${file.id}-speech-${i + 1}.mp3`;
    await runFfmpeg(
      [
        "-v",
        "error",
        "-ss",
        fromSec.toFixed(3),
        ...SOUND_INPUT,
        "-i",
        file.source,
        "-t",
        (toSec - fromSec).toFixed(3),
        "-map",
        "0:a:0",
        "-vn",
        "-af",
        "aresample=async=1:first_pts=0",
        "-ac",
        "1",
        "-ar",
        String(SOUND_RATE),
        "-c:a",
        "libmp3lame",
        "-b:a",
        `${SPEECH_KBPS}k`,
        "-map_metadata",
        "-1",
        "-f",
        "mp3",
        "-y",
        path.join(jobDir, name),
      ],
      {
        mediaId: file.id,
        timeoutMs: Math.max(LEAST_PATIENCE_MS, (toSec - fromSec) * settings.patience * 1000),
        ...(signal ? { signal } : {}),
      },
    );
    parts.push({ file: name, fromSec, toSec });
  }
  return parts;
}

/** The pictures a stretch is known by: its sharpest, and one of its end when that looks otherwise. */
function chosen(looks: readonly Look[], track: FrameTrack, inSec: number, outSec: number): Look[] {
  const inside = looks.filter((look) => look.atSec >= inSec && look.atSec < outSec);
  const middle = (inSec + outSec) / 2;
  if (inside.length === 0) {
    const [nearest] = [...looks].sort((a, b) => Math.abs(a.atSec - middle) - Math.abs(b.atSec - middle));
    return nearest === undefined ? [] : [nearest];
  }
  const sharpest = (some: readonly Look[]): Look =>
    some.reduce((best, look) => (look.sharpness > best.sharpness + 0.02 ? look : best));
  const print = (atSec: number): string =>
    track.print[Math.min(track.print.length - 1, Math.round(atSec * track.rate))] as string;
  const first = inside.filter((look) => look.atSec < middle);
  const second = inside.filter((look) => look.atSec >= middle);
  if (outSec - inSec >= 3 && first.length > 0 && second.length > 0) {
    const a = sharpest(first);
    const b = sharpest(second);
    if (printDistance(print(a.atSec), print(b.atSec)) > 12) return [a, b];
  }
  // The middle half of a stretch shows what it is: its ends may still be on the way there.
  const core = inside.filter((look) => Math.abs(look.atSec - middle) <= (outSec - inSec) / 4);
  return [sharpest(core.length > 0 ? core : inside)];
}

async function scoutVideo(
  jobDir: string,
  item: MediaItem,
  settings: ScoutSettings,
  { soundOnly, ...run }: ScoutRun,
): Promise<Scouting> {
  const video = await probeVideo(jobDir, item, settings);
  const { signal } = run;
  const source = { id: item.id, source: video.file, durationSec: video.durationSec };
  const known = {
    ...{ id: item.id, ok: true as const, kind: "video" as const },
    ...{ width: video.width, height: video.height, hasAudio: video.hasAudio },
    fps: outputFps(video.fps, 240, video.clockFps),
  };
  const soundOf = async (heard: Awaited<ReturnType<typeof hear>> | undefined): Promise<SoundFacts> => {
    const { pauses, loudness } = heard ?? { pauses: [], loudness: null };
    const speech = loudness === null ? [] : await writeSpeech(jobDir, source, pauses, settings, signal);
    return { pauses, loudness, speech };
  };
  if (soundOnly) {
    const heard = video.hasAudio ? await hear(source, settings, run) : undefined;
    return { ...known, durationSec: video.durationSec, shots: [], ...(await soundOf(heard)) };
  }
  const [seen, heard] = await Promise.all([
    watch(video, settings, run),
    video.hasAudio ? hear(source, settings, signal ? { signal } : {}) : undefined,
  ]);
  const { track, looks, shown } = seen;
  const pauses = heard?.pauses ?? [];
  // A container may say more than its frames fill.
  const durationSec = Math.min(video.durationSec, (track.changed.length + 1) / track.rate);
  const shots: Shot[] = [];
  for (const [from, to] of stretchesOf(track, durationSec, pauses)) {
    const pictures = chosen(looks, track, from, to);
    const inside = looks.filter((look) => look.atSec >= from && look.atSec < to);
    const sharp = (inside.length > 0 ? inside : pictures).map((look) => look.sharpness).sort((a, b) => a - b);
    const frames: Shot["frames"] = [];
    for (const [index, look] of pictures.entries()) {
      const file = `work/scout/${item.id}-${shots.length + 1}-${index + 1}.jpg`;
      await writeFile(path.join(jobDir, file), await look.jpeg);
      frames.push({ atSec: round(look.atSec), file, ...shown });
    }
    shots.push({
      inSec: round(from),
      outSec: round(to),
      sharpness: round(sharp[sharp.length >> 1] ?? 0),
      ...factsOf(track, from, to),
      frames,
    });
  }
  return { ...known, durationSec, shots, ...(await soundOf(heard)) };
}

async function scoutImage(jobDir: string, item: MediaItem, settings: ScoutSettings): Promise<Scouting> {
  const picture = await prepareImage(item, jobDir, {
    maxEdge: settings.maxEdge,
    maxPixels: settings.maxInputPixels,
    timeoutMs: settings.timeoutMs,
  });
  const shown = fitted(picture, SHOWN_EDGE);
  const { data, info } = await sharp(picture.file)
    .flatten({ background: "#ffffff" })
    .resize({ ...shown, fit: "fill" })
    .toColourspace("srgb")
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const size = { width: info.width, height: info.height };
  const luma = lumaOf(data);
  const { red, green, blue } = meansOf(data);
  const light = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  const file = `work/scout/${item.id}-1-1.jpg`;
  await writeFile(path.join(jobDir, file), await jpegOf(data, size));
  return {
    id: item.id,
    ok: true,
    kind: "image",
    width: picture.width,
    height: picture.height,
    shots: [
      {
        inSec: 0,
        outSec: 0,
        sharpness: round(sharpnessOf(luma, size)),
        light,
        motion: 0,
        shake: 0,
        tone: { luma: light, red, green, blue },
        print: printOf(luma, size),
        frames: [{ atSec: 0, file, ...size }],
      },
    ],
  };
}

async function scoutSound(
  jobDir: string,
  item: MediaItem,
  settings: ScoutSettings,
  run: Run,
): Promise<Scouting> {
  const source = await locate(item, jobDir);
  const heard = await hear({ id: item.id, source, durationSec: 60 }, settings, run);
  const durationSec = round(heard.samples.length / SOUND_RATE);
  if (durationSec < 0.1)
    throw new MediaError("corrupt", item.id, `"${item.file}" has no sound that can be read`);
  const { beats, pulse } = beatsOf(heard.samples);
  return {
    id: item.id,
    ok: true,
    kind: "audio",
    durationSec,
    beats,
    pulse: round(pulse),
    pauses: heard.pauses,
    loudness: heard.loudness,
    speech:
      heard.loudness === null
        ? []
        : await writeSpeech(jobDir, { id: item.id, source, durationSec }, heard.pauses, settings, run.signal),
  };
}

/**
 * Reads one file of a montage for everything that will be asked of it: its shots and what
 * was measured of each, where its sound rests, its beat. A file that cannot be read is an
 * answer of its own, never the end of the others.
 */
export async function scoutFile(
  jobDir: string,
  item: MediaItem,
  settings: ScoutSettings,
  { soundOnly, ...run }: ScoutRun = {},
): Promise<Scouting> {
  await mkdir(path.join(jobDir, "work", "scout"), { recursive: true });
  try {
    if (item.kind === "image") return await scoutImage(jobDir, item, settings);
    if (item.kind === "audio") return await scoutSound(jobDir, item, settings, run);
    return await scoutVideo(jobDir, item, settings, { ...run, ...(soundOnly ? { soundOnly } : {}) });
  } catch (error) {
    if (error instanceof JobCancelledError) throw error;
    if (error instanceof MediaError)
      return { id: item.id, ok: false, code: error.code, message: error.message };
    if (error instanceof FfmpegError) {
      const message = new MediaError("corrupt", item.id, `"${item.file}" could not be read to its end`)
        .message;
      return { id: item.id, ok: false, code: "corrupt", message };
    }
    throw error;
  }
}
