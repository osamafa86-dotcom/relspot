import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  type Cut,
  cutMedia,
  cutSec,
  type JobSpec,
  JobSpecError,
  OWN_TEMPLATE_ID,
  type Piece,
  parseJobSpec,
  SIZES,
  type SizeId,
  validatePiece,
} from "@relspot/core";
import { type Brand, BrandError, loadBrand, loadJobBrand } from "./brand.ts";
import { BrowserPool } from "./browser.ts";
import { JobCancelledError } from "./cancel.ts";
import type { RendererConfig } from "./config.ts";
import { forgetScenes } from "./cut/assemble.ts";
import { mapLimited } from "./limited.ts";
import { MadeClips } from "./made-clips.ts";
import {
  type CutSource,
  MediaError,
  type PreparedMedia,
  type PreparedSound,
  type PreparedVideo,
  prepareImage,
} from "./media.ts";
import { TemplatePageError, TemplateTimeoutError } from "./page.ts";
import {
  BlockedRequestError,
  MissingGlyphsError,
  OverflowError,
  type RenderDeps,
  renderImage,
  UnknownTemplateError,
} from "./render-image.ts";
import { renderVideo, renderVideoStill, tooLongFor } from "./render-video.ts";
import {
  type LoadedTemplate,
  loadCatalog,
  loadTemplate,
  TemplateError,
  type TemplateProblem,
} from "./templates.ts";
import { Turns } from "./turns.ts";
import { probeSound, probeVideo } from "./video-probe.ts";

/**
 * "preview" is for the editor to judge by: of a clip, one size in motion. "final" is what
 * gets published.
 * "check" is a preview that nobody is shown: it says whether a design draws, and how it looks.
 */
export type Quality = "preview" | "final" | "check";
export const QUALITIES: readonly Quality[] = ["preview", "final", "check"];

export interface JobOutput {
  pieceId: string;
  size: SizeId;
  /** Path relative to the job folder, with forward slashes. */
  file: string;
  width: number;
  height: number;
  /** A picture or a clip has fewer pixels than its place in the published file. */
  lowResolution: boolean;
  kind: "image" | "video";
  /** A clip's length, in seconds. */
  durationSec?: number;
  /** The clip was held under the size limit the render was given, at a cost in quality. */
  limited?: boolean;
  /**
   * What a clip's own work took, in seconds: drawing its design, and putting it together with
   * the footage. Both are 0 for a final that is its approved preview.
   */
  took?: { drawSec: number; encodeSec: number; again?: string[] };
}

export type JobFailureCode =
  | "invalid_piece"
  | "unknown_template"
  | "invalid_template"
  | "invalid_brand"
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

/**
 * How far a render has come: one step for each file, whether it was written or failed.
 * A clip takes long, so it also says how far the step in hand is.
 */
export interface RenderProgress {
  done: number;
  total: number;
  /** How far the clip in hand has come, from 0 to 1. */
  part?: number;
  /**
   * Said once in the preview of a job with a clip, when every still of the job is written:
   * the design can be looked at while the clip, which takes far longer, is made.
   */
  stills?: JobOutput[];
}

export { JobCancelledError };

/** As many files of a cut are read at the same time. */
const READ_AT_ONCE = 4;

/** The job's own template is there and cannot be used. */
class OwnTemplateError extends Error {
  constructor(message: string) {
    super(`the request's own template cannot be used: ${message}`);
    this.name = "OwnTemplateError";
  }
}

/**
 * The template in the job's own folder, when it has one. A folder that cannot be loaded
 * is an error to hand to the pieces that name it, never one that stops the job.
 */
async function ownTemplate(
  jobDir: string,
  deps: RenderDeps,
): Promise<LoadedTemplate | OwnTemplateError | undefined> {
  const dir = path.join(jobDir, OWN_TEMPLATE_ID);
  try {
    await stat(path.join(dir, "template.json"));
  } catch {
    return undefined;
  }
  try {
    return await loadTemplate(dir, false, deps.config.templateLimits);
  } catch (error) {
    if (error instanceof TemplateError) return new OwnTemplateError(error.problem.message);
    throw error;
  }
}

/** The name of the folder a job's own brand lies in. */
const OWN_BRAND = "brand";

/**
 * The brand in the job's own folder over the built-in one, when it has one. One that cannot be
 * used is an error for every piece: nothing is drawn in an identity that is not the request's.
 */
