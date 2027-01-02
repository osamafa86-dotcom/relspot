import { rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SoundRules } from "@relspot/core";
import sharp from "sharp";
import { FILM_PATTERN, frameFile, type OverlayFrames } from "./capture.ts";
import { runFfmpeg } from "./ffmpeg.ts";
import { GRAIN_FRAMES, writeGrain } from "./grain.ts";
import { MediaError, type PreparedSound, type PreparedVideo } from "./media.ts";
import type { VideoSlot } from "./page.ts";
import { clipUnder, writeSound } from "./sound.ts";
import { type FramePlan, frameTime } from "./timeline.ts";
import { TONEMAP, VIDEO_INPUT } from "./video-probe.ts";

/** How a clip is encoded. */
export interface EncodeSettings {
  /** x264's constant quality: lower is better. */
  crf: number;
  preset: string;
  /** The sound's bit rate, in kbit/s. */
  audioKbps: number;
  /** The loudness the sound is brought to, in LUFS. Left out, the sound stays as it came. */
  loudness?: number;
  threads: number;
  /** The least a picture of 1080x1920 is worth sending at, in kbit/s: other sizes by their pixels. */
  minKbps: number;
}

/** The last stretch of the sound over which it fades out, when the design ends after the footage. */
const FADE_SEC = 0.35;
/** The blurred copy behind footage that is shown whole: `.rs-blur` of the templates' base.css. */
export const BACKDROP = { blur: 40, grow: 1.15, brightness: 0.75 };
/** Sound is never made louder than this many dB: silence with a hum stays quiet. */
const MOST_GAIN_DB = 20;
/** Under this many bits a second no picture is worth sending, however small. */
const LEAST_OF_ALL_BPS = 50_000;
/** The picture the settings' least rate is said for. */
const LEAST_RATE_PIXELS = 1080 * 1920;
/** A blur of less than this many pixels is none. */
const LEAST_BLUR = 0.5;
/** With less than this for the picture, the sound gives way too. */
const TIGHT_VIDEO_BPS = 2_000_000;
/** Part of a size limit that is left for the container and for the encoder's misses. */
const HEADROOM = 0.94;
/** The highest number the encoder takes for a rate or for a buffer: above it, it refuses. */
const MOST_RATE_BPS = 2_000_000_000;
/**
 * H.264's levels from 3.0 up: the largest frame in macroblocks, and the most macroblocks a
 * second. Level 4.1 is left out: it differs from 4.0 only in the rate a stream may spend.
 */
const LEVELS: readonly (readonly [name: string, frame: number, aSecond: number])[] = [
  ["3.0", 1620, 40_500],
  ["3.1", 3600, 108_000],
  ["3.2", 5120, 216_000],
  ["4.0", 8192, 245_760],
  ["4.2", 8704, 522_240],
  ["5.0", 22_080, 589_824],
  ["5.1", 36_864, 983_040],
  ["5.2", 36_864, 2_073_600],
  ["6.0", 139_264, 4_177_920],
  ["6.1", 139_264, 8_355_840],
  ["6.2", 139_264, 16_711_680],
];

/**
 * The lowest level a picture of this size and rate needs. It is said to the encoder, which
 * would otherwise raise the level with the size limit it is given: a file allowed 2000 MB
 * would claim the highest level there is, and a phone's decoder may refuse it. The encoder
 * keeps as many reference frames as the level allows. Undefined for a picture beyond the
 * last level: the encoder then decides.
 */
export function h264Level(
  width: number,
  height: number,
  fps: { num: number; den: number },
): string | undefined {
  const across = Math.ceil(width / 16);
  const down = Math.ceil(height / 16);
  const frame = across * down;
  const aSecond = (frame * fps.num) / fps.den;
  return LEVELS.find(
    ([, most, mostASecond]) =>
      frame <= most && aSecond <= mostASecond && Math.max(across, down) <= Math.sqrt(8 * most),
  )?.[0];
}

export const SCALER = "lanczos+accurate_rnd+full_chroma_int";
const rate = (fps: { num: number; den: number }): string => `${fps.num}/${fps.den}`;
export const even = (value: number): number => value - (value % 2);

type Sized = { width: number; height: number };

