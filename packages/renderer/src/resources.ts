import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { BrowserContext, Route } from "playwright";

/** The only origin a template page may load from. It exists inside the router alone. */
export const ORIGIN = "https://relspot.local";

export type Served = { file: string } | { body: string | Buffer; contentType: string };

export interface Mount {
  /** URL path prefix ending in a slash, for example "/template/". */
  prefix: string;
  /** Serve the files under this folder. */
  dir?: string;
  /** Entries that are not files in `dir`. Consulted first. */
  resolve?: (relPath: string) => Served | undefined;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

/**
 * Finds what a URL path refers to, or nothing. A path can never name a file
 * outside its mount: dot segments are refused and the real location is checked.
 */
export async function resolveMounted(mounts: Mount[], urlPath: string): Promise<Served | undefined> {
  const mount = mounts.find((m) => urlPath.startsWith(m.prefix));
  if (!mount) return undefined;

  let relPath: string;
  try {
    relPath = decodeURIComponent(urlPath.slice(mount.prefix.length));
  } catch {
    return undefined;
  }
  if (relPath.includes("\0") || relPath.includes("\\")) return undefined;
  const segments = relPath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return undefined;

  const virtual = mount.resolve?.(relPath);
  if (virtual) return virtual;
  if (!mount.dir) return undefined;

  try {
    const root = await realpath(mount.dir);
    const file = await realpath(path.join(root, ...segments));
    if (!file.startsWith(root + path.sep)) return undefined;
    if (!(await stat(file)).isFile()) return undefined;
    return { file };
  } catch {
    return undefined;
  }
}

export interface RouterReport {
  /** Requests that were refused: other origins, sockets, and anything that is not a GET. */
  blocked: string[];
  /** Paths on the page's own origin that no mount could serve. */
  missing: string[];
}

/**
 * Makes the context load from the mounts and from nowhere else. The returned
 * lists fill in as the page makes requests.
 */
export async function attachRouter(context: BrowserContext, mounts: Mount[]): Promise<RouterReport> {
  const report: RouterReport = { blocked: [], missing: [] };

  const handle = async (route: Route): Promise<void> => {
    const request = route.request();
    let url: URL | undefined;
    try {
      url = new URL(request.url());
    } catch {
      url = undefined;
    }
    if (!url || url.origin !== ORIGIN) {
      report.blocked.push(request.url());
      return route.abort("blockedbyclient");
    }
    if (request.method() !== "GET") {
      report.blocked.push(`${request.method()} ${request.url()}`);
      return route.abort("blockedbyclient");
    }
    const served = await resolveMounted(mounts, url.pathname);
    if (!served) {
      report.missing.push(url.pathname);
      return route.fulfill({ status: 404, contentType: "text/plain; charset=utf-8", body: "not found" });
    }
    if ("file" in served) {
      const contentType =
        CONTENT_TYPES[path.extname(served.file).toLowerCase()] ?? "application/octet-stream";
      return route.fulfill({ status: 200, path: served.file, contentType });
    }
    return route.fulfill({ status: 200, body: served.body, contentType: served.contentType });
  };

  await context.route("**/*", (route) =>
    // A page that closes mid-request makes the answer fail; there is nobody left to tell.
    handle(route).catch(() => {}),
  );
  await context.routeWebSocket(/.*/, (socket) => {
    report.blocked.push(socket.url());
    void socket.close({ code: 1008, reason: "blocked" });
  });
  return report;
}
