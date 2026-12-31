import { existsSync } from "node:fs";
import path from "node:path";
import type { MediaItem, TemplateManifest } from "@relspot/core";
import type { RendererConfig } from "./config.ts";
import {
  createRenderDeps,
  type JobResult,
  type Quality,
  type RenderProgress,
  renderJob,
} from "./job-runner.ts";
import { inspectImage, MediaError, type MediaErrorCode } from "./media.ts";
import type { TemplateProblem } from "./templates.ts";
import { probeVideo, snapshotVideo } from "./video-probe.ts";

export interface TemplateInfo {
  manifest: TemplateManifest;
  /** A picture of the template with example content, when its folder has one. */
  previewFile?: string;
  /** Built-in templates ship with the repository; the others were saved by the team. */
  builtin: boolean;
}

/** What the renderer found in one incoming file. `snapshot` is relative to the job folder. */
export type Inspection =
  | { id: string; ok: true; kind: "image"; width: number; height: number; snapshot: string }
  | {
      id: string;
      ok: true;
      kind: "video";
      /** The clip's upright size. */
      width: number;
      height: number;
      /** Three moments of the clip in one picture. */
      snapshot: string;
      durationSec: number;
      hasAudio: boolean;
    }
  | { id: string; ok: false; code: MediaErrorCode; message: string };

export interface RenderOptions {
  onProgress?: (progress: RenderProgress) => void;
  signal?: AbortSignal;
  /** Every clip is held under this many bytes: what the channel it is sent through takes. */
  maxFileBytes?: number;
}

/**
 * Everything the bot asks of the renderer. The bot decodes no media itself: it hands over a
 * job folder and gets back facts and files. The renderer is inside the bot's process or a
 * service of its own; the conversation cannot tell which.
 */
export interface RendererPort {
  templates(): TemplateInfo[];
  /**
   * Reads each file of the job's input folder: its upright size, and a small copy for Claude
   * to look at, whose longer edge is `snapshotEdge` when one is given. Of a clip the copy
   * shows three moments, and its length is read too.
   */
  inspect(jobDir: string, media: MediaItem[], opts?: { snapshotEdge?: number }): Promise<Inspection[]>;
  /** Renders the folder's job.json into output/<quality>/. Rejects with JobCancelledError once `signal` is aborted. */
  render(jobDir: string, quality: Quality, opts?: RenderOptions): Promise<JobResult>;
  /** Finals are this multiple of the base size. */
  readonly imageScale: number;
  /** The folder of the brand: its colours and fonts, and the team's style guide (voice.md). */
  readonly brandDir: string;
  close(): Promise<void>;
}

/** A renderer, and what whoever starts it wants to know: what it could not load, and how many renders it runs at once. */
export type RendererService = RendererPort & { problems: TemplateProblem[]; concurrency: number };

async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}

/**
 * The renderer inside this process. `snapshotEdge` is the longer edge of the copies made for
 * Claude when a call names none. `problems` lists the template folders that could not be loaded.
 */
export async function createLocalRenderer(
  config: RendererConfig,
  opts: { snapshotEdge?: number } = {},
): Promise<RendererService> {
  const deps = await createRenderDeps(config);
  const snapshotEdge = opts.snapshotEdge ?? 1568;
  const limits = {
    maxEdge: config.maxInputEdge,
    maxPixels: config.maxInputPixels,
    timeoutMs: config.mediaTimeoutMs,
  };
  const templates: TemplateInfo[] = [...deps.catalog.values()].map((template) => {
    const preview = path.join(template.dir, "preview.jpg");
    return {
      manifest: template.manifest,
      builtin: template.builtin,
      ...(existsSync(preview) ? { previewFile: preview } : {}),
    };
  });

  return {
    problems: deps.problems,
    concurrency: config.concurrency,
    imageScale: config.imageScale,
    brandDir: config.brandDir,
    templates: () => templates,
    inspect: (jobDir, media, options = {}) =>
      mapLimited(media, config.concurrency, async (item): Promise<Inspection> => {
        const edge = options.snapshotEdge ?? snapshotEdge;
        try {
          if (item.kind === "video") {
            const video = await probeVideo(jobDir, item, {
              maxPixels: config.video.maxPixels,
              timeoutMs: config.mediaTimeoutMs,
            });
            const snapshot = `work/snap-${item.id}.jpg`;
            await snapshotVideo(jobDir, video, { edge, file: snapshot, timeoutMs: config.mediaTimeoutMs });
            return {
              id: item.id,
              ok: true,
              kind: "video",
              width: video.width,
              height: video.height,
              snapshot,
              durationSec: video.durationSec,
              hasAudio: video.hasAudio,
            };
          }
          const info = await inspectImage(item, jobDir, limits, edge);
          return {
            id: item.id,
            ok: true,
            kind: "image",
            width: info.width,
            height: info.height,
            snapshot: info.snapshot,
          };
        } catch (error) {
          if (error instanceof MediaError) {
            return { id: item.id, ok: false, code: error.code, message: error.message };
          }
          throw error;
        }
      }),
    render: (jobDir, quality, options = {}) => renderJob(deps, jobDir, { quality, ...options }),
    close: () => deps.pool.close(),
  };
}
