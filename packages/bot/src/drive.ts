import { createHash, createPrivateKey, sign } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { isDocument, MOST_BYTES, textOfDocument } from "./documents.ts";

/** The body of an answer, or nothing when it is longer than that: then the rest is not waited for. */
async function upTo(response: Response, most: number): Promise<Buffer | undefined> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  // Leaving the loop ends the download.
  for await (const chunk of response.body ?? []) {
    bytes += chunk.length;
    if (bytes > most) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** A file or a folder of Drive, as a link names it. */
export interface DriveLink {
  id: string;
  /** What older links carry beside the id, without which the file is not there. */
  resourceKey?: string;
}

export type DriveKind = "video" | "image" | "audio" | "text";

export interface DriveFile extends DriveLink {
  name: string;
  kind: DriveKind;
  mime: string;
  /** Unknown for a document of Google's own. */
  bytes?: number;
  md5?: string;
}

export interface DriveListing {
  /** The folder's name, or the single file's. */
  name: string;
  files: DriveFile[];
  /** Files it has no use for: projects, archives, sheets. */
  others: number;
}

/**
 * not_shared: there is no such file for whoever asks: a wrong link, or nobody shared it.
 * locked: it may be seen and not downloaded. auth: the credentials were refused.
 * setup: the project they belong to may not use Drive yet.
 * unavailable: no answer, or too many requests; a later try may work.
 */
export type DriveErrorCode = "not_shared" | "locked" | "auth" | "setup" | "unavailable";

export class DriveError extends Error {
  code: DriveErrorCode;
  constructor(code: DriveErrorCode, message: string) {
    super(message);
    this.name = "DriveError";
    this.code = code;
  }
}

export interface FetchOptions {
  signal?: AbortSignal;
  /** Told how many bytes of the file are here. */
  onBytes?(bytes: number): void;
}

export interface Drive {
  /** Whom a folder has to be shared with. Undefined with an API key, which sees what anyone with the link sees. */
  account: string | undefined;
  /** What a link leads to: a file, or all the files of a folder and its folders, in the order of their names. */
  list(link: DriveLink, signal?: AbortSignal): Promise<DriveListing>;
  /** Brings a file to `dest`. Either the whole file is there afterwards, or nothing is. */
  fetch(file: DriveFile, dest: string, opts?: FetchOptions): Promise<void>;
  /** The words of a document. Undefined when it has none that can be read. */
  text(file: DriveFile, signal?: AbortSignal): Promise<string | undefined>;
  /** Asks Google whether the credentials are good. */
  check(): Promise<{ ok: boolean; detail: string }>;
}

export type DriveCredentials =
  { kind: "key"; key: string } | { kind: "account"; email: string; privateKey: string; tokenUrl: string };

const SETTING = "GOOGLE_DRIVE_KEY";

/**
 * Reads the setting: the JSON of a service account, as it is or in base64, or an API key.
 * Throws without repeating any of it.
 */
export function readDriveCredentials(value: string | undefined): DriveCredentials | undefined {
  const given = (value ?? "").trim();
  if (given === "") return undefined;
  if (/^AIza[\w-]{20,}$/.test(given)) return { kind: "key", key: given };
  const wrong = new Error(
    `${SETTING} must be the JSON of a Google service account, in base64, or an API key that begins with AIza`,
  );
  let account: Record<string, unknown>;
  try {
    const json = given.startsWith("{") ? given : Buffer.from(given, "base64").toString("utf8");
    account = JSON.parse(json) as Record<string, unknown>;
    if (account.type !== "service_account") throw wrong;
    createPrivateKey(String(account.private_key));
  } catch {
    throw wrong;
  }
  if (typeof account.client_email !== "string") throw wrong;
  const tokenUrl = typeof account.token_uri === "string" ? account.token_uri : TOKEN_URL;
  return { kind: "account", email: account.client_email, privateKey: String(account.private_key), tokenUrl };
}

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/drive.readonly";
const GOOGLE = "application/vnd.google-apps.";
const FOLDER = `${GOOGLE}folder`;
const SHORTCUT = `${GOOGLE}shortcut`;
const WRITTEN = [`${GOOGLE}document`, `${GOOGLE}presentation`];
const FACTS = "id,name,mimeType,size,md5Checksum,resourceKey,shortcutDetails";

/** A folder within a folder is looked into this deep, and no more files than that are read of a link. */
const DEEPEST = 6;
const MOST_FILES = 1000;
/** A request that failed for the moment is made this many times, with longer pauses between. */
const TRIES = 5;
/** So long without an answer, or without another byte, and a request is given up. */
const QUIET_MS = 60_000;

const ID = /^[\w-]{10,}$/;
const LINK = /(?<![\w./-])(?:https?:\/\/)?((?:drive|docs)\.google\.com)\/([^\s<>"'،؛)\]]+)/gi;

/** What an address of Drive's names. Undefined for one that leads to no file and no folder. */
function linkTo(host: string, rest: string): DriveLink | undefined {
  const url = new URL(`https://${host}/${rest}`);
  const id =
    /^\/drive\/(?:u\/\d+\/)?(?:mobile\/)?folders\/([^/]+)/.exec(url.pathname)?.[1] ??
    /^\/(?:file|document|presentation|spreadsheets)\/(?:u\/\d+\/)?d\/(?!e\/)([^/]+)/.exec(
      url.pathname,
    )?.[1] ??
    (/^\/(?:open|uc|folderview)$/.test(url.pathname) ? url.searchParams.get("id") : undefined);
  if (id === undefined || id === null || !ID.test(id)) return undefined;
  const key = url.searchParams.get("resourcekey");
  return { id, ...(key === null || !/^[\w-]+$/.test(key) ? {} : { resourceKey: key }) };
}

/** The links to Drive in a text, each once, in order. */
export function driveLinks(text: string): DriveLink[] {
  const links = new Map<string, DriveLink>();
  for (const [, host = "", rest = ""] of text.matchAll(LINK)) {
    const link = linkTo(host, rest);
    if (link !== undefined && !links.has(link.id)) links.set(link.id, link);
  }
  return [...links.values()];
}

/**
 * A text without its links to Drive, or without those to these files and folders: what is left
 * is what its writer has to say.
 */
export const withoutDriveLinks = (text: string, ids?: ReadonlySet<string>): string =>
  text
    .replace(LINK, (whole, host: string, rest: string) => {
      const link = linkTo(host, rest);
      return link === undefined || ids?.has(link.id) === false ? whole : "";
    })
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

interface Facts {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  md5Checksum?: string;
  resourceKey?: string;
  shortcutDetails?: { targetId?: string; targetMimeType?: string; targetResourceKey?: string };
}

/** What a file is to a montage: by its kind, and by its name where Drive knows no kind. */
function kindOf({ mimeType, name }: Facts): DriveKind | undefined {
  if (WRITTEN.includes(mimeType) || isDocument(name, mimeType)) return "text";
  const [family] = mimeType.split("/");
  if (family === "video" || family === "audio") return family;
  if (family === "image" && !/svg|photoshop|postscript/.test(mimeType)) return "image";
  if (mimeType !== "application/octet-stream") return undefined;
  if (/\.(mp4|mov|m4v|mkv|webm|avi|mts|m2ts|mxf)$/i.test(name)) return "video";
  if (/\.(jpe?g|png|webp|heic|heif)$/i.test(name)) return "image";
  if (/\.(mp3|m4a|wav|aac|ogg|oga|flac)$/i.test(name)) return "audio";
  return undefined;
}

const byName = new Intl.Collator("ar", { numeric: true, sensitivity: "base" });
/** Files before folders, and both by their names, where 2 comes before 10. */
const inOrder = (a: Facts, b: Facts): number =>
  Number(a.mimeType === FOLDER) - Number(b.mimeType === FOLDER) || byName.compare(a.name, b.name);

const base64url = (value: string): string => Buffer.from(value).toString("base64url");

/** What Google says of a refusal: its own word for it, and a sentence. */
function refusalOf(body: string): { reason: string; message: string } {
  try {
    const { error } = JSON.parse(body) as {
      error?: { message?: unknown; errors?: { reason?: unknown }[]; details?: { reason?: unknown }[] };
    };
    const reason = error?.errors?.[0]?.reason ?? error?.details?.[0]?.reason;
    return {
      reason: typeof reason === "string" ? reason : "",
      message: typeof error?.message === "string" ? error.message.slice(0, 200) : "",
    };
  } catch {
    return { reason: "", message: "" };
  }
}

export function createDrive(opts: {
  credentials: DriveCredentials;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Waits between two tries. */
  pause?(ms: number): Promise<unknown>;
}): Drive {
  const { credentials } = opts;
  const send = opts.fetch ?? fetch;
  const pause = opts.pause ?? ((ms: number) => wait(ms));
  const base = `${(opts.baseUrl ?? "https://www.googleapis.com").replace(/\/+$/, "")}/drive/v3`;
  const keys = new Map<string, string>();
  let token: { value: string; until: number } | undefined;

  const unreachable = (error: unknown): DriveError =>
    new DriveError(
      "unavailable",
      `Google Drive could not be reached (${error instanceof Error ? error.message : "no answer"})`,
    );

  /** What lets a request in: the key, or a token got for a statement signed with the account's key. */
  async function pass(signal?: AbortSignal): Promise<Record<string, string>> {
    if (credentials.kind === "key") return { "x-goog-api-key": credentials.key };
    if (token === undefined || token.until < Date.now()) {
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: credentials.email,
        scope: SCOPE,
        aud: credentials.tokenUrl,
        iat: now,
        exp: now + 3600,
      };
      const statement = `${base64url('{"alg":"RS256","typ":"JWT"}')}.${base64url(JSON.stringify(claims))}`;
      const signature = sign("RSA-SHA256", Buffer.from(statement), credentials.privateKey).toString(
        "base64url",
      );
      let response: Response;
      try {
        response = await send(credentials.tokenUrl, {
          method: "POST",
          body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: `${statement}.${signature}`,
          }),
          signal: AbortSignal.any([AbortSignal.timeout(QUIET_MS), ...(signal ? [signal] : [])]),
        });
      } catch (error) {
        signal?.throwIfAborted();
        throw unreachable(error);
      }
      const body = (await response.json().catch(() => undefined)) as
        | { access_token?: unknown; expires_in?: unknown }
        | undefined;
      if (!response.ok || typeof body?.access_token !== "string") {
        throw response.status >= 500 || response.status === 429
          ? new DriveError("unavailable", `Google answered ${response.status} to the service account`)
          : new DriveError("auth", `Google refused the service account (${response.status})`);
      }
      const lasts = typeof body.expires_in === "number" ? body.expires_in : 3600;
      token = { value: body.access_token, until: Date.now() + (lasts - 120) * 1000 };
    }
    return { authorization: `Bearer ${token.value}` };
  }

  /** One request. The answer is good, or what is wrong is thrown. */
  async function once(
    address: string,
    ids: readonly string[],
    headers: Record<string, string>,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    const known = ids.flatMap((id) => (keys.has(id) ? [`${id}/${keys.get(id)}`] : []));
    const access = await pass(signal);
    let response: Response;
    try {
      response = await send(`${base}/${address}`, {
        headers: {
          ...access,
          ...headers,
          ...(known.length > 0 ? { "x-goog-drive-resource-keys": known.join(",") } : {}),
        },
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      throw unreachable(error);
    }
    if (response.ok) return response;
    const { status } = response;
    const { reason, message } = refusalOf(await response.text().catch(() => ""));
    const said = `${status}${reason === "" ? "" : ` ${reason}`}`;
    if (status === 401) {
      // A token may end before its time: the next try gets a new one.
      token = undefined;
      throw new DriveError("auth", `Google refused the credentials (${said})`);
    }
    if (status === 400 && /api key/i.test(message)) {
      throw new DriveError("auth", `Google refused the API key (${said})`);
    }
    if (status === 404) throw new DriveError("not_shared", "the file is not there, or is not shared");
    if (status === 429 || status >= 500 || /rateLimitExceeded|RateLimit/i.test(reason)) {
      throw new DriveError("unavailable", `Google Drive answered ${said}`);
    }
    if (/accessNotConfigured|SERVICE_DISABLED|API_KEY_SERVICE_BLOCKED/i.test(reason)) {
      throw new DriveError("setup", `the Drive API is not enabled for these credentials (${said})`);
    }
    throw new DriveError(status === 403 ? "locked" : "unavailable", `Google Drive answered ${said}`);
  }

  /** A request and the reading of its answer, made again when it failed for the moment. */
  async function asked<T>(
    address: string,
    ids: readonly string[],
    read: (response: Response) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      signal?.throwIfAborted();
      const time = AbortSignal.timeout(QUIET_MS);
      try {
        return await read(
          await once(address, ids, {}, signal === undefined ? time : AbortSignal.any([signal, time])),
        );
      } catch (error) {
        signal?.throwIfAborted();
        const failure = error instanceof DriveError ? error : unreachable(error);
        const passes = failure.code === "unavailable" || (failure.code === "auth" && attempt === 1);
        if (!passes || attempt >= TRIES) throw failure;
        await pause(500 * 2 ** (attempt - 1));
      }
    }
  }

  const facts = (id: string, signal?: AbortSignal): Promise<Facts> =>
    asked(
      `files/${encodeURIComponent(id)}?${new URLSearchParams({ fields: FACTS, supportsAllDrives: "true" })}`,
      [id],
      async (response) => (await response.json()) as Facts,
      signal,
    );

  async function inside(folder: string, signal?: AbortSignal): Promise<Facts[]> {
    const all: Facts[] = [];
    let page = "";
    do {
      const query = new URLSearchParams({
        q: `'${folder}' in parents and trashed = false`,
        fields: `nextPageToken,files(${FACTS})`,
        pageSize: "1000",
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
        ...(page === "" ? {} : { pageToken: page }),
      });
      const answer = await asked(
        `files?${query}`,
        [folder],
        async (response) => (await response.json()) as { files?: Facts[]; nextPageToken?: string },
        signal,
      );
      all.push(...(answer.files ?? []));
      page = answer.nextPageToken ?? "";
    } while (page !== "" && all.length < MOST_FILES * 2);
    return all.sort(inOrder);
  }

  const remember = (id: string, key: string | undefined): void => {
    if (key !== undefined) keys.set(id, key);
  };

  return {
    account: credentials.kind === "account" ? credentials.email : undefined,

    async list(link, signal) {
      remember(link.id, link.resourceKey);
      const seen = new Set<string>();
      const files: DriveFile[] = [];
      let others = 0;
      const take = async (entry: Facts, deep: number, led: boolean): Promise<void> => {
        if (seen.has(entry.id) || files.length >= MOST_FILES) return;
        seen.add(entry.id);
        remember(entry.id, entry.resourceKey);
        if (entry.mimeType === SHORTCUT) {
          const { targetId, targetResourceKey } = entry.shortcutDetails ?? {};
          // A shortcut to a shortcut leads nowhere, and one whose end is gone is as good as none.
          if (targetId === undefined || led || seen.has(targetId)) return;
          remember(targetId, targetResourceKey);
          const target = await facts(targetId, signal).catch((error: unknown) => {
            if (error instanceof DriveError && error.code === "not_shared") return undefined;
            throw error;
          });
          if (target === undefined) others += 1;
          else await take(target, deep, true);
          return;
        }
        if (entry.mimeType === FOLDER) {
          if (deep > DEEPEST) return;
          const entries = await inside(entry.id, signal);
          const here = new Set(entries.map((one) => one.id));
          for (const one of entries) {
            // What lies here itself has its own place among the names, and not its shortcut's.
            if (here.has(one.shortcutDetails?.targetId ?? "")) continue;
            await take(one, deep + 1, false);
          }
          return;
        }
        const kind = kindOf(entry);
        if (kind === undefined) {
          others += 1;
          return;
        }
        files.push({
          id: entry.id,
          name: entry.name,
          kind,
          mime: entry.mimeType,
          ...(keys.has(entry.id) ? { resourceKey: keys.get(entry.id) as string } : {}),
          ...(entry.size === undefined ? {} : { bytes: Number(entry.size) }),
          ...(entry.md5Checksum === undefined ? {} : { md5: entry.md5Checksum }),
        });
      };
      const root = await facts(link.id, signal);
      await take(root, 0, false);
      return { name: root.name, files, others };
    },

    async fetch(file, dest, { signal, onBytes } = {}) {
      remember(file.id, file.resourceKey);
      const temp = `${dest}.part`;
      const address = `files/${encodeURIComponent(file.id)}?${new URLSearchParams({ alt: "media", supportsAllDrives: "true" })}`;
      await mkdir(path.dirname(dest), { recursive: true });
      try {
        /** Tries one after another that brought nothing. */
        let idle = 0;
        for (;;) {
          signal?.throwIfAborted();
          const have = await stat(temp).then(
            (found) => found.size,
            () => 0,
          );
          if (have > 0 && have === file.bytes) break;
          let now = have;
          const quiet = new AbortController();
          let clock = setTimeout(() => quiet.abort(), QUIET_MS);
          const both = signal === undefined ? quiet.signal : AbortSignal.any([signal, quiet.signal]);
          try {
            const response = await once(
              address,
              [file.id],
              have > 0 ? { range: `bytes=${have}-` } : {},
              both,
            );
            // Without 206 it sends the file from its beginning, whatever was asked for.
            const goesOn = have > 0 && response.status === 206;
            if (!goesOn) now = 0;
            const out = await open(temp, goesOn ? "a" : "w");
            try {
              for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
                clearTimeout(clock);
                clock = setTimeout(() => quiet.abort(), QUIET_MS);
                await out.write(chunk);
                now += chunk.length;
                if (file.bytes !== undefined && now > file.bytes) {
                  throw new DriveError("unavailable", "the file is longer than Drive said");
                }
                onBytes?.(now);
              }
            } finally {
              await out.close();
            }
            if (file.bytes === undefined || now === file.bytes) break;
          } catch (error) {
            signal?.throwIfAborted();
            const failure = error instanceof DriveError ? error : unreachable(error);
            if (failure.code !== "unavailable" && !(failure.code === "auth" && idle === 0)) throw failure;
            idle = now - have > 64 * 1024 ? 0 : idle + 1;
            if (idle >= TRIES) throw failure;
            await pause(500 * 2 ** idle);
          } finally {
            clearTimeout(clock);
          }
        }
        if (file.md5 !== undefined) {
          const hash = createHash("md5");
          for await (const chunk of createReadStream(temp)) hash.update(chunk as Buffer);
          if (hash.digest("hex") !== file.md5) {
            throw new DriveError("unavailable", "the file that came is not the one on Drive");
          }
        }
        await rename(temp, dest);
      } finally {
        await rm(temp, { force: true });
      }
    },

    async text(file, signal) {
      if ((file.bytes ?? 0) > MOST_BYTES) return undefined;
      remember(file.id, file.resourceKey);
      const id = encodeURIComponent(file.id);
      const written = file.mime.startsWith(GOOGLE);
      const address = written
        ? `files/${id}/export?${new URLSearchParams({ mimeType: "text/plain" })}`
        : `files/${id}?${new URLSearchParams({ alt: "media", supportsAllDrives: "true" })}`;
      const bytes = await asked(address, [file.id], (response) => upTo(response, MOST_BYTES), signal);
      if (bytes === undefined) return undefined;
      return textOfDocument(bytes, written ? "export.txt" : file.name, written ? "" : file.mime);
    },

    async check() {
      const who =
        credentials.kind === "account" ? credentials.email : "an API key, for folders open to anyone";
      try {
        // No file has this name: what is asked is whether the question is let in.
        await once("files/relspot-asks-whether-it-may-ask", [], {}, AbortSignal.timeout(15_000));
      } catch (error) {
        if (!(error instanceof DriveError)) throw error;
        if (error.code !== "not_shared") return { ok: false, detail: error.message };
      }
      return { ok: true, detail: who };
    },
  };
}
