import { readFileSync } from "node:fs";
import path from "node:path";
import { autoRetry } from "@grammyjs/auto-retry";
import { Bot } from "grammy";
import type { BotFullInfo } from "grammy/types";
import { registerAccess } from "./access.ts";
import { registerJobActions, textRouter } from "./actions.ts";
import type { ClaudePort } from "./claude/client.ts";
import type { Clock } from "./clock.ts";
import { publishCommands, registerCommands } from "./commands.ts";
import type { BotConfig } from "./config.ts";
import { JobEngine } from "./engine.ts";
import { registerIntake } from "./intake.ts";
import type { Logger } from "./log.ts";
import { M } from "./messages.ts";
import type { RendererPort } from "./renderer-port.ts";
import { type DiskProbe, estimateJobBytes, Storage, systemDisk } from "./storage.ts";
import type { Store } from "./store/store.ts";
import { createTelegramFiles } from "./telegram-files.ts";

export interface AppDeps {
  config: BotConfig;
  store: Store;
  log: Logger;
  clock: Clock;
  claude: ClaudePort;
  renderer: RendererPort;
  /** Who the bot is. Without it, start() asks Telegram. */
  botInfo?: BotFullInfo;
  /** Used to download files from the cloud Bot API. */
  fetch?: typeof fetch;
  /** Reads the data disk's size and free space. Without it, the operating system is asked. */
  disk?: DiskProbe;
}

export interface App {
  bot: Bot;
  /** Takes up what the last run left unfinished, then begins receiving updates. Resolves once the bot is listening. */
  start(): Promise<void>;
  /**
   * Stops receiving updates, waits for the work in hand, then closes the renderer and the
   * database. Renders that wait in the queue are left for the next start.
   */
  stop(): Promise<void>;
  /** Runs work outside the update that started it. A failure is logged, never lost. */
  track(work: Promise<unknown>): void;
  /** Resolves when no tracked work is still running. */
  settled(): Promise<void>;
}

/** The disk is swept this often: old media goes, and the jobs are brought back within their budget. */
const SWEEP_EVERY_MS = 3_600_000;
/** How many times a refused or failed call to Telegram is sent again, and the longest wait it accepts. */
const TELEGRAM_RETRIES = 3;
const TELEGRAM_MAX_WAIT_S = 60;
/** How many handled updates are remembered, to tell a repeat delivery from a new update. */
const REMEMBERED_UPDATES = 500;
const UPDATES_KEY = "handled-updates";
/** The version the admins are told at start. */
const VERSION = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }
).version;

/**
 * The bot: one grammY instance with its handlers. An update is handled quickly and in
 * order; anything slow (Claude, rendering) runs as tracked background work, so one
 * editor's request never holds up another's message.
 */
