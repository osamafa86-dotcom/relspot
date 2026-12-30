import { execFile } from "node:child_process";
import { mkdir, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { MediaItem } from "@relspot/core";
import sharp from "sharp";

const run = promisify(execFile);

export interface PreparedMedia {
  id: string;
  kind: "image";
  /** Absolute path of the prepared copy inside the job's work folder. */
  file: string;
  width: number;
  height: number;
}

/**
 * outside: the path leaves the job's input folder. missing: no such file.
 * corrupt: a picture that cannot be read. unsupported: not a picture we can read.
 */
export type MediaErrorCode = "outside" | "missing" | "corrupt" | "unsupported";

export class MediaError extends Error {
  code: MediaErrorCode;
  mediaId: string;
  constructor(code: MediaErrorCode, mediaId: string, reason: string) {
    super(`media "${mediaId}": ${reason}`);
    this.name = "MediaError";
    this.code = code;
    this.mediaId = mediaId;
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

async function locate(item: MediaItem, jobDir: string): Promise<string> {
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

/** Converts the first frame of a picture sharp cannot read into a PNG it can. */
async function convertWithFfmpeg(source: string, target: string): Promise<void> {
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
    { timeout: 120_000 },
  );
}

async function writePrepared(
  source: string,
  workDir: string,
  id: string,
  maxEdge: number,
): Promise<{ file: string; width: number; height: number }> {
  const { hasAlpha } = await sharp(source).metadata();
  const pipeline = sharp(source)
    .autoOrient()
    .toColourspace("srgb")
    .resize({ width: maxEdge, height: maxEdge, fit: "inside", withoutEnlargement: true });
  const file = path.join(workDir, hasAlpha ? `${id}.png` : `${id}.jpg`);
  const info = hasAlpha
    ? await pipeline.png().toFile(file)
    : await pipeline.jpeg({ quality: 98, chromaSubsampling: "4:4:4" }).toFile(file);
  return { file, width: info.width, height: info.height };
}

/**
 * Makes a copy of an input picture that a template can draw as it stands: upright,
 * in sRGB, and no larger than `maxEdge` on its longer side. The input is left alone.
 */
export async function prepareImage(item: MediaItem, jobDir: string, maxEdge: number): Promise<PreparedMedia> {
  const source = await locate(item, jobDir);
  const workDir = path.join(jobDir, "work");
  await mkdir(workDir, { recursive: true });
  const done = (out: { file: string; width: number; height: number }): PreparedMedia => ({
    id: item.id,
    kind: "image",
    ...out,
  });

  const known = await sharp(source)
    .metadata()
    .then(
      () => true,
      () => false,
    );
  if (known) {
    try {
      return done(await writePrepared(source, workDir, item.id, maxEdge));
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
    await convertWithFfmpeg(source, converted);
    return done(await writePrepared(converted, workDir, item.id, maxEdge));
  } catch {
    if (PICTURE_EXTENSIONS.has(path.extname(item.file).toLowerCase())) {
      throw new MediaError("corrupt", item.id, `"${item.file}" could not be read as a picture`);
    }
    throw new MediaError("unsupported", item.id, `"${item.file}" is not a kind of picture that can be read`);
  } finally {
    await rm(converted, { force: true });
  }
}
