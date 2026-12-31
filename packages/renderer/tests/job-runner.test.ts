import { existsSync, readdirSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { JobSpec, MediaItem, Piece } from "@relspot/core";
import sharp from "sharp";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  JobCancelledError,
  JobError,
  type JobResult,
  type RenderProgress,
  renderJob,
} from "../src/job-runner.ts";
import type { RenderDeps } from "../src/render-image.ts";
import { makeDeps } from "./helpers/deps.ts";
import { makeJob } from "./helpers/jobs.ts";
import { tempDir } from "./helpers/temp.ts";

let deps: RenderDeps;
beforeAll(async () => {
  deps = await makeDeps({ concurrency: 3 });
});

const img = (id: string): MediaItem => ({ id, kind: "image", file: `${id}.jpg` });
const goodPiece: Piece = {
  id: "p1",
  templateId: "rt-basic",
  fields: { headline: "الأولى" },
  media: { main: [{ mediaId: "m1" }] },
  sizes: ["9:16"],
};
const withPieces = (pieces: Piece[]): JobSpec => ({ version: 1, media: [img("m1")], pieces });
const final = (dir: string) => renderJob(deps, dir, { quality: "final" });
const firstFailure = async (spec: JobSpec, opts?: { without?: string[] }) =>
  (await final(await makeJob(spec, opts))).failures[0];

describe("renderJob", () => {
  let dir: string;
  let result: JobResult;

  beforeAll(async () => {
    dir = await makeJob({
      version: 1,
      media: [img("m1"), img("m2")],
      pieces: [
        { ...goodPiece, sizes: ["9:16", "1:1"] },
        {
          id: "p2",
          templateId: "rt-basic",
          fields: { headline: "الثانية" },
          media: { main: [{ mediaId: "m2" }] },
          sizes: ["16:9"],
        },
      ],
    });
    result = await final(dir);
  });

  it("renders every piece at every size it asks for", () => {
    expect(result).toMatchObject({ ok: true, quality: "final", failures: [] });
    expect(result.outputs.map((o) => o.file)).toEqual([
      "output/final/p1-9x16.jpg",
      "output/final/p1-1x1.jpg",
      "output/final/p2-16x9.jpg",
    ]);
    expect(result.outputs[0]).toEqual({
      pieceId: "p1",
      size: "9:16",
      file: "output/final/p1-9x16.jpg",
      width: 2160,
      height: 3840,
      lowResolution: false,
      kind: "image",
    });
  });

  it("writes publish-quality files and a result beside them", async () => {
    const meta = await sharp(path.join(dir, "output/final/p2-16x9.jpg")).metadata();
    expect(meta).toMatchObject({ width: 3840, height: 2160, format: "jpeg", chromaSubsampling: "4:4:4" });
    expect(JSON.parse(readFileSync(path.join(dir, "output/final/result.json"), "utf8"))).toEqual(result);
  });

  it("prepares each picture once, in the work folder", () => {
    expect(existsSync(path.join(dir, "work/m1.jpg"))).toBe(true);
    expect(existsSync(path.join(dir, "work/m2.jpg"))).toBe(true);
  });

  it("makes a small, quick preview on request, beside the final files", async () => {
    const preview = await renderJob(deps, dir, { quality: "preview" });
    expect(preview.outputs.find((o) => o.file === "output/preview/p1-9x16.jpg")).toMatchObject({
      width: 1080,
      height: 1920,
    });
    expect(existsSync(path.join(dir, "output/final/p1-9x16.jpg"))).toBe(true);
    expect(existsSync(path.join(dir, "output/preview/result.json"))).toBe(true);
  });

  it("warns in the preview about a picture too small for the final", async () => {
    // 1280x1920 fills the 1080x1920 preview and is half of what the final needs.
    const small = await makeJob(withPieces([goodPiece]), { size: [1280, 1920] });
    const preview = await renderJob(deps, small, { quality: "preview" });
    expect(preview.outputs[0]).toMatchObject({ width: 1080, height: 1920, lowResolution: true });
  });

  it("lets the caller choose the scale and the format", async () => {
    const custom = await renderJob(deps, dir, { quality: "final", scale: 1, format: "png" });
    expect(custom.outputs[0]).toMatchObject({ file: "output/final/p1-9x16.png", width: 1080, height: 1920 });
    // The earlier run's files for this quality are gone: the folder holds one run.
    expect(existsSync(path.join(dir, "output/final/p1-9x16.jpg"))).toBe(false);
  });
});

