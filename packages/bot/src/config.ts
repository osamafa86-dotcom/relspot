import path from "node:path";
import { SIZE_IDS, type SizeId } from "@relspot/core";
import { PriceError, type Prices, parsePrices } from "./ai/prices.ts";
import { type NamedRoute, parseRoute, parseRoutes, RouteError } from "./ai/routes.ts";
import { AI_PROVIDERS, type AiProvider, type AiStep, type ClaudeStep } from "./ai/steps.ts";
import { PLATFORMS, type Platform } from "./platforms.ts";

export { AI_PROVIDERS, type AiProvider, type AiStep, CLAUDE_STEPS, type ClaudeStep } from "./ai/steps.ts";

/** The services known by their address. Another is called by its host. */
const SERVICES: readonly [RegExp, string][] = [
  [/(^|\.)openrouter\.ai$/, "OpenRouter"],
  [/(^|\.)openai\.com$/, "OpenAI"],
  [/(^|\.)deepseek\.com$/, "DeepSeek"],
  [/(^|\.)x\.ai$/, "xAI"],
  [/(^|\.)aliyuncs\.com$/, "Qwen"],
];

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export interface BotConfig {
  /** The bot's Telegram token. A secret: it never appears in a log line or an error message. */
  token: string;
  /** Telegram ids of the admins. They are always allowed and decide who else is. */
  adminIds: number[];
  /** Where the database and the jobs' files live. */
  dataDir: string;
  telegram: {
    /** Root of the Bot API: Telegram's own, or a local Bot API server. */
    apiRoot: string;
    /** Set when a local Bot API server hands out paths on this disk: files are copied from under it. */
    filesDir?: string;
    /** How long one file may take to come from Telegram's cloud. */
    downloadTimeoutMs: number;
  };
  /** The provider that does every step nobody else was named or chosen for. */
  ai: AiProvider;
  /** Its name as editors and admins are told it. */
  aiName: string;
  /** Every provider's name. */
  aiNames: Record<AiProvider, string>;
  /** The providers that have a key. */
  aiKeys: AiProvider[];
  /** Whom the settings name for a step, whatever an admin chooses in the chat. */
  aiRoutes: ReadonlyMap<AiStep, NamedRoute>;
  /** Who is asked when a step's provider is out of order. Unset: another that has a key. */
  aiFallback?: NamedRoute | "off";
  /** Prices of models that are not in the bot's own table, or have changed since. */
  aiPrices: Prices;
  /** Used when `ai` is "gemini". The key is not kept here: GEMINI_API_KEY is read where the client is made. */
  gemini: {
    model: string;
    /** The model that designs. Unless one is named, the model of the other steps. */
    designModel: string;
    /** The time one request may take. */
    timeoutMs: number;
    /** Root of the API, without a trailing slash. */
    baseUrl: string;
  };
  /**
   * Any service that takes OpenAI's form of a request, OpenRouter unless another is named.
   * The key is not kept here: OPENAI_API_KEY is read where the client is made.
   */
  openai: {
    name: string;
    /** Empty when the service is not in use. */
    model: string;
    /** The time one request may take. */
    timeoutMs: number;
    /** Root of the API, without a trailing slash. */
    baseUrl: string;
  };
  claude: {
    models: Record<ClaudeStep, string>;
    effort: Record<ClaudeStep, Effort>;
    /** The time one request to Claude may take. */
    timeoutMs: number;
  };
  /** The conversation: an editor writes to the bot in plain words, and it answers and acts. */
  chat: {
    /** Off: every message is handled by its place alone, as before there was a conversation. */
    enabled: boolean;
    /** How many times the model is asked in one turn: once, and again after actions it asked for. */
    rounds: number;
    /** How many earlier turns of the chat the model is shown. */
    memory: number;
    /** The time one request of the conversation may take. */
    timeoutMs: number;
    /** How long a turn waits for a request that is on its way before the next thing asked of it. */
    waitMs: number;
  };
  /**
   * Voice messages: a service writes out what was said, and the words are handled as if
   * typed. The service's key is not kept here: without one the bot says voice is not set up.
   */
  voice: {
    /** The service's model that writes speech out. */
    model: string;
    /** A longer voice message is turned away before it is fetched. */
    maxSeconds: number;
    /** The time one transcription may take. */
    timeoutMs: number;
    /** Root of the service's API. */
    baseUrl: string;
    /** The service's model that reads a text aloud. It has to know the phonetic alphabet. */
    speechModel: string;
    /** The time one reading may take. */
    speechTimeoutMs: number;
    /** A longer text is not read aloud. */
    speechMaxChars: number;
  };
  /**
   * Google Drive, whose links a montage's material may come from. The key is not kept here:
   * without one the bot says that Drive is not set up.
   */
  drive: {
    /** Root of Google's API. */
    baseUrl: string;
  };
  /** The designer: the step that writes a template for one request. */
  design: {
    /** How many times a design is sent back to be corrected after its check. */
    rounds: number;
    /** How many files a design may be, and how many bytes. */
    maxFiles: number;
    maxBytes: number;
    /** The time one request to the designer may take, and the most it may write. */
    timeoutMs: number;
    maxTokens: number;
  };
  /** Several clips cut into one video. */
  montage: {
    /** The most one montage may be made of: files, their bytes together, and their length together. */
    maxFiles: number;
    maxBytes: number;
    maxFootageSec: number;
    /** The longest video it may become. Unset means that the material decides, and the editor. */
    maxSec?: number;
    /** The time one request about footage, a story or a change of the cut may take. */
    aiTimeoutMs: number;
  };
  /** Where the renderer service answers. Unset means the renderer runs inside this process. */
  rendererUrl?: string;
  /** A file the bot writes the time into while it listens, for a health check. Unset means none. */
  heartbeatFile?: string;
  /** Days a daily backup of the database is kept. */
  backupKeepDays: number;
  /** The platforms a delivery carries a post text for, in order. */
  platforms: Platform[];
  /** Sizes proposed when the editor names none. */
  defaultSizes: SizeId[];
  /** How long media sent without text waits for its text. */
  pendingTextMs: number;
  /** What people call the bot by in a group, beside its @name. */
  groupNames: string[];
  /** How long the bot waits for the rest of an album, or of a text Telegram split. */
  albumWaitMs: number;
  /** How many times the bot asks for a shorter text when it does not fit the design. */
  fitAttempts: number;
  /**
   * How many jobs are in work at the same time. At least two: the renderer makes clips one
   * after another by itself, and a second request shows its stills while the first's is made.
   */
  queueSlots: number;
  /** The time zone the editors read dates in. */
  timeZone: string;
  /** Longer edge of the snapshot Claude sees of each picture. */
  snapshotEdge: number;
  storage: {
    /** Share of the data disk the jobs' files may fill. */
    budgetPct: number;
    /** Days a finished job keeps its media. */
    retentionDays: number;
    /** Free space below which no new request is accepted. Unset means 5% of the disk. */
    minFreeBytes?: number;
  };
  /**
   * The permanent archive, an S3-compatible bucket. Unset means there is none. Both keys
   * are secrets: they never appear in a log line or an error message.
   */
  archive?: {
    /** Where the storage answers. Unset means Amazon's own, by region. */
    endpoint?: string;
    region: string;
    bucket: string;
    /** Put before every key: empty, or ending in a slash. */
    prefix: string;
    accessKeyId: string;
    secretAccessKey: string;
    /** The bucket is named in the path, not in the host name. */
    pathStyle: boolean;
  };
}

