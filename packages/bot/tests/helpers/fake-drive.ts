import { createHash, createVerify, generateKeyPairSync } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { onTestFinished } from "vitest";

const FOLDER = "application/vnd.google-apps.folder";
const SHORTCUT = "application/vnd.google-apps.shortcut";

export interface FakeEntry {
  id: string;
  name: string;
  mimeType: string;
  parent?: string;
  content?: Buffer;
  /** What a document of Google's own is exported as. */
  text?: string;
  /** A shortcut leads here. */
  target?: string;
  /** Needed in the request before the file is there for it. */
  resourceKey?: string;
  /** Not shared with whoever asks. */
  hidden?: boolean;
  /** Seen, and not to be downloaded. */
  locked?: boolean;
}

const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
export const ACCOUNT = "relspot@stand-in.iam.gserviceaccount.com";
export const API_KEY = "AIzaTEST-key-of-the-stand-in-drive-000";

/**
 * Google Drive on this machine, as far as the bot uses it: a token for a signed statement,
 * what a file is, what is in a folder, a file's bytes from any place on, a document as text.
 */
export async function fakeDrive(entries: FakeEntry[]) {
  const files = new Map(entries.map((entry) => [entry.id, entry]));
  const calls: { path: string; query: Record<string, string>; range?: string; auth: string }[] = [];
  let failures: { status: number; reason: string }[] = [];
  /** Downloads that break off after so many bytes, one after another. */
  let breaks: number[] = [];
  const tokens = new Set<string>();
  let keyWorks = true;

  const json = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const refuse = (res: ServerResponse, status: number, reason: string, message = reason): void =>
    json(res, status, { error: { code: status, message, errors: [{ reason, message }] } });
  const facts = (entry: FakeEntry) => ({
    id: entry.id,
    name: entry.name,
    mimeType: entry.mimeType,
    ...(entry.content === undefined
      ? {}
      : {
          size: String(entry.content.length),
          md5Checksum: createHash("md5").update(entry.content).digest("hex"),
        }),
    ...(entry.resourceKey === undefined ? {} : { resourceKey: entry.resourceKey }),
    ...(entry.target === undefined
      ? {}
      : { shortcutDetails: { targetId: entry.target, targetMimeType: files.get(entry.target)?.mimeType } }),
    capabilities: { canDownload: entry.locked !== true },
  });

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://stand-in");
      const query = Object.fromEntries(url.searchParams);
      const key = req.headers["x-goog-api-key"];
      const auth = String(req.headers.authorization ?? key ?? "");
      calls.push({
        path: url.pathname,
        query,
        auth,
        ...(req.headers.range ? { range: req.headers.range } : {}),
      });

      if (url.pathname === "/token") {
        const form = new URLSearchParams(Buffer.concat(chunks).toString());
        const [head, body, signature] = (form.get("assertion") ?? "").split(".") as [string, string, string];
        const good = createVerify("RSA-SHA256")
          .update(`${head}.${body}`)
          .verify(publicKey, signature, "base64url");
        const claims = JSON.parse(Buffer.from(body, "base64url").toString()) as Record<string, unknown>;
        if (
          !good ||
          !keyWorks ||
          claims.iss !== ACCOUNT ||
          claims.scope !== "https://www.googleapis.com/auth/drive.readonly"
        ) {
          json(res, 400, { error: "invalid_grant", error_description: "Invalid JWT Signature." });
          return;
        }
        const token = `token-${tokens.size + 1}`;
        tokens.add(token);
        json(res, 200, { access_token: token, expires_in: 3600, token_type: "Bearer" });
        return;
      }
      if (key !== undefined ? key !== API_KEY || !keyWorks : !tokens.has(auth.replace("Bearer ", ""))) {
        if (key === undefined) refuse(res, 401, "authError", "Invalid Credentials");
        else refuse(res, 400, "badRequest", "API key not valid. Please pass a valid API key.");
        return;
      }
      const failure = failures.shift();
      if (failure !== undefined) {
        refuse(res, failure.status, failure.reason);
        return;
      }

      if (url.pathname === "/drive/v3/files") {
        const parent = /^'([^']+)' in parents and trashed = false$/.exec(query.q ?? "")?.[1];
        const inside = entries.filter((entry) => entry.parent === parent && entry.hidden !== true);
        const from = Number(query.pageToken ?? 0);
        // Small pages, so that going on to the next one is part of every test.
        const page = inside.slice(from, from + 2);
        json(res, 200, {
          files: page.map(facts),
          ...(from + 2 < inside.length ? { nextPageToken: String(from + 2) } : {}),
        });
        return;
      }
      const [, id, what] = /^\/drive\/v3\/files\/([^/]+)(\/export)?$/.exec(url.pathname) ?? [];
      const entry = files.get(id ?? "");
      const given = String(req.headers["x-goog-drive-resource-keys"] ?? "").split(",");
      if (
        entry === undefined ||
        entry.hidden ||
        (entry.resourceKey !== undefined && !given.includes(`${entry.id}/${entry.resourceKey}`))
      ) {
        refuse(res, 404, "notFound", `File not found: ${id}.`);
        return;
      }
      if (what !== undefined) {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(entry.text ?? "");
        return;
      }
      if (query.alt !== "media") {
        json(res, 200, facts(entry));
        return;
      }
      if (entry.locked) {
        refuse(res, 403, "cannotDownloadFile", "This file cannot be downloaded by the user.");
        return;
      }
      const all = entry.content ?? Buffer.alloc(0);
      const from = Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? "")?.[1] ?? 0);
      const rest = all.subarray(from);
      res.writeHead(from > 0 ? 206 : 200, {
        "content-length": rest.length,
        ...(from > 0 ? { "content-range": `bytes ${from}-${all.length - 1}/${all.length}` } : {}),
      });
      const upTo = breaks.shift();
      if (upTo === undefined) res.end(rest);
      else res.write(rest.subarray(0, upTo), () => setTimeout(() => res.destroy(), 20));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return {
    url,
    calls,
    /** The settings that reach it: a service account's file in base64, as the owner would save it. */
    account: Buffer.from(
      JSON.stringify({
        type: "service_account",
        client_email: ACCOUNT,
        private_key: privateKey,
        token_uri: `${url}/token`,
      }),
    ).toString("base64"),
    fail(...next: { status: number; reason: string }[]): void {
      failures = next;
    },
    breakAfter(...bytes: number[]): void {
      breaks = bytes;
    },
    /** From now on neither the key nor the account is taken. */
    revoke(): void {
      keyWorks = false;
      tokens.clear();
    },
  };
}

export const folder = (
  id: string,
  name: string,
  parent?: string,
  over: Partial<FakeEntry> = {},
): FakeEntry => ({
  id,
  name,
  mimeType: FOLDER,
  ...(parent === undefined ? {} : { parent }),
  ...over,
});
export const driveFile = (
  id: string,
  name: string,
  mimeType: string,
  parent?: string,
  over: Partial<FakeEntry> = {},
): FakeEntry => ({
  id,
  name,
  mimeType,
  content: Buffer.from(`the bytes of ${name}`),
  ...(parent === undefined ? {} : { parent }),
  ...over,
});
export const shortcut = (id: string, name: string, target: string, parent: string): FakeEntry => ({
  id,
  name,
  mimeType: SHORTCUT,
  target,
  parent,
});
