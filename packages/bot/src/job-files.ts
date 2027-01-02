import { randomBytes } from "node:crypto";
import { copyFile, link, lstat, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { JobSpec } from "@relspot/core";

/** The folder that holds everything of one job: job.json, input/, work/ and output/. */
export function jobDir(dataDir: string, jobId: number): string {
  return path.join(dataDir, "jobs", String(jobId));
}

/** The picture types the renderer reads, and the clip and sound types it takes. */
const EXTENSIONS = new Set([
  "mp4",
  "mov",
  "m4v",
  "webm",
  "mkv",
  "avi",
  "mpg",
  "mpeg",
  "3gp",
  "ts",
  "wmv",
  "flv",
  "jpg",
  "jpeg",
  "png",
  "webp",
  "gif",
  "bmp",
  "tif",
  "tiff",
  "avif",
  "heic",
  "heif",
  "mp3",
  "m4a",
  "aac",
  "wav",
  "ogg",
  "oga",
  "opus",
  "flac",
  "aif",
  "aiff",
  "wma",
]);
const BY_MIME: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/pjpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
  "image/x-ms-bmp": "bmp",
  "image/tiff": "tif",
  "image/avif": "avif",
  "image/heic": "heic",
  "image/heif": "heif",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/x-m4v": "m4v",
  "video/webm": "webm",
  "video/x-matroska": "mkv",
  "video/x-msvideo": "avi",
  "video/avi": "avi",
  "video/mpeg": "mpg",
  "video/3gpp": "3gp",
  "video/mp2t": "ts",
  "video/x-ms-wmv": "wmv",
  "video/x-flv": "flv",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "audio/aac": "aac",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
  "audio/aiff": "aiff",
  "audio/x-aiff": "aiff",
  "audio/x-ms-wma": "wma",
};
const MEDIA_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * The name an incoming file gets inside the job's input folder. Nothing of it comes from
 * the sender: it is the media id plus an extension from a short list, chosen by the file's
 * type, else by the extension of its name, else `bin`.
 */
export function inputName(mediaId: string, mime: string | null, fileName: string | null): string {
  if (!MEDIA_ID.test(mediaId)) throw new Error(`"${mediaId}" is not a media id`);
  const type = mime?.split(";")[0]?.trim().toLowerCase();
  const fromType = type ? BY_MIME[type] : undefined;
  const ending = fileName?.match(/\.([A-Za-z0-9]{1,5})$/)?.[1]?.toLowerCase();
  const fromName = ending !== undefined && EXTENSIONS.has(ending) ? ending : undefined;
  return `${mediaId}.${fromType ?? fromName ?? "bin"}`;
}

/** Writes job.json in one step: a reader sees the old description or the new one, never half of one. */
export async function writeJobSpec(dir: string, spec: JobSpec): Promise<void> {
  await mkdir(dir, { recursive: true });
  const target = path.join(dir, "job.json");
  const temp = path.join(dir, `.job.json.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFile(temp, `${JSON.stringify(spec, null, 2)}\n`);
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/**
 * Gives one job's folder files of another's, without taking disk for them where the disk can
 * hold one file under two names. Each name is relative to both folders. False for a file that
 * is not there to be given.
 */
export async function shareFile(from: string, to: string, name: string): Promise<boolean> {
  const source = path.join(from, name);
  const target = path.join(to, name);
  await mkdir(path.dirname(target), { recursive: true });
  try {
    await link(source, target);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "EEXIST") return true;
    if (code === "ENOENT") return false;
    await copyFile(source, target);
    return true;
  }
}

/** The bytes of every file below `dir`. Links are counted as links, not followed. A missing folder is empty. */
export async function folderBytes(dir: string): Promise<number> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" ||
      (error as NodeJS.ErrnoException).code === "ENOTDIR"
    ) {
      return 0;
    }
    throw error;
  }
  let total = 0;
  for (const name of names) {
    const entry = path.join(dir, name);
    const info = await lstat(entry).catch(() => null);
    if (!info) continue;
    total += info.isDirectory() ? await folderBytes(entry) : info.size;
  }
  return total;
}

/**
 * Deletes a job's media and says how many bytes that freed. "work" is the temporary files;
 * "all" is the inputs, the temporary files and the outputs. job.json stays either way.
 */
export async function removeJobMedia(dir: string, what: "work" | "all"): Promise<number> {
  let freed = 0;
  for (const name of what === "work" ? ["work"] : ["input", "work", "output"]) {
    const folder = path.join(dir, name);
    freed += await folderBytes(folder);
    await rm(folder, { recursive: true, force: true });
  }
  return freed;
}
