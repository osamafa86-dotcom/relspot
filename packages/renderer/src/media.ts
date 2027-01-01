import { execFile } from "node:child_process";
import { mkdir, open, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { Cut, MediaItem } from "@relspot/core";
import sharp from "sharp";

const run = promisify(execFile);

export interface PreparedImage {
  id: string;
  kind: "image";
  /** Absolute path of the prepared copy inside the job's work folder. */
  file: string;
  width: number;
  height: number;
}

/** A clip as it was read. Nothing is copied: the footage is used from where it lies. */
export interface PreparedVideo {
  id: string;
  kind: "video";
  /** Absolute path of the clip inside the job's input folder. */
  file: string;
  /** Upright, after the rotation the file asks for. */
  width: number;
  height: number;
  durationSec: number;
  /** Frames per second on average, as a fraction. */
  fps: { num: number; den: number };
  /** The rate its frames are timed by, where that is not `fps`: the frames then come at uneven times. */
  clockFps?: { num: number; den: number };
  hasAudio: boolean;
  /** PQ or HLG footage: brought to ordinary colours when it is composited. */
  hdr: boolean;
  /** The matrix its colours are stored with. */
  matrix: "bt709" | "bt601" | "bt2020";
  /**
   * It is a cut that was not put together yet: that is done when its place in the page is
   * known. `file` is empty until then, and `width` and `height` are the page's.
   */
  from?: { cut: Cut; sources: ReadonlyMap<string, CutSource> };
}

export type PreparedMedia = PreparedImage | PreparedVideo;

/** A file that is only heard. It is used from where it lies. */
export interface PreparedSound {
  id: string;
  kind: "audio";
  file: string;
  durationSec: number;
}

/** What a cut is made from. */
export type CutSource = PreparedMedia | PreparedSound;

/** How large an input may be and how long reading it may take. All three are settings. */
export interface MediaLimits {
  /** The prepared copy's longer edge is at most this many pixels. */
  maxEdge: number;
  /** The most pixels an input picture may have. */
  maxPixels: number;
  /** The time converting one input may take. */
  timeoutMs: number;
}

/**
 * outside: the path leaves the job's input folder. missing: no such file.
 * corrupt: a picture that cannot be read. unsupported: not a picture we can read.
 * too_large: more pixels than the machine is set to read. timeout: converting it took too long.
 */
export type MediaErrorCode = "outside" | "missing" | "corrupt" | "unsupported" | "too_large" | "timeout";

export class MediaError extends Error {
  code: MediaErrorCode;
  mediaId: string;
  /** For a clip that is too long for a limit on its file: the whole seconds of it the limit takes. */
  maxSec?: number;
  constructor(code: MediaErrorCode, mediaId: string, reason: string, more: { maxSec?: number } = {}) {
    super(`media "${mediaId}": ${reason}`);
    this.name = "MediaError";
    this.code = code;
    this.mediaId = mediaId;
    if (more.maxSec !== undefined) this.maxSec = more.maxSec;
  }
}

const PICTURE_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
  ".avif",
  ".heic",
  ".heif",
  ".tif",
  ".tiff",
  ".bmp",
  ".jxl",
]);

// ffmpeg will follow a playlist or script to other files and to the network. It is
// allowed to read plain picture files from disk and nothing else.
const FFMPEG_PICTURE_FORMATS = [
  "image2",
  "apng",
  "bmp_pipe",
  "dds_pipe",
  "dpx_pipe",
  "exr_pipe",
  "gif",
  "gif_pipe",
  "ico",
  "j2k_pipe",
  "jpeg_pipe",
  "jpegls_pipe",
  "jpegxl_pipe",
  "pam_pipe",
  "pbm_pipe",
  "pcx_pipe",
  "pgm_pipe",
  "png_pipe",
  "ppm_pipe",
  "psd_pipe",
  "qoi_pipe",
  "sgi_pipe",
  "sunrast_pipe",
  "tiff_pipe",
  "webp_pipe",
  "xbm_pipe",
  "xpm_pipe",
  "xwd_pipe",
].join(",");

const inside = (file: string, dir: string) => file.startsWith(dir + path.sep);