/** The size at which footage covers a slot. */
export function coverSize(video: Sized, slot: Sized, grow = 1): { width: number; height: number } {
  const by = Math.max(slot.width / video.width, slot.height / video.height) * grow;
  return {
    width: Math.max(slot.width, Math.ceil(video.width * by - 1e-6)),
    height: Math.max(slot.height, Math.ceil(video.height * by - 1e-6)),
  };
}

/**
 * The filters that bring HDR footage, which is shown no larger than `most`, to ordinary
 * colours. They work in floating point, so they are given no more pixels than are shown: a 4K
 * frame is a hundred megabytes at every step of it.
 */
export function toneMapped(video: Sized, most: Sized): string[] {
  const by = Math.min(1, most.width / video.width);
  const size = (edge: number): number => Math.max(2, even(Math.round(edge * by)));
  return [...(by < 1 ? [`scale=${size(video.width)}:${size(video.height)}:flags=lanczos`] : []), TONEMAP];
}

/** The size at which footage is whole inside a slot. */
export function containSize(video: Sized, slot: Sized): { width: number; height: number } {
  const by = Math.min(slot.width / video.width, slot.height / video.height);
  return {
    width: Math.max(1, Math.min(slot.width, Math.round(video.width * by))),
    height: Math.max(1, Math.min(slot.height, Math.round(video.height * by))),
  };
}

/** A Gaussian blur of `sigma` pixels. A strong one is worked on a smaller copy: nothing fine is left to lose. */
export function soften(sigma: number, width: number, height: number): string {
  const shrink = sigma >= 16 ? 4 : sigma >= 8 ? 2 : 1;
  const blur = `gblur=sigma=${(sigma / shrink).toFixed(3)}`;
  if (shrink === 1) return blur;
  return [
    `scale=${Math.ceil(width / shrink)}:${Math.ceil(height / shrink)}:flags=bilinear`,
    blur,
    `scale=${width}:${height}:flags=bicubic`,
  ].join(",");
}

/** A file's path as a filter's option in a graph takes it. */
export const quoted = (file: string): string =>
  `'${file.replace(/[\\':]/g, "\\$&").replaceAll("'", "'\\''")}'`;

/**
 * The filter graph: the footage into its slot, the blur the page asks of it, the page and the
 * design over it. Input 0 is the footage, input 1 the design. The picture is worked with full
 * colour detail in BT.709 and comes out as `[v]`, the sound as `[a]`. Pure.
 */
