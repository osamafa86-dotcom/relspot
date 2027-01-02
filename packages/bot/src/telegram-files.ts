import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { copyFile, mkdir, realpath, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { type Api, GrammyError } from "grammy";

/**
 * too_big: Telegram does not hand the file out, or sent more than it announced.
 * outside: the path Telegram gave leads out of where its files live.
 * gone: Telegram knows no such file any more, or will not hand it out.
 * failed: anything else; a retry may work.
 */
export class DownloadError extends Error {
  code: "too_big" | "gone" | "outside" | "failed";
  constructor(code: DownloadError["code"], message: string) {
    super(message);
    this.name = "DownloadError";
    this.code = code;
  }
}

export interface TelegramFiles {
  /** Brings the file to `dest`. Either the whole file is there afterwards, or nothing is. */
  fetch(fileId: string, dest: string): Promise<{ bytes: number }>;
}

const MB = 1024 * 1024;
/** The cloud Bot API serves no file larger than this; it is the limit when no size was announced. */
const CLOUD_LIMIT = 20 * MB;

/** How long a download from the cloud may take when no time is given: five minutes. */
export const DOWNLOAD_TIMEOUT_MS = 300_000;

/** The largest file a bot is handed, and the largest it may send. */
export interface TransferLimits {
  downloadBytes: number;
  uploadBytes: number;
}

/** Telegram's cloud: 20 MB in, 50 MB out. A local Bot API server: 2000 MB both ways. */
export function transferLimits(apiRoot: string): TransferLimits {
  let host: string;
  try {
    host = new URL(apiRoot).hostname.toLowerCase();
  } catch {
    host = "api.telegram.org";
  }
  return host === "api.telegram.org"
    ? { downloadBytes: CLOUD_LIMIT, uploadBytes: 50 * MB }
    : { downloadBytes: 2000 * MB, uploadBytes: 2000 * MB };
}

const under = (file: string, dir: string): boolean => file.startsWith(dir + path.sep);

/**
 * Gets the files people sent. From the cloud Bot API they are downloaded; from a local Bot
 * API server (`filesDir` set) they are already on this disk and are copied.
 */
export function createTelegramFiles(opts: {
  api: Api;
  token: string;
  apiRoot: string;
  filesDir?: string;
  /** How long one download from the cloud may take, from the request to the last byte. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}): TelegramFiles {
  const download = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
  /** What went wrong, without the token: an address in an error would carry it. */
  const reason = (error: unknown): string =>
    (error instanceof Error ? error.message : String(error)).replaceAll(opts.token, "***");

  async function fromCloud(filePath: string, announced: number | undefined, temp: string): Promise<void> {
    if (filePath.startsWith("/") || filePath.split("/").includes("..")) {
      throw new DownloadError("outside", "Telegram gave a path that leaves its files");
    }
    // One clock for the whole download: an address that never answers and a body that stops
    // coming both end here, and never hold up what waits for the file.
    const signal = AbortSignal.timeout(timeoutMs);
    const late = new DownloadError("failed", `the download took longer than ${timeoutMs} ms`);
    let response: Response;
    try {
      response = await download(`${opts.apiRoot}/file/bot${opts.token}/${filePath}`, { signal });
    } catch (error) {
      if (signal.aborted) throw late;
      throw new DownloadError("failed", `the download failed: ${reason(error)}`);
    }
    if (!response.ok || response.body === null) {
      throw new DownloadError("failed", `the download failed: HTTP ${response.status}`);
    }
    const limit = announced ?? CLOUD_LIMIT;
    try {
      await write(response.body, limit, temp, signal);
    } catch (error) {
      if (signal.aborted && !(error instanceof DownloadError)) throw late;
      throw error;
    }
  }

  async function write(
    body: NonNullable<Response["body"]>,
    limit: number,
    temp: string,
    signal: AbortSignal,
  ): Promise<void> {
    let bytes = 0;
    await pipeline(
      Readable.fromWeb(body as unknown as ReadableStream<Uint8Array>),
      async function* (source: AsyncIterable<Uint8Array>) {
        for await (const chunk of source) {
          bytes += chunk.length;
          if (bytes > limit)
            throw new DownloadError("too_big", `the file is longer than the ${limit} bytes announced`);
          yield chunk;
        }
      },
      createWriteStream(temp),
      { signal },
    );
  }

  async function fromDisk(filePath: string, filesDir: string, temp: string): Promise<void> {
    const outside = new DownloadError("outside", "Telegram gave a path outside its files folder");
    if (!path.isAbsolute(filePath) || !under(path.resolve(filePath), path.resolve(filesDir))) throw outside;
    // Links are followed before the check: a link inside the folder may point out of it.
    const [source, root] = await Promise.all([realpath(filePath), realpath(filesDir)]);
    if (!under(source, root)) throw outside;
    await copyFile(source, temp);
  }

  return {
    async fetch(fileId, dest) {
      let file: Awaited<ReturnType<Api["getFile"]>>;
      try {
        file = await opts.api.getFile(fileId);
      } catch (error) {
        const refused = error instanceof GrammyError && error.error_code === 400;
        const tooBig = refused && /too big/i.test(error.description);
        throw new DownloadError(
          tooBig ? "too_big" : refused ? "gone" : "failed",
          `Telegram did not hand out the file: ${reason(error)}`,
        );
      }
      if (file.file_path === undefined)
        throw new DownloadError("failed", "Telegram gave no path for the file");

      await mkdir(path.dirname(dest), { recursive: true });
      const temp = `${dest}.${randomBytes(6).toString("hex")}.part`;
      try {
        if (opts.filesDir === undefined) await fromCloud(file.file_path, file.file_size, temp);
        else await fromDisk(file.file_path, opts.filesDir, temp);
        await rename(temp, dest);
      } catch (error) {
        await rm(temp, { force: true });
        if (error instanceof DownloadError) throw error;
        throw new DownloadError("failed", `the file could not be stored: ${reason(error)}`);
      }
      return { bytes: (await stat(dest)).size };
    },
  };
}
