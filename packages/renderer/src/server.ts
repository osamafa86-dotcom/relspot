import { realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { MediaItem } from "@relspot/core";
import { QUALITIES, type Quality } from "./job-runner.ts";
import type { KitFile } from "./kit.ts";
import type { RendererService } from "./port.ts";
import type { SheetCell } from "./scout/sheets.ts";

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
 * A render and a scouting answer with one JSON object per line: their progress, an empty
 * object every `keepAliveMs` while they work, and last their result or their failure. A
 * client that closes the connection calls the work off.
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

  /** Refuses a file that is not inside the job folder, wherever a link would lead. */
  async function insideJob(jobDir: string, file: unknown): Promise<void> {
    const real =
      typeof file === "string"
        ? await realpath(path.resolve(jobDir, file)).catch(() => undefined)
        : undefined;
    if (real === undefined || !real.startsWith(jobDir + path.sep)) {
      throw new BadRequest(`"${String(file)}" is not a file of the job`);
    }
  }

  /**
   * Answers with one JSON object per line: what `work` says on its way, an empty object every
   * `keepAliveMs`, and last its result or its failure. A client that closes the connection
   * aborts the signal `work` was given.
   */
  async function lines(
    res: ServerResponse,
    work: (signal: AbortSignal, line: (value: unknown) => void) => Promise<unknown>,
  ): Promise<void> {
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
      line({ result: await work(abort.signal, line) });
    } catch (error) {
      // Called off by the client: nobody is left to tell.
      if (!abort.signal.aborted) line({ error: describe(error) });
    } finally {
      clearInterval(alive);
      res.end();
    }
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

    await lines(res, (signal, line) =>
      service.render(jobDir, quality as Quality, {
        signal,
        onProgress: (progress) => line({ progress }),
        ...(maxFileBytes === undefined ? {} : { maxFileBytes: maxFileBytes as number }),
      }),
    );
  }

  async function scout(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    const jobDir = await jobFolder(body.jobDir);
    if (!Array.isArray(body.media)) throw new BadRequest("media must be a list");
    const media = body.media as MediaItem[];
    const { maxSec, soundOnly } = body;
    if (maxSec !== undefined && !(typeof maxSec === "number" && maxSec > 0)) {
      throw new BadRequest("maxSec must be a number of seconds");
    }
    await lines(res, (signal, line) =>
      service.scout(jobDir, media, {
        signal,
        onProgress: (progress) => line({ progress }),
        ...(maxSec === undefined ? {} : { maxSec }),
        ...(soundOnly === true ? { soundOnly } : {}),
      }),
    );
  }

  async function sheets(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    const jobDir = await jobFolder(body.jobDir);
    if (!Array.isArray(body.cells)) throw new BadRequest("cells must be a list");
    const { name } = body;
    if (typeof name !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(name)) {
      throw new BadRequest("name must be a short lowercase name");
    }
    const cells = body.cells as SheetCell[];
    for (const cell of cells) await insideJob(jobDir, cell.file);
    json(res, 200, { sheets: await service.sheets(jobDir, cells, name) });
  }

  async function kit(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    const jobDir = await jobFolder(body.jobDir);
    if (!Array.isArray(body.files)) throw new BadRequest("files must be a list");
    for (const file of body.files as Partial<KitFile>[]) {
      if (typeof file?.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(file.id)) {
        throw new BadRequest("each file must have a short lowercase id");
      }
      if (file.kind !== "picture" && file.kind !== "font") {
        throw new BadRequest("a file's kind must be picture or font");
      }
      if (typeof file.file !== "string") throw new BadRequest("each file must be named");
      await insideJob(jobDir, path.join("input", file.file));
    }
    json(res, 200, { readings: await service.kit(jobDir, body.files as KitFile[]) });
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
    if (route === "POST /v1/scout") return scout(req, res);
    if (route === "POST /v1/sheets") return sheets(req, res);
    if (route === "POST /v1/kit") return kit(req, res);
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
