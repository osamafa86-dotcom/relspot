import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { autoRetry } from "@grammyjs/auto-retry";
import { Bot, HttpError, type Transformer } from "grammy";
import type { BotFullInfo } from "grammy/types";
import { registerAccess } from "./access.ts";
import { referenceRouter, registerJobActions, textRouter } from "./actions.ts";
import { registerAi } from "./ai/card.ts";
import { aiRoutes, routeText } from "./ai/routes.ts";
import { type AiService, presetOf } from "./ai/service.ts";
import type { Archive } from "./archive.ts";
import { Backups } from "./backups.ts";
import { type Conversation, createConversation } from "./chat/conversation.ts";
import type { ClaudePort } from "./claude/client.ts";
import type { Clock } from "./clock.ts";
import { publishCommands, registerCommands } from "./commands.ts";
import type { BotConfig } from "./config.ts";
import type { Drive } from "./drive.ts";
import { JobEngine } from "./engine.ts";
import { groupGate, registerGroups } from "./groups.ts";
import { startHeartbeat } from "./heartbeat.ts";
import { bringsMedia, bringsToMontage, type Intake, registerIntake } from "./intake.ts";
import type { Logger } from "./log.ts";
import { M } from "./messages.ts";
import { registerNarrationCommands } from "./narration/commands.ts";
import { createNarrationDesk, type NarrationDesk } from "./narration/desk.ts";
import type { Speaker } from "./narration/speech.ts";
import { registerOutletActions } from "./outlets/actions.ts";
import { NAME_MAX } from "./outlets/profile.ts";
import { createWorkshop, onlyLinks, type Workshop } from "./outlets/workshop.ts";
import { answerIn, isGroup, mayMove, notModified } from "./places.ts";
import type { RendererPort } from "./renderer-port.ts";
import { registerSignature } from "./signature.ts";
import { type DiskProbe, estimateJobBytes, Storage, systemDisk } from "./storage.ts";
import type { Store } from "./store/store.ts";
import { layOutTeamTemplates } from "./team-templates.ts";
import { createTelegramFiles, transferLimits } from "./telegram-files.ts";
import { registerTemplateActions } from "./template-actions.ts";
import { registerGlossary } from "./translation/glossary.ts";
import { VERSION } from "./version.ts";
import { createListener, type Transcriber } from "./voice.ts";

export interface AppDeps {
  config: BotConfig;
  store: Store;
  log: Logger;
  clock: Clock;
  claude: ClaudePort;
  /** Where the bot hears that one provider of several is stood in for by another. */
  onFallback?: AiService["onFallback"];
  renderer: RendererPort;
  /** Who the bot is. Without it, start() asks Telegram. */
  botInfo?: BotFullInfo;
  /** Used to download files from the cloud Bot API. */
  fetch?: typeof fetch;
  /** Reads the data disk's size and free space. Without it, the operating system is asked. */
  disk?: DiskProbe;
  /** The permanent archive. Without it deliveries are kept on this machine only, for their retention. */
  archive?: Archive;
  /** Google Drive. Without it a link to Drive is answered with what it needs. */
  drive?: Drive;
  /** Writes voice messages out. Without it the bot says that voice is not set up. */
  transcriber?: Transcriber;
  /** Reads a text aloud, for a narration. Without one the bot says that it is not set up. */
  speaker?: Speaker;
}

export interface App {
  bot: Bot;
  /** What carries the jobs: for what has no message or button of its own. */
  engine: JobEngine;
  /** What takes pictures, clips and their texts in. */
  intake: Intake;
  /** Where an admin adds and changes the pages the team publishes on. */
  workshop: Workshop;
  /** Where montages get a voice that reads their text. */
  narration: NarrationDesk;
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
  /**
   * Resolves, with the reason, when the bot stops hearing while it should be listening:
   * Telegram refused its token, or another process asks for its updates. It is logged when
   * it happens; a bot in that state does nothing more, and its process should end with a
   * failure so that whatever runs it starts it again. Never resolves otherwise.
   */
  failed: Promise<unknown>;
}