export function filterGraph(input: {
  video: PreparedVideo;
  /** Where the footage goes, in output pixels. */
  slot: VideoSlot;
  /** The size of the design layer, in output pixels. */
  width: number;
  height: number;
  /** Output pixels to one page pixel. */
  scale: number;
  /** The output's rate. Left out for a single frame. */
  fps?: { num: number; den: number };
  /** For how long the footage's last frame is held after its end, in seconds. */
  holdSec?: number;
  /**
   * The blur the page asks of the footage, in output pixels. With `track`, a file of commands
   * (blurCommands) gives it its strength frame by frame, and it is worked only between those
   * two instants.
   */
  blur?: { sigma: number; track?: { file: string; fromSec: number; toSec: number } };
  /**
   * "video": frames for the encoder. "still": one picture in RGB. "frames": the footage alone as
   * it fills its slot, for a page that draws a film; there is no design then.
   */
  as: "video" | "still" | "frames";
  /** With "frames": the pad they leave by before they are made pictures of, by PICTURE or softFrames. */
  frames?: string;
}): string {
  const { video, slot } = input;
  const parts: string[] = [];
  // HDR footage is BT.709 once it has been tone-mapped.
  const matrix = video.hdr ? "bt709" : video.matrix;
  // A design is laid over colours that are as fine as its own. A film's page takes JPEGs, as fine as
  // footage is: what needs no other size is then not worked on at all.
  const colours = input.as === "frames" ? "yuv420" : "yuv444";
  const sized = (size: { width: number; height: number }): string =>
    `scale=${size.width}:${size.height}:in_color_matrix=${matrix}:out_color_matrix=bt709:out_range=tv:flags=${SCALER},setsar=1,format=${colours}p`;

  const cover = coverSize(video, slot);
  const whole = containSize(video, slot);
  const fills = whole.width === slot.width && whole.height === slot.height;
  const fit = slot.fit !== "cover" && fills ? "cover" : slot.fit;
  const backdrop = coverSize(video, slot, BACKDROP.grow);

  const first: string[] = [];
  if (input.fps) first.push(`fps=fps=${rate(input.fps)}:start_time=0`);
  if (video.hdr) {
    first.push(...toneMapped(video, fit === "cover" ? cover : fit === "contain" ? whole : backdrop));
  }
  let source = "[0:v]";
  if (first.length > 0) {
    parts.push(`[0:v]${first.join(",")}[src]`);
    source = "[src]";
  }

  const place = `${Math.floor((slot.width - whole.width) / 2)}:${Math.floor((slot.height - whole.height) / 2)}`;
  if (fit === "cover") {
    const x = Math.round((cover.width - slot.width) * slot.focusX);
    const y = Math.round((cover.height - slot.height) * slot.focusY);
    parts.push(`${source}${sized(cover)},crop=${slot.width}:${slot.height}:${x}:${y}[vid]`);
  } else if (fit === "contain") {
    parts.push(
      `color=c=0x${slot.background.replace(/^#/, "")}:s=${slot.width}x${slot.height}:r=${input.fps ? rate(input.fps) : "25"},format=rgb24,scale=out_color_matrix=bt709:out_range=tv,format=${colours}p[ground]`,
      `${source}${sized(whole)}[fg]`,
      `[ground][fg]overlay=${place}:format=${colours}:shortest=1[vid]`,
    );
  } else {
    const x = Math.floor((backdrop.width - slot.width) / 2);
    const y = Math.floor((backdrop.height - slot.height) / 2);
    const dim = (mid: number): string => `'${mid}+(val-${mid})*${BACKDROP.brightness}'`;
    parts.push(
      `${source}split[wide][narrow]`,
      `[wide]${sized(backdrop)},crop=${slot.width}:${slot.height}:${x}:${y},${soften(BACKDROP.blur * BACKDROP.grow * input.scale, slot.width, slot.height)},lutyuv=y=${dim(16)}:u=${dim(128)}:v=${dim(128)}[ground]`,
      `[narrow]${sized(whole)}[fg]`,
      `[ground][fg]overlay=${place}:format=${colours}[vid]`,
    );
  }

  let picture = "[vid]";
  if (input.holdSec !== undefined) {
    // The encode ends at its own length: a second more covers footage shorter than it says.
    parts.push(`${picture}tpad=stop_mode=clone:stop_duration=${(input.holdSec + 1).toFixed(3)}[held]`);
    picture = "[held]";
  }
  if (input.blur?.track) {
    const { file, fromSec, toSec } = input.blur.track;
    const when = `enable='between(t,${fromSec.toFixed(4)},${toSec.toFixed(4)})'`;
    parts.push(
      `${picture}sendcmd=f=${quoted(file)},gblur@${VEIL}=sigma=${input.blur.sigma.toFixed(3)}:steps=2:${when}[blurred]`,
    );
    picture = "[blurred]";
  } else if (input.blur) {
    parts.push(`${picture}${soften(input.blur.sigma, slot.width, slot.height)}[blurred]`);
    picture = "[blurred]";
  }

  if (input.as === "frames") {
    parts.push(input.frames === undefined ? `${picture}${PICTURE}[v]` : `${picture}null${input.frames}`);
    return `sws_flags=${SCALER};${parts.join(";")}`;
  }

  const wholePage =
    slot.x === 0 && slot.y === 0 && slot.width === input.width && slot.height === input.height;
  if (!wholePage) {
    parts.push(`${picture}pad=${input.width}:${input.height}:${slot.x}:${slot.y}:color=black[page]`);
    picture = "[page]";
  }

  const last =
    input.as === "still"
      ? `scale=in_color_matrix=bt709:in_range=tv:flags=${SCALER},format=rgb24`
      : [
          // H.264 with 4:2:0 colour takes even sizes only.
          ...(input.width % 2 || input.height % 2
            ? [`crop=${even(input.width)}:${even(input.height)}:0:0`]
            : []),
          "format=yuv420p",
        ].join(",");
  parts.push(
    "[1:v]scale=in_range=full:out_range=tv:out_color_matrix=bt709,format=yuva444p[design]",
    `${picture}[design]overlay=format=yuv444:eof_action=repeat,${last}[v]`,
  );
  return `sws_flags=${SCALER};${parts.join(";")}`;
}