describe("renderJob failures", () => {
  it("renders the good pieces when another piece is wrong", async () => {
    const bad: Piece = { ...goodPiece, id: "p9", fields: { nope: 1 } };
    const mixed = await final(await makeJob(withPieces([goodPiece, bad])));
    expect(mixed.ok).toBe(false);
    expect(mixed.outputs).toHaveLength(1);
    expect(mixed.failures).toMatchObject([{ pieceId: "p9", code: "invalid_piece" }]);
    expect(mixed.failures[0]?.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "unknown_field", path: "fields.nope" })]),
    );
  });

  it("names a template that does not exist", async () => {
    expect(await firstFailure(withPieces([{ ...goodPiece, templateId: "nope" }]))).toMatchObject({
      pieceId: "p1",
      code: "unknown_template",
    });
  });

  it("refuses a clip where the template takes pictures only", async () => {
    const spec: JobSpec = {
      version: 1,
      media: [{ id: "v1", kind: "video", file: "v1.mp4" }],
      pieces: [{ ...goodPiece, templateId: "rt-own-text", media: { main: [{ mediaId: "v1" }] } }],
    };
    expect(await firstFailure(spec, { without: ["v1"] })).toMatchObject({
      pieceId: "p1",
      code: "unsupported_media_kind",
      message: 'template "rt-own-text" takes pictures only, not a clip (v1)',
      details: ["v1"],
    });
  });

  it("names a picture that is missing or unreadable", async () => {
    const failure = await firstFailure(withPieces([goodPiece]), { without: ["m1"] });
    expect(failure).toMatchObject({
      pieceId: "p1",
      code: "media_error",
      details: { mediaId: "m1", code: "missing" },
    });
  });

  it("names a picture with more pixels than the machine is set to read", async () => {
    const tight = { ...deps, config: { ...deps.config, maxInputPixels: 1_000_000 } };
    const dir = await makeJob(withPieces([goodPiece]));
    const { failures } = await renderJob(tight, dir, { quality: "final" });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      pieceId: "p1",
      code: "media_error",
      details: { mediaId: "m1", code: "too_large" },
    });
    expect(failures[0]?.message).toContain("2400x4000");
  });

  it("reports text that cannot fit, for the size where it does not", async () => {
    const long = { ...goodPiece, fields: { headline: "كلمة ".repeat(300) } };
    const failure = await firstFailure(withPieces([long]));
    expect(failure).toMatchObject({
      pieceId: "p1",
      size: "9:16",
      code: "overflow",
      details: [{ field: "headline", kind: "clipped", ratio: expect.any(Number) }],
    });
    const [issue] = (failure?.details ?? []) as { ratio: number }[];
    expect(issue?.ratio).toBeGreaterThan(1.5);
  });

  it("reports the characters the brand's fonts cannot draw", async () => {
    const foreign = { ...goodPiece, fields: { headline: "Саммит ★" } };
    const failure = await firstFailure(withPieces([foreign]));
    expect(failure).toMatchObject({
      pieceId: "p1",
      size: "9:16",
      code: "missing_glyphs",
      details: [{ field: "headline", characters: ["С", "а", "м", "и", "т", "★"] }],
    });
    expect(failure?.message).toContain('headline: "С", "а", "м", "и", "т", "★"');
  });

  it("reports a template that reaches outside, or that is broken", async () => {
    expect(await firstFailure(withPieces([{ ...goodPiece, templateId: "rt-network" }]))).toMatchObject({
      code: "blocked_request",
      details: ["https://example.com/x.css"],
    });
    expect(await firstFailure(withPieces([{ ...goodPiece, templateId: "rt-missing-file" }]))).toMatchObject({
      code: "template_error",
    });
  });

  it("writes the failures to result.json too", async () => {
    const dir = await makeJob(withPieces([{ ...goodPiece, templateId: "nope" }]));
    const result = await final(dir);
    expect(result.ok).toBe(false);
    expect(JSON.parse(readFileSync(path.join(dir, "output/final/result.json"), "utf8"))).toEqual(result);
  });

  it("refuses a folder that holds no readable job", async () => {
    await expect(final(await tempDir())).rejects.toThrow(JobError);
    const broken = await tempDir();
    await writeFile(path.join(broken, "job.json"), "{ not json");
    await expect(final(broken)).rejects.toThrow(JobError);
    const invalid = await tempDir();
    await writeFile(path.join(invalid, "job.json"), JSON.stringify({ version: 1, media: [], pieces: [] }));
    await expect(final(invalid)).rejects.toThrow(/pieces/);
  });
});

