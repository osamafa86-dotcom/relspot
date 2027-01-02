import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import {
  ConfigError,
  connectRenderer,
  HEIF_TOOLS,
  loadBrand,
  loadCatalog,
  loadRendererConfig,
  type RendererConfig,
} from "@relspot/renderer";
import { aiRoutes, fallbackOf } from "./ai/routes.ts";
import { AI_STEPS } from "./ai/steps.ts";
import { type Archive, archiveKeys, createS3Archive } from "./archive.ts";
import { databaseVersion } from "./backups.ts";
import { type AiCheck, ClaudeError, type ClaudePort, checkClaude, createClaude } from "./claude/client.ts";
import { type AiProvider, type BotConfig, BotConfigError, CLAUDE_STEPS, loadBotConfig } from "./config.ts";
import { createDrive, readDriveCredentials } from "./drive.ts";
import { checkGemini, createGemini } from "./gemini/client.ts";
import { envSecrets, maskOf } from "./log.ts";
import { M } from "./messages.ts";
import { createSpeaker, type Speaker } from "./narration/speech.ts";
import { checkOpenAi, createOpenAi } from "./openai/client.ts";
import { type DiskProbe, MIN_FREE_SHARE, systemDisk } from "./storage.ts";
import { SCHEMA_VERSION } from "./store/schema.ts";
import { localRendererEnv, savedTemplateCount, teamTemplatesDir } from "./team-templates.ts";
import { VERSION } from "./version.ts";
import { createTranscriber, type Transcriber, testTone, VoiceError } from "./voice.ts";

/** One thing the doctor looked at, and what it found. */
export interface Check {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
}

export interface DoctorOptions {
  /** Also make one real request to the provider and send each admin a message. */
  live?: boolean;
  fetch?: typeof fetch;
  /** Claude's client. Unset means one made from the environment, as the bot makes its own. */
  anthropic?: Anthropic;
  /** Runs a program and resolves with what it printed; rejects when it is missing or fails. */
  run?: (file: string, args: string[]) => Promise<string>;
  disk?: DiskProbe;
  /** The permanent archive. Unset means one made from the settings, as the bot makes its own. */
  archive?: Archive;
}

type Env = Record<string, string | undefined>;
type Finding = Pick<Check, "status" | "detail">;

const GB = 1024 ** 3;
const gb = (bytes: number): string => `${(bytes / GB).toFixed(1)} GB`;
const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;
/** The time a question to Telegram may take. */
const TELEGRAM_TIMEOUT_MS = 15_000;

const reason = (error: unknown): string => {
  const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
  return `${error instanceof Error ? error.message : String(error)}${cause}`;
};

const execFileAsync = promisify(execFile);
const runProgram: NonNullable<DoctorOptions["run"]> = async (file, args) => {
  const { stdout, stderr } = await execFileAsync(file, args, { timeout: 10_000 });
  return `${stdout}${stderr}`;
};

/** The folder takes a file, the disk is above the floor under which the bot takes no request, and the database is one this version reads. */
async function checkData(config: BotConfig, disk: DiskProbe): Promise<Finding> {
  const { dataDir } = config;
  const probe = path.join(dataDir, `.doctor-${process.pid}`);
  try {
    await mkdir(dataDir, { recursive: true });
    await writeFile(probe, "");
    await rm(probe);
  } catch (error) {
    return { status: "fail", detail: `${dataDir} cannot be written (${reason(error)})` };
  }
  const { totalBytes, freeBytes } = await disk.disk(dataDir);
  const floor = config.storage.minFreeBytes ?? totalBytes * MIN_FREE_SHARE;
  const space = `${gb(freeBytes)} free of ${gb(totalBytes)}`;
  if (freeBytes < floor) {
    return { status: "fail", detail: `${space}: under ${gb(floor)} the bot takes no new request` };
  }

  const file = path.join(dataDir, "relspot.db");
  if (!existsSync(file)) return { status: "ok", detail: `${space}, no database yet` };
  let found: number;
  try {
    found = Number(databaseVersion(file));
  } catch (error) {
    return { status: "fail", detail: reason(error) };
  }
  if (!Number.isInteger(found) || found > SCHEMA_VERSION) {
    return {
      status: "fail",
      detail: `the database is at version ${found}; this version reads up to ${SCHEMA_VERSION}`,
    };
  }
  const older = found < SCHEMA_VERSION ? `, brought to ${SCHEMA_VERSION} at the next start` : "";
  return { status: "ok", detail: `${space}, database at version ${found}${older}` };
}

