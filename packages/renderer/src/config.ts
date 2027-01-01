import path from "node:path";
import { machineLimits } from "./machine.ts";
import { DEFAULT_TEMPLATE_LIMITS, type TemplateLimits } from "./templates.ts";

export interface RendererConfig {
  /** Where templates live. The first root holds the built-in ones, the rest hold saved ones. */
  templateRoots: { dir: string; builtin: boolean }[];
  brandDir: string;
  /** Folder of the browser-side runtime that every template includes. */
  sharedDir: string;
  /** Chromium binary to launch. Unset means the one Playwright installed. */
  chromiumPath?: string;
  /** How many renders run at the same time. */
  concurrency: number;
  /** Final images are this multiple of the base size. */
  imageScale: number;
  imageFormat: "jpeg" | "png";
  jpegQuality: number;
  /** Input images are reduced so their longer edge is at most this many pixels. */
  maxInputEdge: number;
  /** The most pixels an input picture may have. A larger one is refused by name. */
  maxInputPixels: number;
  /** The time converting one input picture may take. */
  mediaTimeoutMs: number;
  /** How many files a template folder may hold, and how large it may be. */
  templateLimits: TemplateLimits;
  /** The time a template page has for all of its work: loading, reporting and capture. */
  pageTimeoutMs: number;
  video: VideoSettings;
}

/** How clips are drawn and encoded. Every value is a setting. */
export interface VideoSettings {
  /** Finals are this multiple of the base size when the footage has the pixels for it. */
  scale: 1 | 2;
  /** The source's rate is kept up to this many frames a second. */
  maxFps: number;
  /** x264's constant quality: lower is better, 16 is visually lossless. */
  crf: number;
  preset: string;
  /** The sound's bit rate, in kbit/s. */
  audioKbps: number;
  /** The loudness the sound is brought to, in LUFS. Unset leaves the sound as it came. */
  loudness?: number;
  /** A moving preview is this multiple of the base size. */
  previewScale: number;
  previewMaxFps: number;
  previewCrf: number;
  previewPreset: string;
  /** How many pages draw the frames of one clip at the same time. */
  captureWorkers: number;
  /** How many threads the encoder is given. */
  threads: number;
  /** The most pixels a frame of an input clip may have. */
  maxPixels: number;
  /** Seconds of work one second of clip may take before a render is given up. */
  patience: number;
  /** How many clips are rendered at the same time. */
  parallel: number;
  /** How many scenes of a montage are made at the same time, and the memory for them together, in MiB. */
  scenes: number;
  scenesMiB: number;
  /**
   * The least a picture of 1080x1920 is worth sending at, in kbit/s; other sizes by their
   * pixels. A clip that a limit on its file would leave less is refused, not written.
   */
  minKbps: number;
}

export const X264_PRESETS = [
  "ultrafast",
  "superfast",
  "veryfast",
  "faster",
  "fast",
  "medium",
  "slow",
  "slower",
  "veryslow",
] as const;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const MB = 1024 ** 2;
const GiB = 1024 ** 3;
const repoRoot = path.resolve(import.meta.dirname, "../../..");

type Env = Record<string, string | undefined>;

