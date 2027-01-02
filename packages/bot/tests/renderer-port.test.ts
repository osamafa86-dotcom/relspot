import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { JobSpec, MediaItem } from "@relspot/core";
import { JobCancelledError, loadRendererConfig, type RenderProgress } from "@relspot/renderer";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeJobSpec } from "../src/job-files.ts";
import { createLocalRenderer, type RendererPort } from "../src/renderer-port.ts";
import { FakeRenderer } from "./helpers/fake-renderer.ts";
import { photo } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

const media: MediaItem[] = [{ id: "m1", kind: "image", file: "m1.jpg" }];
const news = (sizes: JobSpec["pieces"][number]["sizes"] = ["1:1"]): JobSpec => ({
  version: 1,
  media,
  pieces: [
    {
      id: "p1",
      templateId: "news",
      fields: { headline: "Son dakika" },
      media: { main: [{ mediaId: "m1" }] },
      sizes,
    },
  ],
});

/** A job folder holding the fixture photo as m1 and, when given, a job description. */
async function jobFolder(spec?: JobSpec): Promise<string> {
  const dir = await tempDir();
  await mkdir(path.join(dir, "input"), { recursive: true });
  await copyFile(photo, path.join(dir, "input", "m1.jpg"));
  if (spec) await writeJobSpec(dir, spec);
  return dir;
}

describe("the local renderer", () => {
  let r: RendererPort;
  beforeAll(async () => {
    r = await createLocalRenderer(loadRendererConfig({ RELSPOT_RENDER_CONCURRENCY: "2" }));
  });
  afterAll(async () => {
    await r.close();
  });

  it("serves the repository's templates, each with its preview picture", () => {
    expect(
      r
        .templates()
        .map((t) => t.manifest.id)
        .sort(),
    ).toEqual(["breaking", "frame", "news", "quote", "speech", "subtitles", "text"]);
    expect(r.templates().every((t) => t.previewFile && existsSync(t.previewFile))).toBe(true);
    expect(r.templates().every((t) => t.builtin)).toBe(true);
    expect(r.imageScale).toBe(2);
  });

  it("inspects a picture: its size and a snapshot inside the job folder", async () => {
    const dir = await jobFolder();
    const [seen] = await r.inspect(dir, media);
    expect(seen).toEqual({
      id: "m1",
      ok: true,
      kind: "image",
      width: 1280,
      height: 853,
      snapshot: "work/snap-m1.jpg",
    });
    const snapshot = await sharp(path.join(dir, "work/snap-m1.jpg")).metadata();
    expect(snapshot).toMatchObject({ width: 1280, height: 853, format: "jpeg" });
  });

  it("says by name what is wrong with a file that is not a picture, and goes on to the next", async () => {
    const dir = await jobFolder();
    await writeFile(path.join(dir, "input", "x.jpg"), "this is not a picture");
    const seen = await r.inspect(dir, [
      { id: "m2", kind: "image", file: "x.jpg" },
      { id: "m3", kind: "image", file: "gone.jpg" },
      ...media,
    ]);
    expect(seen.map((s) => [s.id, s.ok, s.ok ? null : s.code])).toEqual([
      ["m2", false, "corrupt"],
      ["m3", false, "missing"],
      ["m1", true, null],
    ]);
    expect(seen[0]).toMatchObject({ message: expect.stringContaining("m2") });
  });

  it("renders a job folder at preview quality", async () => {
    const dir = await jobFolder(news());
    const steps: RenderProgress[] = [];
    const result = await r.render(dir, "preview", { onProgress: (p) => steps.push(p) });
    expect(result).toMatchObject({ ok: true, quality: "preview", failures: [] });
    expect(result.outputs.map((o) => o.file)).toEqual(["output/preview/p1-1x1.jpg"]);
    const drawn = await sharp(path.join(dir, "output/preview/p1-1x1.jpg")).metadata();
    expect([drawn.width, drawn.height]).toEqual([1080, 1080]);
    expect(steps).toEqual([{ done: 1, total: 1 }]);
  });

  it("stops a render whose signal is aborted", async () => {
    const dir = await jobFolder(news());
    const gone = new AbortController();
    gone.abort();
    await expect(r.render(dir, "final", { signal: gone.signal })).rejects.toBeInstanceOf(JobCancelledError);
  });
});