/** One call to the Bot API. The answer is Telegram's, whatever its status. */
async function telegram(
  config: BotConfig,
  send: typeof fetch,
  method: string,
  payload?: object,
): Promise<{ ok: boolean; status: number; description: string; result?: unknown }> {
  const response = await send(`${config.telegram.apiRoot}/bot${config.token}/${method}`, {
    method: "POST",
    ...(payload === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }),
    signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
  });
  const body = (await response.json().catch(() => undefined)) as
    | { ok?: boolean; description?: string; result?: unknown }
    | undefined;
  return {
    ok: response.ok && body?.ok === true,
    status: response.status,
    description: body?.description ?? "",
    result: body?.result,
  };
}

/** What the bot's owner allows it in groups, as Telegram tells of it. */
interface GroupRights {
  can_join_groups?: boolean;
  can_read_all_group_messages?: boolean;
}

/** Asks Telegram who the bot is. `known` is given what it says of the bot in groups. */
async function checkTelegram(
  config: BotConfig,
  send: typeof fetch,
  known: (rights: GroupRights) => void,
): Promise<Finding> {
  let answer: Awaited<ReturnType<typeof telegram>>;
  try {
    answer = await telegram(config, send, "getMe");
  } catch (error) {
    return {
      status: "fail",
      detail: `Telegram could not be reached at ${config.telegram.apiRoot} (${reason(error)})`,
    };
  }
  const me = answer.result as ({ username?: unknown } & GroupRights) | undefined;
  if (answer.ok && typeof me?.username === "string") {
    known(me);
    return { status: "ok", detail: `@${me.username}` };
  }
  const said = `${answer.status} ${answer.description}`.trim();
  // A token Telegram does not know is 401; one that is not a token at all is 404.
  if (answer.status === 401 || answer.status === 404) {
    return { status: "fail", detail: `the token was refused (${said})` };
  }
  return { status: "fail", detail: `Telegram answered ${said}` };
}

/** Whether the bot can work in groups: be added to them, and hear what is said there. */
function checkGroups(rights: GroupRights): Finding {
  if (rights.can_join_groups !== true) {
    return {
      status: "warn",
      detail: "it may not be added to groups: in @BotFather, /setjoingroups, then the bot, then Enable",
    };
  }
  return {
    status: "ok",
    detail: rights.can_read_all_group_messages
      ? "it may be added to them, and hears all that is said there"
      : "it may be added to them; it hears all that is said in one as its administrator only",
  };
}

/** Sends each admin one line, to see that the bot can reach them. */
async function tellAdmins(config: BotConfig, send: typeof fetch): Promise<Finding> {
  const told: number[] = [];
  const closed: number[] = [];
  let said = "";
  for (const adminId of config.adminIds) {
    let answer: Awaited<ReturnType<typeof telegram>>;
    try {
      answer = await telegram(config, send, "sendMessage", {
        chat_id: adminId,
        text: M.doctorHello(VERSION),
      });
    } catch (error) {
      return { status: "fail", detail: `Telegram could not be reached (${reason(error)})` };
    }
    if (answer.ok) told.push(adminId);
    else {
      closed.push(adminId);
      said = `${answer.status} ${answer.description}`.trim();
    }
  }
  const count = `${told.length} of ${config.adminIds.length} were told`;
  if (closed.length === 0) return { status: "ok", detail: count };
  // A bot may write only to someone who has written to it first.
  return {
    status: "warn",
    detail: `${count}; ${closed.join(", ")} must open the bot and press Start (${said})`,
  };
}

