import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { type Motion, type Piece, playedSec, SIZES, type SizeId } from "@relspot/core";
import { JobCancelledError } from "./cancel.ts";
import { captureOverlay, captureStillOverlay } from "./capture.ts";
import { composeStill, composeVideo, type EncodeSettings, leastRate, rateUnder, tooLong } from "./compose.ts";
import type { VideoSettings } from "./config.ts";
import type { MediaError, PreparedMedia, PreparedVideo } from "./media.ts";
import type { VideoSlot } from "./page.ts";
import type { RenderDeps } from "./render-image.ts";
import type { LoadedTemplate } from "./templates.ts";
import { outputFps } from "./timeline.ts";

/** A still of a clip's preview is a JPEG of this quality, as a picture's preview is. */
const PREVIEW_JPEG_QUALITY = 80;
/** However short a clip is, its render has this long. */
const LEAST_PATIENCE_MS = 5 * 60 * 1000;

export interface VideoRequest {
  jobDir: string;
  template: LoadedTemplate;
  piece: Piece;
  size: SizeId;
  /** The prepared media the piece refers to: one clip, and any pictures beside it. */
  media: PreparedMedia[];
  quality: "preview" | "final";
  /** Absolute path of the file to write. */
  out: string;
  signal?: AbortSignal;
}

function clipOf(media: PreparedMedia[]): PreparedVideo {
  const clips = media.filter((item): item is PreparedVideo => item.kind === "video");
  const [clip] = clips;
  if (!clip || clips.length !== 1) throw new Error(`a piece takes one clip, got ${clips.length}`);
  return clip;
}

/** By how much the footage is enlarged to fill its place: over 1, it has fewer pixels than its place. */
function enlarged(video: PreparedVideo, place: VideoSlot, scale: number): number {
  const across = (place.width * scale) / video.width;
  const down = (place.height * scale) / video.height;
  return place.fit === "cover" ? Math.max(across, down) : Math.min(across, down);
}

/** The multiple of the base size a final clip is written at: the set one when the footage has the pixels for it. */
function finalScale(deps: RenderDeps, video: PreparedVideo, place: VideoSlot): number {
  const set = deps.config.video.scale;
  return set > 1 && enlarged(video, place, set) <= 1 ? set : 1;
}

const slug = (request: VideoRequest): string =>
  `${request.piece.id}-${SIZES[request.size].slug}-${request.quality}`;

/** Whether a limit on the file leaves the picture of a final clip, at a multiple of its size, a rate worth sending. */
function fits(
  settings: VideoSettings,
  motion: Motion | undefined,
  video: PreparedVideo,
  size: SizeId,
  scale: number,
  maxFileBytes: number,
): boolean {
  const least = leastRate(SIZES[size].width * scale, SIZES[size].height * scale, settings.minKbps);
  const played = playedSec(motion, video.durationSec);
  const under = rateUnder(maxFileBytes, played, video.hasAudio, settings.audioKbps, least);
  return under.videoBps >= least;
}

/**
 * Why the final clip of a piece cannot be written at this size under a limit on its file,
 * if it cannot. It follows from the clip's length and what the template adds to it: it is known before a frame is
 * drawn, and at the preview as well as at the final.
 */
export function tooLongFor(
  settings: VideoSettings,
  motion: Motion | undefined,
  media: PreparedMedia[],
  size: SizeId,
  maxFileBytes: number,
): MediaError | undefined {
  const video = clipOf(media);
  if (fits(settings, motion, video, size, 1, maxFileBytes)) return undefined;
  const least = leastRate(SIZES[size].width, SIZES[size].height, settings.minKbps);
  return tooLong(video, playedSec(motion, video.durationSec), maxFileBytes, least);
}

/** What was said of a clip when it was written. */
export interface RenderedClip {
  width: number;
  height: number;
  durationSec: number;
  lowResolution: boolean;
  limited: boolean;
  took: { drawSec: number; encodeSec: number };
}

