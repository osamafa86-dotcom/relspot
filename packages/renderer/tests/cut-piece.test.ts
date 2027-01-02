import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Cut, JobSpec } from "@relspot/core";
import { describe, expect, it } from "vitest";
import { JobCancelledError, type JobResult, type RenderProgress, renderJob } from "../src/job-runner.ts";
import { frameAt, makeClip, probeOutput, volumeAt } from "./helpers/clips.ts";
import { makeDeps } from "./helpers/deps.ts";
import { makeSound, scenePicture, speaking } from "./helpers/footage.ts";
import { repoRoot } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

const fps = { num: 25, den: 1 };
const cut: Cut = {
  id: "cut",
  fps,
  scenes: [
    { id: "a", mediaId: "m1", inSec: 0.5, outSec: 1.5, focus: [{ at: 0.5, x: 0, y: 0.5 }] },
    { id: "b", mediaId: "m2", inSec: 0, outSec: 1 },
    { id: "c", mediaId: "m1", inSec: 1.5, outSec: 2.5, focus: [{ at: 1.5, x: 1, y: 0.5 }] },
  ],
  music: { mediaId: "m3" },
};
const spec = (over: Partial<JobSpec["pieces"][number]> = {}, with_: Cut = cut): JobSpec => ({
  version: 1,
  media: [
    { id: "m1", kind: "video", file: "a.mp4" },
    { id: "m2", kind: "image", file: "b.png" },
    { id: "m3", kind: "audio", file: "c.wav" },
  ],
  cuts: [with_],
  pieces: [
    {
      id: "p1",
      templateId: "frame",
      lang: "ar",
      fields: {},
      media: { main: [{ mediaId: "cut" }] },
      sizes: ["9:16", "1:1"],
      ...over,
    },
  ],
});
async function folder(job: JobSpec): Promise<string> {
  const dir = await tempDir("relspot-cut-job-");
  const input = path.join(dir, "input");
  await mkdir(input, { recursive: true });
  await Promise.all([
    makeClip(path.join(input, "a.mp4"), { width: 960, height: 540, seconds: 3, fps: "25" }),
    scenePicture(5, 900, 900).then((png) => writeFile(path.join(input, "b.png"), png)),
    makeSound(path.join(input, "c.wav"), 4, speaking([[0, 4]], 150)),
    writeFile(path.join(dir, "job.json"), JSON.stringify(job)),
  ]);
  return dir;
}
const builtin = { roots: [path.join(repoRoot, "templates")] };
const kinds = (result: JobResult): string[] => result.outputs.map((one) => `${one.size} ${one.kind}`);

describe("a cut in a piece", () => {
  it("is shown in stills and one moving preview, and delivered in every size", async () => {
    const deps = await makeDeps(builtin);
    const dir = await folder(spec());
    const progress: RenderProgress[] = [];
    const preview = await renderJob(deps, dir, { quality: "preview", onProgress: (p) => progress.push(p) });
    expect(preview.failures).toEqual([]);
    expect(kinds(preview)).toEqual(["9:16 image", "1:1 image", "9:16 video"]);
    expect(progress.some((said) => said.stills?.length === 2)).toBe(true);
    const parts = progress.flatMap((said) => (said.part === undefined ? [] : [said.part]));
    expect(parts).toEqual([...parts].sort((a, b) => a - b));
    expect(parts.length).toBeGreaterThan(5);

    const clip = preview.outputs[2];
    const file = path.join(dir, clip?.file as string);
    const facts = await probeOutput(file);
    expect([facts.width, facts.height]).toEqual([1080, 1920]);
    expect(facts.audioCodec).toBe("aac");
    expect(await volumeAt(file, 1, 1)).toBeGreaterThan(-40);
    // The first scene looks at the red left of the clip, the last at the blue right of it.
    const [red] = (await frameAt(file, 0.5)).mean(100, 900, 60, 60);
    const [, , blue] = (await frameAt(file, 2.5)).mean(900, 900, 60, 60);
    expect(red).toBeGreaterThan(180);
    expect(blue).toBeGreaterThan(180);

    const scenes = async (): Promise<string[]> => {
      const names = await readdir(path.join(dir, "work", "scenes"), { recursive: true });
      return names.filter((name) => name.endsWith(".mp4"));
    };
    const before = await scenes();
    expect(before).toHaveLength(3);
    const made = await renderJob(deps, dir, { quality: "final" });
    expect(made.failures).toEqual([]);
    expect(kinds(made)).toEqual(["9:16 video", "1:1 video"]);
    // The approved preview is the final of its size.
    expect(made.outputs[0]?.took).toEqual({ drawSec: 0, encodeSec: 0 });
    const square = await probeOutput(path.join(dir, made.outputs[1]?.file as string));
    expect([square.width, square.height]).toEqual([1080, 1080]);
    expect(square.frames).toBe(facts.frames);
    // Only what the last render stood on is kept.
    const after = await scenes();
    expect(after).toHaveLength(3);
    expect(after.filter((name) => before.includes(name))).toEqual([]);
  }, 120_000);

  it("says what is wrong with a file of the cut, and with a template that takes no clip", async () => {
    const deps = await makeDeps(builtin);
    const dir = await folder(spec());
    await writeFile(path.join(dir, "input", "b.png"), "not a picture");
    const broken = await renderJob(deps, dir, { quality: "check" });
    expect(broken.failures).toMatchObject([
      { pieceId: "p1", code: "media_error", details: { mediaId: "m2" } },
    ]);
    const still = spec({ templateId: "quote", fields: { quote: "كلمة", speaker: "قائلها" }, media: {} });
    (still.pieces[0] as JobSpec["pieces"][number]).media = { portrait: [{ mediaId: "cut" }] };
    await writeFile(path.join(dir, "job.json"), JSON.stringify(still));
    const refused = await renderJob(deps, dir, { quality: "check" });
    expect(refused.failures).toMatchObject([{ pieceId: "p1", code: "unsupported_media_kind" }]);
  }, 60_000);

  it("stops the drawing and the assembling together", async () => {
    const deps = await makeDeps(builtin);
    const long = { ...cut, scenes: [{ id: "a", mediaId: "m2", inSec: 0, outSec: 30 }] };
    const dir = await folder(spec({ sizes: ["9:16"] }, long));
    const abort = new AbortController();
    const rendering = renderJob(deps, dir, {
      quality: "preview",
      signal: abort.signal,
      onProgress: (said) => {
        if (said.part !== undefined) abort.abort();
      },
    });
    await expect(rendering).rejects.toBeInstanceOf(JobCancelledError);
    const left = await readdir(path.join(dir, "work"), { recursive: true });
    expect(left.filter((name) => /frames-|\.partial/.test(name))).toEqual([]);
  }, 60_000);
});
