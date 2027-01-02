import { copyFile, link, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { type Piece, playedSec, type SizeId } from "@relspot/core";
import { JobCancelledError } from "./cancel.ts";
import type { Look } from "./look.ts";
import type { PreparedMedia, PreparedVideo } from "./media.ts";
import {
  type OpenedPage,
  openTemplatePage,
  type PageReport,
  TemplatePageError,
  type VideoSlot,
} from "./page.ts";
import { assertSound, buildPageData, pageFiles, type RenderDeps } from "./render-image.ts";
import type { LoadedTemplate } from "./templates.ts";
import { type FramePlan, frameTime, planFrames } from "./timeline.ts";

/** Why a disk refuses one more name for a file: too many already, or it gives none at all. */
const NO_LINK = new Set(["EMLINK", "EXDEV", "EPERM", "ENOTSUP", "ENOSYS"]);

export interface OverlayFrames {
  /** Folder of f-000000.png … one file per frame; a frame that repeats another is a hard link to it. */
  dir: string;
  plan: FramePlan;
  /** The blur asked of the footage at each frame, in output pixels. */
  blur: number[];
  /** Where the footage goes, in output pixels (whole numbers). */
  slot: VideoSlot;
  /** The same place as the page measures it, in page pixels. */
  pageSlot: VideoSlot;
  /** The size of every picture in `dir`. */
  width: number;
  height: number;
  /** Output pixels to one page pixel. */
  scale: number;
  report: PageReport;
  /**
   * The pictures are whole frames and not a layer: JPEGs named f-000000.jpg … with the footage
   * in them. `grain` is laid over them, in levels of 255.
   */
  film?: { grain?: number };
}

/** The file of a frame inside the folder of frames. */
export const frameFile = (frame: number): string => `f-${String(frame).padStart(6, "0")}.png`;

/** A whole frame inside the folder of a film, as FFmpeg's pattern and by its number. */
export const FILM_PATTERN = "f-%06d.jpg";
export const filmFile = (frame: number): string => `f-${String(frame).padStart(6, "0")}.jpg`;

/** A clip's place in output pixels: whole numbers, inside the picture. */
export function outputSlot(
  placed: VideoSlot,
  scale: number,
  size: { width: number; height: number },
): VideoSlot {
  const across = (value: number, most: number): number =>
    Math.max(0, Math.min(most, Math.round(value * scale)));
  const x = across(placed.x, size.width - 1);
  const y = across(placed.y, size.height - 1);
  return {
    ...placed,
    x,
    y,
    width: Math.max(1, across(placed.x + placed.width, size.width) - x),
    height: Math.max(1, across(placed.y + placed.height, size.height) - y),
  };
}

/** The design at rest over a clip: one picture, and where the clip goes under it. */
export interface OverlayStill {
  slot: VideoSlot;
  pageSlot: VideoSlot;
  width: number;
  height: number;
  scale: number;
  /** The blur the design asks of the footage, in output pixels. */
  blur: number;
  report: PageReport;
}

/**
 * Opens the piece's page as a see-through layer that does not move, and writes its picture
 * to `file` when one is given. Without a file it only measures: where the clip goes, and
 * whether the page is sound. It throws what a still render throws for a page that is wrong.
 */
export async function captureStillOverlay(
  deps: RenderDeps,
  input: {
    template: LoadedTemplate;
    piece: Piece;
    size: SizeId;
    media: PreparedMedia[];
    video: PreparedVideo;
    scale: number;
    deliveredScale?: number;
    file?: string;
    /** What the clip looks like, for a page that judges the ground of its texts. */
    look?: Look | undefined;
    /** The moment of the clip it lies over: its subtitles are those of it. */
    atSec?: number;
    urgent: boolean;
    beforeStart?: () => void;
  },
): Promise<OverlayStill> {
  const { template, video } = input;
  const id = template.manifest.id;
  const data = buildPageData(template, deps.brand, input.piece, input.size, input.media, {
    mode: "overlay",
    outputScale: input.deliveredScale ?? input.scale,
    ...(input.look === undefined ? {} : { look: input.look }),
    ...(input.atSec === undefined ? {} : { atSec: input.atSec }),
  });
  return deps.pool.run(
    async (browser) => {
      input.beforeStart?.();
      const opened = await openTemplatePage(browser, {
        template,
        brand: deps.brand,
        brandDir: deps.config.brandDir,
        ownBrandDir: deps.ownBrandDir,
        sharedDir: deps.config.sharedDir,
        data,
        mediaFiles: pageFiles(input.media, input.look),
        scale: input.scale,
        timeoutMs: deps.config.pageTimeoutMs,
      });
      try {
        assertSound(id, opened);
        const placed = opened.videoSlots.find((slot) => slot.mediaId === video.id);
        if (!placed) throw new TemplatePageError(`template "${id}" has no place for the clip "${video.id}"`);
        let size = {
          width: Math.round(data.size.width * input.scale),
          height: Math.round(data.size.height * input.scale),
        };
        let blur = 0;
        if (input.file !== undefined) {
          const { png, videoBlur } = await opened.frame(0);
          size = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
          blur = videoBlur * input.scale;
          await mkdir(path.dirname(input.file), { recursive: true });
          await writeFile(input.file, png);
        }
        return {
          slot: outputSlot(placed, input.scale, size),
          pageSlot: placed,
          width: size.width,
          height: size.height,
          scale: input.scale,
          blur,
          report: opened.report,
        };
      } finally {
        await opened.close().catch(() => {});
      }
    },
    { urgent: input.urgent },
  );
}

/**
 * Opens the piece's page as a see-through layer over the clip and draws the planned frames
 * into `dir`, which it makes. `workers` pages share the frames between them. It throws what a
 * still render throws for a page that is wrong (text that does not fit, a missing glyph), and
 * JobCancelledError once `signal` is aborted. On any failure `dir` is removed.
 */
export async function captureOverlay(
  deps: RenderDeps,
  input: {
    template: LoadedTemplate;
    piece: Piece;
    size: SizeId;
    media: PreparedMedia[];
    video: PreparedVideo;
    /** The layer is this multiple of the size's base dimensions. */
    scale: number;
    /**
     * The scale the clip will be published at, when this layer is for a smaller preview of
     * it. Low resolution is judged against it. Left out, it is `scale`.
     */
    deliveredScale?: number;
    fps: { num: number; den: number };
    dir: string;
    /** What the clip looks like, for a page that judges the ground of its texts. */
    look?: Look | undefined;
    workers: number;
    urgent: boolean;
    signal?: AbortSignal;
    /** Hears where the clip goes, in output pixels, before the first frame is drawn. */
    onPlaced?: (slot: VideoSlot) => void;
    /** Hears of each drawn frame: how many are drawn, of how many that are to be drawn. */
    onFrame?: (done: number, total: number) => void;
    /** Draws every frame, moving or not. For tests: the result must not differ. */
    everyFrame?: boolean;
    /** Called once the render has its place in the browser pool, before any work. */
    beforeStart?: () => void;
  },
): Promise<OverlayFrames> {
  const { template, video, fps } = input;
  const id = template.manifest.id;
  const data = buildPageData(template, deps.brand, input.piece, input.size, input.media, {
    mode: "overlay",
    outputScale: input.deliveredScale ?? input.scale,
    clipSec: video.durationSec,
    ...(input.look === undefined ? {} : { look: input.look }),
  });
  const mediaFiles = pageFiles(input.media, input.look);
  const open = (browser: Parameters<typeof openTemplatePage>[0]): Promise<OpenedPage> =>
    openTemplatePage(browser, {
      template,
      brand: deps.brand,
      brandDir: deps.config.brandDir,
      ownBrandDir: deps.ownBrandDir,
      sharedDir: deps.config.sharedDir,
      data,
      mediaFiles,
      scale: input.scale,
      timeoutMs: deps.config.pageTimeoutMs,
    });
  const stopIfCancelled = (): void => {
    if (input.signal?.aborted) throw new JobCancelledError();
  };

  return deps.pool.run(
    async (browser) => {
      input.beforeStart?.();
      stopIfCancelled();
      const pages: OpenedPage[] = [];
      try {
        const first = await open(browser);
        pages.push(first);
        assertSound(id, first);
        const placed = first.videoSlots.find((slot) => slot.mediaId === video.id);
        if (!placed) throw new TemplatePageError(`template "${id}" has no place for the clip "${video.id}"`);

        const whole = {
          width: Math.round(data.size.width * input.scale),
          height: Math.round(data.size.height * input.scale),
        };
        input.onPlaced?.(outputSlot(placed, input.scale, whole));

        const played = playedSec(template.manifest.motion, video.durationSec, video.from?.cut.whole === true);
        const plan = input.everyFrame
          ? planFrames([[0, played]], played, fps)
          : planFrames(first.timeline, played, fps);
        const others = Math.min(Math.max(1, input.workers), plan.drawn.length) - 1;
        stopIfCancelled();
        pages.push(...(await Promise.all(Array.from({ length: others }, () => open(browser)))));

        // The folder is this render's alone: what an earlier one left in it would be
        // written through, a frame's old names with it.
        await rm(input.dir, { recursive: true, force: true });
        await mkdir(input.dir, { recursive: true });
        const blur = new Array<number>(plan.frames).fill(0);
        let size: { width: number; height: number } | undefined;
        let next = 0;
        let done = 0;
        let failed = false;
        const draw = async (page: OpenedPage): Promise<void> => {
          while (!failed) {
            stopIfCancelled();
            const frame = plan.drawn[next++];
            if (frame === undefined) return;
            const { png, videoBlur } = await page.frame(frameTime(frame, fps));
            // A PNG says its size in its first chunk.
            size ??= { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
            const file = path.join(input.dir, frameFile(frame));
            await writeFile(`${file}.partial`, png);
            await rename(`${file}.partial`, file);
            blur[frame] = videoBlur * input.scale;
            done++;
            try {
              input.onFrame?.(done, plan.drawn.length);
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
        // A cancelled render is cancelled, whatever else went wrong on the way out.
        stopIfCancelled();
        for (const end of ended) if (end.status === "rejected") throw end.reason;
        if (!size) throw new TemplatePageError(`template "${id}" drew no frame`);

        // A file takes only so many names, and some disks take none: then a copy is
        // written, and the names after it are the copy's.
        const named = new Map<number, string>();
        for (let frame = 0; frame < plan.frames; frame++) {
          const shown = plan.shows[frame] as number;
          if (shown === frame) continue;
          blur[frame] = blur[shown] as number;
          const from = named.get(shown) ?? path.join(input.dir, frameFile(shown));
          const to = path.join(input.dir, frameFile(frame));
          await link(from, to).catch(async (error: unknown) => {
            const code = (error as NodeJS.ErrnoException).code ?? "";
            if (!NO_LINK.has(code)) throw error;
            await copyFile(from, to);
            named.set(shown, to);
          });
        }

        return {
          dir: input.dir,
          plan,
          blur,
          slot: outputSlot(placed, input.scale, size),
          pageSlot: placed,
          width: size.width,
          height: size.height,
          scale: input.scale,
          report: first.report,
        };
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
