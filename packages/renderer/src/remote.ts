import { JobCancelledError, JobError, type JobResult, type RenderProgress } from "./job-runner.ts";
import type { KitReading } from "./kit.ts";
import type { Inspection, RendererService, ScoutProgress, TemplateInfo } from "./port.ts";
import type { Scouting } from "./scout/scout.ts";
import type { Sheet } from "./scout/sheets.ts";
import type { TemplateProblem } from "./templates.ts";

/** The renderer service did not answer, or stopped answering in the middle of something. */
export class RendererUnreachableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RendererUnreachableError";
  }
}

/** The renderer service runs another version than the one that asks: a stack updated in part. */
export class RendererVersionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RendererVersionError";
  }
}

interface Info {
  version: string;
  concurrency: number;
  imageScale: number;
  brandDir: string;
  templates: TemplateInfo[];
  problems: TemplateProblem[];
}

type Line =
  | { progress: unknown }
  | { result: unknown }
  | { error: { name: string; message: string } }
  | Record<string, never>;

const reason = (error: unknown): string => {
  const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
  return `${error instanceof Error ? error.message : String(error)}${cause}`;
};

/**
 * The renderer as a service at `url` (see startRendererServer). The service must run the
 * version given here: paths pass between the two, and both must mean the same files.
 * Its templates are read now, and again at each reload. `snapshotEdge` goes with every inspection.
 */
export async function connectRenderer(opts: {
  url: string;
  version: string;
  snapshotEdge?: number;
  fetch?: typeof fetch;
}): Promise<RendererService> {
  const send = opts.fetch ?? fetch;
  const base = opts.url.replace(/\/+$/, "");
  const unreachable = (error: unknown): RendererUnreachableError =>
    new RendererUnreachableError(`the renderer at ${base} could not be reached (${reason(error)})`);

  /** A call whose whole answer is one JSON object. */
  async function call<T>(route: string, body?: unknown): Promise<T> {
    let response: Response;
    let answer: unknown;
    try {
      response = await send(
        `${base}${route}`,
        body === undefined
          ? undefined
          : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      );
      answer = await response.json();
    } catch (error) {
      throw unreachable(error);
    }
    if (!response.ok) throw refusal(response.status, answer);
    return answer as T;
  }

  const refusal = (status: number, answer: unknown): Error => {
    const message = (answer as { error?: { message?: unknown } } | null)?.error?.message;
    return new Error(typeof message === "string" ? message : `the renderer answered ${status}`);
  };

  /** A call that answers line by line: progress, keep-alives, and last the result or the failure. */
  async function stream<T, P>(
    route: string,
    body: unknown,
    { signal, onProgress }: { signal?: AbortSignal; onProgress?: (progress: P) => void },
  ): Promise<T> {
    if (signal?.aborted) throw new JobCancelledError();
    let response: Response;
    try {
      response = await send(`${base}${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      if (signal?.aborted) throw new JobCancelledError();
      throw unreachable(error);
    }
    if (!response.ok) {
      throw refusal(response.status, await response.json().catch(() => null));
    }
    if (response.body === null) throw new RendererUnreachableError(`the renderer at ${base} sent no answer`);

    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = "";
    let last: Line | undefined;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        pending += value;
        let end = pending.indexOf("\n");
        while (end >= 0) {
          const text = pending.slice(0, end).trim();
          pending = pending.slice(end + 1);
          end = pending.indexOf("\n");
          if (text === "") continue;
          const line = JSON.parse(text) as Line;
          if ("progress" in line) onProgress?.(line.progress as P);
          else if ("result" in line || "error" in line) last = line;
        }
      }
    } catch (error) {
      if (signal?.aborted) throw new JobCancelledError();
      throw new RendererUnreachableError(
        `the renderer at ${base} went away during its work (${reason(error)})`,
      );
    }
    if (signal?.aborted) throw new JobCancelledError();
    if (last !== undefined && "result" in last) return last.result as T;
    if (last !== undefined && "error" in last) {
      const { name, message } = last.error as { name: string; message: string };
      if (name === "JobError") throw new JobError(message);
      if (name === "JobCancelledError") throw new JobCancelledError();
      throw new Error(message);
    }
    throw new RendererUnreachableError(`the renderer at ${base} ended its work without a result`);
  }

  const info = await call<Info>("/v1/info");
  if (info.version !== opts.version) {
    throw new RendererVersionError(
      `the renderer at ${base} runs version ${info.version}; this is version ${opts.version}`,
    );
  }

  const service: RendererService = {
    problems: info.problems,
    concurrency: info.concurrency,
    imageScale: info.imageScale,
    brandDir: info.brandDir,
    templates: () => info.templates,
    reload: async () => {
      const fresh = await call<Pick<Info, "templates" | "problems">>("/v1/reload", {});
      info.templates = fresh.templates;
      service.problems = fresh.problems;
      return fresh.problems;
    },
    inspect: async (jobDir, media, options = {}) => {
      const snapshotEdge = options.snapshotEdge ?? opts.snapshotEdge;
      const { inspections } = await call<{ inspections: Inspection[] }>("/v1/inspect", {
        jobDir,
        media,
        ...(snapshotEdge === undefined ? {} : { snapshotEdge }),
      });
      return inspections;
    },
    scout: (jobDir, media, { maxSec, soundOnly, ...options } = {}) =>
      stream<Scouting[], ScoutProgress>(
        "/v1/scout",
        {
          ...{ jobDir, media },
          ...(maxSec === undefined ? {} : { maxSec }),
          ...(soundOnly ? { soundOnly } : {}),
        },
        options,
      ),
    sheets: async (jobDir, cells, name) =>
      (await call<{ sheets: Sheet[] }>("/v1/sheets", { jobDir, cells, name })).sheets,
    kit: async (jobDir, files) =>
      (await call<{ readings: KitReading[] }>("/v1/kit", { jobDir, files })).readings,
    render: (jobDir, quality, { maxFileBytes, ...options } = {}) =>
      stream<JobResult, RenderProgress>(
        "/v1/render",
        { jobDir, quality, ...(maxFileBytes === undefined ? {} : { maxFileBytes }) },
        options,
      ),
    // The service is not this process's to close.
    close: async () => {},
  };
  return service;
}
