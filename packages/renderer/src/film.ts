import { existsSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { type Film, type Piece, playedSec, type SizeId } from "@relspot/core";
import sharp from "sharp";
import { JobCancelledError } from "./cancel.ts";
import { filmFile, type OverlayFrames, outputSlot } from "./capture.ts";
import { blurCommands, filterGraph, PICTURE, softFrames } from "./compose.ts";
import { runFfmpeg } from "./ffmpeg.ts";
import type { PreparedMedia, PreparedVideo } from "./media.ts";
import {
  type FilmFootage,
  type OpenedPage,
  openTemplatePage,
  TemplatePageError,
  type VideoSlot,
} from "./page.ts";
import { assertSound, buildPageData, pageFiles, type RenderDeps } from "./render-image.ts";
import type { LoadedTemplate } from "./templates.ts";
import { frameTime, planFrames } from "./timeline.ts";
import { VIDEO_INPUT } from "./video-probe.ts";

/** The footage's frames in the folder of a film, before its page has drawn on them. */
const FOOTAGE = "footage";
const sharpName = (frame: number): string => `g-${String(frame).padStart(6, "0")}.jpg`;
/** A frame that is blurred already, at half the size: as the page would blur it, for a fraction of the work. */
const softName = (frame: number): string => `s-${String(frame).padStart(6, "0")}.jpg`;
/** The least blur, in output pixels, in which half the size is not seen. */
const SOFT_FROM = 3;
/** How often a page looks for a frame of the footage that is still being written. */
const LOOK_MS = 15;

type Rate = { num: number; den: number };

type Run = { timeoutMs: number; signal?: AbortSignal };

/** Writes the one frame of footage at `atSec` as it fills its slot. */
async function writeFootageStill(
  video: PreparedVideo,
  slot: VideoSlot,
  scale: number,
  file: string,
  atSec: number,
  run: Run,
): Promise<void> {
  const graph = filterGraph({ video, slot, scale, width: slot.width, height: slot.height, as: "frames" });
  await runFfmpeg(
    [
      ...["-v", "error", "-ss", atSec.toFixed(4), ...VIDEO_INPUT, "-i", video.file],
      ...["-filter_complex", graph, "-map", "[v]", "-an", "-frames:v", "1"],
      ...["-c:v", "mjpeg", "-q:v", "2", "-f", "image2", "-update", "1", "-y", file],
    ],
    { mediaId: video.id, ...run },
  );
}

/** The stretches of frames that are wanted, as FFmpeg's `select` reads them. */
function chosen(wanted: readonly boolean[]): string {
  const stretches: string[] = [];
  for (let from = 0; from < wanted.length; from++) {
    if (!wanted[from]) continue;
    let to = from;
    while (wanted[to + 1]) to++;
    stretches.push(`between(n,${from},${to})`);
    from = to;
  }
  return stretches.join("+");
}

/**
 * Writes a picture of the footage for every frame of the film, each by its number: as it fills its
 * slot, or blurred already where `blur` asks for enough of it. Each appears whole, one after the other.
 */
async function writeFootage(
  video: PreparedVideo,
  slot: VideoSlot,
  dir: string,
  what: { fps: Rate; scale: number; frames: number; blur: readonly number[] },
  run: Run,
): Promise<void> {
  const { fps, scale, frames, blur } = what;
  const soft = Array.from({ length: frames }, (_, frame) => isSoft(blur, frame));
  const sharp = soft.map((is) => !is);
  const holdSec = Math.max(0, (frames * fps.den) / fps.num - video.durationSec);
  const graph = [
    filterGraph({
      ...{ video, slot, scale, width: slot.width, height: slot.height, fps, holdSec, as: "frames" },
      frames: "[all]",
    }),
  ];
  const outputs: string[] = [];
  const written = (pad: string, name: string, count: number): void => {
    outputs.push(
      ...["-map", pad, "-an", "-fps_mode", "passthrough", "-enc_time_base", `${fps.den}:${fps.num}`],
      ...["-frames:v", String(count), "-c:v", "mjpeg", "-q:v", "2", "-f", "image2", "-frame_pts", "1"],
      ...["-atomic_writing", "1", "-y", path.join(dir, `${name}-%06d.jpg`)],
    );
  };
  const softs = soft.filter(Boolean).length;
  const both = softs > 0 && softs < frames;
  if (both) graph.push("[all]split[one][other]");
  if (softs < frames) {
    graph.push(`${both ? "[one]" : "[all]"}select='${chosen(sharp)}',${PICTURE}[sharp]`);
    written("[sharp]", "g", frames - softs);
  }
  if (softs > 0) {
    const commands = path.join(dir, "soft.cmd");
    await writeFile(
      commands,
      blurCommands(
        blur.map((value) => value / 2),
        fps,
      ),
    );
    graph.push(
      `${both ? "[other]" : "[all]"}select='${chosen(soft)}',${softFrames(slot, Math.max(...blur) / 2, commands)}[soft]`,
    );
    written("[soft]", "s", softs);
  }
  await runFfmpeg(
    ["-v", "error", ...VIDEO_INPUT, "-i", video.file, "-filter_complex", graph.join(";"), ...outputs],
    { mediaId: video.id, ...run },
  );
}

const isSoft = (blur: readonly number[], frame: number): boolean => (blur[frame] ?? 0) >= SOFT_FROM;

/** Light adds up, the numbers of a picture do not: they are about its 2.2nd root. */
const GAMMA = 2.2;
const STEPS = 1 << 16;
const SHOWN = Uint8Array.from({ length: STEPS + 1 }, (_, i) => Math.round((i / STEPS) ** (1 / GAMMA) * 255));
/** Light is added up in whole numbers, each this many times finer than a step. */
const FINER = 256;
/** As many numbers are added up at a time as stay close to the processor. */
const BLOCK = 8192;

/** The mean of some pictures of one size, as light: what one long exposure sees of them all. */
export async function exposedTogether(pictures: readonly Buffer[]): Promise<Buffer> {
  const shots = await Promise.all(
    pictures.map((picture) => sharp(picture).removeAlpha().raw().toBuffer({ resolveWithObject: true })),
  );
  const [first] = shots;
  if (first === undefined) throw new Error("there is nothing to expose");
  const light = Uint32Array.from({ length: 256 }, (_, value) =>
    Math.round(((value / 255) ** GAMMA * STEPS * FINER) / shots.length),
  );
  const { length } = first.data;
  const mean = Buffer.allocUnsafe(length);
  const sum = new Uint32Array(BLOCK);
  for (let start = 0; start < length; start += BLOCK) {
    const many = Math.min(BLOCK, length - start);
    sum.fill(FINER / 2);
    for (const { data } of shots) {
      for (let i = 0; i < many; i++) {
        sum[i] = (sum[i] as number) + (light[data[start + i] as number] as number);
      }
    }
    for (let i = 0; i < many; i++) mean[start + i] = SHOWN[(sum[i] as number) >>> 8] as number;
  }
  const { width, height } = first.info;
  // Kept as the browser keeps the frames it draws in one go. Where the kind changes from one frame to
  // the next FFmpeg builds its graph anew, and its version 8 loses what was in it, sound too.
  return sharp(mean, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 98, chromaSubsampling: "4:2:0" })
    .toBuffer();
}