/**
 * From a video's colours to a picture's: a JPEG keeps them in BT.601, over the whole range. This filter
 * changes them on every core, where the scaler takes several times as long on one.
 */
export const PICTURE =
  "format=yuv420p,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv,colorspace=space=bt470bg:primaries=bt709:trc=bt709:range=pc:format=yuv420p:fast=1";

/**
 * Pictures of frames halved in size and blurred: `strongest` is the most they are, and the
 * file of commands (blurCommands) gives each its own, both in the pixels of the half. Pure.
 */
export function softFrames(size: Sized, strongest: number, commands: string): string {
  const [width, height] = [size.width, size.height].map((side) => Math.max(2, 2 * Math.round(side / 4)));
  return [
    `scale=${width}:${height}:flags=area,format=yuv420p,setsar=1`,
    `sendcmd=f=${quoted(commands)}`,
    `gblur@${VEIL}=sigma=${strongest.toFixed(3)}:steps=2`,
    PICTURE,
  ].join(",");
}

/**
 * The graph of a film, whose frames are whole: to the video's colours, with the grain over
 * them where there is any. Input 1 is the film, input 2 the grain. Pure.
 */
export function filmGraph(size: Sized, grain: boolean): string {
  const odd = size.width % 2 || size.height % 2;
  const frames = [
    // Back from a picture's colours (PICTURE) to a video's.
    "format=yuvj420p",
    ...(odd ? [`crop=${even(size.width)}:${even(size.height)}:0:0`] : []),
    "setparams=colorspace=bt470bg:color_primaries=bt709:color_trc=bt709:range=pc",
    "colorspace=space=bt709:primaries=bt709:trc=bt709:range=tv:format=yuv420p:fast=1",
    "setsar=1",
  ].join(",");
  if (!grain) return `[1:v]${frames}[v]`;
  // Grain is light and no colour; what it would take under black or over white stays there.
  return [
    `[1:v]${frames}[film]`,
    `[2:v]crop=${even(size.width)}:${even(size.height)}:0:0,format=gray,scale=in_range=pc:out_range=pc,format=yuv420p,setsar=1[grain]`,
    "[film][grain]blend=c0_mode=grainmerge:c1_mode=normal:c2_mode=normal:shortest=1,lutyuv=y='clip(val,16,235)'[v]",
  ].join(";");
}

/** Ends the sound with the footage, and is silent from there to the design's end. */
function fadeOut(clipSec: number, playedSec: number): string[] {
  const fade = Math.min(FADE_SEC, clipSec / 4);
  return [
    `afade=t=out:st=${(clipSec - fade).toFixed(4)}:d=${fade.toFixed(4)}`,
    `apad=whole_dur=${playedSec.toFixed(4)}`,
  ];
}

/** The loudest a moment of it may be, in decibels. */
const PEAK_DB = -1.5;

/**
 * Measures the clip's loudness and gives the filter that brings it to `target` LUFS in one
 * even step. Sound that cannot be measured, which is silence, gets no filter.
 */