async function ownBrand(
  jobDir: string,
  base: Brand,
): Promise<{ brand: Brand; ownBrandDir: string } | BrandError | undefined> {
  const dir = path.join(jobDir, OWN_BRAND);
  try {
    await stat(dir);
  } catch {
    return undefined;
  }
  try {
    return { brand: await loadJobBrand(dir, base), ownBrandDir: dir };
  } catch (error) {
    if (error instanceof BrandError) return error;
    throw error;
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
  return {
    pool,
    catalog: catalog.templates,
    brand,
    config,
    clipTurns: new Turns(config.video.parallel),
    madeClips: new MadeClips(),
    problems: catalog.problems,
  };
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
    return {
      code: "media_error",
      message,
      details: {
        mediaId: error.mediaId,
        code: error.code,
        ...(error.maxSec === undefined ? {} : { maxSec: error.maxSec }),
      },
    };
  }
  if (error instanceof OverflowError) return { code: "overflow", message, details: error.issues };
  if (error instanceof MissingGlyphsError) return { code: "missing_glyphs", message, details: error.issues };
  if (error instanceof BlockedRequestError) return { code: "blocked_request", message, details: error.urls };
  if (error instanceof TemplateTimeoutError) return { code: "template_timeout", message };
  if (error instanceof TemplatePageError) return { code: "template_error", message };
  if (error instanceof UnknownTemplateError) return { code: "unknown_template", message };
  if (error instanceof OwnTemplateError) return { code: "invalid_template", message };
  if (error instanceof BrandError) {
    return { code: "invalid_brand", message: `the request's own brand cannot be used: ${message}` };
  }
  return { code: "internal", message };
}

