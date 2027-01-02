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

  it("takes the team's templates from the data folder when it is given one", () => {
    expect(cfg({ RELSPOT_DATA_DIR: "/data" }).templateRoots).toEqual([
      { dir: path.join(repoRoot, "templates"), builtin: true },
      { dir: "/data/templates", builtin: false },
    ]);
    // Named roots are the whole list.
    expect(cfg({ RELSPOT_DATA_DIR: "/data", RELSPOT_TEMPLATE_ROOTS: "/a/builtin" }).templateRoots).toEqual([
      { dir: "/a/builtin", builtin: true },
    ]);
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

describe("the settings of clips", () => {
  it("has the spec's defaults", () => {
    expect(cfg().video).toEqual({
      scale: 1,
      maxFps: 60,
      crf: 16,
      preset: "veryfast",
      audioKbps: 256,
      loudness: -14,
      previewScale: 1,
      previewMaxFps: 60,
      previewCrf: 16,
      previewPreset: "veryfast",
      captureWorkers: 8,
      threads: 16,
      maxPixels: 7680 * 4320,
      patience: 600,
      parallel: 1,
      scenes: 8,
      scenesMiB: 64 * 1024 - 1280,
      minKbps: 2500,
    });
  });

  it("renders as many clips at a time as it is set to", () => {
    expect(cfg({ RELSPOT_VIDEO_PARALLEL: "3" }).video.parallel).toBe(3);
    expect(() => cfg({ RELSPOT_VIDEO_PARALLEL: "0" })).toThrow(/RELSPOT_VIDEO_PARALLEL/);
    expect(cfg({ RELSPOT_VIDEO_SCENES: "6" }).video.scenes).toBe(6);
    expect(cfg({}).video.scenes).toBeGreaterThanOrEqual(2);
  });

  it("gives the scenes of a montage the memory the browser leaves", () => {
    const own = { cores: 4, memoryBytes: 3 * GiB };
    expect(cfg({}, own).video).toMatchObject({ scenes: 2, scenesMiB: 1792 });
    expect(cfg({ RELSPOT_VIDEO_PARALLEL: "2" }, own).video.scenesMiB).toBe(896);
    expect(cfg({}, { cores: 2, memoryBytes: 1 * GiB }).video.scenesMiB).toBe(512);
    expect(cfg({ RELSPOT_VIDEO_SCENES_MIB: "6000" }, own).video.scenesMiB).toBe(6000);
  });

  it("follows the container's cores", () => {
    const small = cfg({}, { cores: 2, memoryBytes: 3 * GiB }).video;
    expect(small.threads).toBe(2);
    expect(small.captureWorkers).toBe(2);
    expect(cfg({}, { cores: 4, memoryBytes: 8 * GiB }).video.captureWorkers).toBe(3);
    expect(cfg({}, { cores: 1, memoryBytes: 1 * GiB }).video.captureWorkers).toBe(1);
  });

  it("leaves the sound as it came when loudness is off", () => {
    expect(cfg({ RELSPOT_AUDIO_LOUDNESS: "off" }).video.loudness).toBeUndefined();
    expect(cfg({ RELSPOT_AUDIO_LOUDNESS: "-16" }).video.loudness).toBe(-16);
  });

  it("takes each setting", () => {
    const video = cfg({
      RELSPOT_VIDEO_SCALE: "2",
      RELSPOT_VIDEO_MAX_FPS: "30",
      RELSPOT_VIDEO_CRF: "14",
      RELSPOT_VIDEO_PRESET: "slower",
      RELSPOT_AUDIO_KBPS: "320",
      RELSPOT_VIDEO_PREVIEW_SCALE: "0.25",
      RELSPOT_VIDEO_PREVIEW_MAX_FPS: "24",
      RELSPOT_VIDEO_PREVIEW_CRF: "30",
      RELSPOT_VIDEO_PREVIEW_PRESET: "ultrafast",
      RELSPOT_CAPTURE_WORKERS: "3",
      RELSPOT_VIDEO_THREADS: "5",
      RELSPOT_VIDEO_MAX_PIXELS: "8294400",
      RELSPOT_VIDEO_PATIENCE: "120",
      RELSPOT_VIDEO_MIN_KBPS: "4000",
    }).video;
    expect(video).toMatchObject({
      scale: 2,
      maxFps: 30,
      crf: 14,
      preset: "slower",
      audioKbps: 320,
      previewScale: 0.25,
      previewMaxFps: 24,
      previewCrf: 30,
      previewPreset: "ultrafast",
      captureWorkers: 3,
      threads: 5,
      maxPixels: 8294400,
      patience: 120,
      minKbps: 4000,
    });
    expect(cfg({}).video.minKbps).toBe(2500);
    expect(() => cfg({ RELSPOT_VIDEO_MIN_KBPS: "0" })).toThrow(/RELSPOT_VIDEO_MIN_KBPS/);
  });

  it("refuses a value it cannot use, by the setting's name", () => {
    expect(() => cfg({ RELSPOT_VIDEO_SCALE: "3" })).toThrow(/RELSPOT_VIDEO_SCALE/);
    expect(() => cfg({ RELSPOT_VIDEO_PRESET: "best" })).toThrow(/RELSPOT_VIDEO_PRESET/);
    expect(() => cfg({ RELSPOT_AUDIO_LOUDNESS: "loud" })).toThrow(/RELSPOT_AUDIO_LOUDNESS/);
    expect(() => cfg({ RELSPOT_VIDEO_PREVIEW_SCALE: "2" })).toThrow(/RELSPOT_VIDEO_PREVIEW_SCALE/);
  });
});
