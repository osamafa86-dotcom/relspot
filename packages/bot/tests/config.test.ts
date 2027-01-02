import path from "node:path";
import { describe, expect, it } from "vitest";
import { BotConfigError, loadBotConfig } from "../src/config.ts";

const base = { RELSPOT_BOT_TOKEN: "123:ABC", RELSPOT_ADMIN_IDS: "12, 34" };
const load = (env: Record<string, string> = {}, machine = { renderConcurrency: 3 }) =>
  loadBotConfig({ ...base, ...env }, machine);
const bad = (env: Record<string, string>): string => {
  try {
    load(env);
    return "";
  } catch (error) {
    if (!(error instanceof BotConfigError)) throw error;
    return error.message;
  }
};

describe("loadBotConfig", () => {
  it("reads the token and the admins, and fills every other setting with its default", () => {
    const config = load();
    expect(config).toMatchObject({
      token: "123:ABC",
      adminIds: [12, 34],
      telegram: { apiRoot: "https://api.telegram.org", downloadTimeoutMs: 300_000 },
      defaultSizes: ["9:16", "1:1"],
      pendingTextMs: 600_000,
      albumWaitMs: 1500,
      fitAttempts: 2,
      queueSlots: 3,
      snapshotEdge: 1568,
      claude: {
        models: { understand: "claude-opus-5-6", edit: "claude-opus-5-6", texts: "claude-opus-5-6" },
        effort: { understand: "high", edit: "high", texts: "high" },
        timeoutMs: 120_000,
      },
      storage: { budgetPct: 70, retentionDays: 30 },
    });
    expect(config.platforms.map((p) => p.id)).toEqual(["x", "instagram", "facebook", "telegram"]);
    expect(config.telegram.filesDir).toBeUndefined();
    expect(config.storage.minFreeBytes).toBeUndefined();
    expect(path.isAbsolute(config.dataDir)).toBe(true);
    expect(path.basename(config.dataDir)).toBe("data");
  });

  it("derives the queue's slots from the renderer and lets a setting fix them", () => {
    expect(load({}, { renderConcurrency: 8 }).queueSlots).toBe(8);
    // A colleague's request gives its stills while the clip of the first is made, on a small machine too.
    expect(load({}, { renderConcurrency: 1 }).queueSlots).toBe(2);
    expect(load({ RELSPOT_QUEUE_SLOTS: "2" }, { renderConcurrency: 8 }).queueSlots).toBe(2);
    expect(bad({ RELSPOT_QUEUE_SLOTS: "0" })).toContain("RELSPOT_QUEUE_SLOTS");
  });

  it("takes every setting from the environment", () => {
    const config = load({
      RELSPOT_DATA_DIR: "/srv/relspot-data",
      RELSPOT_TG_API_ROOT: "http://tg-api:8081/",
      RELSPOT_TG_FILES_DIR: "/srv/tg-files",
      RELSPOT_MODEL_UNDERSTAND: "claude-fable-5-2",
      RELSPOT_EFFORT_TEXTS: "low",
      RELSPOT_CLAUDE_TIMEOUT_MS: "300000",
      RELSPOT_PLATFORMS: "telegram, x",
      RELSPOT_DEFAULT_SIZES: "4:5,16:9",
      RELSPOT_PENDING_TEXT_MINUTES: "3",
      RELSPOT_ALBUM_WAIT_MS: "800",
      RELSPOT_FIT_ATTEMPTS: "4",
      RELSPOT_SNAPSHOT_EDGE: "1024",
      RELSPOT_DISK_BUDGET_PCT: "50",
      RELSPOT_RETENTION_DAYS: "7",
      RELSPOT_MIN_FREE_MB: "2048",
    });
    expect(config).toMatchObject({
      dataDir: "/srv/relspot-data",
      telegram: { apiRoot: "http://tg-api:8081", filesDir: "/srv/tg-files" },
      defaultSizes: ["4:5", "16:9"],
      pendingTextMs: 180_000,
      albumWaitMs: 800,
      fitAttempts: 4,
      snapshotEdge: 1024,
      storage: { budgetPct: 50, retentionDays: 7, minFreeBytes: 2048 * 1024 * 1024 },
    });
    expect(config.claude.models.understand).toBe("claude-fable-5-2");
    expect(config.claude.models.edit).toBe("claude-opus-5-6");
    expect(config.claude.effort.texts).toBe("low");
    expect(config.claude.timeoutMs).toBe(300_000);
    expect(config.platforms.map((p) => p.id)).toEqual(["telegram", "x"]);
  });

  it("refuses a bad value by the name of its variable", () => {
    expect(bad({ RELSPOT_BOT_TOKEN: "" })).toContain("RELSPOT_BOT_TOKEN");
    expect(bad({ RELSPOT_BOT_TOKEN: "  " })).toContain("RELSPOT_BOT_TOKEN");
    expect(bad({ RELSPOT_ADMIN_IDS: "12,abc" })).toContain("RELSPOT_ADMIN_IDS");
    expect(bad({ RELSPOT_ADMIN_IDS: " " })).toContain("RELSPOT_ADMIN_IDS");
    expect(bad({ RELSPOT_ADMIN_IDS: "12,-5" })).toContain("RELSPOT_ADMIN_IDS");
    expect(bad({ RELSPOT_ADMIN_IDS: "12,1.5" })).toContain("RELSPOT_ADMIN_IDS");
    expect(bad({ RELSPOT_DEFAULT_SIZES: "3:2" })).toContain("RELSPOT_DEFAULT_SIZES");
    expect(bad({ RELSPOT_DEFAULT_SIZES: "," })).toContain("RELSPOT_DEFAULT_SIZES");
    expect(bad({ RELSPOT_PLATFORMS: "x,myspace" })).toContain("myspace");
    expect(bad({ RELSPOT_PLATFORMS: "x,myspace" })).toContain("RELSPOT_PLATFORMS");
    expect(bad({ RELSPOT_EFFORT_EDIT: "extreme" })).toContain("RELSPOT_EFFORT_EDIT");
    expect(bad({ RELSPOT_DISK_BUDGET_PCT: "0" })).toContain("RELSPOT_DISK_BUDGET_PCT");
    expect(bad({ RELSPOT_DISK_BUDGET_PCT: "101" })).toContain("RELSPOT_DISK_BUDGET_PCT");
    expect(bad({ RELSPOT_TG_API_ROOT: "tg-api:8081" })).toContain("RELSPOT_TG_API_ROOT");
    expect(bad({ RELSPOT_PENDING_TEXT_MINUTES: "soon" })).toContain("RELSPOT_PENDING_TEXT_MINUTES");
  });

  it("reads the provider from the settings, and refuses gemini without its key", () => {
    expect(load()).toMatchObject({ ai: "claude", aiName: "Claude" });
    const gemini = load({ RELSPOT_AI_PROVIDER: "Gemini", GEMINI_API_KEY: "k" });
    expect(gemini).toMatchObject({
      ai: "gemini",
      aiName: "Gemini",
      gemini: {
        model: "gemini-flash-latest",
        designModel: "gemini-flash-latest",
        timeoutMs: 120_000,
        baseUrl: "https://generativelanguage.googleapis.com",
      },
    });
    expect(
      load({
        RELSPOT_AI_PROVIDER: "gemini",
        GEMINI_API_KEY: "k",
        RELSPOT_GEMINI_MODEL: "gemini-pro-latest",
        RELSPOT_GEMINI_TIMEOUT_MS: "300000",
        RELSPOT_GEMINI_BASE_URL: "http://127.0.0.1:9911/",
      }).gemini,
    ).toEqual({
      model: "gemini-pro-latest",
      designModel: "gemini-pro-latest",
      timeoutMs: 300_000,
      baseUrl: "http://127.0.0.1:9911",
    });

    expect(bad({ RELSPOT_AI_PROVIDER: "gemini" })).toContain("GEMINI_API_KEY");
    expect(bad({ RELSPOT_AI_PROVIDER: "gemini", GEMINI_API_KEY: "  " })).toContain("GEMINI_API_KEY");
    expect(bad({ RELSPOT_AI_PROVIDER: "gpt" })).toContain("RELSPOT_AI_PROVIDER");
    expect(
      bad({ RELSPOT_AI_PROVIDER: "gemini", GEMINI_API_KEY: "k", RELSPOT_GEMINI_BASE_URL: "x" }),
    ).toContain("RELSPOT_GEMINI_BASE_URL");
    // The key itself is no part of the settings object: it cannot be logged with them.
    expect(JSON.stringify(gemini)).not.toContain('"k"');
  });

  it("takes the renderer service's address, and refuses one that is not http", () => {
    expect(load().rendererUrl).toBeUndefined();
    expect(load({ RELSPOT_RENDERER_URL: "http://renderer:8080/" }).rendererUrl).toBe("http://renderer:8080");
    expect(bad({ RELSPOT_RENDERER_URL: "renderer:8080" })).toContain("RELSPOT_RENDERER_URL");
  });

  it("drops repeated admins, sizes and platforms", () => {
    const config = load({
      RELSPOT_ADMIN_IDS: "12,12,34",
      RELSPOT_DEFAULT_SIZES: "1:1,1:1",
      RELSPOT_PLATFORMS: "x,x",
    });
    expect(config.adminIds).toEqual([12, 34]);
    expect(config.defaultSizes).toEqual(["1:1"]);
    expect(config.platforms.map((p) => p.id)).toEqual(["x"]);
  });

  it("has no archive unless a bucket is named, and then needs both keys", () => {
    const keys = {
      RELSPOT_S3_ACCESS_KEY_ID: "AKIATEST",
      RELSPOT_S3_SECRET_ACCESS_KEY: "s3-secret-of-a-test",
    };
    expect(load().archive).toBeUndefined();
    // The keys alone turn nothing on.
    expect(load(keys).archive).toBeUndefined();
    expect(load({ RELSPOT_S3_BUCKET: " team-archive ", ...keys }).archive).toEqual({
      region: "auto",
      bucket: "team-archive",
      prefix: "",
      accessKeyId: "AKIATEST",
      secretAccessKey: "s3-secret-of-a-test",
      pathStyle: false,
    });
    expect(bad({ RELSPOT_S3_BUCKET: "team-archive", RELSPOT_S3_ACCESS_KEY_ID: "AKIATEST" })).toContain(
      "RELSPOT_S3_SECRET_ACCESS_KEY",
    );
    expect(bad({ RELSPOT_S3_BUCKET: "team-archive", RELSPOT_S3_SECRET_ACCESS_KEY: "s" })).toContain(
      "RELSPOT_S3_ACCESS_KEY_ID",
    );
  });

  it("reads where the archive answers, its region, its prefix and how the bucket is named", () => {
    const on = {
      RELSPOT_S3_BUCKET: "team-archive",
      RELSPOT_S3_ACCESS_KEY_ID: "AKIATEST",
      RELSPOT_S3_SECRET_ACCESS_KEY: "s3-secret-of-a-test",
    };
    expect(
      load({
        ...on,
        RELSPOT_S3_ENDPOINT: "https://s3.example.com/",
        RELSPOT_S3_REGION: "eu-central-1",
        RELSPOT_S3_PREFIX: "/relspot/team",
      }).archive,
    ).toMatchObject({
      endpoint: "https://s3.example.com",
      region: "eu-central-1",
      prefix: "relspot/team/",
      // A storage at an address of its own is asked by path.
      pathStyle: true,
    });
    expect(load({ ...on, RELSPOT_S3_PREFIX: "team/" }).archive?.prefix).toBe("team/");
    const off = load({ ...on, RELSPOT_S3_ENDPOINT: "https://s3.example.com", RELSPOT_S3_PATH_STYLE: "off" });
    expect(off.archive?.pathStyle).toBe(false);
    expect(load({ ...on, RELSPOT_S3_PATH_STYLE: "on" }).archive?.pathStyle).toBe(true);
    expect(bad({ ...on, RELSPOT_S3_ENDPOINT: "s3.example.com" })).toContain("RELSPOT_S3_ENDPOINT");
    expect(bad({ ...on, RELSPOT_S3_PATH_STYLE: "maybe" })).toContain("RELSPOT_S3_PATH_STYLE");
    expect(bad({ ...on, RELSPOT_S3_PATH_STYLE: "maybe" })).not.toContain("s3-secret-of-a-test");
  });

  it("never repeats the token in a refusal", () => {
    expect(bad({ RELSPOT_ADMIN_IDS: "x" })).not.toContain("123:ABC");
    expect(bad({ RELSPOT_BOT_TOKEN: "123:ABC", RELSPOT_QUEUE_SLOTS: "x" })).not.toContain("123:ABC");
  });

  it("limits a montage's length only where a length is set", () => {
    expect(load().montage).toEqual({
      maxFiles: 60,
      maxBytes: 6000 * 1024 * 1024,
      maxFootageSec: 3600,
      aiTimeoutMs: 600_000,
    });
    expect(load({ RELSPOT_MONTAGE_MAX_SECONDS: "7200" }).montage.maxSec).toBe(7200);
    expect(bad({ RELSPOT_MONTAGE_MAX_SECONDS: "5" })).toContain("RELSPOT_MONTAGE_MAX_SECONDS");
  });

  it("reads how voice messages are written out and texts read aloud: the models, the limits, the address", () => {
    expect(load().voice).toEqual({
      model: "scribe_v3",
      maxSeconds: 300,
      timeoutMs: 120_000,
      baseUrl: "https://api.elevenlabs.io",
      speechModel: "eleven_v4",
      speechMaxChars: 3000,
      speechTimeoutMs: 180_000,
    });
    expect(
      load({
        RELSPOT_VOICE_MODEL: "scribe_v2",
        RELSPOT_VOICE_MAX_SECONDS: "90",
        RELSPOT_VOICE_TIMEOUT_MS: "45000",
        RELSPOT_SPEECH_MODEL: "eleven_v5",
        RELSPOT_SPEECH_MAX_CHARS: "900",
        RELSPOT_SPEECH_TIMEOUT_MS: "60000",
        RELSPOT_ELEVENLABS_BASE_URL: "https://api.eu.residency.elevenlabs.io/",
      }).voice,
    ).toEqual({
      model: "scribe_v2",
      maxSeconds: 90,
      timeoutMs: 45_000,
      baseUrl: "https://api.eu.residency.elevenlabs.io",
      speechModel: "eleven_v5",
      speechMaxChars: 900,
      speechTimeoutMs: 60_000,
    });
    expect(bad({ RELSPOT_ELEVENLABS_BASE_URL: "elevenlabs" })).toContain("RELSPOT_ELEVENLABS_BASE_URL");
    expect(bad({ RELSPOT_VOICE_MAX_SECONDS: "0" })).toContain("RELSPOT_VOICE_MAX_SECONDS");
    expect(bad({ RELSPOT_VOICE_TIMEOUT_MS: "10" })).toContain("RELSPOT_VOICE_TIMEOUT_MS");
    expect(bad({ RELSPOT_SPEECH_MAX_CHARS: "0" })).toContain("RELSPOT_SPEECH_MAX_CHARS");
  });
});
