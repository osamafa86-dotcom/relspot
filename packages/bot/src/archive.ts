import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import type { BotConfig } from "./config.ts";

/**
 * The permanent archive: files kept under a key, outside this machine. It is only ever
 * added to: nothing here deletes from it.
 */
export interface Archive {
  /** Stores the file under the key. What was under the key before is replaced. */
  put(key: string, file: string): Promise<void>;
  /** Writes the whole file to `dest`, or nothing: `dest` never holds half of it. */
  get(key: string, dest: string): Promise<void>;
  /** Every key that starts with `prefix`, in order, with its size. */
  list(prefix: string): Promise<{ key: string; bytes: number }[]>;
}

/** The archive could not do what it was asked. The message names the bucket and never a key's secret. */
export class ArchiveError extends Error {}

/** Where the files of a job go in the archive. */
export const archiveKeys = {
  inputs: (jobId: number): string => `jobs/${jobId}/input/`,
  finals: (jobId: number, round: number): string => `jobs/${jobId}/final/round-${round}/`,
  backup: (name: string): string => `backups/${name}`,
  /** The one small object the doctor writes and reads back. */
  check: "doctor/check.txt",
};

/** How long a connection to the storage may take to open, and how long an open one may stay silent. */
const CONNECT_TIMEOUT_MS = 10_000;
const SILENCE_MS = 60_000;
/** Files are sent in parts of this size, four at a time. */
const PART_BYTES = 8 * 1024 * 1024;

const REFUSED = new Set([
  "AccessDenied",
  "InvalidAccessKeyId",
  "SignatureDoesNotMatch",
  "Forbidden",
  "InvalidToken",
  "ExpiredToken",
]);

const TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  heic: "image/heic",
  heif: "image/heif",
  avif: "image/avif",
  mp4: "video/mp4",
  m4v: "video/x-m4v",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  json: "application/json",
};

/** The type a stored file is given, by its ending: a browser then plays a clip or shows a picture from its link. */
export function contentTypeOf(key: string): string | undefined {
  return TYPES[path.extname(key).slice(1).toLowerCase()];
}

/**
 * An S3-compatible bucket as the archive. Keys are stored below the configured prefix.
 * `opts` is for tests: the size of a listing's page, and how long a silent line is waited on.
 */
export function createS3Archive(
  settings: NonNullable<BotConfig["archive"]>,
  opts: { pageSize?: number; silenceMs?: number } = {},
): Archive {
  const { bucket, prefix } = settings;
  const client = new S3Client({
    region: settings.region,
    ...(settings.endpoint === undefined ? {} : { endpoint: settings.endpoint }),
    forcePathStyle: settings.pathStyle,
    credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey },
    // Checksums only where the storage asks for them: not every S3-compatible one knows the newer kinds.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    // No limit on a whole request: a large file on a slow line takes what it takes. A line
    // on which nothing moves is given up, so that a silent storage holds nothing back for good.
    requestHandler: { connectionTimeout: CONNECT_TIMEOUT_MS, socketTimeout: opts.silenceMs ?? SILENCE_MS },
  });

  /** The failure in words that name the bucket. What the storage said is kept as the cause. */
  const failure = (doing: string, error: unknown): ArchiveError => {
    const named = error as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
    const status = named.$metadata?.httpStatusCode;
    const code = named.name ?? "Error";
    let why: string;
    if (REFUSED.has(code) || status === 401 || status === 403) why = `the keys were refused (${code})`;
    else if (code === "NoSuchBucket") why = "there is no such bucket";
    else if (code === "NoSuchKey" || code === "NotFound" || status === 404) why = "it is not there";
    else why = `${code}${named.message ? `: ${named.message}` : ""}`;
    return new ArchiveError(`${doing} the bucket "${bucket}" failed: ${why}`, { cause: error });
  };

  return {
    async put(key, file) {
      const body = createReadStream(file);
      try {
        await new Upload({
          client,
          params: {
            Bucket: bucket,
            Key: prefix + key,
            Body: body,
            ContentType: contentTypeOf(key) ?? "application/octet-stream",
          },
          partSize: PART_BYTES,
          queueSize: 4,
        }).done();
      } catch (error) {
        throw failure(`putting "${key}" into`, error);
      } finally {
        body.destroy();
      }
    },

    async get(key, dest) {
      const partial = `${dest}.part`;
      try {
        const found = await client.send(new GetObjectCommand({ Bucket: bucket, Key: prefix + key }));
        if (found.Body === undefined) throw new Error("the storage answered without the file");
        await mkdir(path.dirname(dest), { recursive: true });
        await pipeline(found.Body as Readable, createWriteStream(partial));
        await rename(partial, dest);
      } catch (error) {
        await rm(partial, { force: true });
        throw failure(`getting "${key}" from`, error);
      }
    },

    async list(under) {
      const found: { key: string; bytes: number }[] = [];
      try {
        let token: string | undefined;
        do {
          const page = await client.send(
            new ListObjectsV2Command({
              Bucket: bucket,
              Prefix: prefix + under,
              ...(token === undefined ? {} : { ContinuationToken: token }),
              ...(opts.pageSize === undefined ? {} : { MaxKeys: opts.pageSize }),
            }),
          );
          for (const object of page.Contents ?? []) {
            if (object.Key === undefined) continue;
            found.push({ key: object.Key.slice(prefix.length), bytes: object.Size ?? 0 });
          }
          token = page.IsTruncated ? page.NextContinuationToken : undefined;
        } while (token !== undefined);
      } catch (error) {
        throw failure(`listing "${under}" in`, error);
      }
      return found.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    },
  };
}