function text(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

function integer(
  env: Env,
  name: string,
  fallback: number,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const raw = text(env, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    const range = max === Number.MAX_SAFE_INTEGER ? `${min} or more` : `from ${min} to ${max}`;
    throw new ConfigError(`${name} must be a whole number ${range}, got "${raw}"`);
  }
  return value;
}

function decimal(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = text(env, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be a number from ${min} to ${max}, got "${raw}"`);
  }
  return value;
}

function preset(env: Env, name: string, fallback: string): string {
  const raw = text(env, name) ?? fallback;
  if (!(X264_PRESETS as readonly string[]).includes(raw)) {
    throw new ConfigError(`${name} must be one of ${X264_PRESETS.join(", ")}, got "${raw}"`);
  }
  return raw;
}

function videoSettings(env: Env, cores: number, memoryBytes: number): VideoSettings {
  const scale = integer(env, "RELSPOT_VIDEO_SCALE", 1, 1, 2);
  const parallel = integer(env, "RELSPOT_VIDEO_PARALLEL", 1, 1, 16);
  const video: VideoSettings = {
    scale: scale === 2 ? 2 : 1,
    maxFps: integer(env, "RELSPOT_VIDEO_MAX_FPS", 60, 1, 240),
    crf: integer(env, "RELSPOT_VIDEO_CRF", 16, 0, 51),
    // At the same quality number the slower presets gave neither a better picture nor a
    // smaller file on news footage, for three times the work.
    preset: preset(env, "RELSPOT_VIDEO_PRESET", "veryfast"),
    audioKbps: integer(env, "RELSPOT_AUDIO_KBPS", 256, 32, 512),
    // As the finals are written: an approved preview is then the final of its size.
    previewScale: decimal(env, "RELSPOT_VIDEO_PREVIEW_SCALE", 1, 0.1, 1),
    previewMaxFps: integer(env, "RELSPOT_VIDEO_PREVIEW_MAX_FPS", 60, 1, 240),
    previewCrf: integer(env, "RELSPOT_VIDEO_PREVIEW_CRF", 16, 0, 51),
    previewPreset: preset(env, "RELSPOT_VIDEO_PREVIEW_PRESET", "veryfast"),
    // Pages share one browser process that puts each frame together: past three to four
    // cores another page adds little.
    captureWorkers: integer(env, "RELSPOT_CAPTURE_WORKERS", Math.min(8, Math.ceil(cores * 0.75)), 1, 64),
    threads: integer(env, "RELSPOT_VIDEO_THREADS", cores, 1, 256),
    // An 8K frame.
    maxPixels: integer(env, "RELSPOT_VIDEO_MAX_PIXELS", 7680 * 4320, 1),
    patience: integer(env, "RELSPOT_VIDEO_PATIENCE", 600, 1),
    // One clip already uses every core, and a 4K encode a good part of the memory.
    parallel,
    // A scene read from 4K footage takes about two cores.
    scenes: integer(env, "RELSPOT_VIDEO_SCENES", Math.max(2, Math.floor(cores / 2)), 1, 64),
    // The design is drawn at the same time: the browser and the service have their share.
    scenesMiB: integer(
      env,
      "RELSPOT_VIDEO_SCENES_MIB",
      Math.max(512, Math.floor((memoryBytes - 1.25 * GiB) / parallel / MB)),
      1,
      1024 * 1024,
    ),
    minKbps: integer(env, "RELSPOT_VIDEO_MIN_KBPS", 2500, 1, 1_000_000),
  };
  const loudness = text(env, "RELSPOT_AUDIO_LOUDNESS")?.toLowerCase();
  // The level the large platforms play at.
  if (loudness === undefined) video.loudness = -14;
  else if (loudness !== "off") video.loudness = decimal(env, "RELSPOT_AUDIO_LOUDNESS", -14, -70, -5);
  return video;
}

/**
 * Builds the renderer's settings. Every limit can be set through the environment.
 * Those that depend on the machine or on another setting have a default derived from it.
 */
export function loadRendererConfig(
  env: Env,
  machine?: { cores: number; memoryBytes: number },
): RendererConfig {
  // In a container these are the container's limits, not the machine's.
  const { cores, memoryBytes } = machine ?? machineLimits();
  // One render is one browser page plus image encoding: about two cores and 2 GiB at peak.
  const derived = Math.max(1, Math.floor(Math.min(cores / 2, memoryBytes / (2 * GiB))));

  // The team's own templates are saved in the data folder, beside the built-in ones.
  const dataDir = text(env, "RELSPOT_DATA_DIR");
  const roots = text(env, "RELSPOT_TEMPLATE_ROOTS")
    ?.split(path.delimiter)
    .map((dir) => dir.trim())
    .filter((dir) => dir !== "") ?? [
    path.join(repoRoot, "templates"),
    ...(dataDir === undefined ? [] : [path.join(dataDir, "templates")]),
  ];
  if (roots.length === 0) throw new ConfigError("RELSPOT_TEMPLATE_ROOTS names no folder");

  const format = text(env, "RELSPOT_IMAGE_FORMAT") ?? "jpeg";
  if (format !== "jpeg" && format !== "png") {
    throw new ConfigError(`RELSPOT_IMAGE_FORMAT must be jpeg or png, got "${format}"`);
  }

  const imageScale = integer(env, "RELSPOT_IMAGE_SCALE", 2, 1, 4);
  const config: RendererConfig = {
    templateRoots: roots.map((dir, index) => ({ dir: path.resolve(dir), builtin: index === 0 })),
    brandDir: path.resolve(text(env, "RELSPOT_BRAND_DIR") ?? path.join(repoRoot, "brand")),
    sharedDir: path.resolve(text(env, "RELSPOT_SHARED_DIR") ?? path.join(repoRoot, "templates", "_shared")),
    concurrency: integer(env, "RELSPOT_RENDER_CONCURRENCY", derived, 1),
    imageScale,
    imageFormat: format,
    jpegQuality: integer(env, "RELSPOT_JPEG_QUALITY", 95, 1, 100),
    // About twice the longest edge of the largest output, so a picture cropped to another shape stays sharp.
    maxInputEdge: integer(env, "RELSPOT_MAX_INPUT_EDGE", 4096 * imageScale, 256),
    // Once read, a picture's pixels take four bytes each: at most a quarter of the memory.
    maxInputPixels: integer(env, "RELSPOT_MAX_INPUT_PIXELS", Math.max(1, Math.floor(memoryBytes / 16)), 1),
    mediaTimeoutMs: integer(env, "RELSPOT_MEDIA_TIMEOUT_MS", 120000, 1000),
    templateLimits: {
      maxFiles: integer(env, "RELSPOT_TEMPLATE_MAX_FILES", DEFAULT_TEMPLATE_LIMITS.maxFiles, 1),
      maxBytes:
        integer(env, "RELSPOT_TEMPLATE_MAX_MB", Math.ceil(DEFAULT_TEMPLATE_LIMITS.maxBytes / MB), 1) * MB,
    },
    pageTimeoutMs: integer(env, "RELSPOT_PAGE_TIMEOUT_MS", 15000, 1000),
    video: videoSettings(env, cores, memoryBytes),
  };
  const chromiumPath = text(env, "RELSPOT_CHROMIUM_PATH");
  if (chromiumPath !== undefined) config.chromiumPath = chromiumPath;
  return config;
}
