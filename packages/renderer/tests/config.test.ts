import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadRendererConfig } from "../src/config.ts";
import { repoRoot } from "./helpers/paths.ts";

const GiB = 1024 ** 3;
const cfg = (env: Record<string, string> = {}, machine = { cores: 16, memoryBytes: 64 * GiB }) =>
  loadRendererConfig(env, machine);

describe("loadRendererConfig", () => {
  it("derives how many renders run at once from the machine, with no upper cap", () => {
    expect(cfg().concurrency).toBe(8);
    expect(cfg({}, { cores: 2, memoryBytes: 4 * GiB }).concurrency).toBe(1);
    expect(cfg({}, { cores: 1, memoryBytes: 1 * GiB }).concurrency).toBe(1);
    expect(cfg({}, { cores: 64, memoryBytes: 256 * GiB }).concurrency).toBe(32);
    expect(cfg({}, { cores: 64, memoryBytes: 16 * GiB }).concurrency).toBe(8);
  });

  it("lets a setting override the derived concurrency", () => {
    expect(cfg({ RELSPOT_RENDER_CONCURRENCY: "3" }).concurrency).toBe(3);
    expect(cfg({ RELSPOT_RENDER_CONCURRENCY: "40" }).concurrency).toBe(40);
    expect(() => cfg({ RELSPOT_RENDER_CONCURRENCY: "0" })).toThrow(ConfigError);
    expect(() => cfg({ RELSPOT_RENDER_CONCURRENCY: "many" })).toThrow(/RELSPOT_RENDER_CONCURRENCY/);
  });

  it("defaults to publish quality", () => {
    expect(cfg()).toMatchObject({
      imageScale: 2,
      imageFormat: "jpeg",
      jpegQuality: 95,
      maxInputEdge: 8192,
      pageTimeoutMs: 15000,
    });
  });

  it("derives the largest picture it reads from the machine's memory", () => {
    // Once read, a picture's pixels take four bytes each: at most a quarter of the memory.
    expect(cfg().maxInputPixels).toBe((64 * GiB) / 16);
    expect(cfg({}, { cores: 2, memoryBytes: 4 * GiB }).maxInputPixels).toBe(268_435_456);
    expect(cfg({ RELSPOT_MAX_INPUT_PIXELS: "1000000" }).maxInputPixels).toBe(1_000_000);
    expect(() => cfg({ RELSPOT_MAX_INPUT_PIXELS: "0" })).toThrow(/RELSPOT_MAX_INPUT_PIXELS/);
  });

  it("keeps enough of an input picture for the scale of the output", () => {
    expect(cfg({ RELSPOT_IMAGE_SCALE: "1" }).maxInputEdge).toBe(4096);
    expect(cfg().maxInputEdge).toBe(8192);
    expect(cfg({ RELSPOT_IMAGE_SCALE: "4" }).maxInputEdge).toBe(16384);
    expect(cfg({ RELSPOT_IMAGE_SCALE: "4", RELSPOT_MAX_INPUT_EDGE: "6000" }).maxInputEdge).toBe(6000);
  });

  it("takes the time for converting an input and the limits on a template's folder from settings", () => {
    expect(cfg()).toMatchObject({
      mediaTimeoutMs: 120000,
      templateLimits: { maxFiles: 40, maxBytes: 5 * 1024 * 1024 },
    });
    const roomy = cfg({
      RELSPOT_MEDIA_TIMEOUT_MS: "600000",
      RELSPOT_TEMPLATE_MAX_FILES: "500",
      RELSPOT_TEMPLATE_MAX_MB: "200",
    });
    expect(roomy).toMatchObject({
      mediaTimeoutMs: 600000,
      templateLimits: { maxFiles: 500, maxBytes: 200 * 1024 * 1024 },
    });
    expect(() => cfg({ RELSPOT_TEMPLATE_MAX_MB: "0" })).toThrow(/RELSPOT_TEMPLATE_MAX_MB/);
  });

  it("accepts an image scale from 1 to 4 only", () => {
    expect(cfg({ RELSPOT_IMAGE_SCALE: "4" }).imageScale).toBe(4);
    expect(() => cfg({ RELSPOT_IMAGE_SCALE: "5" })).toThrow(ConfigError);
    expect(() => cfg({ RELSPOT_IMAGE_SCALE: "1.5" })).toThrow(ConfigError);
  });

  it("rejects an unknown image format", () => {
    expect(cfg({ RELSPOT_IMAGE_FORMAT: "png" }).imageFormat).toBe("png");
    expect(() => cfg({ RELSPOT_IMAGE_FORMAT: "gif" })).toThrow(ConfigError);
  });

  it("uses the repository's templates and brand unless told otherwise", () => {
    expect(cfg().templateRoots).toEqual([{ dir: path.join(repoRoot, "templates"), builtin: true }]);
    expect(cfg().brandDir).toBe(path.join(repoRoot, "brand"));
    expect(cfg().sharedDir).toBe(path.join(repoRoot, "templates", "_shared"));
    expect(cfg().chromiumPath).toBeUndefined();
  });

  it("treats the first template root as built-in and the rest as saved", () => {
    const roots = cfg({
      RELSPOT_TEMPLATE_ROOTS: ["/a/builtin", "/b/saved"].join(path.delimiter),
    }).templateRoots;
    expect(roots).toEqual([
      { dir: "/a/builtin", builtin: true },
      { dir: "/b/saved", builtin: false },
    ]);
  });

  it("takes the browser path and brand folder from settings", () => {
    const c = cfg({ RELSPOT_CHROMIUM_PATH: "/x/chrome", RELSPOT_BRAND_DIR: "/y/brand" });
    expect(c.chromiumPath).toBe("/x/chrome");
    expect(c.brandDir).toBe("/y/brand");
  });
});
