import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import type { JobSpec, MediaItem, TemplateManifest } from "@relspot/core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  connectRenderer,
  createLocalRenderer,
  type Inspection,
  JobCancelledError,
  JobError,
  type JobResult,
  loadRendererConfig,
  type Quality,
  type RendererService,
  RendererUnreachableError,
  RendererVersionError,
  type RenderProgress,
  type Scouting,
  startRendererServer,
} from "../src/index.ts";
import { makeImage } from "./helpers/images.ts";
import { repoRoot } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

const RESULT: JobResult = {
  ok: true,
  quality: "preview",
  outputs: [
    {
      pieceId: "p1",
      size: "1:1",
      file: "output/preview/p1-1x1.jpg",
      width: 1080,
      height: 1080,
      lowResolution: false,
      kind: "image",
    },
  ],
  failures: [],
};
const media: MediaItem[] = [
  { id: "m1", kind: "image", file: "m1.jpg" },
  { id: "m2", kind: "image", file: "m2.jpg" },
];

/** A service that draws nothing: it records what it was asked and answers as the test says. */
function fakeService(over: Partial<RendererService> = {}) {
  const renders: { jobDir: string; quality: Quality }[] = [];
  const service: RendererService = {
    problems: [{ dir: "/templates/broken", code: "manifest_invalid", message: "no name" }],
    concurrency: 3,
    imageScale: 2,
    brandDir: "/app/brand",
    templates: () => [
      {
        manifest: { id: "news", name: "خبر" } as unknown as TemplateManifest,
        builtin: true,
        dir: "/app/templates/news",
        previewFile: "/app/templates/news/preview.jpg",
      },
    ],
    reload: async () => [],
    inspect: async (_jobDir, items) =>
      items.map(
        (item, index): Inspection =>
          index === 0
            ? {
                id: item.id,
                ok: true,
                kind: "video",
                width: 10,
                height: 20,
                snapshot: `work/snap-${item.id}.jpg`,
                durationSec: 12.5,
                hasAudio: true,
              }
            : { id: item.id, ok: false, code: "corrupt", message: `"${item.file}" is damaged` },
      ),
    scout: async (_jobDir, items, opts) => {
      opts?.onProgress?.({ done: 0, total: 2, part: 0.4 });
      return items.map(
        (item): Scouting => ({
          id: item.id,
          ok: false,
          code: "corrupt",
          message: `"${item.file}" is damaged`,
        }),
      );
    },
    sheets: async (_jobDir, cells, name) => [
      { file: `work/scout/${name}-1.jpg`, labels: cells.map((cell) => cell.label) },
    ],
    kit: async (_jobDir, files) =>
      files.map((file) => ({ id: file.id, ok: false as const, message: `"${file.file}" is damaged` })),
    render: async (jobDir, quality, opts) => {
      renders.push({ jobDir, quality });
      opts?.onProgress?.({ done: 1, total: 2 });
      opts?.onProgress?.({ done: 2, total: 2 });
      return RESULT;
    },
    close: async () => {},
    ...over,
  };
  return { service, renders };
}

/** A data folder with one job folder in it, as the bot lays them out. */
async function dataFolder(): Promise<{ dataDir: string; jobDir: string }> {
  const dataDir = await tempDir("relspot-data-");
  const jobDir = path.join(dataDir, "jobs", "1");
  await mkdir(path.join(jobDir, "input"), { recursive: true });
  return { dataDir, jobDir };
}

async function serve(
  service: RendererService,
  dataDir: string,
  opts: { version?: string; keepAliveMs?: number } = {},
) {
  const server = await startRendererServer({
    service,
    dataDir,
    version: opts.version ?? "1.0.0",
    host: "127.0.0.1",
    port: 0,
    ...(opts.keepAliveMs === undefined ? {} : { keepAliveMs: opts.keepAliveMs }),
  });
  onTestFinished(() => server.close());
  return server;
}

/** A render that stays in hand until its signal is aborted. */
function heldRender() {
  let started: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => {
    started = resolve;
  });
  const state = { aborted: false };
  const render: RendererService["render"] = (_jobDir, _quality, opts) =>
    new Promise((_resolve, reject) => {
      started();
      opts?.signal?.addEventListener("abort", () => {
        state.aborted = true;
        reject(new JobCancelledError());
      });
    });
  return { render, reached, state };
}

