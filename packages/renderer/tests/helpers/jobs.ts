import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { JobSpec } from "@relspot/core";
import { type ClipOptions, makeClip } from "./clips.ts";
import { makeImage } from "./images.ts";
import { tempDir } from "./temp.ts";

/**
 * Writes a job folder for the spec in a temp directory and returns its path.
 * Every image item gets an input file unless its id is in `without`: 2400x4000, enough
 * for a 9:16 picture at twice the base size, or the given `size`. Every video item gets a
 * clip: 1280x720, two seconds with a tone, or as `clip` says.
 */
export async function makeJob(
  spec: JobSpec,
  opts: { without?: string[]; size?: [width: number, height: number]; clip?: ClipOptions } = {},
): Promise<string> {
  const [width, height] = opts.size ?? [2400, 4000];
  const dir = await tempDir("relspot-job-");
  await mkdir(path.join(dir, "input"));
  await writeFile(path.join(dir, "job.json"), JSON.stringify(spec, null, 2));
  for (const item of spec.media) {
    if (opts.without?.includes(item.id)) continue;
    const file = path.join(dir, "input", item.file);
    if (item.kind === "image") await makeImage(file, width, height);
    else await makeClip(file, { width: 1280, height: 720, seconds: 2, ...opts.clip });
  }
  return dir;
}