/** The instants a frame is the mean of: one, or several where the film moves fast. */
export function exposures(film: Film, atSec: number, playsSec: number, fps: Rate): number[] {
  const { blur } = film;
  const fast =
    blur !== undefined &&
    (blur.from.some(([from, to]) => atSec >= from && atSec < to) ||
      blur.untilEnd.some(([from, to]) => playsSec - atSec <= from && playsSec - atSec > to));
  if (!fast) return [atSec];
  const step = (blur.shutter * fps.den) / fps.num / blur.exposures;
  return Array.from({ length: blur.exposures }, (_, i) => atSec + i * step);
}

/** Two exposures of an edge this far apart, in output pixels, are still seen as one soft edge. */
const APART = 1.2;
/** What moves less than this while the shutter is open is as sharp as what stands. */
const STILL = 0.4;

/**
 * As many of these instants as their frame needs, when what is in it goes `moved` output pixels from
 * the first to the last: fewer over the same time, around the same middle. Each costs a whole picture.
 */
export function enoughOf(instants: readonly number[], moved: number): number[] {
  const count = moved < STILL ? 1 : 1 + Math.ceil(moved / APART);
  if (count >= instants.length) return [...instants];
  const [from, to] = [instants[0] as number, instants.at(-1) as number];
  if (count === 1) return [(from + to) / 2];
  return Array.from({ length: count }, (_, i) => from + ((to - from) * i) / (count - 1));
}

/** The instants of every frame of the film, as its page says how fast it moves. */
async function instantsOf(
  page: OpenedPage,
  film: Film,
  frames: number,
  playsSec: number,
  fps: Rate,
  scale: number,
): Promise<number[][]> {
  const all = Array.from({ length: frames }, (_, frame) =>
    exposures(film, frameTime(frame, fps), playsSec, fps),
  );
  const fast = all.flatMap((instants, frame) => (instants.length > 1 ? [{ instants, frame }] : []));
  const moved = await page.filmMoves(
    fast.map(({ instants }) => [instants[0] as number, instants.at(-1) as number] as const),
  );
  fast.forEach(({ instants, frame }, i) => {
    const far = moved[i];
    if (far !== undefined) all[frame] = enoughOf(instants, far * scale);
  });
  return all;
}

