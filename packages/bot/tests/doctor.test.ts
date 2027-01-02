import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it, onTestFinished } from "vitest";
import { ArchiveError } from "../src/archive.ts";
import { type Check, type DoctorOptions, diagnose, main } from "../src/doctor.ts";
import { M } from "../src/messages.ts";
import { SCHEMA_VERSION } from "../src/store/schema.ts";
import { Store } from "../src/store/store.ts";
import { VERSION } from "../src/version.ts";
import { testTone } from "../src/voice.ts";
import { claudeServer, geminiServer, openAiServer } from "./helpers/ai-servers.ts";
import { FakeArchive } from "./helpers/fake-archive.ts";
import { ACCOUNT, fakeDrive } from "./helpers/fake-drive.ts";
import { repoRoot } from "./helpers/paths.ts";
import { rendererService } from "./helpers/renderer-service.ts";
import { telegramServer } from "./helpers/telegram-server.ts";
import { tempDir } from "./helpers/temp.ts";
import { voiceServer } from "./helpers/voice-server.ts";

const TOKEN = "7000003:TEST-token-of-the-doctor";
const CLAUDE_KEY = "sk-ant-TEST-key-of-the-doctor";
const GEMINI_KEY = "AIza-TEST-key-of-the-doctor";
const S3_KEY = "s3-TEST-secret-of-the-doctor";
const VOICE_KEY = "sk_TEST-voice-key-of-the-doctor";
const S3 = {
  RELSPOT_S3_BUCKET: "team-archive",
  RELSPOT_S3_ACCESS_KEY_ID: "AKIATESTDOCTOR",
  RELSPOT_S3_SECRET_ACCESS_KEY: S3_KEY,
};
const DOCTOR = path.join(repoRoot, "packages/bot/src/doctor.ts");

const DECODERS = `HEIC decoders:
- libde265 = libde265 HEVC decoder, version 1.0.15
AVIF decoders:
- aom = AOMedia Project AV1 Decoder v3.8.2
JPEG decoders:
`;
const missing = (file: string): Error => Object.assign(new Error(`spawn ${file} ENOENT`), { code: "ENOENT" });

/** What `ffmpeg -filters` and `ffmpeg -encoders` print, cut to the lines that matter and a few beside them. */
const FILTERS = `Filters:
  T.. = Timeline support
  .S. = Slice threading
  A = Audio input/output
  V = Video input/output
 ... loudnorm          A->A       EBU R128 loudness normalization
 T.C boxblur           V->V       Blur the input.
 TSC gblur             V->V       Apply Gaussian Blur filter.
 .S. tonemap           V->V       Conversion to/from different dynamic ranges.
 ... tonemap_vaapi     V->V       VAAPI VPP for tone-mapping
 .SC zscale            V->V       Apply resizing, colorspace and bit depth conversion.
`;
const ENCODERS = `Encoders:
 V..... = Video
 A..... = Audio
 ------
 V....D libx264              libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)
 V....D libx264rgb           libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 RGB (codec h264)
 V....D mpeg4                MPEG-4 part 2
 A....D aac                  AAC (Advanced Audio Coding)
 A....D libmp3lame           libmp3lame MP3 (MPEG audio layer 3) (codec mp3)
`;

/**
 * The programs of a machine that has them all. A test takes a program away by name, or a
 * filter or an encoder out of what ffmpeg lists.
 */
const tools =
  (absent: string[] = [], decoders = DECODERS, lacking: string[] = []): NonNullable<DoctorOptions["run"]> =>
  async (file, args) => {
    if (absent.includes(file)) throw missing(file);
    const listed = (text: string): string =>
      text
        .split("\n")
        .filter((line) => !lacking.some((name) => line.split(/\s+/)[2] === name))
        .join("\n");
    if (file === "ffmpeg" && args.includes("-filters")) return listed(FILTERS);
    if (file === "ffmpeg" && args.includes("-encoders")) return listed(ENCODERS);
    if (file === "ffmpeg") return "ffmpeg version 6.1.1-3ubuntu5 Copyright (c) the FFmpeg developers\n";
    if (file === "ffprobe") return "ffprobe version 6.1.1-3ubuntu5 Copyright (c) the FFmpeg developers\n";
    if (args.includes("--list-decoders")) return decoders;
    return "";
  };

/** A machine on which everything answers, with Claude as the provider. */
async function machine(over: Record<string, string | undefined> = {}) {
  const telegram = await telegramServer();
  onTestFinished(() => telegram.close());
  const claude = await claudeServer();
  const renderer = await rendererService(VERSION, 3, { templates: true });
  const dataDir = await tempDir();
  const env: Record<string, string | undefined> = {
    RELSPOT_BOT_TOKEN: TOKEN,
    RELSPOT_ADMIN_IDS: "1001,1002",
    RELSPOT_DATA_DIR: dataDir,
    RELSPOT_TG_API_ROOT: telegram.apiRoot,
    RELSPOT_RENDERER_URL: renderer.url,
    RELSPOT_TIME_ZONE: "Asia/Riyadh",
    ANTHROPIC_API_KEY: CLAUDE_KEY,
    ANTHROPIC_BASE_URL: claude.url,
    ...over,
  };
  const opts: DoctorOptions = { run: tools() };
  return { telegram, claude, renderer, dataDir, env, opts };
}

const named = (checks: Check[], name: string): Check => {
  const check = checks.find((c) => c.name === name);
  if (check === undefined) throw new Error(`no check is named "${name}": ${checks.map((c) => c.name)}`);
  return check;
};
const failed = (checks: Check[]): string[] => checks.filter((c) => c.status === "fail").map((c) => c.name);

/** Runs the command's own function and keeps what it printed. */
async function command(
  argv: string[],
  env: Record<string, string | undefined>,
  opts: DoctorOptions,
): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await main(argv, env, { ...opts, write: (line) => lines.push(line) });
  return { code, lines };
}