describe("the fake renderer", () => {
  it("serves the same templates", () => {
    const fake = new FakeRenderer();
    expect(
      fake
        .templates()
        .map((t) => t.manifest.id)
        .sort(),
    ).toEqual(["breaking", "frame", "news", "quote", "speech", "subtitles", "text"]);
    expect(fake.templates().every((t) => t.previewFile && existsSync(t.previewFile))).toBe(true);
  });

  it("inspects without decoding: a picture file is fine, anything else is corrupt, a missing one is missing", async () => {
    const fake = new FakeRenderer();
    const dir = await jobFolder();
    await writeFile(path.join(dir, "input", "x.jpg"), "this is not a picture");
    const seen = await fake.inspect(dir, [
      ...media,
      { id: "m2", kind: "image", file: "x.jpg" },
      { id: "m3", kind: "image", file: "gone.jpg" },
    ]);
    expect(seen).toEqual([
      { id: "m1", ok: true, kind: "image", width: 1280, height: 853, snapshot: "work/snap-m1.jpg" },
      { id: "m2", ok: false, code: "corrupt", message: expect.any(String) },
      { id: "m3", ok: false, code: "missing", message: expect.any(String) },
    ]);
    expect(existsSync(path.join(dir, "work/snap-m1.jpg"))).toBe(true);
    expect(fake.calls).toEqual([{ method: "inspect", jobDir: dir, media: ["m1", "m2", "m3"] }]);
  });

  it("can be told a picture's size", async () => {
    const fake = new FakeRenderer();
    fake.sizeOf("m1", 400, 300);
    const [seen] = await fake.inspect(await jobFolder(), media);
    expect(seen).toMatchObject({ ok: true, width: 400, height: 300 });
  });

  it("renders one file for each piece and size, at the size the real one would give", async () => {
    const fake = new FakeRenderer();
    const dir = await jobFolder(news(["1:1", "9:16"]));
    const steps: RenderProgress[] = [];
    const preview = await fake.render(dir, "preview", { onProgress: (p) => steps.push(p) });
    expect(preview).toEqual({
      ok: true,
      quality: "preview",
      failures: [],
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
        {
          pieceId: "p1",
          size: "9:16",
          file: "output/preview/p1-9x16.jpg",
          width: 1080,
          height: 1920,
          lowResolution: false,
          kind: "image",
        },
      ],
    });
    for (const output of preview.outputs) expect(existsSync(path.join(dir, output.file))).toBe(true);
    expect(steps).toEqual([
      { done: 1, total: 2 },
      { done: 2, total: 2 },
    ]);
    const final = await fake.render(dir, "final");
    expect(final.outputs.map((o) => [o.file, o.width, o.height])).toEqual([
      ["output/final/p1-1x1.jpg", 2160, 2160],
      ["output/final/p1-9x16.jpg", 2160, 3840],
    ]);
    expect(JSON.parse(await readFile(path.join(dir, "output/final/result.json"), "utf8")).ok).toBe(true);
    expect(fake.calls.map((c) => [c.method, c.method === "render" ? c.quality : null])).toEqual([
      ["render", "preview"],
      ["render", "final"],
    ]);
    expect(fake.renders[1]?.spec.pieces[0]?.fields).toEqual({ headline: "Son dakika" });
  });

  it("refuses a piece its template would refuse", async () => {
    const fake = new FakeRenderer();
    const spec = news();
    const dir = await jobFolder({
      ...spec,
      pieces: [{ ...spec.pieces[0], fields: {} } as JobSpec["pieces"][number]],
    });
    const result = await fake.render(dir, "preview");
    expect(result.ok).toBe(false);
    expect(result.outputs).toEqual([]);
    expect(result.failures).toMatchObject([{ pieceId: "p1", code: "invalid_piece" }]);
  });

  it("fails the next render with the failures it is given, once", async () => {
    const fake = new FakeRenderer();
    const dir = await jobFolder(news(["1:1", "9:16"]));
    const overflow = {
      pieceId: "p1",
      size: "1:1" as const,
      code: "overflow" as const,
      message: "headline does not fit",
      details: [{ field: "headline", kind: "clipped", ratio: 1.4 }],
    };
    fake.failNext([overflow]);
    const failed = await fake.render(dir, "preview");
    expect(failed.ok).toBe(false);
    expect(failed.failures).toEqual([overflow]);
    expect(failed.outputs.map((o) => o.size)).toEqual(["9:16"]);
    expect((await fake.render(dir, "preview")).ok).toBe(true);
  });

  it("can throw instead of answering, once", async () => {
    const fake = new FakeRenderer();
    const dir = await jobFolder(news());
    fake.throwNext(new Error("the browser died"));
    await expect(fake.render(dir, "preview")).rejects.toThrow("the browser died");
    expect((await fake.render(dir, "preview")).ok).toBe(true);
  });

  it("marks its pictures as too small when told to", async () => {
    const fake = new FakeRenderer();
    fake.markLowRes();
    const result = await fake.render(await jobFolder(news()), "preview");
    expect(result.outputs.every((o) => o.lowResolution)).toBe(true);
  });

  it("holds a render until released", async () => {
    const fake = new FakeRenderer();
    const dir = await jobFolder(news());
    const gate = fake.hold();
    let done = false;
    const rendering = fake.render(dir, "preview").then((result) => {
      done = true;
      return result;
    });
    await fake.held();
    expect(done).toBe(false);
    expect(existsSync(path.join(dir, "output/preview/p1-1x1.jpg"))).toBe(false);
    gate.release();
    expect((await rendering).ok).toBe(true);
    // Released for good: the next render does not wait.
    expect((await fake.render(dir, "preview")).ok).toBe(true);
  });

  it("drops a held render whose signal is aborted, writing nothing", async () => {
    const fake = new FakeRenderer();
    const dir = await jobFolder(news());
    fake.hold();
    const gone = new AbortController();
    const rendering = fake.render(dir, "preview", { signal: gone.signal });
    await fake.held();
    gone.abort();
    await expect(rendering).rejects.toBeInstanceOf(JobCancelledError);
    expect(existsSync(path.join(dir, "output/preview/p1-1x1.jpg"))).toBe(false);
  });

  it("refuses to start a render whose signal is already aborted, and says when it was closed", async () => {
    const fake = new FakeRenderer();
    const gone = new AbortController();
    gone.abort();
    await expect(
      fake.render(await jobFolder(news()), "preview", { signal: gone.signal }),
    ).rejects.toBeInstanceOf(JobCancelledError);
    expect(fake.closed).toBe(false);
    await fake.close();
    expect(fake.closed).toBe(true);
  });
});