export function createApp(deps: AppDeps): App {
  const { config, store, log, clock } = deps;
  const bot = new Bot(config.token, {
    client: { apiRoot: config.telegram.apiRoot },
    ...(deps.botInfo ? { botInfo: deps.botInfo } : {}),
  });
  bot.api.config.use(autoRetry({ maxRetryAttempts: TELEGRAM_RETRIES, maxDelaySeconds: TELEGRAM_MAX_WAIT_S }));

  const running = new Set<Promise<void>>();
  const track = (work: Promise<unknown>): void => {
    const watched: Promise<void> = work
      .then(
        () => undefined,
        (error: unknown) => log.error("background work failed", { error }),
      )
      .finally(() => running.delete(watched));
    running.add(watched);
  };
  const settled = async (): Promise<void> => {
    while (running.size > 0) await Promise.all(running);
  };

  // Once the bot is stopping, an update is left alone: Telegram was not told that it was
  // received, and delivers it again to the next run.
  let stopping: Promise<void> | undefined;
  bot.use(async (_ctx, next) => {
    if (stopping === undefined) await next();
  });

  // The bot talks to people one to one: a group or a channel gets no answer at all.
  bot.use(async (ctx, next) => {
    if (ctx.chat?.type === "private") await next();
  });

  // A handler that breaks is logged with its details; the person is told in Arabic, without them.
  bot.use(async (ctx, next) => {
    try {
      await next();
    } catch (error) {
      log.error("an update could not be handled", { updateId: ctx.update.update_id, error });
      try {
        if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: M.unexpected });
        else await ctx.reply(M.unexpected);
      } catch (failure) {
        log.warn("the error could not be reported to the chat", { error: failure });
      }
    }
  });

  // After a crash Telegram delivers again everything it was not told was received, handled
  // or not. What was handled to the end is skipped; what broke halfway is handled again.
  // The numbers are kept exactly: after a quiet week Telegram starts numbering anywhere.
  const handled: number[] = JSON.parse(store.getMeta(UPDATES_KEY) ?? "[]");
  const seen = new Set(handled);
  bot.use(async (ctx, next) => {
    const id = ctx.update.update_id;
    if (seen.has(id)) {
      log.info("an update delivered again was skipped", { updateId: id });
      return;
    }
    await next();
    seen.add(id);
    handled.push(id);
    while (handled.length > REMEMBERED_UPDATES) seen.delete(handled.shift() as number);
    store.setMeta(UPDATES_KEY, JSON.stringify(handled));
  });

  registerAccess(bot, deps);

  bot.command(["start", "help"], (ctx) => ctx.reply(M.help));

  const files = createTelegramFiles({
    api: bot.api,
    token: config.token,
    apiRoot: config.telegram.apiRoot,
    ...(config.telegram.filesDir === undefined ? {} : { filesDir: config.telegram.filesDir }),
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
  });
  // The team's style guide is read once: a change to it takes effect at the next start.
  let voice = "";
  try {
    voice = readFileSync(path.join(deps.renderer.brandDir, "voice.md"), "utf8");
  } catch (error) {
    log.warn("the style guide could not be read: the platform texts are written without it", { error });
  }
  const engine = new JobEngine({ ...deps, api: bot.api, files, track, voice });
  registerCommands(bot, deps, engine);
  registerJobActions(bot, deps, engine);

  // After the commands and the buttons: it takes every message nothing above answered.
  const storage = new Storage({
    store,
    disk: deps.disk ?? systemDisk,
    clock,
    dataDir: config.dataDir,
    settings: config.storage,
    log,
  });
  /** The admins have been told that the disk is nearly full, and it has not had room since. */
  let shortageTold = false;
  /** Asks the storage whether a new request may come in, before anything of it is recorded. */
  async function admit(inputBytes: number): Promise<"ok" | "disk_guard" | "over_budget"> {
    const verdict = await storage.admit(
      estimateJobBytes({
        inputBytes,
        pictures: 1,
        sizes: config.defaultSizes,
        imageScale: deps.renderer.imageScale,
      }),
    );
    if (verdict.ok) {
      shortageTold = false;
      return "ok";
    }
    if (verdict.reason === "over_budget") return verdict.reason;
    log.warn("the data disk is nearly full: new requests are refused", {
      freeBytes: verdict.freeBytes,
      minFreeBytes: verdict.minFreeBytes,
    });
    if (!shortageTold) {
      shortageTold = true;
      for (const adminId of config.adminIds) {
        try {
          await bot.api.sendMessage(adminId, M.diskFullAdmins(verdict.freeBytes, verdict.minFreeBytes));
        } catch (error) {
          log.warn("an admin could not be told that the disk is nearly full", { adminId, error });
        }
      }
    }
    return verdict.reason;
  }

  const intake = registerIntake(
    bot,
    { ...deps, track },
    { ready: (jobId) => engine.accept(jobId), text: textRouter(deps, engine), admit },
  );

  // A button nothing above knows is one of an older version, or not one of the bot's.
  bot.on("callback_query", (ctx) => ctx.answerCallbackQuery({ text: M.stale }));

  // ----- the disk: a sweep at start and every hour after
  let sweeping = false;
  let cancelSweep: (() => void) | undefined;
  async function sweep(): Promise<void> {
    if (sweeping) return;
    sweeping = true;
    try {
      const { expired, evicted } = await storage.sweep();
      if (expired.length + evicted.length > 0) log.info("the disk was swept", { expired, evicted });
    } catch (error) {
      log.error("the disk could not be swept", { error });
    } finally {
      sweeping = false;
    }
  }
  function sweepHourly(): void {
    cancelSweep = clock.after(SWEEP_EVERY_MS, () => {
      track(sweep());
      sweepHourly();
    });
  }

  bot.catch((failure) => {
    log.error("an update could not be handled", {
      updateId: failure.ctx.update.update_id,
      error: failure.error,
    });
  });

  let polling: Promise<void> | undefined;

  return {
    bot,
    track,
    settled,
    async start() {
      await bot.init();
      await engine.recover();
      intake.recover();
      await publishCommands(bot.api, config.adminIds, log);
      await sweep();
      sweepHourly();
      await new Promise<void>((resolve, reject) => {
        polling = bot.start({
          allowed_updates: ["message", "callback_query"],
          onStart: () => resolve(),
        });
        polling.catch(reject);
      });
      log.info("the bot is listening", { username: bot.botInfo.username, version: VERSION });
      for (const adminId of config.adminIds) {
        try {
          await bot.api.sendMessage(adminId, M.started(VERSION));
        } catch (error) {
          log.warn("an admin could not be told that the bot started", { adminId, error });
        }
      }
    },
    stop() {
      stopping ??= (async () => {
        cancelSweep?.();
        cancelSweep = undefined;
        intake.stop();
        engine.stop();
        await bot.stop();
        await polling?.catch((error: unknown) => log.error("polling ended with an error", { error }));
        await settled();
        await deps.renderer
          .close()
          .catch((error: unknown) => log.error("the renderer could not be closed", { error }));
        store.close();
        log.info("the bot stopped");
      })();
      return stopping;
    },
  };
}