describe("the doctor", () => {
  it("passes when everything answers", async () => {
    const m = await machine();
    const checks = await diagnose(m.env, m.opts);
    expect(checks.map((c) => `${c.status} ${c.name}`)).toEqual([
      "ok settings",
      "ok data",
      "ok telegram",
      "ok groups",
      "ok claude",
      "ok designer",
      "ok conversation",
      "ok voice",
      "ok narration",
      "ok drive",
      "ok montage",
      "ok renderer",
      "ok team templates",
      "ok tools",
      "ok time zone",
    ]);
    expect(named(checks, "designer").detail).toContain("claude-fable-5-2");
    expect(named(checks, "team templates").detail).toContain("none saved");
    expect(named(checks, "telegram").detail).toBe("@relspot_main_test_bot");
    expect(named(checks, "claude").detail).toContain("claude-opus-5-6");
    expect(named(checks, "renderer").detail).toContain(m.renderer.url);
    expect(named(checks, "renderer").detail).toContain(VERSION);
    expect(named(checks, "tools").detail).toContain("ffmpeg 6.1.1");
    expect(named(checks, "tools").detail).toContain("libde265");
    expect(named(checks, "data").detail).toContain("no database yet");
    expect(named(checks, "time zone").detail).toBe("Asia/Riyadh");

    const { code, lines } = await command([], m.env, m.opts);
    expect(code).toBe(0);
    expect(lines[2]).toMatch(/^ok {3}telegram +@relspot_main_test_bot$/);
    expect(lines.at(-1)).toBe("ready");
  });

  it("asks and reads only: no update is polled, nothing is told, and the database is not touched", async () => {
    const m = await machine();
    const file = path.join(m.dataDir, "relspot.db");
    new Store(file).close();
    const before = { bytes: readFileSync(file), at: statSync(file).mtimeMs, beside: readdirSync(m.dataDir) };

    const checks = await diagnose(m.env, m.opts);
    expect(failed(checks)).toEqual([]);
    expect(named(checks, "data").detail).toContain(`database at version ${SCHEMA_VERSION}`);
    expect(m.telegram.calls.map((call) => call.method)).toEqual(["getMe"]);
    expect(m.claude.calls.every((call) => call.method === "GET")).toBe(true);
    expect(readFileSync(file).equals(before.bytes)).toBe(true);
    expect(statSync(file).mtimeMs).toBe(before.at);
    // Nothing is taken away from beside it either: what SQLite puts there for a reading
    // has the names of a running bot's own files.
    expect(readdirSync(m.dataDir).filter((name) => !/^relspot\.db-(wal|shm)$/.test(name))).toEqual(
      before.beside,
    );
  });

  it("fails settings by name and exits 1, and asks nothing with settings it could not read", async () => {
    const m = await machine({ RELSPOT_ADMIN_IDS: undefined });
    const { code, lines } = await command([], m.env, m.opts);
    expect(code).toBe(1);
    expect(lines[0]).toMatch(/^fail settings +.*RELSPOT_ADMIN_IDS/);
    expect(lines.at(-1)).toBe("not ready: 1 check failed");
    expect(m.telegram.calls).toEqual([]);

    // A setting of the renderer is read when the renderer is in this process.
    const inProcess = await machine({ RELSPOT_RENDERER_URL: undefined, RELSPOT_IMAGE_SCALE: "many" });
    const [settings] = await diagnose(inProcess.env, inProcess.opts);
    expect(settings).toMatchObject({ name: "settings", status: "fail" });
    expect(settings?.detail).toContain("RELSPOT_IMAGE_SCALE");
  });

  it("fails data by name and exits 1: a folder that cannot be written, a disk under its floor, a newer database", async () => {
    const m = await machine();
    const blocker = path.join(m.dataDir, "a-file");
    writeFileSync(blocker, "");
    const unwritable = await command([], { ...m.env, RELSPOT_DATA_DIR: path.join(blocker, "data") }, m.opts);
    expect(unwritable.code).toBe(1);
    expect(unwritable.lines[1]).toMatch(/^fail data +.*cannot be written/);

    const GB = 1024 ** 3;
    const full = await diagnose(m.env, {
      ...m.opts,
      disk: { disk: async () => ({ totalBytes: 100 * GB, freeBytes: 2 * GB }) },
    });
    expect(named(full, "data")).toMatchObject({ status: "fail" });
    expect(named(full, "data").detail).toContain("2.0 GB free");
    expect(named(full, "data").detail).toContain("5.0 GB");

    const roomy = await diagnose(m.env, {
      ...m.opts,
      disk: { disk: async () => ({ totalBytes: 100 * GB, freeBytes: 60 * GB }) },
    });
    expect(named(roomy, "data")).toMatchObject({ status: "ok" });
    expect(named(roomy, "data").detail).toContain("60.0 GB free of 100.0 GB");

    const newer = await tempDir();
    new Store(path.join(newer, "relspot.db"), { version: SCHEMA_VERSION + 1, migrations: {} }).close();
    const refused = await diagnose({ ...m.env, RELSPOT_DATA_DIR: newer }, m.opts);
    expect(named(refused, "data")).toMatchObject({ status: "fail" });
    expect(named(refused, "data").detail).toContain(`version ${SCHEMA_VERSION + 1}`);
  });

  it("fails telegram by name and exits 1: a refused token, and no answer", async () => {
    const m = await machine();
    m.telegram.refuse("getMe", 401, "Unauthorized");
    const refused = await command([], m.env, m.opts);
    expect(refused.code).toBe(1);
    expect(refused.lines[2]).toMatch(/^fail telegram +the token was refused \(401 Unauthorized\)$/);

    m.telegram.unplug();
    const silent = await diagnose(m.env, m.opts);
    expect(named(silent, "telegram")).toMatchObject({ status: "fail" });
    expect(named(silent, "telegram").detail).toContain("could not be reached");
    expect(named(silent, "telegram").detail).toContain(m.telegram.apiRoot);
    // The other checks are still made.
    expect(named(silent, "claude").status).toBe("ok");
  });

  it("fails claude by name and exits 1: it tells a refused key from a model the key may not use and from no answer", async () => {
    const m = await machine({ RELSPOT_MODEL_TEXTS: "claude-haiku-5-5" });
    const asked = (): string[] => m.claude.calls.map((call) => call.path);
    await diagnose(m.env, m.opts);
    // Each distinct model once, the designer's among them.
    expect(asked().sort()).toEqual([
      "/v1/models/claude-fable-5-2",
      "/v1/models/claude-haiku-5-5",
      "/v1/models/claude-opus-5-6",
    ]);
    // The key goes where the SDK puts it: which header that is, is the SDK's to say.
    const { authorization, "x-api-key": apiKey } = m.claude.calls[0]?.headers ?? {};
    expect([apiKey, authorization].join(" ")).toContain(CLAUDE_KEY);

    m.claude.refuseModels(401, "authentication_error", "invalid x-api-key");
    const refused = await command([], m.env, m.opts);
    expect(refused.code).toBe(1);
    expect(refused.lines[4]).toMatch(/^fail claude +the key was refused \(401\)$/);

    m.claude.refuseModels(403, "permission_error", "this key may not do that");
    expect(named(await diagnose(m.env, m.opts), "claude").detail).toBe("the key was refused (403)");

    m.claude.refuseModels(404, "not_found_error", "model: claude-opus-5-6");
    const unknown = named(await diagnose(m.env, m.opts), "claude");
    expect(unknown.status).toBe("fail");
    expect(unknown.detail).toContain('"claude-opus-5-6"');
    expect(unknown.detail).toContain("RELSPOT_MODEL_UNDERSTAND");
    expect(unknown.detail).toContain('"claude-haiku-5-5"');
    expect(unknown.detail).toContain("RELSPOT_MODEL_TEXTS");
    // The designer's model has a line of its own.
    expect(unknown.detail).not.toContain("RELSPOT_MODEL_DESIGN");

    m.claude.unplug();
    const silent = named(await diagnose(m.env, m.opts), "claude");
    expect(silent).toMatchObject({ status: "fail" });
    expect(silent.detail).toContain("could not be reached");

    const keyless = named(await diagnose({ ...m.env, ANTHROPIC_API_KEY: undefined }, m.opts), "claude");
    expect(keyless).toMatchObject({ status: "fail", detail: "ANTHROPIC_API_KEY is not set" });
  });

  it("checks Gemini when it is the provider: the key, and the model by name with those the key can use", async () => {
    const m = await machine();
    const gemini = await geminiServer();
    const env = {
      ...m.env,
      ANTHROPIC_API_KEY: undefined,
      RELSPOT_AI_PROVIDER: "gemini",
      GEMINI_API_KEY: GEMINI_KEY,
      RELSPOT_GEMINI_BASE_URL: gemini.url,
    };
    const checks = await diagnose(env, m.opts);
    expect(checks.map((c) => c.name)).toEqual([
      "settings",
      "data",
      "telegram",
      "groups",
      "gemini",
      "designer",
      "conversation",
      "voice",
      "narration",
      "drive",
      "montage",
      "renderer",
      "team templates",
      "tools",
      "time zone",
    ]);
    expect(named(checks, "gemini")).toMatchObject({ status: "ok" });
    expect(named(checks, "gemini").detail).toContain("gemini-flash-latest");
    expect(gemini.calls[0]).toMatchObject({ method: "GET", path: "/v1beta/models/gemini-flash-latest" });
    expect(gemini.calls[0]?.headers["x-goog-api-key"]).toBe(GEMINI_KEY);
    // The designer's model is the same one unless another is named: it is asked about once.
    expect(gemini.calls).toHaveLength(1);
    expect(named(checks, "designer")).toMatchObject({ status: "ok" });
    expect(named(checks, "designer").detail).toContain("gemini-flash-latest");
    expect(m.claude.calls).toEqual([]);

    const unknown = named(await diagnose({ ...env, RELSPOT_GEMINI_MODEL: "gemini-9" }, m.opts), "gemini");
    expect(unknown.status).toBe("fail");
    expect(unknown.detail).toContain('"gemini-9"');
    expect(unknown.detail).toContain("RELSPOT_GEMINI_MODEL");
    expect(unknown.detail).toContain("gemini-flash-latest, gemini-pro-latest");
    expect(unknown.detail).not.toContain("embedding-001");

    gemini.refuse(400, "INVALID_ARGUMENT", "API key not valid. Please pass a valid API key.");
    expect(named(await diagnose(env, m.opts), "gemini")).toMatchObject({
      status: "fail",
      detail: "the key was refused (400)",
    });
  });

  it("checks the designer's model in a line of its own: the bot works without it, new styles do not", async () => {
    const m = await machine();
    const checks = await diagnose(m.env, m.opts);
    expect(named(checks, "designer")).toMatchObject({ status: "ok" });
    // The model, and how far a design is taken: the rounds and the time of one request.
    expect(named(checks, "designer").detail).toBe(
      "claude-fable-5-2, up to 3 rounds of correction, 600 s a request",
    );
    expect(named(checks, "claude").detail).not.toContain("claude-fable-5-2");

    // Only the designer's model is not the key's to use.
    m.claude.refuseModel("claude-fable-5-2", 404, "not_found_error", "model: claude-fable-5-2");
    const partial = await command([], m.env, m.opts);
    expect(partial.code).toBe(1);
    expect(partial.lines[4]).toMatch(/^ok {3}claude /);
    expect(partial.lines[5]).toMatch(
      /^fail designer +the key cannot use the model "claude-fable-5-2" \(RELSPOT_MODEL_DESIGN\)$/,
    );

    // A model another step already uses is not asked about twice.
    const same = await machine({ RELSPOT_MODEL_DESIGN: "claude-opus-5-6", RELSPOT_DESIGN_ROUNDS: "5" });
    const shared = await diagnose(same.env, same.opts);
    expect(same.claude.calls.map((call) => call.path)).toEqual(["/v1/models/claude-opus-5-6"]);
    expect(named(shared, "designer")).toMatchObject({
      status: "ok",
      detail: "claude-opus-5-6, up to 5 rounds of correction, 600 s a request",
    });

    // What keeps the provider from answering keeps the designer from it too, and is said once.
    same.claude.refuseModels(401, "authentication_error", "invalid x-api-key");
    const refused = await diagnose(same.env, same.opts);
    expect(named(refused, "claude").detail).toBe("the key was refused (401)");
    expect(named(refused, "designer")).toMatchObject({ status: "fail" });
    expect(named(refused, "designer").detail).toContain("not tried");
    const keyless = await diagnose({ ...m.env, ANTHROPIC_API_KEY: undefined }, m.opts);
    expect(named(keyless, "designer").detail).toContain("not tried");
  });

  it("checks Gemini's designer model when one is named", async () => {
    const m = await machine();
    const gemini = await geminiServer();
    const env = {
      ...m.env,
      RELSPOT_AI_PROVIDER: "gemini",
      GEMINI_API_KEY: GEMINI_KEY,
      RELSPOT_GEMINI_BASE_URL: gemini.url,
      RELSPOT_GEMINI_DESIGN_MODEL: "gemini-pro-latest",
    };
    const checks = await diagnose(env, m.opts);
    expect(named(checks, "gemini").detail).toContain("gemini-flash-latest");
    expect(named(checks, "designer")).toMatchObject({ status: "ok" });
    expect(named(checks, "designer").detail).toContain("gemini-pro-latest");
    expect(gemini.calls.map((call) => call.path)).toEqual([
      "/v1beta/models/gemini-flash-latest",
      "/v1beta/models/gemini-pro-latest",
    ]);

    const unknown = await diagnose({ ...env, RELSPOT_GEMINI_DESIGN_MODEL: "gemini-9" }, m.opts);
    expect(named(unknown, "gemini")).toMatchObject({ status: "ok" });
    expect(named(unknown, "designer")).toMatchObject({ status: "fail" });
    expect(named(unknown, "designer").detail).toContain('"gemini-9" (RELSPOT_GEMINI_DESIGN_MODEL)');
    expect(named(unknown, "designer").detail).toContain("gemini-flash-latest, gemini-pro-latest");
  });

  it("checks a service of OpenAI's form when it is the provider, and asks it once with --live", async () => {
    const service = await openAiServer();
    const m = await machine({
      ANTHROPIC_API_KEY: undefined,
      RELSPOT_AI_PROVIDER: "openai",
      OPENAI_API_KEY: "sk-made-up-other",
      RELSPOT_OPENAI_BASE_URL: service.url,
      RELSPOT_OPENAI_MODEL: "maker/good",
    });
    const checks = await diagnose(m.env, { ...m.opts, live: true });
    expect(named(checks, "openai")).toMatchObject({ status: "ok" });
    expect(named(checks, "openai").detail).toContain("maker/good");
    expect(named(checks, "designer").detail).toContain("maker/good");
    expect(named(checks, "openai live")).toMatchObject({ status: "ok", detail: "answered by maker/good" });
    const missing = await diagnose({ ...m.env, RELSPOT_OPENAI_MODEL: "maker/none" }, m.opts);
    expect(named(missing, "openai")).toMatchObject({ status: "fail" });
    expect(named(missing, "openai").detail).toContain('"maker/none"');
  });

  it("checks every other provider with a key: a warning when it only stands in, a failure when a step is its own", async () => {
    const gemini = await geminiServer();
    const m = await machine({ GEMINI_API_KEY: GEMINI_KEY, RELSPOT_GEMINI_BASE_URL: gemini.url });
    expect(named(await diagnose(m.env, m.opts), "gemini")).toMatchObject({ status: "ok" });
    // A model a route names is asked about too, by the setting that names it.
    const routed = await diagnose({ ...m.env, RELSPOT_AI_ROUTES: "chat=gemini:gemini-9" }, m.opts);
    expect(named(routed, "gemini")).toMatchObject({ status: "fail" });
    expect(named(routed, "gemini").detail).toContain('"gemini-9" (RELSPOT_AI_ROUTES)');
    expect(named(routed, "conversation").detail).toContain("gemini-9");
    gemini.refuse(400, "INVALID_ARGUMENT", "API key not valid. Please pass a valid API key.");
    expect(named(await diagnose(m.env, m.opts), "gemini")).toMatchObject({
      status: "warn",
      detail: expect.stringContaining("the key was refused"),
    });
    const own = await diagnose({ ...m.env, RELSPOT_AI_ROUTES: "chat=gemini" }, m.opts);
    expect(named(own, "gemini")).toMatchObject({ status: "fail" });
  });

  it("counts the templates the team saved, and tries their folder when the bot has made it", async () => {
    const m = await machine();
    const dir = path.join(m.dataDir, "templates");
    const store = new Store(path.join(m.dataDir, "relspot.db"));
    for (const id of ["team-1", "team-2"]) {
      store.saveTeamTemplate({ id, name: id, files: [], jobId: null, savedBy: 1001, savedAt: 1 });
    }
    store.close();

    // Before the bot's first start with them: the doctor makes no folder of its own.
    const early = named(await diagnose(m.env, m.opts), "team templates");
    expect(early).toMatchObject({ status: "ok" });
    expect(early.detail).toContain("2 saved");
    expect(early.detail).toContain("at its start");
    expect(existsSync(dir)).toBe(false);

    mkdirSync(dir);
    const laid = named(await diagnose(m.env, m.opts), "team templates");
    expect(laid).toMatchObject({ status: "ok", detail: `2 saved, laid out in ${dir}` });
    expect(readdirSync(dir)).toEqual([]);

    // Something else where the folder should be: nothing can be laid out there.
    rmSync(dir, { recursive: true });
    writeFileSync(dir, "");
    const blocked = await command([], m.env, m.opts);
    expect(blocked.code).toBe(1);
    expect(blocked.lines[12]).toMatch(/^fail team templates +.*cannot be written/);
    expect(blocked.lines[12]).toContain(dir);
  });

  it("fails renderer by name and exits 1: another version, and no answer", async () => {
    const m = await machine();
    const other = await rendererService("9.9.9", 1, { templates: true });
    const mixed = await command([], { ...m.env, RELSPOT_RENDERER_URL: other.url }, m.opts);
    expect(mixed.code).toBe(1);
    expect(mixed.lines[11]).toMatch(/^fail renderer /);
    expect(mixed.lines[11]).toContain("9.9.9");
    expect(mixed.lines[11]).toContain(VERSION);

    await other.close();
    const silent = named(await diagnose({ ...m.env, RELSPOT_RENDERER_URL: other.url }, m.opts), "renderer");
    expect(silent).toMatchObject({ status: "fail" });
    expect(silent.detail).toContain("could not be reached");

    const empty = await rendererService(VERSION, 1);
    const none = named(await diagnose({ ...m.env, RELSPOT_RENDERER_URL: empty.url }, m.opts), "renderer");
    expect(none).toMatchObject({ status: "fail" });
    expect(none.detail).toContain("no template");
  });

  it("checks a renderer in this process by loading its templates and its brand", async () => {
    const m = await machine({ RELSPOT_RENDERER_URL: undefined });
    const here = named(await diagnose(m.env, m.opts), "renderer");
    expect(here).toMatchObject({ status: "ok" });
    expect(here.detail).toContain("in this process");
    expect(here.detail).toContain("news");

    const nowhere = await tempDir();
    const broken = named(await diagnose({ ...m.env, RELSPOT_BRAND_DIR: nowhere }, m.opts), "renderer");
    expect(broken).toMatchObject({ status: "fail" });
    expect(broken.detail).toContain(nowhere);
  });

  it("fails tools by name and exits 1: each missing program is named with its package", async () => {
    const m = await machine();
    const without = async (opts: Partial<DoctorOptions>): Promise<Check> =>
      named(await diagnose(m.env, { ...m.opts, ...opts }), "tools");

    const noFfmpeg = await command([], m.env, { ...m.opts, run: tools(["ffmpeg"]) });
    expect(noFfmpeg.code).toBe(1);
    expect(noFfmpeg.lines[13]).toMatch(/^fail tools +.*ffmpeg is not installed/);

    const noHeif = await without({ run: tools(["heif-dec", "heif-convert"]) });
    expect(noHeif).toMatchObject({ status: "fail" });
    expect(noHeif.detail).toContain("libheif-examples");

    const noDecoder = await without({ run: tools([], "HEIC decoders:\nAVIF decoders:\n- aom = AOM\n") });
    expect(noDecoder).toMatchObject({ status: "fail" });
    expect(noDecoder.detail).toContain("libheif-plugin-libde265");

    // The newer name of the tool is enough.
    const newer = await without({ run: tools(["heif-convert"]) });
    expect(newer).toMatchObject({ status: "ok" });
    expect(newer.detail).toContain("heif-dec");
  });

  it("reads the tools for clips too: ffprobe, the encoders and the filters", async () => {
    const m = await machine();
    expect(named(await diagnose(m.env, m.opts), "tools")).toEqual({
      name: "tools",
      status: "ok",
      detail: "ffmpeg 6.1.1, ffprobe, libx264, aac, zscale, tonemap, loudnorm, gblur, heif-dec with libde265",
    });
  });

  it("fails tools when ffmpeg lacks what a clip needs, each by name with what brings it", async () => {
    const m = await machine();
    const lacking = async (...names: string[]): Promise<Check> =>
      named(await diagnose(m.env, { ...m.opts, run: tools([], undefined, names) }), "tools");

    const noZscale = await lacking("zscale");
    expect(noZscale).toMatchObject({ status: "fail" });
    expect(noZscale.detail).toMatch(/ffmpeg has no filter zscale \(.*libzimg.*\)/);
    // A filter with a longer name does not stand in for it.
    expect((await lacking("tonemap")).detail).toMatch(/no filter tonemap \(/);

    const noEncoder = await lacking("libx264", "aac");
    expect(noEncoder).toMatchObject({ status: "fail" });
    expect(noEncoder.detail).toMatch(/ffmpeg has no encoder libx264 \(.*libx264.*\)/);
    expect(noEncoder.detail).toMatch(/ffmpeg has no encoder aac \(/);

    const several = await lacking("loudnorm", "gblur");
    expect(several.detail).toMatch(/no filter loudnorm \(.*no filter gblur \(/);

    const noProbe = named(await diagnose(m.env, { ...m.opts, run: tools(["ffprobe"]) }), "tools");
    expect(noProbe).toMatchObject({ status: "fail" });
    expect(noProbe.detail).toContain("ffprobe is not installed (package ffmpeg)");
  });

  it("warns when ffmpeg cannot say what it has", async () => {
    const m = await machine();
    const run: NonNullable<DoctorOptions["run"]> = async (file, args) => {
      if (file === "ffmpeg" && args.includes("-filters")) throw new Error("Killed");
      return tools()(file, args);
    };
    const check = named(await diagnose(m.env, { ...m.opts, run }), "tools");
    expect(check).toMatchObject({ status: "warn" });
    expect(check.detail).toContain("ffmpeg could not list its filters (Killed)");
  });

  it("warns when the time zone is not set, and a warning is not a failure", async () => {
    const m = await machine({ RELSPOT_TIME_ZONE: undefined });
    const { code, lines } = await command([], m.env, m.opts);
    expect(code).toBe(0);
    expect(lines[14]).toMatch(/^warn time zone +RELSPOT_TIME_ZONE is not set/);
    expect(lines.at(-1)).toBe("ready, with 1 warning");
  });

  it("checks the archive when one is set: it writes one small object and reads it back", async () => {
    const archive = new FakeArchive();
    const m = await machine(S3);
    const checks = await diagnose(m.env, { ...m.opts, archive });
    expect(checks.map((c) => `${c.status} ${c.name}`)).toEqual([
      "ok settings",
      "ok data",
      "ok telegram",
      "ok groups",
      "ok claude",
      "ok designer",
      "ok conversation",
      "ok voice",
      "ok narration",
      "ok drive",
      "ok montage",
      "ok renderer",
      "ok team templates",
      "ok archive",
      "ok tools",
      "ok time zone",
    ]);
    expect(named(checks, "archive").detail).toBe('the bucket "team-archive" takes a file and gives it back');
    expect(archive.calls).toEqual([
      { op: "put", key: "doctor/check.txt" },
      { op: "get", key: "doctor/check.txt" },
    ]);
    // Nothing is ever deleted from the bucket: the one small object stays, and is written over next time.
    expect(archive.keys()).toEqual(["doctor/check.txt"]);
    await diagnose(m.env, { ...m.opts, archive });
    expect(archive.keys()).toEqual(["doctor/check.txt"]);
    // What it wrote and read is left nowhere on the disk.
    expect(readdirSync(m.dataDir)).toEqual([]);
  });

  it("fails archive by name and exits 1: what the bucket answered is the finding, without a key", async () => {
    const m = await machine(S3);
    const refusing = new FakeArchive();
    refusing.put = async () => {
      throw new ArchiveError(
        `putting "doctor/check.txt" into the bucket "team-archive" failed: the keys were refused (${S3_KEY})`,
      );
    };
    const { code, lines } = await command([], m.env, { ...m.opts, archive: refusing });
    expect(code).toBe(1);
    const line = lines.find((l) => l.startsWith("fail archive"));
    expect(line).toContain('the bucket "team-archive" failed: the keys were refused');
    expect(line).not.toContain(S3_KEY);
    expect(lines.at(-1)).toBe("not ready: 1 check failed");

    // A storage that hands back something else than it was given is no archive.
    const lying = new FakeArchive();
    lying.get = async (_key, dest) => writeFileSync(dest, "something else");
    const checks = await diagnose(m.env, { ...m.opts, archive: lying });
    expect(failed(checks)).toEqual(["archive"]);
    expect(named(checks, "archive").detail).toContain("gave back something else");
  });

  it("makes its own archive from the settings, and says so when it does not answer", async () => {
    // Nothing listens on port 9: the settings are those the bot itself would use.
    const m = await machine({ ...S3, RELSPOT_S3_ENDPOINT: "http://127.0.0.1:9" });
    const checks = await diagnose(m.env, m.opts);
    expect(failed(checks)).toEqual(["archive"]);
    expect(named(checks, "archive").detail).toContain('the bucket "team-archive" failed');
    expect(named(checks, "archive").detail).not.toContain(S3_KEY);
  });

  it("says how the bot talks: the conversation's model, or that it is off", async () => {
    const m = await machine();
    const on = named(await diagnose(m.env, m.opts), "conversation");
    expect(on.status).toBe("ok");
    expect(on.detail).toBe("on: claude-opus-5-6, up to 4 rounds a message, 12 earlier turns remembered");

    const off = named(await diagnose({ ...m.env, RELSPOT_CHAT: "off" }, m.opts), "conversation");
    expect(off).toMatchObject({
      status: "ok",
      detail: "off (RELSPOT_CHAT): messages are handled by their place alone",
    });

    const gemini = await geminiServer();
    const env = {
      ...m.env,
      RELSPOT_AI_PROVIDER: "gemini",
      GEMINI_API_KEY: GEMINI_KEY,
      RELSPOT_GEMINI_BASE_URL: gemini.url,
      RELSPOT_CHAT_ROUNDS: "1",
    };
    expect(named(await diagnose(env, m.opts), "conversation").detail).toBe(
      "on: gemini-flash-latest, up to 1 round a message, 12 earlier turns remembered",
    );
  });

  it("says whether the bot may be added to groups, and what it hears there", async () => {
    const m = await machine();
    const groups = async (): Promise<Check> => named(await diagnose(m.env, m.opts), "groups");
    expect(await groups()).toMatchObject({
      status: "ok",
      detail: "it may be added to them; it hears all that is said in one as its administrator only",
    });
    m.telegram.groups.readsAll = true;
    expect(await groups()).toMatchObject({
      status: "ok",
      detail: "it may be added to them, and hears all that is said there",
    });
    m.telegram.groups.joins = false;
    const closed = await groups();
    expect(closed.status).toBe("warn");
    expect(closed.detail).toContain("/setjoingroups");
    // Everything else works without them.
    expect((await command([], m.env, m.opts)).code).toBe(0);

    // Telegram is asked once for both lines, and when it does not answer there is one line of it.
    const before = m.telegram.calls.length;
    await diagnose(m.env, m.opts);
    expect(m.telegram.calls.length).toBe(before + 1);
    m.telegram.unplug();
    expect((await diagnose(m.env, m.opts)).map((c) => c.name)).not.toContain("groups");
  });

  it("says whether voice messages are understood, and asks the service nothing without --live", async () => {
    const m = await machine();
    const voice = await voiceServer();
    const none = named(await diagnose(m.env, m.opts), "voice");
    expect(none).toMatchObject({ status: "ok" });
    expect(none.detail).toBe(
      "off: ELEVENLABS_API_KEY is not set, and a voice message is answered that voice is not set up",
    );

    const env = { ...m.env, ELEVENLABS_API_KEY: VOICE_KEY, RELSPOT_ELEVENLABS_BASE_URL: voice.url };
    const checks = await diagnose(env, m.opts);
    expect(named(checks, "voice")).toMatchObject({
      status: "ok",
      detail: "on: scribe_v3, messages up to 300 s (the key is tried with --live)",
    });
    expect(checks.some((check) => check.name === "voice live")).toBe(false);
    expect(voice.calls).toHaveLength(0);

    const silent = named(await diagnose({ ...env, RELSPOT_CHAT: "off" }, m.opts), "voice");
    expect(silent).toMatchObject({ status: "warn" });
    expect(silent.detail).toContain("RELSPOT_CHAT");
  });

  it("says what a montage may be made of, and who hears what is said in its footage", async () => {
    const m = await machine();
    const detail = async (env: Record<string, string | undefined>): Promise<string> => {
      const check = named(await diagnose({ ...m.env, ...env }, m.opts), "montage");
      expect(check.status).toBe("ok");
      return check.detail;
    };
    // Claude does not take sound: with its key alone the editor is told that nobody listened.
    expect(await detail({})).toBe(
      "up to 60 files, 6000 MB and 60 min of footage, videos as long as the material asks for; what is said in it is not heard: that needs ELEVENLABS_API_KEY or GEMINI_API_KEY",
    );
    expect(await detail({ GEMINI_API_KEY: "test-gemini-key" })).toMatch(
      /; what is said in it is written out by gemini-\S+$/,
    );
    expect(
      await detail({
        GEMINI_API_KEY: "test-gemini-key",
        ELEVENLABS_API_KEY: VOICE_KEY,
        RELSPOT_CHAT: "off",
        RELSPOT_MONTAGE_MAX_FILES: "5",
        RELSPOT_MONTAGE_MAX_SECONDS: "90",
      }),
    ).toMatch(/^up to 5 files, .*, videos up to 90 s; what is said in it is written out by scribe_v3$/);
  });

  it("live: has the voice service write out one second of a tone, and names a refused key without showing it", async () => {
    const m = await machine();
    const voice = await voiceServer();
    voice.hears("");
    const env = { ...m.env, ELEVENLABS_API_KEY: ` ${VOICE_KEY}\n`, RELSPOT_ELEVENLABS_BASE_URL: voice.url };
    const good = await command(["--live"], env, m.opts);
    expect(good.code).toBe(0);
    expect(good.lines.find((line) => line.includes("voice live"))).toMatch(
      /^ok {3}voice live +the service took the key and a test sound$/,
    );
    // The tone, and the question whether the key may have a text read.
    expect(voice.calls).toHaveLength(2);
    expect(voice.calls[0]?.headers["xi-api-key"]).toBe(VOICE_KEY);
    expect(voice.calls[0]?.fields.model_id).toBe("scribe_v3");
    expect(voice.calls[0]?.file?.bytes.equals(testTone())).toBe(true);

    voice.answers(401, { detail: { status: "invalid_api_key", message: `Invalid API key ${VOICE_KEY}` } });
    const refused = await command(["--live"], env, m.opts);
    expect(refused.code).toBe(1);
    const line = refused.lines.find((candidate) => candidate.includes("voice live"));
    expect(line).toMatch(/^fail voice live +the key was refused \(401\)/);
    expect(refused.lines.join("\n")).not.toContain(VOICE_KEY);

    voice.answers(422, { detail: { status: "invalid_model_id", message: "The model does not exist." } });
    const odd = await diagnose(env, { ...m.opts, live: true });
    expect(named(odd, "voice live")).toMatchObject({ status: "fail" });
    expect(named(odd, "voice live").detail).toContain("The model does not exist.");

    voice.unplug();
    const down = await diagnose(env, { ...m.opts, live: true });
    expect(named(down, "voice live")).toMatchObject({ status: "fail" });
    expect(named(down, "voice live").detail).toContain("could not be reached");

    // Without a key there is nothing to try.
    const none = await diagnose(m.env, { ...m.opts, live: true });
    expect(none.some((check) => check.name === "voice live")).toBe(false);
  });

  it("live: says whether the key may have a text read, which stops nothing else when it may not", async () => {
    const m = await machine();
    const voice = await voiceServer();
    voice.hears("");
    expect(named(await diagnose(m.env, { ...m.opts, live: true }), "narration").detail).toBe(
      "off: it needs ELEVENLABS_API_KEY",
    );
    const env = { ...m.env, ELEVENLABS_API_KEY: VOICE_KEY, RELSPOT_ELEVENLABS_BASE_URL: voice.url };
    const quiet = await diagnose(env, m.opts);
    expect(named(quiet, "narration").detail).toBe(
      "on: eleven_v4, texts up to 3000 characters; an admin adds the voices with /voices",
    );
    expect(voice.calls).toHaveLength(0);

    voice.speaks(404, { detail: { status: "voice_not_found", message: "A voice was not found." } });
    const may = named(await diagnose(env, { ...m.opts, live: true }), "narration live");
    expect(may).toMatchObject({ status: "ok", detail: "the key may have texts read aloud" });

    voice.speaks(401, { detail: { status: "missing_permissions", message: `No, ${VOICE_KEY}` } });
    const refused = await command(["--live"], env, m.opts);
    expect(refused.code).toBe(0);
    const line = refused.lines.find((candidate) => candidate.includes("narration live"));
    expect(line).toMatch(/^warn narration live +no narration can be made: /);
    expect(line).toContain("switch Text to Speech on for this key");
    expect(refused.lines.join("\n")).not.toContain(VOICE_KEY);
  });

  it("says whether Drive can be read and whom a folder is shared with, and names a refused key", async () => {
    const m = await machine();
    expect(named(await diagnose(m.env, m.opts), "drive")).toMatchObject({
      status: "ok",
      detail: "off: GOOGLE_DRIVE_KEY is not set, and a link to Drive is answered that Drive is not set up",
    });
    const google = await fakeDrive([]);
    const env = { ...m.env, GOOGLE_DRIVE_KEY: google.account, RELSPOT_GOOGLE_DRIVE_BASE_URL: google.url };
    expect(named(await diagnose(env, m.opts), "drive")).toMatchObject({
      status: "ok",
      detail: `on: folders are shared with ${ACCOUNT}`,
    });
    google.revoke();
    expect(named(await diagnose(env, m.opts), "drive")).toMatchObject({ status: "fail" });
    const broken = await command([], { ...env, GOOGLE_DRIVE_KEY: "MARKER of a file" }, m.opts);
    expect(broken.lines.join("\n")).toMatch(/fail drive +GOOGLE_DRIVE_KEY must be/);
    expect(broken.lines.join("\n")).not.toContain("MARKER");
  });

  it("never shows the token or the key, also when a call fails with them in its address", async () => {
    const m = await machine({ RELSPOT_AI_PROVIDER: "gemini", GEMINI_API_KEY: GEMINI_KEY });
    const leaky: typeof fetch = async (input) => {
      throw new TypeError(`request to ${String(input)} failed`, {
        cause: new Error(`connect ECONNREFUSED with ${TOKEN} and ${GEMINI_KEY} and ${CLAUDE_KEY}`),
      });
    };
    const { code, lines } = await command(["--live"], m.env, { ...m.opts, fetch: leaky });
    expect(code).toBe(1);
    const printed = lines.join("\n");
    expect(printed).toContain("could not be reached");
    expect(printed).not.toContain(TOKEN);
    expect(printed).not.toContain(GEMINI_KEY);
    expect(printed).not.toContain(CLAUDE_KEY);
  });

  it("live: asks Claude once and tells the admins", async () => {
    const m = await machine();
    const { code, lines } = await command(["--live"], m.env, m.opts);
    expect(code).toBe(0);
    expect(lines[15]).toMatch(/^ok {3}claude live +answered by claude-opus-5-6$/);
    expect(lines[16]).toMatch(/^ok {3}admins +2 of 2 were told$/);

    expect(m.claude.calls.filter((call) => call.method === "POST")).toHaveLength(1);
    const sent = m.telegram.calls.filter((call) => call.method === "sendMessage");
    expect(sent.map((call) => call.payload)).toEqual([
      { chat_id: 1001, text: M.doctorHello(VERSION) },
      { chat_id: 1002, text: M.doctorHello(VERSION) },
    ]);
    expect(m.telegram.calls.some((call) => call.method === "getUpdates")).toBe(false);
    expect(existsSync(path.join(m.dataDir, "relspot.db"))).toBe(false);
  });

  it("live: a request the provider turns down fails with its reason, and an admin who never opened the bot is a warning", async () => {
    const m = await machine();
    const gemini = await geminiServer();
    gemini.refuseContent(429, "RESOURCE_EXHAUSTED", "Quota exceeded for this key.");
    m.telegram.refuse("sendMessage", 403, "Forbidden: bot can't initiate conversation with a user");
    const env = {
      ...m.env,
      RELSPOT_AI_PROVIDER: "gemini",
      GEMINI_API_KEY: GEMINI_KEY,
      RELSPOT_GEMINI_BASE_URL: gemini.url,
    };
    const checks = await diagnose(env, { ...m.opts, live: true });
    expect(named(checks, "gemini").status).toBe("ok");
    expect(named(checks, "gemini live")).toMatchObject({ status: "fail" });
    expect(named(checks, "gemini live").detail).toContain("429");
    expect(named(checks, "admins")).toMatchObject({ status: "warn" });
    expect(named(checks, "admins").detail).toContain("1001, 1002");
    expect(named(checks, "admins").detail).toContain("Start");
  });

  it("live: what did not answer is not asked again", async () => {
    const m = await machine();
    m.telegram.refuse("getMe", 401, "Unauthorized");
    m.claude.refuseModels(401, "authentication_error", "invalid x-api-key");
    const checks = await diagnose(m.env, { ...m.opts, live: true });
    expect(named(checks, "claude live")).toMatchObject({ status: "fail" });
    expect(named(checks, "claude live").detail).toContain("not tried");
    expect(named(checks, "admins")).toMatchObject({ status: "fail" });
    expect(named(checks, "admins").detail).toContain("not tried");
    expect(m.claude.calls.some((call) => call.method === "POST")).toBe(false);
    expect(m.telegram.calls.some((call) => call.method === "sendMessage")).toBe(false);
  });

  it("takes an Anthropic client it is given", async () => {
    const m = await machine({ ANTHROPIC_API_KEY: undefined, ANTHROPIC_BASE_URL: undefined });
    const anthropic = new Anthropic({ apiKey: CLAUDE_KEY, baseURL: m.claude.url, maxRetries: 0 });
    expect(named(await diagnose(m.env, { ...m.opts, anthropic }), "claude").status).toBe("ok");
  });

  it("refuses an argument it does not know", async () => {
    const m = await machine();
    const { code, lines } = await command(["--fix"], m.env, m.opts);
    expect(code).toBe(1);
    expect(lines).toEqual(["usage: node packages/bot/src/doctor.ts [--live]"]);
    expect(m.telegram.calls).toEqual([]);
  });

  it("runs as a command: one line for each check, and the exit code says whether the machine is ready", async () => {
    const m = await machine();
    mkdirSync(m.dataDir, { recursive: true });
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, ["--import", "tsx", DOCTOR], {
        cwd: repoRoot,
        env: { ...process.env, ...m.env, RELSPOT_BOT_TOKEN: "" } as NodeJS.ProcessEnv,
      });
      const out = { stdout: "", stderr: "" };
      child.stdout.on("data", (chunk: Buffer) => {
        out.stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        out.stderr += chunk.toString("utf8");
      });
      child.on("exit", (code) => resolve({ code, ...out }));
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(
      /^fail settings +RELSPOT_BOT_TOKEN is not set\nnot ready: 1 check failed\n$/,
    );
    expect(result.stderr).toBe("");
  });
});
