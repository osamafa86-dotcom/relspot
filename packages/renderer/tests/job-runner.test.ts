import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { JobSpec, MediaItem, Piece } from "@relspot/core";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { JobError, type JobResult, renderJob } from "../src/job-runner.ts";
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

  it("says that video is not rendered yet", async () => {
    const spec: JobSpec = {
      version: 1,
      media: [{ id: "v1", kind: "video", file: "v1.mp4" }],
      pieces: [{ ...goodPiece, media: { main: [{ mediaId: "v1" }] } }],
    };
    expect(await firstFailure(spec)).toMatchObject({ pieceId: "p1", code: "unsupported_media_kind" });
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
      details: [{ field: "headline", kind: "clipped" }],
    });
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
