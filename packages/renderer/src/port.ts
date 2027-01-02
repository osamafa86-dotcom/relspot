import { existsSync } from "node:fs";
import path from "node:path";
import type { MediaItem, TemplateManifest } from "@relspot/core";
import { JobCancelledError } from "./cancel.ts";
import type { RendererConfig } from "./config.ts";
import {
  createRenderDeps,
  type JobResult,
  type Quality,
  type RenderProgress,
  renderJob,
} from "./job-runner.ts";
import { type KitFile, type KitReading, readKit } from "./kit.ts";
import { mapLimited } from "./limited.ts";
import { inspectImage, MediaError, type MediaErrorCode } from "./media.ts";
import { writePreview } from "./previews.ts";
import { type Scouting, scoutFile, scoutSettings } from "./scout/scout.ts";
import { drawSheets, type Sheet, type SheetCell } from "./scout/sheets.ts";
import { loadCatalog, type TemplateProblem } from "./templates.ts";
import { probeVideo, snapshotVideo } from "./video-probe.ts";

export interface TemplateInfo {
  manifest: TemplateManifest;
  /** A picture of the template with example content, when its folder has one. */
  previewFile?: string;
  /** Built-in templates ship with the repository; the others were saved by the team. */
  builtin: boolean;
  /** The template's folder. */
  dir: string;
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

/** How far a scouting has come: files read, of how many, and the part of the whole that is done. */
export interface ScoutProgress {
  done: number;
  total: number;
  part: number;
}

export interface ScoutOptions {
  onProgress?: (progress: ScoutProgress) => void;
  signal?: AbortSignal;
  /** Seconds of clips that are read at most. A clip that goes beyond it is left out, and named. */
  maxSec?: number;
  /** For whoever needs only what is said: clips are heard and not looked at, and have no shots. */
  soundOnly?: true;
}

/**
 * Everything the bot asks of the renderer. The bot decodes no media itself: it hands over a
 * job folder and gets back facts and files. The renderer is inside the bot's process or a
 * service of its own; the conversation cannot tell which.
 */
export interface RendererPort {
  templates(): TemplateInfo[];
  /**
   * Reads the template folders again: what the team saved or deleted since. A team
   * template without a preview picture gets one. Resolves with what could not be loaded.
   */
  reload(): Promise<TemplateProblem[]>;
  /**
   * Reads each file of the job's input folder: its upright size, and a small copy for Claude
   * to look at, whose longer edge is `snapshotEdge` when one is given. Of a clip the copy
   * shows three moments, and its length is read too.
   */
  inspect(jobDir: string, media: MediaItem[], opts?: { snapshotEdge?: number }): Promise<Inspection[]>;
  /**
   * Reads the files of a montage, each once: their shots and what was measured of each,
   * where their sound rests, the beat of music. What it writes lies in the folder's
   * `work/scout/`. In the order given; a file that cannot be read is an answer among the
   * others. Rejects with JobCancelledError once `signal` is aborted.
   */
  scout(jobDir: string, media: MediaItem[], opts?: ScoutOptions): Promise<Scouting[]>;
  /** Lays pictures out on numbered sheets, `work/scout/<name>-1.jpg` and on. */
  sheets(jobDir: string, cells: SheetCell[], name: string): Promise<Sheet[]>;
  /**
   * Reads the logos, sample pictures and font files someone sent for an identity, from the
   * folder's input. In the order given; a file that cannot be read is an answer among the
   * others. What it writes lies in the folder's `work/kit/`.
   */
  kit(jobDir: string, files: KitFile[]): Promise<KitReading[]>;
  /** Renders the folder's job.json into output/<quality>/. Rejects with JobCancelledError once `signal` is aborted. */
  render(jobDir: string, quality: Quality, opts?: RenderOptions): Promise<JobResult>;
  /** Finals are this multiple of the base size. */
  readonly imageScale: number;
  /** The folder of the brand: its colours and fonts, and the team's style guide (voice.md). */
  readonly brandDir: string;
  close(): Promise<void>;
}

/** This many files at least are scouted at the same time: reading one leaves cores idle. */
const SCOUTS = 2;
/** Reading how long a clip is takes a moment: so many are asked at once. */
const PROBES = 4;

/** A renderer, and what whoever starts it wants to know: what it could not load, and how many renders it runs at once. */
export type RendererService = RendererPort & { problems: TemplateProblem[]; concurrency: number };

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
  let templates: TemplateInfo[] = [];
  /** Lists the catalogue as it is, drawing the previews the team's templates lack. */
  const list = async (found: TemplateProblem[]): Promise<TemplateProblem[]> => {
    const problems = [...found];
    const listed: TemplateInfo[] = [];
    for (const template of deps.catalog.values()) {
      let preview: string | undefined = path.join(template.dir, "preview.jpg");
      if (!existsSync(preview)) {
        preview = undefined;
        // A built-in template's preview ships with it; a saved one's is drawn here, once.
        if (!template.builtin) {
          try {
            preview = await writePreview(deps, template);
          } catch (error) {
            problems.push({
              dir: template.dir,
              code: "preview_failed",
              message: `its preview could not be drawn: ${error instanceof Error ? error.message : String(error)}`,
            });
          }
        }
      }
      listed.push({
        manifest: template.manifest,
        builtin: template.builtin,
        dir: template.dir,
        ...(preview === undefined ? {} : { previewFile: preview }),
      });
    }
    templates = listed;
    service.problems = problems;
    return problems;
  };
  let reloading: Promise<unknown> = Promise.resolve();
  const reload = async (): Promise<TemplateProblem[]> => {
    const loaded = await loadCatalog(config.templateRoots, config.templateLimits);
    // Swapped in one go: a render that started before sees the catalogue it started with.
    deps.catalog.clear();
    for (const [id, template] of loaded.templates) deps.catalog.set(id, template);
    return list(loaded.problems);
  };