describe("a renderer service", () => {
  it("lists the same templates as the service behind it, with its scale, its brand and its slots", async () => {
    const { dataDir } = await dataFolder();
    const { service } = fakeService();
    const server = await serve(service, dataDir);
    const remote = await connectRenderer({ url: server.url, version: "1.0.0" });
    expect(remote.templates()).toEqual(service.templates());
    expect(remote.imageScale).toBe(2);
    expect(remote.brandDir).toBe("/app/brand");
    expect(remote.concurrency).toBe(3);
    expect(remote.problems).toEqual(service.problems);
  });

  it("real: renders a job folder over HTTP with the outputs the local renderer gives, and reports progress", async () => {
    const { dataDir, jobDir } = await dataFolder();
    await makeImage(path.join(jobDir, "input", "m1.jpg"), 1600, 1600);
    const spec: JobSpec = {
      version: 1,
      media: [{ id: "m1", kind: "image", file: "m1.jpg" }],
      pieces: [
        {
          id: "p1",
          templateId: "news",
          fields: { headline: "Son dakika" },
          media: { main: [{ mediaId: "m1" }] },
          sizes: ["1:1", "4:5"],
        },
      ],
    };
    await writeFile(path.join(jobDir, "job.json"), JSON.stringify(spec));
    const local = await createLocalRenderer(loadRendererConfig({ RELSPOT_RENDER_CONCURRENCY: "2" }));
    onTestFinished(() => local.close());
    const server = await serve(local, dataDir);
    const remote = await connectRenderer({ url: server.url, version: "1.0.0" });

    const seen: RenderProgress[] = [];
    const overHttp = await remote.render(jobDir, "preview", { onProgress: (p) => seen.push({ ...p }) });
    expect(overHttp.ok).toBe(true);
    expect(overHttp.outputs.map((o) => o.size)).toEqual(["1:1", "4:5"]);
    expect(overHttp.outputs.every((o) => existsSync(path.join(jobDir, o.file)))).toBe(true);
    expect(seen.at(-1)).toEqual({ done: 2, total: 2 });
    expect(overHttp).toEqual(await local.render(jobDir, "preview"));

    const inspected = await remote.inspect(jobDir, spec.media);
    expect(inspected).toEqual([
      { id: "m1", ok: true, kind: "image", width: 1600, height: 1600, snapshot: "work/snap-m1.jpg" },
    ]);
    expect(existsSync(path.join(jobDir, "work/snap-m1.jpg"))).toBe(true);
  });

  it("stops the render on the server when the signal is aborted, and rejects with JobCancelledError", async () => {
    const { dataDir, jobDir } = await dataFolder();
    const held = heldRender();
    const server = await serve(fakeService({ render: held.render }).service, dataDir);
    const remote = await connectRenderer({ url: server.url, version: "1.0.0" });
    const abort = new AbortController();
    const rendering = remote.render(jobDir, "final", { signal: abort.signal });
    await held.reached;
    abort.abort();
    await expect(rendering).rejects.toBeInstanceOf(JobCancelledError);
    await vi.waitFor(() => expect(held.state.aborted).toBe(true));
  });

  it("does not start a render whose signal is already aborted", async () => {
    const { dataDir, jobDir } = await dataFolder();
    const { service, renders } = fakeService();
    const server = await serve(service, dataDir);
    const remote = await connectRenderer({ url: server.url, version: "1.0.0" });
    await expect(remote.render(jobDir, "final", { signal: AbortSignal.abort() })).rejects.toBeInstanceOf(
      JobCancelledError,
    );
    expect(renders).toEqual([]);
  });

  it("refuses a job folder outside the data folder", async () => {
    const { dataDir } = await dataFolder();
    const { service, renders } = fakeService();
    const server = await serve(service, dataDir);
    const remote = await connectRenderer({ url: server.url, version: "1.0.0" });
    const elsewhere = await tempDir();
    await expect(remote.render(elsewhere, "preview")).rejects.toThrow(/outside the data folder/);
    await expect(remote.inspect(elsewhere, media)).rejects.toThrow(/outside the data folder/);
    await expect(remote.render(path.join(dataDir, "jobs"), "preview")).rejects.toThrow(
      /outside the data folder/,
    );
    await expect(remote.render(path.join(dataDir, "jobs", "1", "input"), "preview")).rejects.toThrow(
      /outside the data folder/,
    );
    expect(renders).toEqual([]);
  });

  it("refuses a job folder that is a link out of the data folder", async () => {
    const { dataDir } = await dataFolder();
    const { service, renders } = fakeService();
    const server = await serve(service, dataDir);
    const remote = await connectRenderer({ url: server.url, version: "1.0.0" });
    await symlink(await tempDir(), path.join(dataDir, "jobs", "7"));
    await expect(remote.render(path.join(dataDir, "jobs", "7"), "preview")).rejects.toThrow(
      /outside the data folder/,
    );
    expect(renders).toEqual([]);
  });

  it("rejects with JobError when the folder holds no job", async () => {
    const { dataDir, jobDir } = await dataFolder();
    const server = await serve(
      fakeService({
        render: async () => {
          throw new JobError("job.json could not be read");
        },
      }).service,
      dataDir,
    );
    const remote = await connectRenderer({ url: server.url, version: "1.0.0" });
    const failure = await remote.render(jobDir, "preview").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(JobError);
    expect((failure as Error).message).toBe("job.json could not be read");
  });

  it("passes any other failure of a render on with its message", async () => {
    const { dataDir, jobDir } = await dataFolder();
    const server = await serve(
      fakeService({
        render: async () => {
          throw new Error("the browser could not be started");
        },
      }).service,
      dataDir,
    );
    const remote = await connectRenderer({ url: server.url, version: "1.0.0" });
    const failure = await remote.render(jobDir, "preview").catch((error: unknown) => error);
    expect(failure).not.toBeInstanceOf(RendererUnreachableError);
    expect((failure as Error).message).toBe("the browser could not be started");
  });

  it("returns facts and named failures from inspect, as the service behind it does", async () => {
    const { dataDir, jobDir } = await dataFolder();
    const seen: unknown[] = [];
    const { service } = fakeService();
    const inspect = service.inspect;
    service.inspect = (dir, items, opts) => {
      seen.push(opts);
      return inspect(dir, items, opts);
    };
    const server = await serve(service, dataDir);
    const remote = await connectRenderer({ url: server.url, version: "1.0.0", snapshotEdge: 800 });
    expect(await remote.inspect(jobDir, media)).toEqual([
      {
        id: "m1",
        ok: true,
        kind: "video",
        width: 10,
        height: 20,
        snapshot: "work/snap-m1.jpg",
        durationSec: 12.5,
        hasAudio: true,
      },
      { id: "m2", ok: false, code: "corrupt", message: '"m2.jpg" is damaged' },
    ]);
    expect(seen).toEqual([{ snapshotEdge: 800 }]);
  });

  it("passes a scouting's progress and its answers on, and stops it when the signal is aborted", async () => {
    const { dataDir, jobDir } = await dataFolder();
    const server = await serve(fakeService().service, dataDir);
    const remote = await connectRenderer({ url: server.url, version: "1.0.0" });
    const progress: unknown[] = [];
    const found = await remote.scout(jobDir, media, { onProgress: (said) => progress.push(said) });
    expect(progress).toEqual([{ done: 0, total: 2, part: 0.4 }]);
    expect(found.map((one) => [one.id, one.ok])).toEqual([
      ["m1", false],
      ["m2", false],
    ]);

    const limits: unknown[] = [];
    const limited = await serve(
      fakeService({
        scout: async (_jobDir, _media, opts) => {
          limits.push([opts?.maxSec, opts?.soundOnly]);
          return [];
        },
      }).service,
      dataDir,
    );
    const asked = await connectRenderer({ url: limited.url, version: "1.0.0" });
    await asked.scout(jobDir, media, { maxSec: 90 });
    await asked.scout(jobDir, media, { soundOnly: true });
    expect(limits).toEqual([
      [90, undefined],
      [undefined, true],
    ]);

    let reached: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let stopped = false;
    const scout: RendererService["scout"] = (_jobDir, _media, opts) =>
      new Promise((_resolve, reject) => {
        reached();
        opts?.signal?.addEventListener("abort", () => {
          stopped = true;
          reject(new JobCancelledError());
        });
      });
    const other = await serve(fakeService({ scout }).service, dataDir);
    const abort = new AbortController();
    const scouting = (await connectRenderer({ url: other.url, version: "1.0.0" })).scout(jobDir, media, {
      signal: abort.signal,
    });
    await held;
    abort.abort();
    await expect(scouting).rejects.toBeInstanceOf(JobCancelledError);
    await vi.waitFor(() => expect(stopped).toBe(true));
  });

  it("lays out sheets of the job's own pictures, and of no others", async () => {
    const { dataDir, jobDir } = await dataFolder();
    await writeFile(path.join(jobDir, "input", "a.jpg"), "picture");
    await writeFile(path.join(dataDir, "other.jpg"), "picture");
    const server = await serve(fakeService().service, dataDir);
    const remote = await connectRenderer({ url: server.url, version: "1.0.0" });
    const cell = { label: "1", file: "input/a.jpg", width: 640, height: 360 };
    expect(await remote.sheets(jobDir, [cell], "shots")).toEqual([
      { file: "work/scout/shots-1.jpg", labels: ["1"] },
    ]);
    for (const file of ["../../other.jpg", path.join(dataDir, "other.jpg"), "input/none.jpg"]) {
      await expect(remote.sheets(jobDir, [{ ...cell, file }], "shots")).rejects.toThrow(
        /not a file of the job/,
      );
    }
    await expect(remote.sheets(jobDir, [cell], "../x")).rejects.toThrow(/name must be/);
  });

  it("reads the files of an identity from the folder's input, and no others", async () => {
    const { dataDir, jobDir } = await dataFolder();
    await writeFile(path.join(jobDir, "input", "logo.png"), "picture");
    await writeFile(path.join(jobDir, "job.json"), "{}");
    const server = await serve(fakeService().service, dataDir);
    const remote = await connectRenderer({ url: server.url, version: "1.0.0" });
    const logo = { id: "logo", kind: "picture", file: "logo.png" } as const;
    expect(await remote.kit(jobDir, [logo])).toEqual([
      { id: "logo", ok: false, message: '"logo.png" is damaged' },
    ]);
    for (const file of ["../../../other.png", "none.png"]) {
      await expect(remote.kit(jobDir, [{ ...logo, file }])).rejects.toThrow(/not a file of the job/);
    }
    await expect(remote.kit(jobDir, [{ ...logo, id: "../x" }])).rejects.toThrow(/short lowercase id/);
  });

  it("rejects with RendererUnreachableError when nothing listens", async () => {
    const failure = await connectRenderer({ url: "http://127.0.0.1:1", version: "1.0.0" }).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(RendererUnreachableError);
    expect((failure as Error).message).toContain("http://127.0.0.1:1");
  });

  it("rejects with RendererVersionError when the service runs another version", async () => {
    const { dataDir } = await dataFolder();
    const server = await serve(fakeService().service, dataDir, { version: "1.0.0+aaa" });
    const failure = await connectRenderer({ url: server.url, version: "1.0.0+bbb" }).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(RendererVersionError);
    expect((failure as Error).message).toContain("1.0.0+aaa");
    expect((failure as Error).message).toContain("1.0.0+bbb");
  });

  it("rejects with RendererUnreachableError when the service goes away during a render", async () => {
    const { dataDir, jobDir } = await dataFolder();
    const held = heldRender();
    const server = await serve(fakeService({ render: held.render }).service, dataDir);
    const remote = await connectRenderer({ url: server.url, version: "1.0.0" });
    const rendering = remote.render(jobDir, "final");
    await held.reached;
    await server.close();
    await expect(rendering).rejects.toBeInstanceOf(RendererUnreachableError);
  });

  it("ignores the keep-alive lines of a long render", async () => {
    const { dataDir, jobDir } = await dataFolder();
    const server = await serve(
      fakeService({
        render: async () => {
          await new Promise((resolve) => setTimeout(resolve, 150));
          return RESULT;
        },
      }).service,
      dataDir,
      { keepAliveMs: 20 },
    );
    const remote = await connectRenderer({ url: server.url, version: "1.0.0" });
    expect(await remote.render(jobDir, "preview")).toEqual(RESULT);
  });

  it("idle() waits for the renders in hand", async () => {
    const { dataDir, jobDir } = await dataFolder();
    let finish: (() => void) | undefined;
    const server = await serve(
      fakeService({
        render: () =>
          new Promise((resolve) => {
            finish = () => resolve(RESULT);
          }),
      }).service,
      dataDir,
    );
    const remote = await connectRenderer({ url: server.url, version: "1.0.0" });
    const rendering = remote.render(jobDir, "preview");
    await vi.waitFor(() => expect(finish).toBeDefined());
    let idle = false;
    void server.idle().then(() => {
      idle = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(idle).toBe(false);
    finish?.();
    await rendering;
    await vi.waitFor(() => expect(idle).toBe(true));
  });
});

/** A port nothing listens on right now. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

const SERVE = path.join(repoRoot, "packages/renderer/src/serve.ts");

function runServe(args: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, ["--import", "tsx", SERVE, ...args], {
    cwd: repoRoot,
    env: { ...process.env, ...env },
  });
  const out = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk: Buffer) => {
    out.stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    out.stderr += chunk.toString("utf8");
  });
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  onTestFinished(() => void child.kill("SIGKILL"));
  return { child, out, exited };
}

describe("serve.ts", () => {
  it("listens, answers its own health check, and ends cleanly at a stop signal", async () => {
    const dataDir = await tempDir("relspot-data-");
    const env = {
      RELSPOT_DATA_DIR: dataDir,
      RELSPOT_RENDERER_HOST: "127.0.0.1",
      RELSPOT_RENDERER_PORT: String(await freePort()),
      RELSPOT_BUILD: "abc1234",
    };
    const service = runServe([], env);
    await vi.waitFor(() => expect(service.out.stdout).toContain("the renderer is listening"), {
      timeout: 20_000,
      interval: 50,
    });
    expect(service.out.stdout).toContain("+abc1234");
    expect(await runServe(["--check"], env).exited).toBe(0);
    service.child.kill("SIGTERM");
    expect(await service.exited).toBe(0);
    expect(await runServe(["--check"], env).exited).toBe(1);
  });

  it("names the data folder when it is not set", async () => {
    const service = runServe([], { RELSPOT_DATA_DIR: "" });
    expect(await service.exited).toBe(1);
    expect(service.out.stderr).toContain("RELSPOT_DATA_DIR");
  });
});