async function checkRenderer(
  config: BotConfig,
  rendererConfig: RendererConfig | undefined,
  send: typeof fetch | undefined,
): Promise<Finding> {
  if (config.rendererUrl !== undefined) {
    // Its own errors say which address did not answer, or which versions differ.
    const service = await connectRenderer({
      url: config.rendererUrl,
      version: VERSION,
      ...(send === undefined ? {} : { fetch: send }),
    });
    const count = service.templates().length;
    if (count === 0) {
      return { status: "fail", detail: `the service at ${config.rendererUrl} has no template` };
    }
    const detail = `service at ${config.rendererUrl}, version ${VERSION}, ${plural(count, "template")}, ${service.concurrency} at once`;
    return service.problems.length === 0
      ? { status: "ok", detail }
      : {
          status: "warn",
          detail: `${detail}; ${plural(service.problems.length, "template folder")} could not be loaded`,
        };
  }
  if (rendererConfig === undefined) throw new Error("no renderer settings were read");
  await loadBrand(rendererConfig.brandDir);
  const { templates, problems } = await loadCatalog(
    rendererConfig.templateRoots,
    rendererConfig.templateLimits,
  );
  if (templates.size === 0) {
    const roots = rendererConfig.templateRoots.map((root) => root.dir).join(", ");
    return { status: "fail", detail: `no template could be loaded from ${roots}` };
  }
  const detail = `in this process: ${[...templates.keys()].join(", ")}`;
  return problems.length === 0
    ? { status: "ok", detail }
    : {
        status: "warn",
        detail: `${detail}; ${plural(problems.length, "template folder")} could not be loaded`,
      };
}

const isMissing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/** What a clip needs of ffmpeg beyond the program itself, each with what brings it. */
const CLIP_ENCODERS = [
  { name: "libx264", from: "ffmpeg built with libx264: the distribution's package ffmpeg has it" },
  { name: "aac", from: "a full build of ffmpeg: the distribution's package ffmpeg" },
];
const CLIP_FILTERS = [
  { name: "zscale", from: "ffmpeg built with libzimg: the distribution's package ffmpeg has it" },
  { name: "tonemap", from: "a full build of ffmpeg: the distribution's package ffmpeg" },
  { name: "loudnorm", from: "a full build of ffmpeg: the distribution's package ffmpeg" },
  { name: "gblur", from: "a full build of ffmpeg: the distribution's package ffmpeg" },
];

/** The names in a list ffmpeg prints: a column of flags, then the name. */
const listedNames = (listing: string): Set<string> =>
  new Set([...listing.matchAll(/^\s*[A-Z.|]{3,6}\s+(\S+)\s/gm)].map((match) => match[1] as string));

/**
 * The programs the renderer works with: ffmpeg and ffprobe, the encoders and filters a clip
 * goes through, and libheif's tool with an HEVC decoder for iPhone pictures.
 */
