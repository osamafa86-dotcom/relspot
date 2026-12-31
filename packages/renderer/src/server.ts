import { realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { MediaItem } from "@relspot/core";
import { QUALITIES, type Quality } from "./job-runner.ts";
import type { RendererService } from "./port.ts";

export interface RendererServer {
  /** Where the service answers, as a client is given it. */
  url: string;
  /** Resolves once no render is in hand. */
  idle(): Promise<void>;
  /** Stops listening and cuts every connection, a render's included. */
  close(): Promise<void>;
}

/** What a client did wrong: answered with 400 before anything is read or drawn. */
class BadRequest extends Error {}

const MAX_BODY_BYTES = 1024 * 1024;

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) throw new BadRequest("the request is too large");
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BadRequest("the request is not JSON");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new BadRequest("the request is not a JSON object");
  }
  return body as Record<string, unknown>;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

const describe = (error: unknown): { name: string; message: string } =>
  error instanceof Error
    ? { name: error.name, message: error.message }
    : { name: "Error", message: String(error) };

/**
 * Puts a renderer behind HTTP, for a bot in another container. There is no authentication:
 * the service belongs on a network that only the bot shares. It reads and writes job
 * folders of `dataDir` and nothing else, whatever path a request names.
 *
 * A render answers with one JSON object per line: its progress, an empty object every
 * `keepAliveMs` while it works, and last its result or its failure. A client that closes
 * the connection calls the render off.
 */
export async function startRendererServer(opts: {
  service: RendererService;
  dataDir: string;
  version: string;
  host?: string;
  port?: number;
  keepAliveMs?: number;
}): Promise<RendererServer> {
  const { service, version } = opts;
  const keepAliveMs = opts.keepAliveMs ?? 15_000;
  const inHand = new Set<Promise<void>>();

  /** The folder a request named, when it is a job folder of the data folder: `<dataDir>/jobs/<name>`. */
  async function jobFolder(named: unknown): Promise<string> {
    if (typeof named !== "string" || !path.isAbsolute(named)) {
      throw new BadRequest("jobDir must be an absolute path");
    }
    let jobs: string;
    let real: string;
    try {
      jobs = path.join(await realpath(opts.dataDir), "jobs");
      real = await realpath(named);
    } catch {
      throw new BadRequest(`"${named}" is outside the data folder, or is not there`);
    }
    if (path.dirname(real) !== jobs) throw new BadRequest(`"${named}" is outside the data folder`);
    return real;
  }

  async function render(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    const jobDir = await jobFolder(body.jobDir);
    const quality = body.quality;
    if (!QUALITIES.includes(quality as Quality))
      throw new BadRequest(`quality must be one of ${QUALITIES.join(", ")}`);
    const maxFileBytes = body.maxFileBytes;
    if (maxFileBytes !== undefined && !(Number.isSafeInteger(maxFileBytes) && (maxFileBytes as number) > 0)) {
      throw new BadRequest("maxFileBytes must be a whole number of bytes");
    }

    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) abort.abort();
    });
    res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
    res.flushHeaders();
    const line = (value: unknown): void => {
      if (!res.destroyed) res.write(`${JSON.stringify(value)}\n`);
    };
    const alive = setInterval(() => line({}), keepAliveMs);
    try {
      const result = await service.render(jobDir, quality as Quality, {
        signal: abort.signal,
        onProgress: (progress) => line({ progress }),
        ...(maxFileBytes === undefined ? {} : { maxFileBytes: maxFileBytes as number }),
      });
      line({ result });
    } catch (error) {
      // Called off by the client: nobody is left to tell.
      if (!abort.signal.aborted) line({ error: describe(error) });
    } finally {
      clearInterval(alive);
      res.end();
    }
  }

  async function inspect(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    const jobDir = await jobFolder(body.jobDir);
    if (!Array.isArray(body.media)) throw new BadRequest("media must be a list");
    const edge = body.snapshotEdge;
    if (edge !== undefined && (typeof edge !== "number" || !Number.isInteger(edge) || edge < 1)) {
      throw new BadRequest("snapshotEdge must be a whole number of pixels");
    }
    const inspections = await service.inspect(
      jobDir,
      body.media as MediaItem[],
      edge === undefined ? undefined : { snapshotEdge: edge },
    );
    json(res, 200, { inspections });
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const route = `${req.method} ${req.url?.split("?")[0]}`;
    if (route === "GET /healthz") return json(res, 200, { ok: true });
    if (route === "GET /v1/info") {
      return json(res, 200, {
        version,
        concurrency: service.concurrency,
        imageScale: service.imageScale,
        brandDir: service.brandDir,
        templates: service.templates(),
        problems: service.problems,
      });
    }
    if (route === "POST /v1/reload") {
      await readBody(req);
      const problems = await service.reload();
      return json(res, 200, { templates: service.templates(), problems });
    }
    if (route === "POST /v1/inspect") return inspect(req, res);
    if (route === "POST /v1/render") return render(req, res);
    json(res, 404, { error: { name: "NotFound", message: `the renderer has no ${route}` } });
  }

  const server = createServer((req, res) => {
    const work = handle(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      json(res, error instanceof BadRequest ? 400 : 500, { error: describe(error) });
    });
    inHand.add(work);
    void work.finally(() => inHand.delete(work));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 8080, opts.host ?? "0.0.0.0", () => resolve());
  });
  const { address, port } = server.address() as AddressInfo;

  let closed: Promise<void> | undefined;
  return {
    url: `http://${address.includes(":") ? `[${address}]` : address}:${port}`,
    async idle() {
      while (inHand.size > 0) await Promise.allSettled([...inHand]);
    },
    close() {
      closed ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      return closed;
    },
  };
}