describe("renderJob: progress, urgency and cancellation", () => {
  const twoByTwo = (): JobSpec => ({
    version: 1,
    media: [img("m1")],
    pieces: [
      { ...goodPiece, sizes: ["9:16", "1:1"] },
      { ...goodPiece, id: "p2", sizes: ["4:5", "16:9"] },
    ],
  });
  const pictures = (dir: string, quality: string) =>
    existsSync(path.join(dir, "output", quality))
      ? readdirSync(path.join(dir, "output", quality)).filter((name) => name.endsWith(".jpg"))
      : [];

  it("reports each finished picture, counting up to the total", async () => {
    const seen: RenderProgress[] = [];
    const dir = await makeJob(twoByTwo());
    const result = await renderJob(deps, dir, { quality: "preview", onProgress: (p) => seen.push({ ...p }) });
    expect(result.ok).toBe(true);
    expect(seen).toEqual([
      { done: 1, total: 4 },
      { done: 2, total: 4 },
      { done: 3, total: 4 },
      { done: 4, total: 4 },
    ]);
  });

  it("counts the pictures of a piece that fails as done", async () => {
    const seen: RenderProgress[] = [];
    const spec = twoByTwo();
    (spec.pieces[1] as Piece).templateId = "nowhere";
    const result = await renderJob(deps, await makeJob(spec), {
      quality: "preview",
      onProgress: (p) => seen.push({ ...p }),
    });
    expect(result.ok).toBe(false);
    expect(seen.map((p) => p.done).sort()).toEqual([1, 2, 3, 4]);
    expect(seen.every((p) => p.total === 4)).toBe(true);
  });

  it("is not stopped by a progress listener that throws", async () => {
    const result = await renderJob(deps, await makeJob(withPieces([goodPiece])), {
      quality: "preview",
      onProgress: () => {
        throw new Error("listener broke");
      },
    });
    expect(result.ok).toBe(true);
  });

  it("asks for an urgent place for a preview and an ordinary one for a final", async () => {
    const dir = await makeJob(withPieces([goodPiece]));
    const run = vi.spyOn(deps.pool, "run");
    try {
      await renderJob(deps, dir, { quality: "preview" });
      expect(run.mock.calls.map((call) => call[1]?.urgent)).toEqual([true]);
      run.mockClear();
      await renderJob(deps, dir, { quality: "final" });
      expect(run.mock.calls.map((call) => call[1]?.urgent ?? false)).toEqual([false]);
    } finally {
      run.mockRestore();
    }
  });

  it("renders nothing and writes no result when cancelled before it starts", async () => {
    const dir = await makeJob(twoByTwo());
    const gone = new AbortController();
    gone.abort();
    await expect(renderJob(deps, dir, { quality: "final", signal: gone.signal })).rejects.toBeInstanceOf(
      JobCancelledError,
    );
    expect(pictures(dir, "final")).toEqual([]);
    expect(existsSync(path.join(dir, "output/final/result.json"))).toBe(false);
    expect(existsSync(path.join(dir, "work"))).toBe(false);
  });

  it("starts no further picture once cancelled, and writes no result", async () => {
    const single = await makeDeps({ concurrency: 1 });
    const dir = await makeJob(twoByTwo());
    const stop = new AbortController();
    const seen: number[] = [];
    await expect(
      renderJob(single, dir, {
        quality: "preview",
        signal: stop.signal,
        onProgress: (p) => {
          seen.push(p.done);
          stop.abort();
        },
      }),
    ).rejects.toBeInstanceOf(JobCancelledError);
    expect(pictures(dir, "preview").length).toBeGreaterThanOrEqual(1);
    expect(pictures(dir, "preview").length).toBeLessThan(4);
    expect(existsSync(path.join(dir, "output/preview/result.json"))).toBe(false);
    // The same folder renders in full afterwards.
    const again = await renderJob(single, dir, { quality: "preview" });
    expect(again.outputs).toHaveLength(4);
  });
});