const middle = (instants: readonly number[]): number =>
  ((instants[0] as number) + (instants.at(-1) as number)) / 2;

interface FilmInput {
  template: LoadedTemplate;
  piece: Piece;
  size: SizeId;
  media: PreparedMedia[];
  video: PreparedVideo;
  scale: number;
  deliveredScale?: number;
  /** A folder of the film's own. What was in it is lost. */
  dir: string;
  urgent: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
  beforeStart?: () => void;
}

const draws = (video: PreparedVideo): boolean => video.from?.cut.blankSec === undefined;
const wholeOf = (video: PreparedVideo): boolean => video.from?.cut.whole === true;

/** Opens the piece's page as a film and hands it over with the place of the clip in it. */
async function opened<T>(
  deps: RenderDeps,
  input: FilmInput,
  use: (film: {
    slot: VideoSlot;
    pageSlot: VideoSlot;
    first: OpenedPage;
    open: () => Promise<OpenedPage>;
  }) => Promise<T>,
): Promise<T> {
  const { template, video } = input;
  const id = template.manifest.id;
  const data = buildPageData(template, deps.brand, input.piece, input.size, input.media, {
    mode: "overlay",
    outputScale: input.deliveredScale ?? input.scale,
    clipSec: video.durationSec,
  });
  return deps.pool.run(
    async (browser) => {
      input.beforeStart?.();
      await rm(input.dir, { recursive: true, force: true });
      await mkdir(path.join(input.dir, FOOTAGE), { recursive: true });
      const pages: OpenedPage[] = [];
      const open = async (): Promise<OpenedPage> => {
        const page = await openTemplatePage(browser, {
          template,
          brand: deps.brand,
          brandDir: deps.config.brandDir,
          ownBrandDir: deps.ownBrandDir,
          sharedDir: deps.config.sharedDir,
          data,
          mediaFiles: pageFiles(input.media),
          footageDir: path.join(input.dir, FOOTAGE),
          scale: input.scale,
          timeoutMs: deps.config.pageTimeoutMs,
        });
        pages.push(page);
        return page;
      };
      try {
        const first = await open();
        assertSound(id, first);
        const placed = first.videoSlots.find((slot) => slot.mediaId === video.id);
        if (!placed) throw new TemplatePageError(`template "${id}" has no place for the clip "${video.id}"`);
        const slot = outputSlot(placed, input.scale, {
          width: Math.round(data.size.width * input.scale),
          height: Math.round(data.size.height * input.scale),
        });
        return await use({ slot, pageSlot: placed, first, open });
      } catch (error) {
        await rm(input.dir, { recursive: true, force: true });
        throw error;
      } finally {
        await Promise.all(pages.map((page) => page.close().catch(() => {})));
      }
    },
    { urgent: input.urgent },
  );
}

/**
 * Draws a template that makes its videos whole: each frame of the footage is given to its page,
 * which shows it as it wants it, and the page's picture is the finished frame. Every frame is
 * drawn: in a film nothing stands still. On any failure `dir` is removed.
 */