async function checkTools(run: NonNullable<DoctorOptions["run"]>): Promise<Finding> {
  const found: string[] = [];
  const wrong: string[] = [];
  const unsure: string[] = [];

  let ffmpeg = false;
  try {
    const version = /ffmpeg version n?(\d+(?:\.\d+)*)/i.exec(await run("ffmpeg", ["-version"]))?.[1];
    found.push(version === undefined ? "ffmpeg" : `ffmpeg ${version}`);
    ffmpeg = true;
  } catch (error) {
    wrong.push(
      isMissing(error)
        ? "ffmpeg is not installed (package ffmpeg)"
        : `ffmpeg does not run (${reason(error)})`,
    );
  }
  try {
    await run("ffprobe", ["-version"]);
    found.push("ffprobe");
  } catch (error) {
    wrong.push(
      isMissing(error)
        ? "ffprobe is not installed (package ffmpeg)"
        : `ffprobe does not run (${reason(error)})`,
    );
  }
  if (ffmpeg) {
    for (const [what, flag, wanted] of [
      ["encoder", "-encoders", CLIP_ENCODERS],
      ["filter", "-filters", CLIP_FILTERS],
    ] as const) {
      try {
        const names = listedNames(await run("ffmpeg", ["-hide_banner", flag]));
        for (const { name, from } of wanted) {
          if (names.has(name)) found.push(name);
          else wrong.push(`ffmpeg has no ${what} ${name} (${from})`);
        }
      } catch (error) {
        unsure.push(`ffmpeg could not list its ${what}s (${reason(error)})`);
      }
    }
  }

  let heif: { tool: string; listed?: string; error?: unknown } | undefined;
  for (const tool of HEIF_TOOLS) {
    try {
      heif = { tool, listed: await run(tool, ["--list-decoders"]) };
      break;
    } catch (error) {
      if (isMissing(error)) continue;
      heif = { tool, error };
      break;
    }
  }
  if (heif === undefined) {
    wrong.push(`neither ${HEIF_TOOLS.join(" nor ")} is installed (package libheif-examples)`);
  } else if (heif.listed === undefined) {
    unsure.push(`${heif.tool} could not list its decoders (${reason(heif.error)})`);
  } else {
    // The lines under "HEIC decoders:", up to the next heading.
    const section = /HEIC decoders:\n((?:- .*\n?)*)/.exec(heif.listed)?.[1] ?? "";
    const decoders = [...section.matchAll(/^- (\S+)/gm)].map((match) => match[1]);
    if (decoders.length === 0) {
      wrong.push(
        `${heif.tool} has no HEVC decoder to read iPhone pictures with (package libheif-plugin-libde265)`,
      );
    } else found.push(`${heif.tool} with ${decoders.join(", ")}`);
  }

  if (wrong.length > 0) return { status: "fail", detail: wrong.join("; ") };
  if (unsure.length > 0) return { status: "warn", detail: [...found, ...unsure].join("; ") };
  return { status: "ok", detail: found.join(", ") };
}

/**
 * The provider the settings name: a check of its key and of the models of the steps, a
 * check of the designer's model, and the bot's own client for one real request.
 */
function provider(
  config: BotConfig,
  env: Env,
  opts: DoctorOptions,
): {
  check(): Promise<AiCheck>;
  designer: {
    model: string /** A step uses the same model: the first check asked about it. */;
    shared: boolean;
    check(): Promise<AiCheck>;
  };
  port(): ClaudePort;
} {
  if (config.ai === "openai") {
    const service = {
      apiKey: (env.OPENAI_API_KEY ?? "").trim(),
      settings: config.openai,
      design: config.design,
      chat: config.chat,
      ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
    };
    const check = () => checkOpenAi({ ...service, models: [config.openai.model] });
    return {
      check,
      designer: { model: config.openai.model, shared: true, check },
      port: () => createOpenAi(service),
    };
  }
  if (config.ai === "gemini") {
    const gemini = {
      apiKey: (env.GEMINI_API_KEY ?? "").trim(),
      settings: config.gemini,
      design: config.design,
      chat: config.chat,
      ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
    };
    const model = config.gemini.designModel;
    return {
      check: () => checkGemini(gemini),
      designer: {
        model,
        shared: model === config.gemini.model,
        check: () => checkGemini({ ...gemini, model: { id: model, setting: "RELSPOT_GEMINI_DESIGN_MODEL" } }),
      },
      port: () => createGemini(gemini),
    };
  }
  const { apiKey, authToken } = claudeKeys(env);
  const client = () => claudeClient(env, opts);
  const steps = CLAUDE_STEPS.filter((step) => step !== "design");
  const model = config.claude.models.design;
  return {
    check: async () =>
      opts.anthropic === undefined && apiKey === null && authToken === null
        ? { ok: false, detail: "ANTHROPIC_API_KEY is not set" }
        : checkClaude(client(), config.claude, steps),
    designer: {
      model,
      shared: steps.some((step) => config.claude.models[step] === model),
      check: () => checkClaude(client(), config.claude, ["design"]),
    },
    port: () =>
      createClaude({ client: client(), settings: config.claude, design: config.design, chat: config.chat }),
  };
}