export class BotConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BotConfigError";
  }
}

const MB = 1024 ** 2;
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
    throw new BotConfigError(`${name} must be a whole number ${range}, got "${raw}"`);
  }
  return value;
}

/** A comma-separated list without its blanks and repeats. Undefined when the variable is unset. */
function list(env: Env, name: string): string[] | undefined {
  const raw = text(env, name);
  if (raw === undefined) return undefined;
  const items = raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
  if (items.length === 0) throw new BotConfigError(`${name} names nothing`);
  return [...new Set(items)];
}

/** A setting that is on or off. */
function flag(env: Env, name: string, fallback: boolean): boolean {
  const raw = text(env, name)?.toLowerCase();
  if (raw === undefined) return fallback;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  throw new BotConfigError(`${name} must be on or off, got "${raw}"`);
}

/** The archive's settings. RELSPOT_S3_BUCKET turns it on, and then both keys are required. */
function archive(env: Env): BotConfig["archive"] {
  const bucket = text(env, "RELSPOT_S3_BUCKET");
  if (bucket === undefined) return undefined;
  const key = (name: string): string => {
    const value = text(env, name);
    if (value === undefined) throw new BotConfigError(`${name} is required when RELSPOT_S3_BUCKET is set`);
    return value;
  };
  const endpoint = text(env, "RELSPOT_S3_ENDPOINT")?.replace(/\/+$/, "");
  if (endpoint !== undefined && !/^https?:\/\/[^/]/.test(endpoint)) {
    throw new BotConfigError("RELSPOT_S3_ENDPOINT must be an http or https address");
  }
  // Keys never start with a slash, and a prefix is a folder: it ends in one.
  const prefix = (text(env, "RELSPOT_S3_PREFIX") ?? "").replace(/^\/+|\/+$/g, "");
  return {
    ...(endpoint === undefined ? {} : { endpoint }),
    region: text(env, "RELSPOT_S3_REGION") ?? "auto",
    bucket,
    prefix: prefix === "" ? "" : `${prefix}/`,
    accessKeyId: key("RELSPOT_S3_ACCESS_KEY_ID"),
    secretAccessKey: key("RELSPOT_S3_SECRET_ACCESS_KEY"),
    // A storage at an address of its own is asked by path unless the setting says otherwise.
    pathStyle: flag(env, "RELSPOT_S3_PATH_STYLE", endpoint !== undefined),
  };
}