export async function captureFilm(
  deps: RenderDeps,
  input: FilmInput & {
    /** The clip itself, once its place is known: a cut is put together for it. */
    footage: (slot: VideoSlot) => Promise<PreparedVideo>;
    fps: Rate;
    workers: number;
    onFrame?: (done: number, total: number) => void;
  },
): Promise<OverlayFrames & { footage: PreparedVideo }> {
  const { video, fps, dir } = input;
  const { film, motion } = input.template.manifest;
  if (film === undefined) throw new Error(`template "${input.template.manifest.id}" draws no film`);
  const stopIfCancelled = (): void => {
    if (input.signal?.aborted) throw new JobCancelledError();
  };
  return opened(deps, input, async ({ slot, pageSlot, first, open }) => {
    const played = playedSec(motion, video.durationSec, wholeOf(video));
    const plan = planFrames([[0, played]], played, fps);
    const pages = [first];
    // The pages open while the footage is put together and taken apart.
    const more = Promise.all(
      Array.from({ length: Math.min(Math.max(1, input.workers), plan.frames) - 1 }, async () => {
        pages.push(await open());
      }),
    );
    more.catch(() => undefined);
    const footage = await input.footage(slot);
    await more;
    stopIfCancelled();

    // A page takes each frame of the footage as soon as it is there: the rest is written meanwhile.
    const given = path.join(dir, FOOTAGE);
    const shows = draws(video);
    const ending = new AbortController();
    const run = {
      timeoutMs: input.timeoutMs,
      signal: input.signal ? AbortSignal.any([input.signal, ending.signal]) : ending.signal,
    };
    const instants = await instantsOf(first, film, plan.frames, played, fps, input.scale);
    // What blurs while the shutter is open is blurred as it is in the middle of that time.
    const asked = shows ? await first.filmBlur(instants.map(middle)) : [];
    const blur = asked.map((value) => value * input.scale);
    let writing = shows;
    let unwritten: { error: unknown } | undefined;
    const written = (
      shows
        ? writeFootage(footage, slot, given, { fps, scale: input.scale, frames: plan.frames, blur }, run)
        : Promise.resolve()
    )
      .catch((error: unknown) => {
        unwritten = { error };
      })
      .finally(() => {
        writing = false;
      });
    const underOf = async (frame: number): Promise<string | undefined> => {
      if (!shows) return undefined;
      const name = isSoft(blur, frame) ? softName(frame) : sharpName(frame);
      while (!existsSync(path.join(given, name))) {
        if (unwritten) throw unwritten.error;
        if (!writing && !existsSync(path.join(given, name))) {
          // Footage shorter than it says: its last frame stays.
          for (let at = frame - 1; at >= 0; at--) {
            for (const last of [sharpName(at), softName(at)]) {
              if (existsSync(path.join(given, last))) return last;
            }
          }
          throw new TemplatePageError("the footage has no frame");
        }
        stopIfCancelled();
        if (failed) return undefined;
        await pause(LOOK_MS);
      }
      return name;
    };

    let next = 0;
    let done = 0;
    let failed = false;
    let size: { width: number; height: number } | undefined;
    const draw = async (page: OpenedPage): Promise<void> => {
      while (!failed) {
        stopIfCancelled();
        const frame = next++;
        if (frame >= plan.frames) return;
        const name = await underOf(frame);
        if (failed) return;
        const under =
          name === undefined ? undefined : { url: `/footage/${name}`, soft: name.startsWith("s-") };
        const shots: Buffer[] = [];
        for (const at of instants[frame] as number[]) {
          shots.push(await page.film(at, under));
        }
        const picture = shots.length === 1 ? (shots[0] as Buffer) : await exposedTogether(shots);
        if (size === undefined) {
          const { width, height } = await sharp(picture).metadata();
          size = { width, height };
        }
        const file = path.join(dir, filmFile(frame));
        await writeFile(`${file}.partial`, picture);
        await rename(`${file}.partial`, file);
        done++;
        try {
          input.onFrame?.(done, plan.frames);
        } catch {
          // A listener's own failure is not the render's.
        }
      }
    };
    const ended = await Promise.allSettled(
      pages.map((page) =>
        draw(page).catch((error: unknown) => {
          failed = true;
          throw error;
        }),
      ),
    );
    if (failed) ending.abort();
    await written;
    stopIfCancelled();
    for (const end of ended) if (end.status === "rejected") throw end.reason;
    if (size === undefined) throw new TemplatePageError("the film has no frame");
    return {
      ...{ dir, plan, slot, pageSlot, footage, ...size },
      blur: new Array<number>(plan.frames).fill(0),
      scale: input.scale,
      report: first.report,
      film: film.grain === undefined ? {} : { grain: film.grain },
    };
  });
}

/** The film at the instant its template calls its rest: one picture, as JPEG at 97. */
export async function captureFilmStill(
  deps: RenderDeps,
  input: FilmInput & {
    shown: (atSec: number, slot: VideoSlot) => Promise<{ video: PreparedVideo; atSec: number }>;
  },
): Promise<
  Pick<OverlayFrames, "slot" | "pageSlot" | "width" | "height" | "scale" | "report"> & { picture: Buffer }
> {
  return opened(deps, input, async ({ slot, pageSlot, first }) => {
    const rest = first.report.restSec ?? 0;
    let under: FilmFootage | undefined;
    if (draws(input.video)) {
      // The last frame starts one frame before the end.
      const { durationSec, fps } = input.video;
      const at = Math.max(0, Math.min(rest, durationSec - (2 * fps.den) / fps.num));
      const { video, atSec } = await input.shown(at, slot);
      const run = { timeoutMs: input.timeoutMs, ...(input.signal ? { signal: input.signal } : {}) };
      const name = sharpName(0);
      await writeFootageStill(video, slot, input.scale, path.join(input.dir, FOOTAGE, name), atSec, run);
      under = { url: `/footage/${name}`, soft: false };
    }
    const picture = await first.film(rest, under);
    const { width, height } = await sharp(picture).metadata();
    return { slot, pageSlot, width, height, scale: input.scale, report: first.report, picture };
  });
}
