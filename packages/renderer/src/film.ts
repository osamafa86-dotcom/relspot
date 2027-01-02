import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { type Film, type Piece, playedSec, type SizeId } from "@relspot/core";
import sharp from "sharp";
import { JobCancelledError } from "./cancel.ts";
import { filmFile, type OverlayFrames, outputSlot } from "./capture.ts";
import { filterGraph } from "./compose.ts";
import { runFfmpeg } from "./ffmpeg.ts";
import type { PreparedMedia, PreparedVideo } from "./media.ts";
import { type OpenedPage, openTemplatePage, TemplatePageError, type VideoSlot } from "./page.ts";
import { assertSound, buildPageData, pageFiles, type RenderDeps } from "./render-image.ts";
import type { LoadedTemplate } from "./templates.ts";
import { frameTime, planFrames } from "./timeline.ts";
import { VIDEO_INPUT } from "./video-probe.ts";

/** The footage's frames in the folder of a film, before its page has drawn on them. */
const FOOTAGE = "footage";
const footageName = (frame: number): string => `g-${String(frame + 1).padStart(6, "0")}.jpg`;

type Rate = { num: number; den: number };

/** Writes footage as it fills its slot, one picture a frame, or the one at `atSec`. */
async function writeFootage(
  video: PreparedVideo,
  slot: VideoSlot,
  scale: number,
  dir: string,
  what: { fps: Rate } | { atSec: number },
  run: { timeoutMs: number; signal?: AbortSignal },
): Promise<number> {
  await mkdir(dir, { recursive: true });
  const one = "atSec" in what;
  const graph = filterGraph({
    ...{ video, slot, scale, width: slot.width, height: slot.height, as: "frames" },
    ...(one ? {} : { fps: what.fps }),
  });
  await runFfmpeg(
    [
      ...["-v", "error", ...(one ? ["-ss", what.atSec.toFixed(4)] : []), ...VIDEO_INPUT, "-i", video.file],
      ...["-filter_complex", graph, "-map", "[v]", "-an", ...(one ? ["-frames:v", "1"] : [])],
      ...["-c:v", "mjpeg", "-q:v", "2", "-f", "image2", "-y", path.join(dir, "g-%06d.jpg")],
    ],
    { mediaId: video.id, ...run },
  );
  return (await readdir(dir)).length;
}

/** Light adds up, the numbers of a picture do not: they are about its 2.2nd root. */
const GAMMA = 2.2;
const LIGHT = Float32Array.from({ length: 256 }, (_, value) => (value / 255) ** GAMMA);
const STEPS = 1 << 16;
const SHOWN = Uint8Array.from({ length: STEPS + 1 }, (_, i) => Math.round((i / STEPS) ** (1 / GAMMA) * 255));

/** The mean of some pictures of one size, as light: what one long exposure sees of them all. */
export async function exposedTogether(pictures: readonly Buffer[]): Promise<Buffer> {
  const shots = await Promise.all(
    pictures.map((picture) => sharp(picture).removeAlpha().raw().toBuffer({ resolveWithObject: true })),
  );
  const [first] = shots;
  if (first === undefined) throw new Error("there is nothing to expose");
  const sum = new Float32Array(first.data.length);
  for (const { data } of shots) {
    for (let i = 0; i < sum.length; i++) sum[i] = (sum[i] as number) + (LIGHT[data[i] as number] as number);
  }
  const by = STEPS / shots.length;
  const mean = Buffer.allocUnsafe(sum.length);
  for (let i = 0; i < sum.length; i++) mean[i] = SHOWN[Math.round((sum[i] as number) * by)] as number;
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
    const run = { timeoutMs: input.timeoutMs, ...(input.signal ? { signal: input.signal } : {}) };
    const shown = draws(video)
      ? await writeFootage(footage, slot, input.scale, path.join(dir, FOOTAGE), { fps }, run)
      : 0;
    await more;

    let next = 0;
    let done = 0;
    let failed = false;
    let size: { width: number; height: number } | undefined;
    const draw = async (page: OpenedPage): Promise<void> => {
      while (!failed) {
        stopIfCancelled();
        const frame = next++;
        if (frame >= plan.frames) return;
        const under = shown === 0 ? undefined : `/footage/${footageName(Math.min(frame, shown - 1))}`;
        const shots: Buffer[] = [];
        for (const at of exposures(film, frameTime(frame, fps), played, fps)) {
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
    let under: string | undefined;
    if (draws(input.video)) {
      // The last frame starts one frame before the end.
      const { durationSec, fps } = input.video;
      const at = Math.max(0, Math.min(rest, durationSec - (2 * fps.den) / fps.num));
      const { video, atSec } = await input.shown(at, slot);
      const run = { timeoutMs: input.timeoutMs, ...(input.signal ? { signal: input.signal } : {}) };
      await writeFootage(video, slot, input.scale, path.join(input.dir, FOOTAGE), { atSec }, run);
      under = `/footage/${footageName(0)}`;
    }
    const picture = await first.film(rest, under);
    const { width, height } = await sharp(picture).metadata();
    return { slot, pageSlot, width, height, scale: input.scale, report: first.report, picture };
  });
}
