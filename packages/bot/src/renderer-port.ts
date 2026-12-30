import { existsSync } from "node:fs";
import path from "node:path";
import type { MediaItem, TemplateManifest } from "@relspot/core";
import {
  createRenderDeps,
  inspectImage,
  type JobResult,
  MediaError,
  type MediaErrorCode,
  type Quality,
  type RendererConfig,
  type RenderProgress,
  renderJob,
  type TemplateProblem,
} from "@relspot/renderer";

export interface TemplateInfo {
  manifest: TemplateManifest;
  /** A picture of the template with example content, when its folder has one. */
  previewFile?: string;
  /** Built-in templates ship with the repository; the others were saved by the team. */
  builtin: boolean;
}

/** What the renderer found in one incoming file. `snapshot` is relative to the job folder. */
export type Inspection =
  | { id: string; ok: true; width: number; height: number; snapshot: string }
  | { id: string; ok: false; code: MediaErrorCode; message: string };

export interface RenderOptions {
  onProgress?: (progress: RenderProgress) => void;
  signal?: AbortSignal;
}

/**
 * Everything the bot asks of the renderer. The bot decodes no media itself: it hands over a
 * job folder and gets back facts and files. In-process for now; the boundary can become a
 * network one without the conversation noticing.
 */
export interface RendererPort {
  templates(): TemplateInfo[];
  /** Reads each file of the job's input folder: its upright size, and a small copy for Claude to look at. */
  inspect(jobDir: string, media: MediaItem[]): Promise<Inspection[]>;
  /** Renders the folder's job.json into output/<quality>/. Rejects with JobCancelledError once `signal` is aborted. */
  render(jobDir: string, quality: Quality, opts?: RenderOptions): Promise<JobResult>;
  /** Finals are this multiple of the base size. */
  readonly imageScale: number;
  /** The folder of the brand: its colours and fonts, and the team's style guide (voice.md). */
  readonly brandDir: string;
  close(): Promise<void>;
}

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
 * Claude. `problems` lists the template folders that could not be loaded.
 */
export async function createLocalRenderer(
  config: RendererConfig,
  opts: { snapshotEdge?: number } = {},
): Promise<RendererPort & { problems: TemplateProblem[] }> {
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
    imageScale: config.imageScale,
    brandDir: config.brandDir,
    templates: () => templates,
    inspect: (jobDir, media) =>
      mapLimited(media, config.concurrency, async (item): Promise<Inspection> => {
        try {
          const info = await inspectImage(item, jobDir, limits, snapshotEdge);
          return { id: item.id, ok: true, width: info.width, height: info.height, snapshot: info.snapshot };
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