const DAY_MS = 86_400_000;
/** The disk is swept this often: old media goes, and the jobs are brought back within their budget. */
const SWEEP_EVERY_MS = 3_600_000;
/** How many times a call Telegram refused for the moment is sent again, and the longest wait it accepts. */
const TELEGRAM_RETRIES = 3;
const TELEGRAM_MAX_WAIT_S = 60;
/** A call that never reached Telegram is made again after each of these waits, then given up. */
const NETWORK_WAITS_MS = [1000, 2000, 4000];
/** How long a stop waits for Telegram to hear which updates were handled. */
const STOP_CONFIRM_MS = 10_000;
/** How many handled updates are remembered, to tell a repeat delivery from a new update. */
const REMEMBERED_UPDATES = 500;
const UPDATES_KEY = "handled-updates";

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
  // The plugin repeats a call Telegram asked to have repeated. Left to itself it would also
  // repeat one that never reached Telegram: for ever, up to an hour apart, and in silence.
  bot.api.config.use(
    autoRetry({
      maxRetryAttempts: TELEGRAM_RETRIES,
      maxDelaySeconds: TELEGRAM_MAX_WAIT_S,
      rethrowHttpErrors: true,
    }),
  );
  let unreachable = false;
  const reach: Transformer = async (prev, method, payload, signal) => {
    for (let attempt = 1; ; attempt++) {
      try {
        const answer = await prev(method, payload, signal);
        if (unreachable && method === "getUpdates") {
          unreachable = false;
          log.info("Telegram is reachable again");
        }
        return answer;
      } catch (error) {
        if (!(error instanceof HttpError) || signal?.aborted) throw error;
        if (method === "getUpdates") {
          // The polling loop asks again by itself, every three seconds, for as long as it takes.
          if (!unreachable) log.warn("Telegram cannot be reached: the bot keeps asking", { error });
          unreachable = true;
          throw error;
        }
        const wait = NETWORK_WAITS_MS[attempt - 1];
        if (wait === undefined) throw error;
        log.warn("Telegram could not be reached: the call is made again", { method, attempt, error });
        await new Promise<void>((resolve) => clock.after(wait, resolve));
      }
    }
  };
  bot.api.config.use(reach);

  // A group that is made a supergroup gets a new number. What was on its way to the old one is
  // refused with the new number, and is sent there, once. A change to a message of the old chat
  // is not: the new one does not have that message.
  const follow: Transformer = async (prev, method, payload, signal) => {
    const answer = await prev(method, payload, signal);
    const from = (payload as { chat_id?: unknown } | undefined)?.chat_id;
    if (answer.ok || typeof from !== "number") return answer;
    let to = answer.parameters?.migrate_to_chat_id;
    if (to === undefined && method.startsWith("edit") && mayMove(from) && !notModified(answer.description)) {
      // A change that fails in a closed chat fails without the new number. Only a call that
      // writes there is given it, and this one leaves nothing behind.
      const asked = await prev("sendChatAction", { chat_id: from, action: "typing" }, signal);
      to = asked.ok ? undefined : asked.parameters?.migrate_to_chat_id;
      if (to !== undefined) answer.parameters = { ...answer.parameters, migrate_to_chat_id: to };
    }
    if (to === undefined) return answer;
    moved(from, to);
    if ("message_id" in payload || "message_ids" in payload) return answer;
    // The message it answered has another number there, which nobody is told.
    const { reply_parameters: _, ...rest } = payload as Record<string, unknown>;
    return prev(method, { ...rest, chat_id: to } as typeof payload, signal);
  };
  bot.api.config.use(follow);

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

  /** What the bot holds of a group goes to the group's new number at once; showing it again takes its time. */
  const moved = (from: number, to: number): void => track(engine.movedChat(from, to));

  // Once the bot is stopping, an update is left alone: Telegram was not told that it was
  // received, and delivers it again to the next run.
  let stopping: Promise<void> | undefined;
  bot.use(async (_ctx, next) => {
    if (stopping === undefined) await next();
  });

  // The bot talks to people one to one, and in the groups an admin linked. A channel gets no
  // answer at all, nor does a person who only blocked the bot or let it back in.
  const forTheBot = groupGate(deps, (msg) => bringsMedia(msg) || bringsToMontage(store, msg));
  bot.use(async (ctx, next) => {
    const type = ctx.chat?.type;
    if (type === "private" && ctx.myChatMember === undefined) await next();
    else if ((type === "group" || type === "supergroup") && forTheBot(ctx)) await next();
  });

  // A handler that breaks is logged with its details; the person is told in Arabic, without them.
  bot.use(async (ctx, next) => {
    try {
      await next();
    } catch (error) {
      log.error("an update could not be handled", { updateId: ctx.update.update_id, error });
      try {
        if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: M.unexpected });
        else await answerIn(ctx, M.unexpected);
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

  registerGroups(bot, deps, { moved, unserved: (chatId) => engine.unserved(chatId) });
  registerAccess(bot, deps);

  bot.command(["start", "help"], (ctx) => {
    const outlets = store.outlets();
    return ctx.reply(
      [
        ...(config.chat.enabled ? [M.helpTalk] : []),
        M.help,
        ...(outlets.length > 1 ? [M.helpOutlets(outlets.map(({ profile }) => profile.name))] : []),
      ].join("\n\n"),
    );
  });

  const files = createTelegramFiles({
    api: bot.api,
    token: config.token,
    apiRoot: config.telegram.apiRoot,
    timeoutMs: config.telegram.downloadTimeoutMs,
    ...(config.telegram.filesDir === undefined ? {} : { filesDir: config.telegram.filesDir }),
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
  });
  // The team's style guide is read once: a change to it takes effect at the next start.
  let voice = "";
  try {
    const { name } = JSON.parse(readFileSync(path.join(deps.renderer.brandDir, "brand.json"), "utf8"));
    store.ensureBuiltinOutlet(String(name).slice(0, NAME_MAX), clock.now());
  } catch (error) {
    log.warn("the built-in identity could not be read: it is no page to choose", { error });
  }
  try {
    voice = readFileSync(path.join(deps.renderer.brandDir, "voice.md"), "utf8");
  } catch (error) {
    log.warn("the style guide could not be read: the platform texts are written without it", { error });
  }
  const storage = new Storage({
    store,
    disk: deps.disk ?? systemDisk,
    clock,
    dataDir: config.dataDir,
    settings: config.storage,
    log,
    archive: deps.archive !== undefined,
  });
  /** The admins have been told that the disk is nearly full, and it has not had room since. */
  let shortageTold = false;
  /** Asks the storage whether a new request may come in, before anything of it is recorded. */
  async function admit(
    inputBytes: number,
    videoSeconds?: number,
    workBytes = 0,
  ): Promise<"ok" | "disk_guard" | "over_budget"> {
    const verdict = await storage.admit(
      estimateJobBytes({
        inputBytes,
        // A clip is counted by its length, a picture by its pixels.
        pictures: videoSeconds === undefined ? 1 : 0,
        sizes: config.defaultSizes,
        imageScale: deps.renderer.imageScale,
        ...(videoSeconds === undefined ? {} : { videoSeconds }),
      }),
      workBytes,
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

  const engine = new JobEngine({ ...deps, api: bot.api, files, track, voice, admit });
  const narration = createNarrationDesk({
    ...deps,
    api: bot.api,
    track,
    reading: (jobId, input) => engine.asked(jobId, () => deps.claude.reading(input)),
    begin: (jobId, by, opts) => intake.begin(jobId, by, opts),
  });
  registerSignature(bot, deps, files, transferLimits(config.telegram.apiRoot).downloadBytes);
  registerCommands(bot, deps, engine, () => workshop);
  registerJobActions(bot, deps, engine, {
    begin: (jobId, by) => intake.begin(jobId, by),
    apart: (jobId) => intake.apart(jobId),
    narration,
  });
  registerTemplateActions(bot, deps);
  registerGlossary(bot, deps);
  registerNarrationCommands(bot, deps);
  registerAi(bot, deps);
  const workshop = createWorkshop({
    ...deps,
    api: bot.api,
    files,
    track,
    askFailed: (error) => engine.askFailed(error),
  });
  registerOutletActions(bot, deps, workshop);
  deps.onFallback?.((event) => {
    log.warn("a provider is out of order, and another was asked", {
      step: event.step,
      code: event.code,
      from: routeText(event.from),
      to: routeText(event.to),
    });
    engine.stoodIn(event);
  });

  // A text by its place alone: a reply to a job's message, or what the chat is asked for.
  const byPlace = textRouter(deps, engine);
  let conversation: Conversation | undefined;
  let listen: ReturnType<typeof createListener> | undefined;
  // After the commands and the buttons: it takes every message nothing above answered.
  const intake: Intake = registerIntake(
    bot,
    { ...deps, track },
    {
      ready: (jobId) => engine.accept(jobId),
      text: async (ctx, text, rawLength) => {
        if (conversation === undefined) return byPlace(ctx, text, rawLength);
        // Every text is a turn of the conversation, which runs outside this update.
        conversation.take(ctx, text, "text", rawLength);
        return true;
      },
      voice: async (ctx, note) => {
        if (listen === undefined) return false;
        // Fetching and writing it out takes seconds: outside this update.
        track(listen(ctx, note));
        return true;
      },
      reference: referenceRouter(deps, engine),
      admit,
      narration,
      workshop: {
        file: (msg) => workshop.takeFile(msg),
        // A conversation understands which words are for the page, and which are not.
        text: async (msg, text) =>
          (conversation === undefined || onlyLinks(text)) &&
          (await workshop.takeText(msg.chat.id, text, msg.reply_to_message?.message_id)),
      },
    },
  );
  if (config.chat.enabled) {
    conversation = createConversation(
      { ...deps, track },
      {
        engine,
        api: bot.api,
        giveText: intake.giveText,
        openMontage: intake.openMontage,
        begin: intake.begin,
        apart: intake.apart,
        narration,
        continues: intake.continues,
        workshop,
        fallback: async (ctx, text, rawLength) =>
          (ctx.chat !== undefined &&
            (await narration.text({
              ...{ chatId: ctx.chat.id, text, by: ctx.from?.id ?? ctx.chat.id, alone: true },
              ...(ctx.msg?.reply_to_message === undefined
                ? {}
                : { repliedTo: ctx.msg.reply_to_message.message_id }),
            }))) ||
          (ctx.chat !== undefined &&
            !isGroup(ctx.chat.id) &&
            (await workshop.takeText(ctx.chat.id, text, ctx.msg?.reply_to_message?.message_id))) ||
          byPlace(ctx, text, rawLength),
        voice: deps.transcriber !== undefined,
      },
    );
    listen = createListener(
      { ...deps, track },
      {
        api: bot.api,
        files,
        conversation,
        ...(deps.transcriber === undefined ? {} : { transcriber: deps.transcriber }),
      },
    );
  }

  // A button nothing above knows is one of an older version, or not one of the bot's.
  bot.on("callback_query", (ctx) => ctx.answerCallbackQuery({ text: M.stale }));

  // ----- the disk and the day's backup: a round at start and every hour after
  let stopHeartbeat: (() => void) | undefined;
  let sweeping = false;
  let cancelSweep: (() => void) | undefined;
  const backups = new Backups({
    store,
    clock,
    dir: path.join(config.dataDir, "backups"),
    keepDays: config.backupKeepDays,
    timeZone: config.timeZone,
    log,
    ...(deps.archive === undefined ? {} : { archive: deps.archive }),
  });
  async function sweep(): Promise<void> {
    if (sweeping) return;
    sweeping = true;
    try {
      // The archive first: what it takes in this round, the disk may let go in the same round.
      try {
        await engine.archivePending();
      } catch (error) {
        log.error("the deliveries could not be archived", { error });
      }
      try {
        const { expired, evicted } = await storage.sweep();
        if (expired.length + evicted.length > 0) log.info("the disk was swept", { expired, evicted });
      } catch (error) {
        log.error("the disk could not be swept", { error });
      }
      // A conversation is remembered as long as the material it was about is kept.
      try {
        const dropped = store.dropTurnsBefore(clock.now() - config.storage.retentionDays * DAY_MS);
        if (dropped > 0) log.info("old turns of conversations were dropped", { dropped });
      } catch (error) {
        log.error("the conversations could not be swept", { error });
      }
      // The day's backup, with the same hourly round: the first round of a new day makes it.
      try {
        await backups.run();
      } catch (error) {
        log.error("the database could not be backed up", { error });
      }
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
  let lost: (reason: unknown) => void = () => {};
  const failed = new Promise<unknown>((resolve) => {
    lost = resolve;
  });

  return {
    bot,
    engine,
    intake,
    workshop,
    narration,
    track,
    settled,
    failed,
    async start() {
      // Who the bot is. Asked directly: grammY's own way of asking tries for ever, in
      // silence, while Telegram cannot be reached. A start that fails is seen and repeated.
      if (!bot.isInited()) bot.botInfo = await bot.api.getMe();
      // A voice message that was being written out when the last run ended: nothing of a
      // sound is kept.
      await rm(path.join(config.dataDir, "voice"), { recursive: true, force: true }).catch((error: unknown) =>
        log.warn("what was left of voice messages could not be removed", { error }),
      );
      // The templates the team saved are kept in the database: their folders are made from
      // it, and the renderer reads them, before any request is taken up.
      try {
        await layOutTeamTemplates(store, config.dataDir);
      } catch (error) {
        log.error("a template of the team could not be laid out", { error });
      }
      try {
        const problems = await deps.renderer.reload();
        if (problems.length > 0) log.warn("templates could not be loaded", { problems });
      } catch (error) {
        log.error("the templates could not be read again", { error });
      }
      await engine.recover();
      // First, so that no request counts as left while the bot is at work for it.
      narration.recover();
      intake.recover();
      workshop.recover();
      await publishCommands(bot.api, config.adminIds, log);
      // The first round. With an archive it lasts as long as the uploads it owes, which
      // can be every delivery on the disk: it goes on beside the bot, as each later round
      // does, and the bot listens meanwhile. Without one it is short, and done first.
      if (deps.archive === undefined) await sweep();
      else track(sweep());
      sweepHourly();
      await new Promise<void>((resolve, reject) => {
        polling = bot.start({
          allowed_updates: ["message", "callback_query", "my_chat_member"],
          onStart: () => resolve(),
        });
        polling.catch(reject);
      });
      // From here on polling ends only at a stop. When Telegram ends it, the bot is deaf.
      polling?.then(
        () => undefined,
        (error: unknown) => {
          if (stopping !== undefined) {
            log.error("polling ended with an error", { error });
            return;
          }
          log.error("the bot no longer receives updates", { error });
          lost(error);
        },
      );
      if (config.heartbeatFile !== undefined) {
        stopHeartbeat = startHeartbeat({
          file: config.heartbeatFile,
          clock,
          onError: (error) => log.warn("the heartbeat could not be written", { error }),
        });
      }
      log.info("the bot is listening", {
        username: bot.botInfo.username,
        version: VERSION,
        queueSlots: config.queueSlots,
        renderer: config.rendererUrl ?? "in this process",
        ai: config.ai,
        providers: config.aiKeys,
        model: aiRoutes(config, presetOf(store)).understand?.model,
      });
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
        stopHeartbeat?.();
        stopHeartbeat = undefined;
        cancelSweep?.();
        cancelSweep = undefined;
        conversation?.stop();
        intake.stop();
        narration.stop();
        workshop.stop();
        engine.stop();
        // Telegram is told which updates were handled. If it cannot be told, it delivers
        // them again to the next run, which knows them by their numbers.
        await within(STOP_CONFIRM_MS, bot.stop()).catch((error: unknown) =>
          log.warn("Telegram could not be told which updates were handled", { error }),
        );
        await polling?.catch(() => undefined);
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

/** `work`, or a failure when it takes longer than `ms`. By the real clock: this guards a stop, where nothing else moves time. */
function within<T>(ms: number, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