/** The digest of every file in a folder, with their names. */
async function folderDigest(dir: string): Promise<string> {
  const digest = createHash("sha256");
  const files = (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
  for (const file of files) {
    const content = await readFile(file);
    digest.update(`${path.relative(dir, file)}\0${content.length}\0`).update(content);
  }
  return digest.digest("hex");
}

/**
 * Everything a clip's file follows from, in one string: the piece, the footage and pictures,
 * the design's own files, and how it is drawn and encoded. The brand and the shared runtime
 * are read once by a process, as its code is, and are the same for all it writes.
 */
async function madeFrom(
  input: VideoRequest & { maxFileBytes?: number },
  how: { encode: EncodeSettings; maxFps: number; scale: number },
): Promise<string> {
  const media = await Promise.all(
    input.media.map(async (item) => {
      // A clip may be of gigabytes and stays as it came; a picture is prepared anew for each render.
      const { size, mtimeMs } = await stat(item.file);
      const is =
        item.kind === "video"
          ? [size, mtimeMs]
          : createHash("sha256")
              .update(await readFile(item.file))
              .digest("hex");
      return { ...item, is };
    }),
  );
  const { piece, size, template, maxFileBytes } = input;
  return JSON.stringify([piece, size, media, await folderDigest(template.dir), how, maxFileBytes ?? null]);
}

/**
 * Renders one piece with a clip at one size: the design is drawn frame by frame and laid
 * over the footage. A final and a preview are each written at their own settings.
 * `onProgress` hears how far it has come, from 0 to 1: drawing is the first two fifths.
 * Its frames are removed from the job's work folder when it ends, however it ends. A final
 * that would come out as the preview already did is that preview's file.
 */
export async function renderVideo(
  deps: RenderDeps,
  input: VideoRequest & { maxFileBytes?: number; onProgress?: (part: number) => void },
): Promise<RenderedClip> {
  const settings = deps.config.video;
  const { motion } = input.template.manifest;
  const video = clipOf(input.media);
  const final = input.quality === "final";
  if (input.maxFileBytes !== undefined) {
    // A preview of a clip whose final cannot be written is of no use either.
    const refused = tooLongFor(settings, motion, input.media, input.size, input.maxFileBytes);
    if (refused) throw refused;
  }
  const stopIfCancelled = (): void => {
    if (input.signal?.aborted) throw new JobCancelledError();
  };
  const tell = (part: number): void => {
    try {
      input.onProgress?.(part);
    } catch {
      // A listener's own failure is not the render's.
    }
  };
  const common = {
    template: input.template,
    piece: input.piece,
    size: input.size,
    media: input.media,
    video,
    urgent: !final,
    beforeStart: stopIfCancelled,
  };

  const encode: EncodeSettings = {
    crf: final ? settings.crf : settings.previewCrf,
    preset: final ? settings.preset : settings.previewPreset,
    audioKbps: settings.audioKbps,
    threads: settings.threads,
    minKbps: settings.minKbps,
    ...(settings.loudness === undefined ? {} : { loudness: settings.loudness }),
  };
  const maxFps = final ? settings.maxFps : settings.previewMaxFps;
  const from = (scale: number): Promise<string> => madeFrom(input, { encode, maxFps, scale });
  /** The final at this scale, when it is the preview that was made. */
  const previewed = async (scale: number): Promise<RenderedClip | undefined> => {
    if (!final) return undefined;
    const made = (await deps.madeClips.take(await from(scale), input.out)) as RenderedClip | undefined;
    return made && { ...made, took: { drawSec: 0, encodeSec: 0 } };
  };
  if (final && settings.scale === 1) {
    // Copying a file is no work to wait for: other requests' clips may be in line for minutes.
    stopIfCancelled();
    const taken = await previewed(1);
    if (taken) return taken;
  }

  // A folder of its own for each render: one that is being stopped clears its own away,
  // never its successor's. What a render that was killed left behind is cleared first.
  const work = path.join(input.jobDir, "work");
  const prefix = `frames-${slug(input)}`;
  let dir: string | undefined;
  const render = async (): Promise<RenderedClip> => {
    await mkdir(work, { recursive: true });
    for (const left of await readdir(work)) {
      if (left === prefix || left.startsWith(`${prefix}-`)) {
        await rm(path.join(work, left), { recursive: true, force: true });
      }
    }
    const own = await mkdtemp(path.join(work, `${prefix}-`));
    dir = own;
    let scale = final ? 1 : settings.previewScale;
    if (final && settings.scale > 1) {
      // Whether the footage has the pixels for the larger size depends on its place in the page.
      const measured = await captureStillOverlay(deps, { ...common, scale: 1 });
      scale = finalScale(deps, video, measured.pageSlot);
      // Twice the size needs four times the rate: where the limit has not that, the base size is written.
      if (
        scale > 1 &&
        input.maxFileBytes !== undefined &&
        !fits(settings, motion, video, input.size, scale, input.maxFileBytes)
      ) {
        scale = 1;
      }
    }
    const taken = scale > 1 ? await previewed(scale) : undefined;
    if (taken) return taken;
    // Taken before the work: what changes under it is not what the clip was made from.
    const key = await from(scale);
    const started = performance.now();
    const frames = await captureOverlay(deps, {
      ...common,
      scale,
      fps: outputFps(video.fps, maxFps, video.clockFps),
      dir: own,
      workers: settings.captureWorkers,
      ...(input.signal ? { signal: input.signal } : {}),
      onFrame: (done, total) => tell((0.4 * done) / total),
    });
    const delivered = final ? scale : finalScale(deps, video, frames.pageSlot);
    const drawn = performance.now();
    const done = await composeVideo({
      video,
      frames,
      out: input.out,
      settings: encode,
      timeoutMs: Math.max(LEAST_PATIENCE_MS, settings.patience * 1000 * playedSec(motion, video.durationSec)),
      ...(input.maxFileBytes === undefined ? {} : { maxBytes: input.maxFileBytes }),
      ...(input.signal ? { signal: input.signal } : {}),
      onProgress: (part) => tell(0.4 + 0.6 * part),
    });
    const seconds = (ms: number): number => Math.round(ms / 100) / 10;
    const said: RenderedClip = {
      width: frames.width - (frames.width % 2),
      height: frames.height - (frames.height % 2),
      durationSec: done.durationSec,
      lowResolution: enlarged(video, frames.pageSlot, delivered) > 1.001 || frames.report.lowRes.length > 0,
      limited: done.limited,
      took: { drawSec: seconds(drawn - started), encodeSec: seconds(performance.now() - drawn) },
    };
    // A preview of the size its final is written at may be that final.
    if (!final && delivered === scale) await deps.madeClips.keep(key, input.out, said);
    return said;
  };
  try {
    // A preview goes ahead of the finals that wait: an editor is looking at the chat.
    return await deps.clipTurns.run(render, {
      urgent: !final,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Writes a still of one piece with a clip at one size, as a JPEG: the design as it rests,
 * over the frame of the clip at which the design has come in.
 */
export async function renderVideoStill(
  deps: RenderDeps,
  input: VideoRequest,
): Promise<{ width: number; height: number; lowResolution: boolean }> {
  const video = clipOf(input.media);
  const final = input.quality === "final";
  const png = path.join(input.jobDir, "work", `still-${slug(input)}.png`);
  try {
    const still = await captureStillOverlay(deps, {
      template: input.template,
      piece: input.piece,
      size: input.size,
      media: input.media,
      video,
      scale: 1,
      file: png,
      urgent: !final,
      beforeStart: () => {
        if (input.signal?.aborted) throw new JobCancelledError();
      },
    });
    await composeStill({
      video,
      overlayPng: png,
      slot: still.slot,
      width: still.width,
      height: still.height,
      scale: still.scale,
      blur: still.blur,
      atSec: Math.min(
        input.template.manifest.motion?.inSec ?? Number.POSITIVE_INFINITY,
        video.durationSec / 2,
      ),
      out: input.out,
      quality: final ? deps.config.jpegQuality : PREVIEW_JPEG_QUALITY,
      timeoutMs: deps.config.mediaTimeoutMs,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    return {
      width: still.width,
      height: still.height,
      lowResolution:
        enlarged(video, still.pageSlot, finalScale(deps, video, still.pageSlot)) > 1.001 ||
        still.report.lowRes.length > 0,
    };
  } finally {
    await rm(png, { force: true });
  }
}
