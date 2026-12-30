import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { JobSpec } from "@relspot/core";
import { makeImage } from "./images.ts";
import { tempDir } from "./temp.ts";

/**
 * Writes a job folder for the spec in a temp directory and returns its path.
 * Every image item gets an input file unless its id is in `without`: 2400x4000, enough
 * for a 9:16 picture at twice the base size, or the given `size`.
 */
export async function makeJob(
  spec: JobSpec,
  opts: { without?: string[]; size?: [width: number, height: number] } = {},
): Promise<string> {
  const [width, height] = opts.size ?? [2400, 4000];
  const dir = await tempDir("relspot-job-");
  await mkdir(path.join(dir, "input"));
  await writeFile(path.join(dir, "job.json"), JSON.stringify(spec, null, 2));
  for (const item of spec.media) {
    if (opts.without?.includes(item.id)) continue;
    const file = path.join(dir, "input", item.file);
    if (item.kind === "image") await makeImage(file, width, height);
    else await writeFile(file, "not a real video");
  }
  return dir;
}
