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
}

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

  const roots = text(env, "RELSPOT_TEMPLATE_ROOTS")
    ?.split(path.delimiter)
    .map((dir) => dir.trim())
    .filter((dir) => dir !== "") ?? [path.join(repoRoot, "templates")];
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
  };
  const chromiumPath = text(env, "RELSPOT_CHROMIUM_PATH");
  if (chromiumPath !== undefined) config.chromiumPath = chromiumPath;
  return config;
}