/** The real path of an input file, which must lie inside the job's input folder. */
export async function locate(item: MediaItem, jobDir: string): Promise<string> {
  const fail = (code: MediaErrorCode, reason: string) => new MediaError(code, item.id, reason);
  const inputDir = await realpath(path.join(jobDir, "input")).catch(() => {
    throw fail("missing", "the job has no input folder");
  });
  const named = path.resolve(inputDir, item.file);
  if (!inside(named, inputDir)) throw fail("outside", `"${item.file}" is outside the job's input folder`);
  const real = await realpath(named).catch(() => {
    throw fail("missing", `"${item.file}" does not exist`);
  });
  if (!inside(real, inputDir)) throw fail("outside", `"${item.file}" links outside the job's input folder`);
  if (!(await stat(real)).isFile()) throw fail("missing", `"${item.file}" is not a file`);
  return real;
}

// What an iPhone writes. A file is one of these by the brand in its first box, whatever
// its name says. AVIF shares the container and is read by sharp itself.
const HEIF_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "mif1", "msf1"]);

async function isHeif(file: string): Promise<boolean> {
  const handle = await open(file, "r");
  try {
    const head = Buffer.alloc(64);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    if (bytesRead < 12 || head.toString("latin1", 4, 8) !== "ftyp") return false;
    if (!HEIF_BRANDS.has(head.toString("latin1", 8, 12))) return false;
    // Some AVIF files lead with the general brand and name AVIF among the compatible ones.
    const end = Math.min(head.readUInt32BE(0), bytesRead);
    for (let at = 16; at + 4 <= end; at += 4) {
      const brand = head.toString("latin1", at, at + 4);
      if (brand === "avif" || brand === "avis") return false;
    }
    return true;
  } finally {
    await handle.close();
  }
}

/** libheif's decoder, under the name it has had since 1.19 and the one it had before. */
export const HEIF_TOOLS = ["heif-dec", "heif-convert"] as const;

/** Why libheif's tool did not give a picture: `missing` is the tool, `codec` the decoder for this kind of picture. */
class HeifToolError extends Error {
  lacks: "tool" | "codec";
  constructor(lacks: "tool" | "codec") {
    super(lacks);
    this.lacks = lacks;
  }
}

/**
 * Decodes a HEIF picture into the PNG `target` with libheif's own tool. Unlike ffmpeg it
 * puts the tiles of an iPhone photo together and turns the picture upright. Of a file
 * that holds several pictures the first is kept.
 */
async function convertWithLibheif(source: string, target: string, timeoutMs: number): Promise<void> {
  let ran = false;
  for (const tool of HEIF_TOOLS) {
    try {
      await run(tool, [source, target], { timeout: timeoutMs });
      ran = true;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      if (/unsupported (codec|feature)/i.test(String((error as { stderr?: unknown }).stderr ?? ""))) {
        throw new HeifToolError("codec");
      }
      throw error;
    }
  }
  if (!ran) throw new HeifToolError("tool");
  // For a file with several pictures the tool writes "<name>-1.png", "<name>-2.png", …
  const first = `${target.slice(0, -path.extname(target).length)}-1${path.extname(target)}`;
  if (!(await stat(target).catch(() => undefined))) await rename(first, target);
}

/** Converts the first frame of a picture sharp cannot read into a PNG it can. */
async function convertWithFfmpeg(source: string, target: string, timeoutMs: number): Promise<void> {
  await run(
    "ffmpeg",
    [
      "-v",
      "error",
      "-nostdin",
      "-y",
      "-xerror",
      "-protocol_whitelist",
      "file",
      "-format_whitelist",
      FFMPEG_PICTURE_FORMATS,
      "-err_detect",
      "explode",
      "-i",
      source,
      "-frames:v",
      "1",
      "-c:v",
      "png",
      "-f",
      "image2",
      target,
    ],
    { timeout: timeoutMs },
  );
}

async function writePrepared(
  source: string,
  workDir: string,
  id: string,
  limits: MediaLimits,
): Promise<{ file: string; width: number; height: number }> {
  const { hasAlpha } = await sharp(source, { limitInputPixels: false }).metadata();
  const pipeline = sharp(source, { limitInputPixels: limits.maxPixels })
    .autoOrient()
    .toColourspace("srgb")
    .resize({ width: limits.maxEdge, height: limits.maxEdge, fit: "inside", withoutEnlargement: true });
  const file = path.join(workDir, hasAlpha ? `${id}.png` : `${id}.jpg`);
  const info = hasAlpha
    ? await pipeline.png().toFile(file)
    : await pipeline.jpeg({ quality: 98, chromaSubsampling: "4:4:4" }).toFile(file);
  return { file, width: info.width, height: info.height };
}

/**
 * Makes a copy of an input picture that a template can draw as it stands: upright,
 * in sRGB, and no larger than `limits.maxEdge` on its longer side. The input is left alone.
 */
