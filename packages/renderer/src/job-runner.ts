import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  type JobSpec,
  JobSpecError,
  type Piece,
  parseJobSpec,
  SIZES,
  type SizeId,
  validatePiece,
} from "@relspot/core";
import { loadBrand } from "./brand.ts";
import { BrowserPool } from "./browser.ts";
import type { RendererConfig } from "./config.ts";
import { MediaError, type PreparedMedia, prepareImage } from "./media.ts";
import { TemplatePageError, TemplateTimeoutError } from "./page.ts";
import {
  BlockedRequestError,
  MissingGlyphsError,
  OverflowError,
  type RenderDeps,
  renderImage,
  UnknownTemplateError,
} from "./render-image.ts";
import { loadCatalog, type TemplateProblem } from "./templates.ts";

/** "preview" is small and quick, for the editor to look at. "final" is what gets published. */
export type Quality = "preview" | "final";

export interface JobOutput {
  pieceId: string;
  size: SizeId;
  /** Path relative to the job folder, with forward slashes. */
  file: string;
  width: number;
  height: number;
  lowResolution: boolean;
}

export type JobFailureCode =
  | "invalid_piece"
  | "unknown_template"
  | "unsupported_media_kind"
  | "media_error"
  | "overflow"
  | "missing_glyphs"
  | "blocked_request"
  | "template_timeout"
  | "template_error"
  | "internal";

export interface JobFailure {
  pieceId: string;
  /** Present when the failure belongs to one size of the piece. */
  size?: SizeId;
  code: JobFailureCode;
  message: string;
  details?: unknown;
}

export interface JobResult {
  /** True when every piece was rendered at every size. */
  ok: boolean;
  quality: Quality;
  outputs: JobOutput[];
  failures: JobFailure[];
}

/** How far a render has come: one step for each picture, whether it was drawn or failed. */
export interface RenderProgress {
  done: number;
  total: number;
}

/** The render was cancelled through its signal. No result was written. */
export class JobCancelledError extends Error {
  constructor() {
    super("the render was cancelled");
    this.name = "JobCancelledError";
  }
}

/** The job folder holds no job that can be read. */
export class JobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JobError";
  }
}

/** Loads the templates and the brand and starts a browser pool. The caller closes the pool. */
export async function createRenderDeps(
  config: RendererConfig,
): Promise<RenderDeps & { problems: TemplateProblem[] }> {
  const [catalog, brand] = await Promise.all([
    loadCatalog(config.templateRoots, config.templateLimits),
    loadBrand(config.brandDir),
  ]);
  const pool = new BrowserPool({
    concurrency: config.concurrency,
    ...(config.chromiumPath ? { chromiumPath: config.chromiumPath } : {}),
  });
  return { pool, catalog: catalog.templates, brand, config, problems: catalog.problems };
}