function perStep<T>(read: (suffix: string, step: ClaudeStep) => T): Record<ClaudeStep, T> {
  return {
    understand: read("UNDERSTAND", "understand"),
    edit: read("EDIT", "edit"),
    texts: read("TEXTS", "texts"),
    design: read("DESIGN", "design"),
    chat: read("CHAT", "chat"),
    footage: read("FOOTAGE", "footage"),
    story: read("STORY", "story"),
    recut: read("RECUT", "recut"),
    translate: read("TRANSLATE", "translate"),
    review: read("REVIEW", "review"),
  };
}

/**
 * Builds the bot's settings from the environment. Every operational limit is a setting;
 * `machine.renderConcurrency` is how many renders the renderer runs at once on this machine.
 */
export function loadBotConfig(env: Env, machine: { renderConcurrency: number }): BotConfig {
  const token = text(env, "RELSPOT_BOT_TOKEN");
  if (token === undefined) throw new BotConfigError("RELSPOT_BOT_TOKEN is not set");

  const adminIds = (list(env, "RELSPOT_ADMIN_IDS") ?? []).map((raw) => {
    const id = Number(raw);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new BotConfigError(`RELSPOT_ADMIN_IDS must hold Telegram user ids, got "${raw}"`);
    }
    return id;
  });
  if (adminIds.length === 0) throw new BotConfigError("RELSPOT_ADMIN_IDS must name at least one admin");

  const apiRoot = (text(env, "RELSPOT_TG_API_ROOT") ?? "https://api.telegram.org").replace(/\/+$/, "");
  if (!/^https?:\/\/[^/]+/.test(apiRoot)) {
    throw new BotConfigError("RELSPOT_TG_API_ROOT must be an http or https address");
  }

  const defaultSizes = (list(env, "RELSPOT_DEFAULT_SIZES") ?? ["9:16", "1:1"]).map((raw) => {
    const size = SIZE_IDS.find((id) => id === raw);
    if (size === undefined) {
      throw new BotConfigError(`RELSPOT_DEFAULT_SIZES knows ${SIZE_IDS.join(", ")}, got "${raw}"`);
    }
    return size;
  });

  const platforms = (list(env, "RELSPOT_PLATFORMS") ?? ["x", "instagram", "facebook", "telegram"]).map(
    (id) => {
      const platform = PLATFORMS[id];
      if (platform === undefined) {
        const known = Object.keys(PLATFORMS).join(", ");
        throw new BotConfigError(`RELSPOT_PLATFORMS knows ${known}, got "${id}"`);
      }
      return platform;
    },
  );

  const timeZone = text(env, "RELSPOT_TIME_ZONE") ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone });
  } catch {
    throw new BotConfigError(
      `RELSPOT_TIME_ZONE must be a time zone such as Asia/Riyadh or Europe/Istanbul, got "${timeZone}"`,
    );
  }

  const aiRaw = text(env, "RELSPOT_AI_PROVIDER") ?? "claude";
  const ai = AI_PROVIDERS.find((provider) => provider === aiRaw.toLowerCase());
  if (ai === undefined) {
    throw new BotConfigError(`RELSPOT_AI_PROVIDER must be one of ${AI_PROVIDERS.join(", ")}, got "${aiRaw}"`);
  }
  const keyNames = { claude: "ANTHROPIC_API_KEY", gemini: "GEMINI_API_KEY", openai: "OPENAI_API_KEY" };
  const aiKeys = AI_PROVIDERS.filter(
    (provider) =>
      text(env, keyNames[provider]) !== undefined ||
      // Claude's client can find its credential elsewhere: when it is asked for, it is believed to have one.
      (provider === "claude" && (ai === "claude" || text(env, "ANTHROPIC_AUTH_TOKEN") !== undefined)),
  );
  if (!aiKeys.includes(ai)) {
    throw new BotConfigError(`${keyNames[ai]} is not set (RELSPOT_AI_PROVIDER is ${ai})`);
  }
  /** A setting that names providers and models, each with a key. */
  const routed = <T>(name: string, read: (raw: string) => T, providers: (value: T) => AiProvider[]): T => {
    try {
      const value = read(text(env, name) ?? "");
      for (const provider of providers(value)) {
        if (aiKeys.includes(provider)) continue;
        throw new BotConfigError(`${name} names ${provider}, and ${keyNames[provider]} is not set`);
      }
      return value;
    } catch (error) {
      if (error instanceof RouteError || error instanceof PriceError) {
        throw new BotConfigError(`${name}: ${error.message}`);
      }
      throw error;
    }
  };
  const aiRoutes = routed("RELSPOT_AI_ROUTES", parseRoutes, (routes) =>
    [...routes.values()].map((route) => route.provider),
  );
  if (aiRoutes.get("listen")?.provider === "claude") {
    throw new BotConfigError(
      "RELSPOT_AI_ROUTES: Claude does not hear; listen=gemini or a service whose model does",
    );
  }
  const aiFallback = routed(
    "RELSPOT_AI_FALLBACK",
    (raw) => (raw === "" ? undefined : raw.toLowerCase() === "off" ? ("off" as const) : parseRoute(raw)),
    (route) => (route === undefined || route === "off" ? [] : [route.provider]),
  );
  const openaiBaseUrl = (text(env, "RELSPOT_OPENAI_BASE_URL") ?? "https://openrouter.ai/api/v1").replace(
    /\/+$/,
    "",
  );
  if (!/^https?:\/\/[^/]/.test(openaiBaseUrl)) {
    throw new BotConfigError("RELSPOT_OPENAI_BASE_URL must be an http or https address");
  }
  const openaiHost = new URL(openaiBaseUrl).hostname;
  const openaiModel = text(env, "RELSPOT_OPENAI_MODEL") ?? "";
  if (aiKeys.includes("openai") && openaiModel === "") {
    throw new BotConfigError("RELSPOT_OPENAI_MODEL is required when OPENAI_API_KEY is set");
  }
  const aiNames = {
    claude: "Claude",
    gemini: "Gemini",
    openai: SERVICES.find(([host]) => host.test(openaiHost))?.[1] ?? openaiHost,
  };
  const geminiBaseUrl = (
    text(env, "RELSPOT_GEMINI_BASE_URL") ?? "https://generativelanguage.googleapis.com"
  ).replace(/\/+$/, "");
  if (!/^https?:\/\//.test(geminiBaseUrl)) {
    throw new BotConfigError("RELSPOT_GEMINI_BASE_URL must be an http or https address");
  }

  const voiceBaseUrl = (text(env, "RELSPOT_ELEVENLABS_BASE_URL") ?? "https://api.elevenlabs.io").replace(
    /\/+$/,
    "",
  );
  if (!/^https?:\/\//.test(voiceBaseUrl)) {
    throw new BotConfigError("RELSPOT_ELEVENLABS_BASE_URL must be an http or https address");
  }

  const driveBaseUrl = (text(env, "RELSPOT_GOOGLE_DRIVE_BASE_URL") ?? "https://www.googleapis.com").replace(
    /\/+$/,
    "",
  );
  if (!/^https?:\/\//.test(driveBaseUrl)) {
    throw new BotConfigError("RELSPOT_GOOGLE_DRIVE_BASE_URL must be an http or https address");
  }

  // An alias Google keeps pointed at its current fast model: it answers on any key.
  const geminiModel = text(env, "RELSPOT_GEMINI_MODEL") ?? "gemini-flash-latest";
  const config: BotConfig = {
    token,
    adminIds,
    ai,
    aiName: aiNames[ai],
    aiNames,
    aiKeys,
    aiRoutes,
    ...(aiFallback === undefined ? {} : { aiFallback }),
    aiPrices: routed("RELSPOT_AI_PRICES", parsePrices, () => []),
    openai: {
      name: aiNames.openai,
      model: openaiModel,
      timeoutMs: integer(env, "RELSPOT_OPENAI_TIMEOUT_MS", 180_000, 1000),
      baseUrl: openaiBaseUrl,
    },
    montage: {
      maxFiles: integer(env, "RELSPOT_MONTAGE_MAX_FILES", 60, 1, 500),
      maxBytes: integer(env, "RELSPOT_MONTAGE_MAX_MB", 6000, 1) * MB,
      maxFootageSec: integer(env, "RELSPOT_MONTAGE_MAX_FOOTAGE_MINUTES", 60, 1) * 60,
      aiTimeoutMs: integer(env, "RELSPOT_MONTAGE_AI_TIMEOUT_MS", 600_000, 1000),
    },
    gemini: {
      model: geminiModel,
      designModel: text(env, "RELSPOT_GEMINI_DESIGN_MODEL") ?? geminiModel,
      timeoutMs: integer(env, "RELSPOT_GEMINI_TIMEOUT_MS", 120_000, 1000),
      baseUrl: geminiBaseUrl,
    },
    dataDir: path.resolve(text(env, "RELSPOT_DATA_DIR") ?? path.join(repoRoot, "data")),
    telegram: { apiRoot, downloadTimeoutMs: integer(env, "RELSPOT_DOWNLOAD_TIMEOUT_MS", 300_000, 1000) },
    claude: {
      // Designing is the hardest thing asked: it goes to the most capable model.
      models: perStep(
        (suffix, step) =>
          text(env, `RELSPOT_MODEL_${suffix}`) ??
          (step === "design" ? "claude-fable-5-2" : "claude-opus-5-6"),
      ),
      // A conversation is answered while the editor waits: it thinks less than the steps
      // that write a design.
      effort: perStep((suffix, step) => {
        const name = `RELSPOT_EFFORT_${suffix}`;
        const quick = step === "chat" || step === "footage" || step === "recut";
        const raw = text(env, name) ?? (quick ? "medium" : "high");
        const effort = EFFORTS.find((level) => level === raw);
        if (effort === undefined) {
          throw new BotConfigError(`${name} must be one of ${EFFORTS.join(", ")}, got "${raw}"`);
        }
        return effort;
      }),
      timeoutMs: integer(env, "RELSPOT_CLAUDE_TIMEOUT_MS", 120_000, 1000),
    },
    chat: {
      enabled: flag(env, "RELSPOT_CHAT", true),
      rounds: integer(env, "RELSPOT_CHAT_ROUNDS", 4, 1, 10),
      memory: integer(env, "RELSPOT_CHAT_MEMORY", 12, 0, 100),
      timeoutMs: integer(env, "RELSPOT_CHAT_TIMEOUT_MS", 60_000, 1000),
      waitMs: integer(env, "RELSPOT_CHAT_WAIT_SECONDS", 120, 0, 3600) * 1000,
    },
    voice: {
      model: text(env, "RELSPOT_VOICE_MODEL") ?? "scribe_v3",
      maxSeconds: integer(env, "RELSPOT_VOICE_MAX_SECONDS", 300, 1, 3600),
      timeoutMs: integer(env, "RELSPOT_VOICE_TIMEOUT_MS", 120_000, 1000),
      baseUrl: voiceBaseUrl,
      speechModel: text(env, "RELSPOT_SPEECH_MODEL") ?? "eleven_v4",
      speechTimeoutMs: integer(env, "RELSPOT_SPEECH_TIMEOUT_MS", 180_000, 1000),
      speechMaxChars: integer(env, "RELSPOT_SPEECH_MAX_CHARS", 3000, 50, 20_000),
    },
    drive: { baseUrl: driveBaseUrl },
    design: {
      rounds: integer(env, "RELSPOT_DESIGN_ROUNDS", 3, 0, 10),
      maxFiles: integer(env, "RELSPOT_DESIGN_MAX_FILES", 12, 2, 40),
      maxBytes: integer(env, "RELSPOT_DESIGN_MAX_KB", 256, 1, 4096) * 1024,
      timeoutMs: integer(env, "RELSPOT_DESIGN_TIMEOUT_MS", 600_000, 1000),
      maxTokens: integer(env, "RELSPOT_DESIGN_MAX_TOKENS", 32_000, 1024),
    },
    platforms,
    defaultSizes,
    pendingTextMs: integer(env, "RELSPOT_PENDING_TEXT_MINUTES", 10, 1) * 60_000,
    groupNames: (text(env, "RELSPOT_GROUP_NAMES") ?? "يا بوت")
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name !== ""),
    albumWaitMs: integer(env, "RELSPOT_ALBUM_WAIT_MS", 1500, 100),
    fitAttempts: integer(env, "RELSPOT_FIT_ATTEMPTS", 2, 0),
    queueSlots: integer(env, "RELSPOT_QUEUE_SLOTS", Math.max(2, machine.renderConcurrency), 1),
    backupKeepDays: integer(env, "RELSPOT_BACKUP_KEEP_DAYS", 7, 1),
    timeZone,
    snapshotEdge: integer(env, "RELSPOT_SNAPSHOT_EDGE", 1568, 256),
    storage: {
      budgetPct: integer(env, "RELSPOT_DISK_BUDGET_PCT", 70, 1, 100),
      retentionDays: integer(env, "RELSPOT_RETENTION_DAYS", 30, 1),
    },
  };
  const rendererUrl = text(env, "RELSPOT_RENDERER_URL")?.replace(/\/+$/, "");
  if (rendererUrl !== undefined) {
    if (!/^https?:\/\//.test(rendererUrl)) {
      throw new BotConfigError("RELSPOT_RENDERER_URL must be an http or https address");
    }
    config.rendererUrl = rendererUrl;
  }
  const heartbeatFile = text(env, "RELSPOT_HEARTBEAT_FILE");
  if (heartbeatFile !== undefined) config.heartbeatFile = path.resolve(heartbeatFile);
  const filesDir = text(env, "RELSPOT_TG_FILES_DIR");
  if (filesDir !== undefined) config.telegram.filesDir = path.resolve(filesDir);
  const archived = archive(env);
  if (archived !== undefined) config.archive = archived;
  if (text(env, "RELSPOT_MONTAGE_MAX_SECONDS") !== undefined)
    config.montage.maxSec = integer(env, "RELSPOT_MONTAGE_MAX_SECONDS", 0, 10);
  const minFreeMb = text(env, "RELSPOT_MIN_FREE_MB");
  if (minFreeMb !== undefined) config.storage.minFreeBytes = integer(env, "RELSPOT_MIN_FREE_MB", 0, 1) * MB;
  return config;
}