async function loudnessFilter(
  video: PreparedVideo,
  target: number,
  opts: { timeoutMs: number; signal?: AbortSignal },
): Promise<string | undefined> {
  const { stderr } = await runFfmpeg(
    [
      "-v",
      "info",
      ...VIDEO_INPUT,
      "-i",
      video.file,
      "-map",
      "0:a:0",
      "-vn",
      "-sn",
      "-dn",
      "-af",
      `loudnorm=I=${target}:TP=${PEAK_DB}:LRA=11:print_format=json`,
      "-f",
      "null",
      "-",
    ],
    { mediaId: video.id, timeoutMs: opts.timeoutMs, ...(opts.signal ? { signal: opts.signal } : {}) },
  );
  const found = [...stderr.matchAll(/\{[^{}]*"input_i"[^{}]*\}/g)].at(-1);
  if (!found) return undefined;
  let measured: Record<string, string>;
  try {
    measured = JSON.parse(found[0]) as Record<string, string>;
  } catch {
    return undefined;
  }
  const loud = Number(measured.input_i);
  const peak = Number(measured.input_tp);
  const range = Number(measured.input_lra);
  const threshold = Number(measured.input_thresh);
  const offset = Number(measured.target_offset);
  if (![loud, peak, range, threshold].every(Number.isFinite)) return undefined;
  // Of a clip under three seconds the filter loses nearly everything when it does not work in
  // one even step, which it does only where the loudest moment stays under its ceiling.
  const room = video.durationSec < 3.2 ? PEAK_DB - peak : Number.POSITIVE_INFINITY;
  const goal = Math.max(-70, Math.min(target, loud + MOST_GAIN_DB, loud + room - 0.02));
  // A target range under the measured one would make the filter ride the level instead.
  const wide = Math.min(50, Math.max(11, Math.ceil(range)));
  return [
    `loudnorm=I=${goal.toFixed(2)}:TP=${PEAK_DB}:LRA=${wide}`,
    // A range of exactly nothing, which a short or an even sound has, is read as "not measured".
    `measured_I=${loud}:measured_TP=${peak}:measured_LRA=${Math.max(0.01, range)}:measured_thresh=${threshold}`,
    `offset=${goal === target && Number.isFinite(offset) ? offset : 0}:linear=true`,
  ].join(":");
}

/** The name the blur that grows goes by in the graph: its commands are sent to it. */
const VEIL = "veil";

/** The commands that give the blur its strength at each frame, in output pixels, as `sendcmd` reads them. */
export function blurCommands(blur: readonly number[], fps: { num: number; den: number }): string {
  const lines: string[] = [];
  let said: number | undefined;
  blur.forEach((sigma, frame) => {
    if (sigma < LEAST_BLUR || sigma === said) return;
    said = sigma;
    // Half a frame early: the command is there when its frame comes.
    const at = Math.max(0, ((frame - 0.5) * fps.den) / fps.num);
    // The filter keeps the two directions apart once it runs: each is told.
    const strength = sigma.toFixed(3);
    lines.push(`${at.toFixed(5)} gblur@${VEIL} sigma ${strength}, gblur@${VEIL} sigmaV ${strength};`);
  });
  return `${lines.join("\n")}\n`;
}

/**
 * The design's pictures as FFmpeg's `concat` reads them: each one that was drawn, once, and
 * for how long it stands. A design rests for much of a clip, and a picture that is read and
 * converted again for every frame it stands costs as much as one that moves.
 */
export function pictureList(plan: FramePlan): string {
  const { fps, drawn } = plan;
  // Each length is taken between two rounded instants, so that no error adds up over a long clip.
  const at = (frame: number): number => Math.round(frameTime(frame, fps) * 1e6);
  const lines = drawn.map((frame, i) => {
    const stands = at(drawn[i + 1] ?? plan.frames) - at(frame);
    // The rate is the clock a picture's instant is counted by: without it, twenty-five a second.
    return `file ${frameFile(frame)}\noption framerate ${rate(fps)}\nduration ${(stands / 1e6).toFixed(6)}\n`;
  });
  return `ffconcat version 1.0\n${lines.join("")}`;
}

/** The least bits a second a picture of this size is worth sending at. */
export function leastRate(width: number, height: number, minKbps: number): number {
  return Math.max(LEAST_OF_ALL_BPS, Math.round((minKbps * 1000 * width * height) / LEAST_RATE_PIXELS));
}

/** The bits a file of at most `maxBytes` holds, with room left for the container. */
const bitsUnder = (maxBytes: number): number => Math.floor(maxBytes * 8 * HEADROOM);

/**
 * What a limit on the file leaves for the picture of a clip, in bits a second. The sound
 * gives way first: it is brought to 128 kbit/s where the picture would otherwise be tight
 * or under `least`. `buffer` is how far the encoder may run ahead of its rate, in seconds.
 */
