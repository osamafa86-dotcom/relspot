import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { JobSpec } from "@relspot/core";
import { makeImage } from "./images.ts";
import { tempDir } from "./temp.ts";

/**
 * Writes a job folder for the spec in a temp directory and returns its path.
 * Every image item gets a 2000x3000 input file unless its id is in `without`.
 */
export async function makeJob(spec: JobSpec, opts: { without?: string[] } = {}): Promise<string> {
  const dir = await tempDir("relspot-job-");
  await mkdir(path.join(dir, "input"));
  await writeFile(path.join(dir, "job.json"), JSON.stringify(spec, null, 2));
  for (const item of spec.media) {
    if (opts.without?.includes(item.id)) continue;
    const file = path.join(dir, "input", item.file);
    if (item.kind === "image") await makeImage(file, 2000, 3000);
    else await writeFile(file, "not a real video");
  }
  return dir;
}