async function readJob(jobDir: string): Promise<JobSpec> {
  const file = path.join(jobDir, "job.json");
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    throw new JobError(
      `${file} could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    return parseJobSpec(raw);
  } catch (error) {
    if (error instanceof JobSpecError)
      throw new JobError(`${file} is not a valid job: ${error.issues.join("; ")}`);
    throw error;
  }
}

const mediaIdsOf = (piece: Piece) => [
  ...new Set(
    Object.values(piece.media)
      .flat()
      .map((placement) => placement.mediaId),
  ),
];

function describeFailure(error: unknown): Pick<JobFailure, "code" | "message" | "details"> {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof MediaError) {
    return { code: "media_error", message, details: { mediaId: error.mediaId, code: error.code } };
  }
  if (error instanceof OverflowError) return { code: "overflow", message, details: error.issues };
  if (error instanceof MissingGlyphsError) return { code: "missing_glyphs", message, details: error.issues };
  if (error instanceof BlockedRequestError) return { code: "blocked_request", message, details: error.urls };
  if (error instanceof TemplateTimeoutError) return { code: "template_timeout", message };
  if (error instanceof TemplatePageError) return { code: "template_error", message };
  if (error instanceof UnknownTemplateError) return { code: "unknown_template", message };
  return { code: "internal", message };
}

/**
 * Renders the job in `jobDir` (job.json plus input/) into output/<quality>/ and
 * writes result.json there. One piece failing does not stop the others.
 *
 * A preview takes its place in the browser pool ahead of finals. `onProgress` hears of each
 * finished picture. Once `signal` is aborted no further picture is started; those being drawn
 * finish, and the call rejects with JobCancelledError without writing a result.
 */
export async function renderJob(
  deps: RenderDeps,
  jobDir: string,
  opts: {
    quality: Quality;
    scale?: number;
    format?: "jpeg" | "png";
    onProgress?: (progress: RenderProgress) => void;
    signal?: AbortSignal;
  },
): Promise<JobResult> {
  const stopIfCancelled = (): void => {
    if (opts.signal?.aborted) throw new JobCancelledError();
  };
  stopIfCancelled();
  const spec = await readJob(jobDir);
  const progress: RenderProgress = { done: 0, total: spec.pieces.reduce((n, p) => n + p.sizes.length, 0) };
  const step = (count = 1): void => {
    for (let i = 0; i < count; i++) {
      progress.done++;
      try {
        opts.onProgress?.({ ...progress });
      } catch {
        // A listener's own failure is not the render's.
      }
    }
  };
  const final = opts.quality === "final";
  const scale = opts.scale ?? (final ? deps.config.imageScale : 1);
  const format = opts.format ?? (final ? deps.config.imageFormat : "jpeg");
  const jpegQuality = final ? deps.config.jpegQuality : 80;
  if (!Number.isInteger(scale) || scale < 1 || scale > 4) {
    throw new JobError(`scale must be a whole number from 1 to 4, got ${scale}`);
  }
  // A preview is judged by what the final will need, so the editor is warned before approving.
  const deliveredScale = final ? scale : Math.max(scale, deps.config.imageScale);

  const outputRel = `output/${opts.quality}`;
  await rm(path.join(jobDir, outputRel), { recursive: true, force: true });
  await mkdir(path.join(jobDir, outputRel), { recursive: true });

  const limits = {
    maxEdge: deps.config.maxInputEdge,
    maxPixels: deps.config.maxInputPixels,
    timeoutMs: deps.config.mediaTimeoutMs,
  };
  const mediaById = new Map(spec.media.map((item) => [item.id, item]));
  const preparing = new Map<string, Promise<PreparedMedia | MediaError>>();
  const prepared = (id: string): Promise<PreparedMedia | MediaError> => {
    let pending = preparing.get(id);
    if (!pending) {
      const item = mediaById.get(id);
      if (!item) throw new Error(`media "${id}" is not part of the job`);
      pending = prepareImage(item, jobDir, limits).catch((error: unknown) => {
        if (error instanceof MediaError) return error;
        throw error;
      });
      preparing.set(id, pending);
    }
    return pending;
  };

  const renderPiece = async (piece: Piece): Promise<{ outputs: JobOutput[]; failures: JobFailure[] }> => {
    const failed = (failure: Omit<JobFailure, "pieceId">) => {
      // None of the piece's pictures will be drawn: they are all done.
      step(piece.sizes.length);
      return { outputs: [], failures: [{ pieceId: piece.id, ...failure }] };
    };
    try {
      const template = deps.catalog.get(piece.templateId);
      if (!template) return failed(describeFailure(new UnknownTemplateError(piece.templateId)));
      const issues = validatePiece(piece, template.manifest, spec.media);
      if (issues.length > 0) {
        return failed({
          code: "invalid_piece",
          message: issues.map((i) => i.message).join("; "),
          details: issues,
        });
      }
      const ids = mediaIdsOf(piece);
      const videos = ids.filter((id) => mediaById.get(id)?.kind === "video");
      if (videos.length > 0) {
        return failed({
          code: "unsupported_media_kind",
          message: `video is not rendered yet (${videos.join(", ")})`,
          details: videos,
        });
      }

      stopIfCancelled();
      const media: PreparedMedia[] = [];
      for (const item of await Promise.all(ids.map(prepared))) {
        if (item instanceof MediaError) return failed(describeFailure(item));
        media.push(item);
      }

      const outputs: JobOutput[] = [];
      const failures: JobFailure[] = [];
      const perSize = await Promise.all(
        piece.sizes.map(async (size) => {
          const file = `${outputRel}/${piece.id}-${SIZES[size].slug}.${format === "png" ? "png" : "jpg"}`;
          try {
            const outFile = path.join(jobDir, file);
            const done = await renderImage(deps, {
              piece,
              size,
              media,
              outFile,
              scale,
              deliveredScale,
              format,
              jpegQuality,
              urgent: !final,
              beforeStart: stopIfCancelled,
            });
            const output: JobOutput = {
              pieceId: piece.id,
              size,
              file,
              width: done.width,
              height: done.height,
              lowResolution: done.lowResolution,
            };
            step();
            return { output };
          } catch (error) {
            if (error instanceof JobCancelledError) return { cancelled: true as const };
            step();
            return { failure: { pieceId: piece.id, size, ...describeFailure(error) } };
          }
        }),
      );
      for (const one of perSize) {
        if (one.output) outputs.push(one.output);
        else if (one.failure) failures.push(one.failure);
      }
      return { outputs, failures };
    } catch (error) {
      if (error instanceof JobCancelledError) return { outputs: [], failures: [] };
      return failed(describeFailure(error));
    }
  };

  const pieces = await Promise.all(spec.pieces.map(renderPiece));
  // Every picture that had started has finished by now, so nothing is still writing.
  stopIfCancelled();
  const failures = pieces.flatMap((p) => p.failures);
  const result: JobResult = {
    ok: failures.length === 0,
    quality: opts.quality,
    outputs: pieces.flatMap((p) => p.outputs),
    failures,
  };
  await writeFile(path.join(jobDir, outputRel, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}
