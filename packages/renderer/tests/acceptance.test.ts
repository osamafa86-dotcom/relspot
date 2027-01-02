import { cp, readFile } from "node:fs/promises";
import path from "node:path";
import { type JobSpec, parseJobSpec, SIZES } from "@relspot/core";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import type { JobResult } from "../src/job-runner.ts";
import { cli } from "./helpers/cli.ts";
import { repoRoot, repoShared } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

const sampleJob = path.join(repoRoot, "examples", "sample-job");

/** A copy of the sample job without anything an earlier run left in it. */
async function copyOfSampleJob(): Promise<string> {
  const dir = path.join(await tempDir(), "sample-job");
  await cp(sampleJob, dir, {
    recursive: true,
    filter: (source) => !["output", "work"].includes(path.basename(source)),
  });
  return dir;
}

async function readResult(dir: string, quality: "final" | "preview"): Promise<JobResult> {
  return JSON.parse(await readFile(path.join(dir, "output", quality, "result.json"), "utf8")) as JobResult;
}

describe("the sample job", () => {
  it("uses the three built-in templates that take a picture, in Turkish and in Arabic, on the sample photo", async () => {
    const job: JobSpec = parseJobSpec(JSON.parse(await readFile(path.join(sampleJob, "job.json"), "utf8")));
    expect(job.pieces.map((piece) => piece.templateId).sort()).toEqual(["frame", "news", "quote"]);
    expect(job.pieces.flatMap((piece) => piece.sizes)).toHaveLength(6);
    expect(job.pieces.some((piece) => piece.lang === "ar")).toBe(true);
    expect(job.pieces.some((piece) => piece.lang === undefined)).toBe(true);
    const photo = await readFile(path.join(sampleJob, "input", "photo.jpg"));
    expect(photo.equals(await readFile(path.join(repoShared, "sample.jpg")))).toBe(true);
  });

  it("renders six final pictures at twice the base size", async () => {
    const dir = await copyOfSampleJob();
    const run = await cli(["job", dir]);
    expect(run.stderr).toBe("");
    expect(run.exitCode).toBe(0);

    const result = await readResult(dir, "final");
    expect(result).toMatchObject({ ok: true, failures: [] });
    expect(result.outputs).toHaveLength(6);
    for (const output of result.outputs) {
      const meta = await sharp(path.join(dir, output.file)).metadata();
      const base = SIZES[output.size];
      expect([output.file, meta.width, meta.height]).toEqual([output.file, base.width * 2, base.height * 2]);
    }
    expect(run.stdout.split("\n").filter((line) => line.includes(".jpg"))).toHaveLength(6);
    // The sample photo has enough pixels for every size it is used at.
    expect(result.outputs.filter((output) => output.lowResolution).map((output) => output.file)).toEqual([]);
  }, 120_000);

  it("renders six previews at the base size", async () => {
    const dir = await copyOfSampleJob();
    const run = await cli(["job", dir, "--preview"]);
    expect(run.exitCode).toBe(0);

    const result = await readResult(dir, "preview");
    expect(result).toMatchObject({ ok: true, failures: [] });
    expect(result.outputs).toHaveLength(6);
    for (const output of result.outputs) {
      const meta = await sharp(path.join(dir, output.file)).metadata();
      const base = SIZES[output.size];
      expect([output.file, meta.width, meta.height]).toEqual([output.file, base.width, base.height]);
    }
  }, 120_000);
});
