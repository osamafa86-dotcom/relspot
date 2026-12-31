import { copyFile, link, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Piece, SizeId } from "@relspot/core";
import { JobCancelledError } from "./cancel.ts";
import type { PreparedMedia, PreparedVideo } from "./media.ts";
import {
  type OpenedPage,
  openTemplatePage,
  type PageReport,
  TemplatePageError,
  type VideoSlot,
} from "./page.ts";
import { assertSound, buildPageData, type RenderDeps } from "./render-image.ts";
import type { LoadedTemplate } from "./templates.ts";
import { type FramePlan, frameTime, planFrames } from "./timeline.ts";

export interface OverlayFrames {
  /** Folder of f-000000.png … one file per frame; a frame that repeats another is a hard link to it. */
  dir: string;
  plan: FramePlan;
  /** The blur asked of the footage at each frame, in output pixels. */
  blur: number[];
  /** Where the footage goes, in output pixels (whole numbers). */
  slot: VideoSlot;
  /** The size of every picture in `dir`. */
  width: number;
  height: number;
  /** Output pixels to one page pixel. */
  scale: number;
  report: PageReport;
}

/** The file of a frame inside the folder of frames. */
export const frameFile = (frame: number): string => `f-${String(frame).padStart(6, "0")}.png`;

/** The pattern FFmpeg reads the folder of frames by. */
export const FRAME_PATTERN = "f-%06d.png";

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
    workers: number;
    urgent: boolean;
    signal?: AbortSignal;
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
    duration: video.durationSec,
  });
  // The page draws around the clip, never the clip: only pictures are served to it.
  const mediaFiles = Object.fromEntries(
    input.media.filter((item) => item.kind === "image").map((item) => [item.id, item.file]),
  );
  const open = (browser: Parameters<typeof openTemplatePage>[0]): Promise<OpenedPage> =>
    openTemplatePage(browser, {
      template,
      brand: deps.brand,
      brandDir: deps.config.brandDir,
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

        const plan = input.everyFrame
          ? planFrames([[0, video.durationSec]], video.durationSec, fps)
          : planFrames(first.timeline, video.durationSec, fps);
        const others = Math.min(Math.max(1, input.workers), plan.drawn.length) - 1;
        stopIfCancelled();
        pages.push(...(await Promise.all(Array.from({ length: others }, () => open(browser)))));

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

        for (let frame = 0; frame < plan.frames; frame++) {
          const shown = plan.shows[frame] as number;
          if (shown === frame) continue;
          blur[frame] = blur[shown] as number;
          const from = path.join(input.dir, frameFile(shown));
          const to = path.join(input.dir, frameFile(frame));
          await link(from, to).catch(() => copyFile(from, to));
        }

        const across = (value: number, most: number): number =>
          Math.max(0, Math.min(most, Math.round(value * input.scale)));
        const x = across(placed.x, size.width - 1);
        const y = across(placed.y, size.height - 1);
        return {
          dir: input.dir,
          plan,
          blur,
          slot: {
            ...placed,
            x,
            y,
            width: Math.max(1, across(placed.x + placed.width, size.width) - x),
            height: Math.max(1, across(placed.y + placed.height, size.height) - y),
          },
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