export function rateUnder(
  maxBytes: number,
  durationSec: number,
  hasAudio: boolean,
  audioKbps: number,
  least: number,
): { videoBps: number; audioKbps: number; buffer: number } {
  // The encoder may run ahead of its rate by one buffer: the buffer counts as time.
  const buffer = Math.min(1, durationSec / 4);
  const left = (kbps: number): number =>
    (bitsUnder(maxBytes) - (hasAudio ? kbps * 1000 * durationSec : 0)) / (durationSec + buffer);
  let videoBps = left(audioKbps);
  if (videoBps < Math.max(TIGHT_VIDEO_BPS, least) && audioKbps > 128) {
    audioKbps = 128;
    videoBps = left(audioKbps);
  }
  return { videoBps, audioKbps, buffer };
}

/** The whole seconds of clip a limit on the file takes with the picture at `least` bits a second. */
export function longestUnder(maxBytes: number, hasAudio: boolean, least: number): number {
  const sound = hasAudio ? 128_000 : 0;
  const bits = bitsUnder(maxBytes);
  const long = (bits - least) / (least + sound);
  // Under four seconds the buffer is a quarter of the clip.
  return Math.max(0, Math.floor(long >= 4 ? long : bits / (1.25 * least + sound)));
}

/**
 * The refusal of a clip that a limit on the file cannot hold at a rate worth sending.
 * `playedSec` is its length with what the design adds after it.
 */
export function tooLong(
  video: { id: string; hasAudio: boolean; durationSec: number },
  playedSec: number,
  maxBytes: number,
  least: number,
): MediaError {
  const added = Math.max(0, playedSec - video.durationSec);
  const maxSec = Math.max(0, Math.floor(longestUnder(maxBytes, video.hasAudio, least) - added));
  return new MediaError(
    "too_large",
    video.id,
    `the clip is ${Math.round(video.durationSec)} s long: a file of at most ${Math.floor(maxBytes / 1e6)} MB takes ${maxSec} s of it with the picture at the least it is worth sending at, ${Math.round(least / 1000)} kbit/s (RELSPOT_VIDEO_MIN_KBPS)`,
    { maxSec },
  );
}

/**
 * Lays the design over the footage and encodes the clip: H.264 at the settings' quality with
 * the index in front, AAC sound brought to the settings' loudness. With `maxBytes` the encode
 * is held so that the file cannot pass it; `limited` then says whether that cost quality.
 * Either the whole file is written or, on any failure, nothing is.
 */
