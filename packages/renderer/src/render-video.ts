import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  cutFrames,
  type Motion,
  type Piece,
  playedSec,
  SIZES,
  type SizeId,
  sceneFrames,
} from "@relspot/core";
import sharp from "sharp";
import { JobCancelledError } from "./cancel.ts";
import { captureOverlay, captureStillOverlay, type OverlayFrames } from "./capture.ts";
import { composeStill, composeVideo, type EncodeSettings, leastRate, rateUnder, tooLong } from "./compose.ts";
import type { VideoSettings } from "./config.ts";
import { assembleCut, cutPicture } from "./cut/assemble.ts";
import { captureFilm, captureFilmStill } from "./film.ts";
import { type Look, lookAt, looksAtFootage } from "./look.ts";
import type { CutSource, MediaError, PreparedMedia, PreparedSound, PreparedVideo } from "./media.ts";
import type { VideoSlot } from "./page.ts";
import type { RenderDeps } from "./render-image.ts";
import type { LoadedTemplate } from "./templates.ts";
import { outputFps } from "./timeline.ts";

/** A still of a clip's preview is a JPEG of this quality, as a picture's preview is. */
const PREVIEW_JPEG_QUALITY = 80;
/** However short a clip is, its render has this long. */
const LEAST_PATIENCE_MS = 5 * 60 * 1000;
/** A film is encoded at least this well: its grain and its light are lost first to a low rate. */
const FILM_CRF = 15;
/**
 * Most of a film's bits are its grain, which no search foretells: measured against the frames, the
 * slower presets come no closer to them and make no smaller file, in up to three times the time.
 */
const FILM_PRESET = "veryfast";

export interface VideoRequest {
  jobDir: string;
  template: LoadedTemplate;
  piece: Piece;
  size: SizeId;
  /** The prepared media the piece refers to: one clip, and any pictures beside it. */
  media: PreparedMedia[];
  /** The sound the piece carries over the whole of its video. */
  sound?: PreparedSound;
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

/**
 * By how much the footage is enlarged to fill its place: over 1, it has fewer pixels than
 * its place. Of a cut it is what more than half of its time is enlarged by.
 */
function enlarged(video: PreparedVideo, place: VideoSlot, scale: number): number {
  if (video.from !== undefined) {
    const { cut, sources } = video.from;
    const scenes = cut.scenes.flatMap((scene) => {
      const source = sources.get(scene.mediaId);
      if (source === undefined || source.kind === "audio") return [];
      const across = (place.width * scale) / source.width;
      const down = (place.height * scale) / source.height;
      const by = scene.whole === true ? Math.min(across, down) : Math.max(across, down);
      return [{ by, frames: sceneFrames(scene, cut.fps) }];
    });
    let left = cutFrames(cut) / 2;
    for (const { by, frames } of scenes.sort((a, b) => a.by - b.by)) {
      left -= frames;
      if (left < 0) return by;
    }
    return scenes.at(-1)?.by ?? 1;
  }
  const across = (place.width * scale) / video.width;
  const down = (place.height * scale) / video.height;
  return place.fit === "cover" ? Math.max(across, down) : Math.min(across, down);
}

/** The multiple of the base size a final clip is written at: the set one when the footage has the pixels for it. */
function finalScale(deps: RenderDeps, video: PreparedVideo, place: VideoSlot): number {
  const set = deps.config.video.scale;
  return set > 1 && enlarged(video, place, set) <= 1 ? set : 1;
}

/** How long the video is: the clip, and what its template plays after it. */
const plays = (motion: Motion | undefined, video: PreparedVideo): number =>
  playedSec(motion, video.durationSec, video.from?.cut.whole === true);

const slug = (request: VideoRequest): string =>
  `${request.piece.id}-${SIZES[request.size].slug}-${request.quality}`;

/** What the clip looks like, for a template that judges by it. The caller removes `file`. */
async function lookFor(
  request: VideoRequest,
  video: PreparedVideo,
  file: string,
  timeoutMs: number,
): Promise<Look | undefined> {
  if (!(await looksAtFootage(request.template))) return undefined;
  return lookAt(video, file, {
    timeoutMs,
    ...(request.signal ? { signal: request.signal } : {}),
  });
}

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
  const played = plays(motion, video);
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
  return tooLong(video, plays(motion, video), maxFileBytes, least);
}

