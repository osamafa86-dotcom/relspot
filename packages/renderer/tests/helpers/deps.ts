import path from "node:path";
import { afterAll } from "vitest";
import { loadBrand } from "../../src/brand.ts";
import { BrowserPool } from "../../src/browser.ts";
import { loadRendererConfig } from "../../src/config.ts";
import { MadeClips } from "../../src/made-clips.ts";
import type { RenderDeps } from "../../src/render-image.ts";
import { loadCatalog } from "../../src/templates.ts";
import { Turns } from "../../src/turns.ts";
import { fixtures, repoBrand } from "./paths.ts";

const pools: BrowserPool[] = [];

afterAll(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.close()));
});

/** What a render needs, built from the fixture templates and the repository's brand. */
export async function makeDeps(
  opts: {
    concurrency?: number;
    /** The template folders instead of the fixtures. */
    roots?: string[];
    extraRoots?: string[];
    env?: Record<string, string>;
  } = {},
): Promise<RenderDeps> {
  const roots = [...(opts.roots ?? [fixtures]), ...(opts.extraRoots ?? [])];
  const config = loadRendererConfig({
    ...(process.env.RELSPOT_CHROMIUM_PATH
      ? { RELSPOT_CHROMIUM_PATH: process.env.RELSPOT_CHROMIUM_PATH }
      : {}),
    RELSPOT_TEMPLATE_ROOTS: roots.join(path.delimiter),
    RELSPOT_BRAND_DIR: repoBrand,
    RELSPOT_RENDER_CONCURRENCY: String(opts.concurrency ?? 2),
    // Tests look at what a clip is, not at how well it is compressed.
    RELSPOT_VIDEO_PRESET: "ultrafast",
    RELSPOT_VIDEO_PREVIEW_PRESET: "ultrafast",
    ...opts.env,
  });
  const { templates } = await loadCatalog(config.templateRoots, config.templateLimits);
  const pool = new BrowserPool({
    concurrency: config.concurrency,
    ...(config.chromiumPath ? { chromiumPath: config.chromiumPath } : {}),
  });
  pools.push(pool);
  return {
    pool,
    catalog: templates,
    brand: await loadBrand(config.brandDir),
    config,
    clipTurns: new Turns(config.video.parallel),
    madeClips: new MadeClips(),
  };
}