export async function composeVideo(input: {
  video: PreparedVideo;
  frames: OverlayFrames;
  out: string;
  settings: EncodeSettings;
  /** The sound the team keeps for the template. It leads, and the clip's own gives way to it. */
  sound?: { file: PreparedSound; rules: SoundRules } | undefined;
  maxBytes?: number;
  timeoutMs: number;
  signal?: AbortSignal;
  onProgress?: (part: number) => void;
}): Promise<{ bytes: number; limited: boolean; durationSec: number }> {
  const { video, frames, settings } = input;
  const fps = frames.plan.fps;
  const durationSec = (frames.plan.frames * fps.den) / fps.num;
  const run = {
    mediaId: video.id,
    timeoutMs: input.timeoutMs,
    ...(input.signal ? { signal: input.signal } : {}),
  };

  let strongest = 0;
  let firstBlurred = -1;
  let lastBlurred = -1;
  frames.blur.forEach((value, frame) => {
    if (value < LEAST_BLUR) return;
    strongest = Math.max(strongest, value);
    if (firstBlurred < 0) firstBlurred = frame;
    lastBlurred = frame;
  });
  const { film } = frames;
  const pictures = path.join(frames.dir, "design.ffconcat");
  if (film === undefined) await writeFile(pictures, pictureList(frames.plan));
  const track = path.join(frames.dir, "blur.cmd");
  if (strongest > 0) await writeFile(track, blurCommands(frames.blur, fps));

  // What the design plays after the footage. A clip's own last frame is no tail.
  const rest = durationSec - video.durationSec;
  const holdSec = rest > (1.5 * fps.den) / fps.num ? rest : undefined;

  const hasAudio = video.hasAudio || input.sound !== undefined;
  let audioKbps = settings.audioKbps;
  let maxrate: number | undefined;
  let buffer = 0;
  const least = leastRate(even(frames.width), even(frames.height), settings.minKbps);
  if (input.maxBytes !== undefined) {
    const under = rateUnder(input.maxBytes, durationSec, hasAudio, audioKbps, least);
    if (under.videoBps < least) throw tooLong(video, durationSec, input.maxBytes, least);
    ({ videoBps: maxrate, audioKbps, buffer } = under);
  }

  let audio: string | undefined;
  if (video.hasAudio) {
    const level =
      settings.loudness === undefined ? undefined : await loudnessFilter(video, settings.loudness, run);
    audio = [
      "aresample=48000",
      ...(level ? [level, "aresample=48000"] : []),
      "aformat=sample_fmts=fltp:channel_layouts=stereo",
      ...(holdSec === undefined ? [] : fadeOut(video.durationSec, durationSec)),
    ].join(",");
  }

  /** Where the design's pictures, the grain and the kept sound come from: inputs 1 and on. */
  const inputs: string[][] = [];
  let kept: { file: string; input: number } | undefined;
  if (film === undefined) {
    // The list is written here and names files of its own folder; it could not give a rate otherwise.
    const list = ["-protocol_whitelist", "file", "-f", "concat", "-safe", "0", "-i", pictures];
    inputs.push(list);
  } else {
    const framed = ["-f", "image2", "-framerate", rate(fps)];
    inputs.push([...framed, "-start_number", "0", "-i", path.join(frames.dir, FILM_PATTERN)]);
    if (film.grain !== undefined) {
      const pattern = await writeGrain(frames.dir, frames.width, frames.height, film.grain);
      const turns = Math.ceil(frames.plan.frames / GRAIN_FRAMES);
      const again = ["-stream_loop", String(turns), ...framed, "-start_number", "0"];
      inputs.push([...again, "-i", path.join(frames.dir, pattern)]);
    }
  }
  if (input.sound !== undefined) {
    const { file, rules } = input.sound;
    kept = { file: path.join(frames.dir, "sound.wav"), input: inputs.length + 1 };
    await writeSound(file, rules, { file: kept.file, durationSec, under: video.hasAudio }, run);
    inputs.push(["-i", kept.file]);
  }
  const heard: string[] = [];
  if (kept === undefined) {
    if (audio !== undefined) heard.push(`[0:a:0]${audio}[a]`);
  } else if (audio === undefined) {
    heard.push(`[${kept.input}:a:0]aformat=sample_fmts=fltp:channel_layouts=stereo[a]`);
  } else if (input.sound !== undefined) {
    heard.push(
      `[0:a:0]${audio},${clipUnder(durationSec, input.sound.rules)}[own]`,
      `[${kept.input}:a:0]aformat=sample_fmts=fltp:channel_layouts=stereo[kept]`,
      "[kept][own]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.89:level=0[a]",
    );
  }

  const picture =
    film !== undefined
      ? filmGraph(frames, film.grain !== undefined)
      : filterGraph({
          video,
          slot: frames.slot,
          width: frames.width,
          height: frames.height,
          scale: frames.scale,
          fps,
          as: "video",
          ...(holdSec === undefined ? {} : { holdSec }),
          ...(strongest > 0
            ? {
                blur: {
                  sigma: strongest,
                  track: {
                    file: track,
                    fromSec: (firstBlurred * fps.den) / fps.num,
                    toSec: ((lastBlurred + 1) * fps.den) / fps.num,
                  },
                },
              }
            : {}),
        });
  const graph = [picture, ...heard].join(";");

  // The frames are the output's size already; the picture is written with even sides.
  const level = h264Level(even(frames.width), even(frames.height), fps);
  const partial = `${input.out}.partial`;
  const encode = (limit: number | undefined): Promise<unknown> =>
    runFfmpeg(
      [
        "-v",
        "error",
        ...VIDEO_INPUT,
        "-i",
        video.file,
        ...inputs.flat(),
        "-filter_complex",
        graph,
        "-map",
        "[v]",
        ...(heard.length > 0 ? ["-map", "[a]"] : []),
        "-t",
        durationSec.toFixed(6),
        "-c:v",
        "libx264",
        "-preset",
        settings.preset,
        "-crf",
        String(settings.crf),
        "-profile:v",
        "high",
        "-pix_fmt",
        "yuv420p",
        // A key frame every two seconds: a player can seek, and platforms cut cleanly.
        "-g",
        String(Math.max(1, Math.round((2 * fps.num) / fps.den))),
        "-threads",
        String(settings.threads),
        ...(level ? ["-level:v", level] : []),
        ...(limit === undefined
          ? []
          : [
              "-maxrate:v",
              String(Math.floor(Math.min(limit, MOST_RATE_BPS))),
              "-bufsize:v",
              String(Math.max(1, Math.floor(Math.min(limit, MOST_RATE_BPS) * buffer))),
            ]),
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-color_range",
        "tv",
        ...(heard.length > 0 ? ["-c:a", "aac", "-b:a", `${audioKbps}k`, "-ar", "48000", "-ac", "2"] : []),
        // Nothing of the source's own notes travels: a phone writes where it was.
        "-map_metadata",
        "-1",
        "-map_chapters",
        "-1",
        "-movflags",
        "+faststart",
        "-f",
        "mp4",
        "-y",
        partial,
      ],
      { ...run, durationSec, ...(input.onProgress ? { onProgress: input.onProgress } : {}) },
    );

  try {
    await encode(maxrate);
    let bytes = (await stat(partial)).size;
    if (input.maxBytes !== undefined && maxrate !== undefined && bytes > input.maxBytes) {
      // The encoder overran its rate. Once more, lower by as much as it overran.
      maxrate = Math.max(least / 2, Math.min(maxrate, MOST_RATE_BPS) * (input.maxBytes / bytes) * 0.92);
      await encode(maxrate);
      bytes = (await stat(partial)).size;
      if (bytes > input.maxBytes) {
        throw new MediaError(
          "too_large",
          video.id,
          `the clip could not be brought under ${Math.floor(input.maxBytes / 1e6)} MB`,
        );
      }
    }
    await rename(partial, input.out);
    const videoRate = (bytes * 8) / durationSec - (heard.length > 0 ? audioKbps * 1000 : 0);
    return { bytes, limited: maxrate !== undefined && videoRate >= maxrate * 0.9, durationSec };
  } finally {
    await rm(partial, { force: true });
    await rm(track, { force: true });
    await rm(pictures, { force: true });
  }
}