const claudeKeys = (env: Env): { apiKey: string | null; authToken: string | null } => ({
  apiKey: env.ANTHROPIC_API_KEY?.trim() || null,
  authToken: env.ANTHROPIC_AUTH_TOKEN?.trim() || null,
});
function claudeClient(env: Env, opts: DoctorOptions): Anthropic {
  const baseURL = env.ANTHROPIC_BASE_URL?.trim();
  return opts.anthropic ?? new Anthropic({ ...claudeKeys(env), ...(baseURL ? { baseURL } : {}) });
}

/**
 * What the check of the default provider leaves out: the other providers with a key, and
 * the models a route names. `own`: a step is its to do, so it has to answer; otherwise it
 * only stands in for another, or waits for an admin to choose it in /ai.
 */
function otherProviders(
  config: BotConfig,
  env: Env,
  opts: DoctorOptions,
): { name: string; own: boolean; check(): Promise<AiCheck> }[] {
  const routes = aiRoutes(config);
  /** Each provider's models, with the setting that names each. */
  const asked = new Map<AiProvider, { own: boolean; models: Map<string, string> }>();
  const ask = (provider: AiProvider, model: string, setting: string, own: boolean): void => {
    const entry = asked.get(provider) ?? { own: false, models: new Map<string, string>() };
    entry.own ||= own;
    if (!entry.models.has(model)) entry.models.set(model, setting);
    asked.set(provider, entry);
  };
  for (const step of AI_STEPS) {
    const route = routes[step];
    if (route === undefined) continue;
    const named = config.aiRoutes.has(step);
    if (named || route.provider !== config.ai) ask(route.provider, route.model, "RELSPOT_AI_ROUTES", named);
    const instead = fallbackOf(config, route, step);
    if (instead !== undefined) ask(instead.provider, instead.model, "RELSPOT_AI_FALLBACK", false);
  }
  const fetcher = opts.fetch === undefined ? {} : { fetch: opts.fetch };
  const checks: Record<AiProvider, (models: Map<string, string>) => Promise<AiCheck>> = {
    claude: (models) => checkClaude(claudeClient(env, opts), config.claude, [], models),
    openai: (models) =>
      checkOpenAi({
        apiKey: (env.OPENAI_API_KEY ?? "").trim(),
        settings: config.openai,
        models: [...models.keys()],
        ...fetcher,
      }),
    async gemini(models) {
      const found: string[] = [];
      for (const [id, setting] of models) {
        const check = await checkGemini({
          apiKey: (env.GEMINI_API_KEY ?? "").trim(),
          settings: config.gemini,
          model: { id, setting },
          ...fetcher,
        });
        if (!check.ok) return check;
        found.push(check.detail);
      }
      return { ok: true, detail: found.join(", ") };
    },
  };
  return [...asked].map(([provider, { own, models }]) => ({
    name: provider === config.ai ? `${provider} routes` : provider,
    own,
    check: () => checks[provider](models),
  }));
}

/**
 * The templates the team saved: how many the database holds, and that their folder takes a
 * file. The bot makes the folder at its start; before that there is nothing to try.
 */
async function checkTeamTemplates(config: BotConfig): Promise<Finding> {
  const dir = teamTemplatesDir(config.dataDir);
  const file = path.join(config.dataDir, "relspot.db");
  let saved: number | undefined;
  try {
    saved = existsSync(file) ? savedTemplateCount(file) : undefined;
  } catch {
    // A database that cannot be read is the data check's finding.
  }
  const count = saved === undefined || saved === 0 ? "none saved" : `${saved} saved`;
  if (!existsSync(dir)) return { status: "ok", detail: `${count}; the bot makes ${dir} at its start` };
  const probe = path.join(dir, `.doctor-${process.pid}`);
  try {
    await writeFile(probe, "");
    await rm(probe);
  } catch (error) {
    return { status: "fail", detail: `${dir} cannot be written (${reason(error)})` };
  }
  return { status: "ok", detail: `${count}, laid out in ${dir}` };
}