/** What was said of a clip when it was written. */
export interface RenderedClip {
  width: number;
  height: number;
  durationSec: number;
  lowResolution: boolean;
  limited: boolean;
  took: { drawSec: number; encodeSec: number; again?: string[] };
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
 * the design's own files, the job's own brand, and how it is drawn and encoded. The built-in
 * brand and the shared runtime are read once by a process, as its code is, and are the same
 * for all it writes.
 */
async function madeFrom(
  input: VideoRequest & { maxFileBytes?: number },
  how: { encode: EncodeSettings; maxFps: number; scale: number },
  brandDir: string | undefined,
): Promise<string> {
  const identity = async (item: CutSource): Promise<unknown> => {
    if (item.kind === "video" && item.from !== undefined) {
      const { cut, sources } = item.from;
      return [cut, await Promise.all([...sources].map(async ([id, source]) => [id, await identity(source)]))];
    }
    // A clip may be of gigabytes and stays as it came; a picture is prepared anew for each render.
    if (item.kind === "image") {
      const content = await readFile(item.file);
      return { ...item, is: createHash("sha256").update(content).digest("hex") };
    }
    const { size, mtimeMs } = await stat(item.file);
    return { ...item, is: [size, mtimeMs] };
  };
  const media = await Promise.all(input.media.map(identity));
  const sound = input.sound === undefined ? null : await identity(input.sound);
  const { piece, size, template, maxFileBytes } = input;
  const design = [
    await folderDigest(template.dir),
    brandDir === undefined ? null : await folderDigest(brandDir),
  ];
  return JSON.stringify([piece, size, media, sound, design, how, maxFileBytes ?? null]);
}

/**
 * Renders one piece with a clip at one size: the design is drawn frame by frame and laid
 * over the footage. A final and a preview are each written at their own settings.
 * `onProgress` hears how far it has come, from 0 to 1: drawing is the first two fifths.
 * Its frames are removed from the job's work folder when it ends, however it ends. A final
 * that would come out as the preview already did is that preview's file.
 *
 * A cut is put together while the design is drawn: as soon as its place is known. `onScenes`
 * hears which files of the folder of scenes it stands on.
 */
export async function renderVideo(
  deps: RenderDeps,
  input: VideoRequest & {
    maxFileBytes?: number;
    onProgress?: (part: number) => void;
    onScenes?: (files: readonly string[]) => void;
  },
): Promise<RenderedClip> {
  const settings = deps.config.video;
  const { motion, film, sound: soundRules } = input.template.manifest;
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
  if (film !== undefined) {
    encode.crf = Math.min(encode.crf, FILM_CRF);
    encode.preset = FILM_PRESET;
  }
  const maxFps = final ? settings.maxFps : settings.previewMaxFps;
  const from = (scale: number): Promise<string> =>
    madeFrom(input, { encode, maxFps, scale }, deps.ownBrandDir);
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
    const patience = (seconds: number): number =>
      Math.max(LEAST_PATIENCE_MS, settings.patience * 1000 * seconds);
    // One that fails calls the other off: neither is of any use alone.
    const both = new AbortController();
    const onAbort = (): void => both.abort();
    input.signal?.addEventListener("abort", onAbort, { once: true });
    stopIfCancelled();
    const { from: cut } = video;
    const look = await lookFor(input, video, `${own}.look.png`, patience(video.durationSec));
    // Of a cut, drawing and putting it together run side by side: half of the way in all.
    // A film is drawn after its footage is there, and drawing it is most of the work.
    const first = { part: film !== undefined ? 0.8 : cut === undefined ? 0.4 : 0.55, drawn: 0, put: 0 };
    const most = film === undefined ? 0.35 : 0.9;
    const along = (): void =>
      tell(first.part * (cut === undefined ? first.drawn : most * first.drawn + (1 - most) * first.put));
    let putting: Promise<PreparedVideo> | undefined;
    let again: string[] = [];
    let wrong: unknown;
    const spoils = (error: unknown): never => {
      wrong ??= error;
      both.abort();
      throw error;
    };
    const put = async (slot: VideoSlot): Promise<PreparedVideo> => {
      if (cut === undefined) return video;
      const made = await assembleCut(input.jobDir, cut.cut, cut.sources, {
        width: slot.width,
        height: slot.height,
        jobs: settings.scenes,
        memoryMiB: settings.scenesMiB,
        threads: Math.min(4, settings.threads),
        timeoutMs: patience(video.durationSec),
        signal: both.signal,
        onProgress: (part) => {
          first.put = part;
          along();
        },
      });
      input.onScenes?.(made.files);
      again = made.again;
      return made.video;
    };
    let frames: OverlayFrames;
    let footage: PreparedVideo;
    try {
      const drawn = {
        ...common,
        scale,
        fps: outputFps(video.fps, maxFps, video.clockFps),
        dir: own,
        workers: settings.captureWorkers,
        signal: both.signal,
        onFrame: (done: number, total: number) => {
          first.drawn = done / total;
          along();
        },
      };
      const start = (slot: VideoSlot): Promise<PreparedVideo> => {
        putting = put(slot).catch(spoils);
        // It is waited for below; until then a failure is not one that nobody heard of.
        putting.catch(() => undefined);
        return putting;
      };
      const drawing = (
        film === undefined
          ? captureOverlay(deps, { ...drawn, look, onPlaced: start })
          : captureFilm(deps, { ...drawn, footage: start, timeoutMs: patience(plays(motion, video)) })
      ).catch(spoils);
      const ended = await Promise.allSettled([drawing]);
      await putting?.catch(() => undefined);
      stopIfCancelled();
      if (wrong !== undefined) throw wrong;
      const [drew] = ended;
      if (drew.status === "rejected") throw drew.reason;
      frames = drew.value;
      footage = (await putting) ?? video;
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
    }
    const delivered = final ? scale : finalScale(deps, video, frames.pageSlot);
    const drawn = performance.now();
    const done = await composeVideo({
      video: footage,
      frames,
      out: input.out,
      settings: encode,
      ...(input.sound === undefined || soundRules === undefined
        ? {}
        : { sound: { file: input.sound, rules: soundRules } }),
      timeoutMs: patience(plays(motion, video)),
      ...(input.maxFileBytes === undefined ? {} : { maxBytes: input.maxFileBytes }),
      ...(input.signal ? { signal: input.signal } : {}),
      onProgress: (part) => tell(first.part + (1 - first.part) * part),
    });
    const seconds = (ms: number): number => Math.round(ms / 100) / 10;
    const said: RenderedClip = {
      width: frames.width - (frames.width % 2),
      height: frames.height - (frames.height % 2),
      durationSec: done.durationSec,
      lowResolution: enlarged(video, frames.pageSlot, delivered) > 1.001 || frames.report.lowRes.length > 0,
      limited: done.limited,
      took: {
        drawSec: seconds(drawn - started),
        encodeSec: seconds(performance.now() - drawn),
        ...(again.length === 0 ? {} : { again }),
      },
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
    if (dir) {
      await rm(dir, { recursive: true, force: true });
      await rm(`${dir}.look.png`, { force: true });
    }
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
  if (input.template.manifest.film !== undefined) return renderFilmStill(deps, input);
  const video = clipOf(input.media);
  const final = input.quality === "final";
  const png = path.join(input.jobDir, "work", `still-${slug(input)}.png`);
  const picture = path.join(input.jobDir, "work", `still-${slug(input)}.mov`);
  const looked = path.join(input.jobDir, "work", `still-${slug(input)}.look.png`);
  try {
    const look = await lookFor(input, video, looked, deps.config.mediaTimeoutMs);
    const come = Math.min(
      input.template.manifest.motion?.inSec ?? Number.POSITIVE_INFINITY,
      video.durationSec / 2,
    );
    // With subtitles, a moment at which somebody speaks: the picture and the words are of one.
    const cues = input.piece.subtitles?.cues ?? [];
    const cue = cues.find(({ toSec }) => toSec > come) ?? cues.at(-1);
    const atSec = cue === undefined ? come : Math.min((cue.fromSec + cue.toSec) / 2, video.durationSec);
    const still = await captureStillOverlay(deps, {
      look,
      atSec,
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
    const run = {
      timeoutMs: deps.config.mediaTimeoutMs,
      ...(input.signal ? { signal: input.signal } : {}),
    };
    const shown =
      video.from === undefined
        ? video
        : await cutPicture(video.from.cut, video.from.sources, {
            ...{ width: still.slot.width, height: still.slot.height, atSec, file: picture, ...run },
          });
    await composeStill({
      video: shown,
      overlayPng: png,
      slot: still.slot,
      width: still.width,
      height: still.height,
      scale: still.scale,
      blur: still.blur,
      atSec: shown === video ? atSec : 0,
      out: input.out,
      quality: final ? deps.config.jpegQuality : PREVIEW_JPEG_QUALITY,
      ...run,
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
    await rm(looked, { force: true });
    await rm(picture, { force: true });
  }
}

/** The still of a film: the film itself at the instant its template calls its rest. */
async function renderFilmStill(
  deps: RenderDeps,
  input: VideoRequest,
): Promise<{ width: number; height: number; lowResolution: boolean }> {
  const video = clipOf(input.media);
  const final = input.quality === "final";
  const name = path.join(input.jobDir, "work", `still-${slug(input)}`);
  const run = {
    timeoutMs: deps.config.mediaTimeoutMs,
    ...(input.signal ? { signal: input.signal } : {}),
  };
  try {
    const still = await captureFilmStill(deps, {
      ...{ template: input.template, piece: input.piece, size: input.size, media: input.media, video },
      ...{ scale: 1, dir: `${name}.film`, urgent: !final, ...run },
      beforeStart: () => {
        if (input.signal?.aborted) throw new JobCancelledError();
      },
      shown: async (atSec, slot) => {
        if (video.from === undefined) return { video, atSec };
        const { cut, sources } = video.from;
        const place = { width: slot.width, height: slot.height, atSec, file: `${name}.mov` };
        return { video: await cutPicture(cut, sources, { ...place, ...run }), atSec: 0 };
      },
    });
    const partial = `${input.out}.partial`;
    await sharp(still.picture)
      .jpeg({ quality: final ? deps.config.jpegQuality : PREVIEW_JPEG_QUALITY, mozjpeg: true })
      .toFile(partial);
    await rename(partial, input.out);
    const { width, height, pageSlot, report } = still;
    const enlargement = enlarged(video, pageSlot, finalScale(deps, video, pageSlot));
    return { width, height, lowResolution: enlargement > 1.001 || report.lowRes.length > 0 };
  } finally {
    await rm(`${name}.film`, { recursive: true, force: true });
    await rm(`${name}.mov`, { force: true });
  }
}