/**
 * One frame of the footage in its slot with a design over it, as a JPEG. `blur` is what the
 * design asks of the footage at that instant, in output pixels.
 */
export async function composeStill(input: {
  video: PreparedVideo;
  /** The design, as a PNG with a see-through background of `width` by `height`. */
  overlayPng: string;
  slot: VideoSlot;
  width: number;
  height: number;
  /** Output pixels to one page pixel. */
  scale: number;
  blur?: number;
  /** The instant of the footage that is shown. */
  atSec: number;
  out: string;
  quality: number;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<void> {
  const { video } = input;
  // The last frame starts one frame before the end.
  const last = Math.max(0, video.durationSec - (2 * video.fps.den) / video.fps.num);
  const graph = filterGraph({
    video,
    slot: input.slot,
    width: input.width,
    height: input.height,
    scale: input.scale,
    as: "still",
    ...(input.blur !== undefined && input.blur >= 0.5 ? { blur: { sigma: input.blur } } : {}),
  });
  const png = `${input.out}.partial.png`;
  const partial = `${input.out}.partial`;
  try {
    await runFfmpeg(
      [
        "-v",
        "error",
        "-ss",
        Math.max(0, Math.min(input.atSec, last)).toFixed(3),
        ...VIDEO_INPUT,
        "-i",
        video.file,
        "-i",
        input.overlayPng,
        "-filter_complex",
        graph,
        "-map",
        "[v]",
        "-frames:v",
        "1",
        "-c:v",
        "png",
        "-f",
        "image2",
        "-y",
        png,
      ],
      { mediaId: video.id, timeoutMs: input.timeoutMs, ...(input.signal ? { signal: input.signal } : {}) },
    );
    await sharp(png)
      .jpeg({ quality: input.quality, chromaSubsampling: "4:4:4", mozjpeg: true })
      .toFile(partial);
    await rename(partial, input.out);
  } finally {
    await rm(png, { force: true });
    await rm(partial, { force: true });
  }
}