/**
 * Puts one small file in the archive and gets it back. The file is written over at the next
 * check and never removed: nothing is ever deleted from the bucket, so the keys need no
 * right to delete.
 */
async function checkArchive(archive: Archive, bucket: string): Promise<Finding> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "relspot-doctor-"));
  try {
    const written = `relspot doctor ${new Date().toISOString()} ${randomUUID()}\n`;
    await writeFile(path.join(dir, "put.txt"), written);
    await archive.put(archiveKeys.check, path.join(dir, "put.txt"));
    await archive.get(archiveKeys.check, path.join(dir, "got.txt"));
    return (await readFile(path.join(dir, "got.txt"), "utf8")) === written
      ? { status: "ok", detail: `the bucket "${bucket}" takes a file and gives it back` }
      : { status: "fail", detail: `the bucket "${bucket}" gave back something else than it was given` };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Has the voice service write out one second of a tone: it takes the key, or says why not. */
async function tryVoice(transcriber: Transcriber): Promise<Finding> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "relspot-doctor-"));
  try {
    const file = path.join(dir, "tone.wav");
    await writeFile(file, testTone());
    await transcriber.transcribe(file, "audio/wav");
    return { status: "ok", detail: "the service took the key and a test sound" };
  } catch (error) {
    return { status: "fail", detail: error instanceof VoiceError ? error.message : reason(error) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Whether the key may have a text read aloud. Nothing is read: the voice that is asked for does not exist. */
async function trySpeaker(speaker: Speaker): Promise<Finding> {
  try {
    await speaker.mayBeUsed();
    return { status: "ok", detail: "the key may have texts read aloud" };
  } catch (error) {
    // Everything else works without it: who asks for a narration is told.
    const why = error instanceof VoiceError ? error.message : reason(error);
    const how =
      error instanceof VoiceError && error.code === "auth"
        ? "; switch Text to Speech on for this key in ElevenLabs"
        : "";
    return { status: "warn", detail: `no narration can be made: ${why}${how}` };
  }
}

/** One short request for a post's text, as the bot itself would make it. */
async function askOnce(config: BotConfig, port: ClaudePort): Promise<Finding> {
  try {
    const { usage } = await port.platformTexts({
      editorText: "هذا اختبار جاهزية من البوت.",
      voice: "",
      platforms: config.platforms.slice(0, 1),
    });
    return { status: "ok", detail: `answered by ${usage.at(-1)?.servedModel ?? "an unnamed model"}` };
  } catch (error) {
    return {
      status: "fail",
      detail: error instanceof ClaudeError ? `${error.code}: ${error.message}` : reason(error),
    };
  }
}

/**
 * Looks at everything the bot needs on this machine, in the order it needs it, and says
 * what it found. It asks and reads only: no update is taken from Telegram, and the
 * database is opened for reading. The one thing it writes is a small file in the archive,
 * when there is one, which it reads back. With `live` it also makes one real request to
 * the provider and sends each admin a line. No finding holds the token or a key.
 */
export async function diagnose(env: Env, opts: DoctorOptions = {}): Promise<Check[]> {
  const mask = maskOf(envSecrets(env));
  const checks: Check[] = [];
  /** Runs one check. Whatever it throws is its finding, not the doctor's end. */
  const look = async (name: string, work: () => Promise<Finding> | Finding): Promise<Check["status"]> => {
    let finding: Finding;
    try {
      finding = await work();
    } catch (error) {
      finding = { status: "fail", detail: reason(error) };
    }
    checks.push({ name, status: finding.status, detail: mask(finding.detail) });
    return finding.status;
  };

  let config: BotConfig | undefined;
  let rendererConfig: RendererConfig | undefined;
  await look("settings", () => {
    try {
      const read = loadBotConfig(env, { renderConcurrency: 1 });
      if (read.rendererUrl === undefined) {
        rendererConfig = loadRendererConfig(localRendererEnv(env, read.dataDir));
      }
      config = read;
    } catch (error) {
      if (error instanceof BotConfigError || error instanceof ConfigError) {
        return { status: "fail", detail: error.message };
      }
      throw error;
    }
    return {
      status: "ok",
      detail: `${plural(config.adminIds.length, "admin")}, ${config.aiName}, data in ${config.dataDir}`,
    };
  });
  // Without its settings there is nothing to ask anyone.
  if (config === undefined) return checks;
  const settings: BotConfig = config;
  const send = opts.fetch ?? fetch;
  const ai = provider(settings, env, opts);

  await look("data", () => checkData(settings, opts.disk ?? systemDisk));
  let rights: GroupRights | undefined;
  const telegramStatus = await look("telegram", () =>
    checkTelegram(settings, send, (found) => {
      rights = found;
    }),
  );
  if (rights !== undefined) {
    const found: GroupRights = rights;
    await look("groups", () => checkGroups(found));
  }
  const aiStatus = await look(settings.ai, async () => {
    const { ok, detail } = await ai.check();
    return { status: ok ? "ok" : "fail", detail };
  });
  // New styles and changes beyond the fields need the designer; everything else works without it.
  await look("designer", async () => {
    if (aiStatus === "fail") return { status: "fail", detail: `not tried: the ${settings.ai} check failed` };
    if (!ai.designer.shared) {
      const { ok, detail } = await ai.designer.check();
      if (!ok) return { status: "fail", detail };
    }
    const { rounds, timeoutMs } = settings.design;
    return {
      status: "ok",
      detail: `${ai.designer.model}, up to ${plural(rounds, "round")} of correction, ${Math.round(timeoutMs / 1000)} s a request`,
    };
  });
  for (const other of otherProviders(settings, env, opts)) {
    await look(other.name, async () => {
      const { ok, detail } = await other.check();
      if (ok) return { status: "ok", detail };
      return other.own
        ? { status: "fail", detail }
        : { status: "warn", detail: `${detail}; nothing needs it while ${settings.aiName} answers` };
    });
  }
  await look("conversation", () => {
    const { enabled, rounds, memory } = settings.chat;
    if (!enabled) {
      return { status: "ok", detail: "off (RELSPOT_CHAT): messages are handled by their place alone" };
    }
    const model = aiRoutes(settings).chat?.model;
    return {
      status: "ok",
      detail: `on: ${model}, up to ${plural(rounds, "round")} a message, ${plural(memory, "earlier turn")} remembered`,
    };
  });
  const voiceKey = (env.ELEVENLABS_API_KEY ?? "").trim();
  await look("voice", () => {
    if (voiceKey === "") {
      return {
        status: "ok",
        detail:
          "off: ELEVENLABS_API_KEY is not set, and a voice message is answered that voice is not set up",
      };
    }
    // A voice message is words for the conversation: without one it is refused like any file.
    if (!settings.chat.enabled) {
      return {
        status: "warn",
        detail: "a key is set, but RELSPOT_CHAT is off: voice messages are not taken",
      };
    }
    const { model, maxSeconds } = settings.voice;
    return {
      status: "ok",
      detail: `on: ${model}, messages up to ${maxSeconds} s (the key is tried with --live)`,
    };
  });
  await look("narration", () =>
    voiceKey === ""
      ? { status: "ok", detail: "off: it needs ELEVENLABS_API_KEY" }
      : {
          status: "ok",
          detail: `on: ${settings.voice.speechModel}, texts up to ${settings.voice.speechMaxChars} characters; an admin adds the voices with /voices`,
        },
  );
  await look("drive", async () => {
    const credentials = readDriveCredentials(env.GOOGLE_DRIVE_KEY);
    if (credentials === undefined) {
      return {
        status: "ok",
        detail: "off: GOOGLE_DRIVE_KEY is not set, and a link to Drive is answered that Drive is not set up",
      };
    }
    const { ok, detail } = await createDrive({
      credentials,
      baseUrl: settings.drive.baseUrl,
      ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
    }).check();
    if (!ok) return { status: "fail", detail };
    return {
      status: "ok",
      detail: credentials.kind === "account" ? `on: folders are shared with ${detail}` : `on: ${detail}`,
    };
  });
  await look("montage", () => {
    const { maxFiles, maxBytes, maxFootageSec, maxSec } = settings.montage;
    const ears = voiceKey === "" ? aiRoutes(settings).listen?.model : settings.voice.model;
    const heard =
      ears === undefined
        ? "what is said in it is not heard: that needs ELEVENLABS_API_KEY or GEMINI_API_KEY"
        : `what is said in it is written out by ${ears}`;
    return {
      status: "ok",
      detail: `up to ${plural(maxFiles, "file")}, ${Math.round(maxBytes / 1024 ** 2)} MB and ${Math.round(maxFootageSec / 60)} min of footage, videos ${maxSec === undefined ? "as long as the material asks for" : `up to ${maxSec} s`}; ${heard}`,
    };
  });
  await look("renderer", () => checkRenderer(settings, rendererConfig, opts.fetch));
  await look("team templates", () => checkTeamTemplates(settings));
  const bucket = settings.archive;
  if (bucket !== undefined) {
    await look("archive", () => checkArchive(opts.archive ?? createS3Archive(bucket), bucket.bucket));
  }
  await look("tools", () => checkTools(opts.run ?? runProgram));
  await look("time zone", () =>
    (env.RELSPOT_TIME_ZONE ?? "").trim() === ""
      ? {
          status: "warn",
          detail: `RELSPOT_TIME_ZONE is not set: the machine's zone, ${settings.timeZone}, dates the day's requests and the backups`,
        }
      : { status: "ok", detail: settings.timeZone },
  );

  if (opts.live) {
    await look(`${settings.ai} live`, () =>
      aiStatus === "fail"
        ? { status: "fail", detail: `not tried: the ${settings.ai} check failed` }
        : askOnce(settings, ai.port()),
    );
    if (voiceKey !== "") {
      await look("voice live", () =>
        tryVoice(
          createTranscriber({
            apiKey: voiceKey,
            settings: settings.voice,
            ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
          }),
        ),
      );
      await look("narration live", () =>
        trySpeaker(
          createSpeaker({
            apiKey: voiceKey,
            settings: settings.voice,
            ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
          }),
        ),
      );
    }
    await look("admins", () =>
      telegramStatus === "fail"
        ? { status: "fail", detail: "not tried: the telegram check failed" }
        : tellAdmins(settings, send),
    );
  }
  return checks;
}

/** One line for each check, and a last line that says whether the machine is ready. */
export function report(checks: Check[]): string[] {
  const width = Math.max(...checks.map((check) => check.name.length));
  const lines = checks.map(
    (check) => `${check.status.padEnd(4)} ${check.name.padEnd(width)}  ${check.detail}`,
  );
  const failed = checks.filter((check) => check.status === "fail").length;
  const warned = checks.filter((check) => check.status === "warn").length;
  if (failed > 0) lines.push(`not ready: ${plural(failed, "check")} failed`);
  else lines.push(warned > 0 ? `ready, with ${plural(warned, "warning")}` : "ready");
  return lines;
}

const USAGE = "usage: node packages/bot/src/doctor.ts [--live]";

/** The command: prints the report and resolves with the exit code, 1 when a check failed. */
export async function main(
  argv: string[],
  env: Env,
  opts: DoctorOptions & { write?: (line: string) => void } = {},
): Promise<number> {
  const write = opts.write ?? ((line: string) => void process.stdout.write(`${line}\n`));
  if (argv.some((arg) => arg !== "--live")) {
    write(USAGE);
    return 1;
  }
  const checks = await diagnose(env, { ...opts, live: opts.live ?? argv.includes("--live") });
  for (const line of report(checks)) write(line);
  return checks.some((check) => check.status === "fail") ? 1 : 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Ended by hand: a connection kept open for reuse would hold the process for seconds.
  process.exit(await main(process.argv.slice(2), process.env));
}