  const service: RendererService = {
    problems: deps.problems,
    concurrency: config.concurrency,
    imageScale: config.imageScale,
    brandDir: config.brandDir,
    templates: () => templates,
    reload: () => {
      const next = reloading.then(reload, reload);
      reloading = next.catch(() => undefined);
      return next;
    },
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
    scout: async (jobDir, media, { onProgress, signal, maxSec, soundOnly } = {}) => {
      const leftOut = new Set<string>();
      if (maxSec !== undefined) {
        const clips = media.filter((item) => item.kind === "video");
        const lengths = await mapLimited(clips, PROBES, async (item) => {
          if (signal?.aborted) throw new JobCancelledError();
          // What cannot be read is told of when its turn to be scouted comes.
          const video = await probeVideo(jobDir, item, {
            maxPixels: config.video.maxPixels,
            timeoutMs: config.mediaTimeoutMs,
          }).catch(() => undefined);
          return video?.durationSec ?? 0;
        });
        let room = maxSec;
        for (const [index, item] of clips.entries()) {
          const lasts = lengths[index] as number;
          if (lasts > room) leftOut.add(item.id);
          else room -= lasts;
        }
      }
      const parts = media.map(() => 0);
      let said = -1;
      const tell = (): void => {
        const part = Math.round((parts.reduce((sum, one) => sum + one, 0) / media.length) * 100) / 100;
        const done = parts.filter((one) => one === 1).length;
        // A hundredth at a time: a listener may pass each one on.
        if (part === said && done < media.length) return;
        said = part;
        try {
          onProgress?.({ done, total: media.length, part });
        } catch {
          // A listener's own failure is not the scouting's.
        }
      };
      return mapLimited(media, Math.max(SCOUTS, config.concurrency), async (item, index) => {
        if (signal?.aborted) throw new JobCancelledError();
        const found: Scouting = leftOut.has(item.id)
          ? {
              id: item.id,
              ok: false,
              code: "left_out",
              message: `"${item.file}" goes beyond the ${maxSec} seconds of footage that are read`,
            }
          : await scoutFile(jobDir, item, scoutSettings(config), {
              ...(signal ? { signal } : {}),
              ...(soundOnly ? { soundOnly } : {}),
              onProgress: (part) => {
                parts[index] = Math.min(0.99, part);
                tell();
              },
            });
        parts[index] = 1;
        tell();
        return found;
      });
    },
    sheets: (jobDir, cells, name) => drawSheets(deps, jobDir, cells, name),
    kit: (jobDir, files) => readKit(deps, jobDir, files),
    render: (jobDir, quality, options = {}) => renderJob(deps, jobDir, { quality, ...options }),
    close: () => deps.pool.close(),
  };
  await list(deps.problems);
  return service;
}