/**
 * Renders the job in `jobDir` (job.json plus input/) into output/<quality>/ and
 * writes result.json there. One piece failing does not stop the others.
 *
 * A piece of pictures gives one picture for each size. A piece with a clip gives, as a
 * final, one clip for each size; as a preview, a still for each size and then one
 * moving clip of its first size; as a check, the stills only. The clips of a job are
 * rendered one after another.
 *
 * A job folder may hold a template of its own, in `custom/`: the job's pieces that name
 * the id "custom" are drawn with it, and no other job sees it. In the same way it may hold a
 * brand of its own, in `brand/`: what that says holds over the built-in brand.
 *
 * A preview takes its place in the browser pool ahead of finals. `onProgress` hears of each
 * finished file, and of how far a clip has come. Once `signal` is aborted no further file is
 * started; pictures being drawn finish, a clip being rendered stops, and the call rejects
 * with JobCancelledError without writing a result. `maxFileBytes` holds every clip under it.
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
    maxFileBytes?: number;
  },
): Promise<JobResult> {
  const stopIfCancelled = (): void => {
    if (opts.signal?.aborted) throw new JobCancelledError();
  };
  stopIfCancelled();
  const spec = await readJob(jobDir);
  const final = opts.quality === "final";
  // A check is a preview without its moving clip.
  const moving = opts.quality === "preview";
  const own = await ownTemplate(jobDir, deps);
  // The catalogue as it is now, with the job's own template: a reload does not reach this render.
  const catalog = new Map(deps.catalog);
  if (own !== undefined && !(own instanceof Error)) catalog.set(OWN_TEMPLATE_ID, own);
  const branded = await ownBrand(jobDir, deps.brand);
  deps = { ...deps, catalog, ...(branded instanceof Error ? {} : branded) };
  const mediaById = new Map(spec.media.map((item) => [item.id, item]));
  const cuts = new Map((spec.cuts ?? []).map((cut) => [cut.id, cut]));
  /** The clips a piece places: a file, or a cut, which is a clip once it is put together. */
  const clipsOf = (piece: Piece): string[] =>
    mediaIdsOf(piece).filter((id) => cuts.has(id) || mediaById.get(id)?.kind === "video");
  /** A piece with a clip is previewed as its stills and one moving clip. */
  const stepsOf = (piece: Piece): number =>
    piece.sizes.length + (moving && clipsOf(piece).length > 0 ? 1 : 0);
  const progress = { done: 0, total: spec.pieces.reduce((n, p) => n + stepsOf(p), 0) };
  const tell = (said: RenderProgress): void => {
    try {
      opts.onProgress?.(said);
    } catch {
      // A listener's own failure is not the render's.
    }
  };
  const step = (count = 1): void => {
    for (let i = 0; i < count; i++) {
      progress.done++;
      tell({ ...progress });
    }
  };
  const awaited = moving && spec.pieces.some((piece) => clipsOf(piece).length > 0);
  const stills = new Map<string, JobOutput>();
  /** One step for a picture that is written; with the last still of a preview, all of them. */
  const drew = (output: JobOutput): void => {
    stills.set(`${output.pieceId} ${output.size}`, output);
    const all = awaited
      ? spec.pieces.flatMap((piece) => piece.sizes.map((size) => stills.get(`${piece.id} ${size}`)))
      : [undefined];
    progress.done++;
    tell(all.includes(undefined) ? { ...progress } : { ...progress, stills: all as JobOutput[] });
  };
  /** Says how far the clip in hand has come, a hundredth at a time and never backwards. */
  const partway = (): ((part: number) => void) => {
    let said = 0;
    return (part) => {
      if (part < said + 0.01 || part >= 1) return;
      said = part;
      tell({ ...progress, part: Math.round(part * 100) / 100 });
    };
  };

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
  const preparing = new Map<string, Promise<CutSource | MediaError>>();
  const prepared = (id: string): Promise<CutSource | MediaError> => {
    let pending = preparing.get(id);
    if (!pending) {
      const item = mediaById.get(id);
      if (!item) throw new Error(`media "${id}" is not part of the job`);
      const reading: Promise<CutSource> =
        item.kind === "video"
          ? probeVideo(jobDir, item, {
              maxPixels: deps.config.video.maxPixels,
              timeoutMs: limits.timeoutMs,
            })
          : item.kind === "audio"
            ? probeSound(jobDir, item, limits)
            : prepareImage(item, jobDir, limits);
      pending = reading.catch((error: unknown) => {
        if (error instanceof MediaError) return error;
        throw error;
      });
      preparing.set(id, pending);
    }
    return pending;
  };

  /** The clip a cut stands for, as far as it is known before its place is. */
  const preparedCut = async (cut: Cut, size: SizeId): Promise<PreparedVideo | MediaError> => {
    const sources = new Map<string, CutSource>();
    const ids = cutMedia(cut);
    const all = await mapLimited(ids, READ_AT_ONCE, prepared);
    for (const [index, source] of all.entries()) {
      if (source instanceof MediaError) return source;
      sources.set(ids[index] as string, source);
    }
    const sounds = (id: string | undefined): boolean => {
      const source = id === undefined ? undefined : sources.get(id);
      return source?.kind === "audio" || (source?.kind === "video" && source.hasAudio);
    };
    const { width, height } = SIZES[size];
    return {
      ...{ id: cut.id, kind: "video", file: "", width, height },
      ...{ durationSec: cutSec(cut), fps: cut.fps, hdr: false, matrix: "bt709" },
      hasAudio:
        sounds(cut.music?.mediaId) ||
        cut.scenes.some(({ voice, sound, mediaId }) =>
          sounds(voice?.mediaId ?? (sound === "off" ? undefined : mediaId)),
        ),
      from: { cut, sources },
    };
  };
  /** The files of the folder of scenes that this render's cuts stand on. */
  const scenes = new Set<string>();

  const renderPiece = async (piece: Piece): Promise<{ outputs: JobOutput[]; failures: JobFailure[] }> => {
    const failed = (failure: Omit<JobFailure, "pieceId">) => {
      // None of the piece's files will be written: they are all done.
      step(stepsOf(piece));
      return { outputs: [], failures: [{ pieceId: piece.id, ...failure }] };
    };
    try {
      if (branded instanceof Error) return failed(describeFailure(branded));
      if (piece.templateId === OWN_TEMPLATE_ID && own instanceof Error) return failed(describeFailure(own));
      const template = deps.catalog.get(piece.templateId);
      if (!template) return failed(describeFailure(new UnknownTemplateError(piece.templateId)));
      const clips = clipsOf(piece);
      const misplaced = template.manifest.media
        .filter((slot) => !slot.accepts.includes("video"))
        .flatMap((slot) => (piece.media[slot.slot] ?? []).map((placement) => placement.mediaId))
        .filter((id) => clips.includes(id));
      if (misplaced.length > 0) {
        return failed({
          code: "unsupported_media_kind",
          message: `template "${template.manifest.id}" takes pictures only, not a clip (${misplaced.join(", ")})`,
          details: misplaced,
        });
      }
      const issues = validatePiece(piece, template.manifest, spec.media, spec.cuts);
      if (issues.length > 0) {
        return failed({
          code: "invalid_piece",
          message: issues.map((i) => i.message).join("; "),
          details: issues,
        });
      }
      if (clips.length > 1) {
        return failed({
          code: "unsupported_media_kind",
          message: `a piece takes one clip, got ${clips.length} (${clips.join(", ")})`,
          details: clips,
        });
      }
      const ids = mediaIdsOf(piece);

      stopIfCancelled();
      const media: PreparedMedia[] = [];
      const reading = ids.map((id) => {
        const cut = cuts.get(id);
        return cut === undefined ? prepared(id) : preparedCut(cut, piece.sizes[0] as SizeId);
      });
      for (const item of await Promise.all(reading)) {
        if (item instanceof MediaError) return failed(describeFailure(item));
        // A template has no place for a sound: the check above refuses it.
        if (item.kind !== "audio") media.push(item);
      }

      let sound: PreparedSound | undefined;
      if (piece.sound !== undefined) {
        const heard = await prepared(piece.sound.mediaId);
        if (heard instanceof MediaError) return failed(describeFailure(heard));
        if (heard.kind === "audio") sound = heard;
      }

      const outputs: JobOutput[] = [];
      const failures: JobFailure[] = [];
      if (clips.length === 1) {
        const limit = opts.maxFileBytes;
        if (limit !== undefined) {
          // A clip too long for the limit is told so now, at the preview too: no size of
          // the piece is drawn for a request that ends in a refusal.
          for (const size of piece.sizes) {
            const refused = tooLongFor(deps.config.video, template.manifest.motion, media, size, limit);
            if (refused) failures.push({ pieceId: piece.id, size, ...describeFailure(refused) });
          }
          if (failures.length > 0) {
            step(stepsOf(piece));
            return { outputs, failures };
          }
        }
        await (async () => {
          const request = {
            ...({ jobDir, template, piece, media, quality: final ? "final" : "preview" } as const),
            ...(sound === undefined ? {} : { sound }),
          };
          const cancel = opts.signal ? { signal: opts.signal } : {};
          /** Writes one file of the piece; a failure is the file's own, a cancelled render everyone's. */
          const attempt = async (size: SizeId, write: () => Promise<JobOutput>): Promise<boolean> => {
            try {
              stopIfCancelled();
              const output = await write();
              outputs.push(output);
              if (output.kind === "image") drew(output);
              else step();
              return true;
            } catch (error) {
              if (error instanceof JobCancelledError) throw error;
              step();
              failures.push({ pieceId: piece.id, size, ...describeFailure(error) });
              return false;
            }
          };
          const clip = (size: SizeId): Promise<boolean> =>
            attempt(size, async () => {
              const file = `${outputRel}/${piece.id}-${SIZES[size].slug}.mp4`;
              const done = await renderVideo(deps, {
                ...request,
                ...cancel,
                size,
                out: path.join(jobDir, file),
                onProgress: partway(),
                onScenes: (files) => {
                  for (const one of files) scenes.add(one);
                },
                ...(opts.maxFileBytes === undefined ? {} : { maxFileBytes: opts.maxFileBytes }),
              });
              return { pieceId: piece.id, size, file, ...done, kind: "video" };
            });
          if (final) {
            for (const size of piece.sizes) await clip(size);
            return;
          }
          const stills = new Map<SizeId, boolean>();
          for (const size of piece.sizes) {
            stills.set(
              size,
              await attempt(size, async () => {
                const file = `${outputRel}/${piece.id}-${SIZES[size].slug}.jpg`;
                const done = await renderVideoStill(deps, {
                  ...request,
                  ...cancel,
                  size,
                  out: path.join(jobDir, file),
                });
                return { pieceId: piece.id, size, file, ...done, kind: "image" };
              }),
            );
          }
          if (!moving) return;
          // The moving preview is of the first size. What stopped its still would stop it too.
          const first = piece.sizes[0];
          if (first !== undefined && stills.get(first)) await clip(first);
          else step();
        })();
        return { outputs, failures };
      }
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
              kind: "image",
            };
            drew(output);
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
  // What an earlier cut stood on and this one does not takes room for nothing.
  if (scenes.size > 0) await forgetScenes(jobDir, scenes);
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