export async function prepareImage(
  item: MediaItem,
  jobDir: string,
  limits: MediaLimits,
): Promise<PreparedImage> {
  const source = await locate(item, jobDir);
  const workDir = path.join(jobDir, "work");
  await mkdir(workDir, { recursive: true });
  const done = (out: { file: string; width: number; height: number }): PreparedImage => ({
    id: item.id,
    kind: "image",
    ...out,
  });
  /** Reads the picture's size from its header, and refuses one with too many pixels by name. */
  const sized = async (file: string): Promise<boolean> => {
    const meta = await sharp(file, { limitInputPixels: false })
      .metadata()
      .catch(() => undefined);
    if (!meta) return false;
    if (meta.width * meta.height > limits.maxPixels) {
      throw new MediaError(
        "too_large",
        item.id,
        `"${item.file}" is ${meta.width}x${meta.height} pixels, more than the ${limits.maxPixels} this machine is set to read (RELSPOT_MAX_INPUT_PIXELS)`,
      );
    }
    return true;
  };

  // The image library reads the size of a HEIF picture but not the picture itself.
  const heif = await isHeif(source);
  if ((await sized(source)) && !heif) {
    try {
      return done(await writePrepared(source, workDir, item.id, limits));
    } catch (error) {
      throw new MediaError(
        "corrupt",
        item.id,
        `"${item.file}" is damaged (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }

  const converted = path.join(workDir, `${item.id}.converted.png`);
  try {
    const convert = heif ? convertWithLibheif : convertWithFfmpeg;
    await convert(source, converted, limits.timeoutMs).catch((error: unknown) => {
      if (error instanceof HeifToolError) {
        throw new MediaError(
          "unsupported",
          item.id,
          error.lacks === "tool"
            ? `"${item.file}" is an iPhone picture (HEIF), and neither ${HEIF_TOOLS.join(" nor ")} is installed to read it (package libheif-examples)`
            : `"${item.file}" is an iPhone picture (HEIF), and libheif has no decoder for it (package libheif-plugin-libde265)`,
        );
      }
      if ((error as { killed?: boolean }).killed) {
        throw new MediaError(
          "timeout",
          item.id,
          `"${item.file}" took longer than ${limits.timeoutMs} ms to convert (RELSPOT_MEDIA_TIMEOUT_MS)`,
        );
      }
      throw error;
    });
    await sized(converted);
    return done(await writePrepared(converted, workDir, item.id, limits));
  } catch (error) {
    if (error instanceof MediaError) throw error;
    if (heif || PICTURE_EXTENSIONS.has(path.extname(item.file).toLowerCase())) {
      throw new MediaError("corrupt", item.id, `"${item.file}" could not be read as a picture`);
    }
    throw new MediaError("unsupported", item.id, `"${item.file}" is not a kind of picture that can be read`);
  } finally {
    // The converted copy, and the numbered ones of a file that holds several pictures.
    const stem = `${item.id}.converted`;
    for (const name of await readdir(workDir).catch(() => [])) {
      if (name === `${stem}.png` || (name.startsWith(`${stem}-`) && name.endsWith(".png"))) {
        await rm(path.join(workDir, name), { force: true });
      }
    }
  }
}

/** What is known of an input picture before anything is drawn with it. */
export interface MediaInfo {
  id: string;
  /** Size of the upright picture, as a template will draw it. */
  width: number;
  height: number;
  /** A small copy for Claude to look at. Path relative to the job folder, with forward slashes. */
  snapshot: string;
}

/**
 * Reads an input picture, and writes a snapshot of it whose longer edge is at most
 * `snapshotEdge` pixels (a small picture is not enlarged). It fails with the same
 * MediaError as `prepareImage`, so a picture that cannot be read is known before any render.
 */
export async function inspectImage(
  item: MediaItem,
  jobDir: string,
  limits: MediaLimits,
  snapshotEdge: number,
): Promise<MediaInfo> {
  const prepared = await prepareImage(item, jobDir, limits);
  const snapshot = `work/snap-${item.id}.jpg`;
  try {
    await sharp(prepared.file)
      .resize({ width: snapshotEdge, height: snapshotEdge, fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 80 })
      .toFile(path.join(jobDir, snapshot));
  } catch (error) {
    throw new MediaError(
      "corrupt",
      item.id,
      `"${item.file}" could not be reduced (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  return { id: item.id, width: prepared.width, height: prepared.height, snapshot };
}
