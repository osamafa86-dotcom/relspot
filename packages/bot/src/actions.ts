import type { Bot, Context } from "grammy";
import type { Message } from "grammy/types";
import type { AppDeps } from "./app.ts";
import type { JobEngine, Said } from "./engine.ts";
import { answered, callsBot, itself, mayAnswer } from "./groups.ts";
import type { Intake, IntakeHooks } from "./intake.ts";
import { M } from "./messages.ts";
import type { NarrationDesk } from "./narration/desk.ts";
import { answerIn, isGroup, threadOf, type Where, whereIn } from "./places.ts";
import type { Awaiting } from "./store/store.ts";
import { cleanTemplateName, TEMPLATE_NAME_MAX } from "./team-templates.ts";

/**
 * The buttons under a job's messages: `j:<job>:<action>`, with the template for `set`.
 * In a private chat only the job's owner and the admins may press them, and in a group
 * whoever is there, for the requests of that very place. A press is answered at once; a
 * button whose moment has passed is answered "no longer valid" and changes nothing.
 */
export function registerJobActions(
  bot: Bot,
  deps: AppDeps,
  engine: JobEngine,
  gathering: Pick<Intake, "begin" | "apart"> & { narration: NarrationDesk },
): void {
  const { store, config, log } = deps;

  /**
   * A button of a list (/history, /cancel) that has done its work goes, and the rest of
   * the list stays. A job's own messages are left alone: the engine redraws those.
   */
  async function dropPressed(ctx: Context): Promise<void> {
    const message = ctx.callbackQuery?.message;
    if (message === undefined || !("reply_markup" in message)) return;
    if (store.jobOfMessage(message.chat.id, message.message_id) !== undefined) return;
    const rows = message.reply_markup?.inline_keyboard ?? [];
    const left = rows
      .map((row) =>
        row.filter(
          (button) => !("callback_data" in button) || button.callback_data !== ctx.callbackQuery?.data,
        ),
      )
      .filter((row) => row.length > 0);
    try {
      await ctx.editMessageReplyMarkup(left.length > 0 ? { reply_markup: { inline_keyboard: left } } : {});
    } catch (error) {
      log.warn("a used button could not be removed", { messageId: message.message_id, error });
    }
  }

  // The button under a platform's text only carries its label.
  bot.callbackQuery("n", (ctx) => ctx.answerCallbackQuery());

  bot.callbackQuery(/^j:(\d+):([a-z]+)(?::(.+))?$/, async (ctx) => {
    const [, rawId, action, arg] = ctx.match;
    const jobId = Number(rawId);
    const job = store.getJob(jobId);
    if (job === undefined) {
      await ctx.answerCallbackQuery({ text: M.stale });
      return;
    }
    const by = ctx.from.id;
    const chatId = ctx.chat?.id;
    if (chatId !== undefined && isGroup(chatId)) {
      if (job.chatId !== chatId || job.threadId !== threadOf(ctx.callbackQuery.message)) {
        await ctx.answerCallbackQuery({ text: M.stale });
        return;
      }
    } else if (by !== job.ownerId && !config.adminIds.includes(by)) {
      await ctx.answerCallbackQuery({ text: M.notYours });
      return;
    }

    // A design in the making: what the buttons act on is about to change, or to come back as it was.
    if (job.state === "designing" && action !== undefined && WAITS_FOR_DESIGN.has(action)) {
      await ctx.answerCallbackQuery({ text: M.designingNow });
      return;
    }

    let done = false;
    switch (action) {
      case "begin": {
        const outcome = await gathering.begin(jobId, by);
        if (outcome === "empty") {
          await ctx.answerCallbackQuery({ text: M.montageEmpty });
          return;
        }
        if (outcome === "voice") {
          await ctx.answerCallbackQuery({ text: M.narrationFirst });
          return;
        }
        done = outcome === "begun";
        break;
      }
      case "hear": {
        // A sound can be approved only while it is the newest, as a preview can.
        const outcome = await gathering.narration.approve(jobId, Number(arg), by);
        if (outcome === "stale") {
          await ctx.answerCallbackQuery({ text: M.narrationStale });
          return;
        }
        done = outcome === "begun";
        break;
      }
      case "novoice":
        done = (await gathering.narration.decline(jobId, by)) === "begun";
        break;
      case "asis":
        done = await gathering.narration.asItStands(jobId, by);
        break;
      case "voice":
        done = await gathering.narration.choose(jobId, Number(arg), by);
        break;
      case "revoice":
        done = await gathering.narration.again(jobId, by);
        break;
      case "apart":
        // While it gathers it is the intake's, and afterwards the engine's.
        done = (await gathering.apart(jobId)) || (await engine.separate(jobId, by));
        break;
      case "story":
        done = await engine.chooseStory(jobId, Number(arg), by);
        break;
      case "stories":
        done = await engine.otherStory(jobId, by);
        break;
      case "style":
        done = await engine.askStyle(jobId, by);
        break;
      case "unask":
        done = await engine.unaskStyle(jobId, ctx.callbackQuery.message?.message_id);
        break;
      case "halt":
        done = await engine.stopDesign(jobId, by);
        break;
      case "save":
        done = await engine.askTemplateName(jobId, by);
        break;
      case "go":
        done = await engine.go(jobId, by);
        break;
      case "edit":
        done = await engine.askEdit(jobId, by);
        break;
      case "ok": {
        // A preview can be approved only while it is the newest: its button names its revision.
        const outcome = await engine.approve(jobId, Number(arg), by);
        if (outcome === "stale") {
          await ctx.answerCallbackQuery({ text: M.stalePreview });
          return;
        }
        done = outcome === "queued";
        break;
      }
      case "texts":
        done = await engine.retryTexts(jobId, ctx.callbackQuery.message?.message_id);
        break;
      case "tpl":
        done = await engine.showTemplates(jobId);
        break;
      case "outlets":
        done = await engine.showOutlets(jobId);
        break;
      case "for": {
        const ids = arg === "all" ? store.outlets().map((outlet) => outlet.id) : [Number(arg)];
        const outcome = await engine.chooseOutlets(jobId, ids, by);
        if (outcome === "gone") {
          await ctx.answerCallbackQuery({ text: M.outletGone });
          return;
        }
        done = outcome === "done";
        break;
      }
      case "look":
        done = (arg === "line" || arg === "headline") && (await engine.setLook(jobId, arg, by)) === "done";
        break;
      case "back":
        done = await engine.showProposal(jobId);
        break;
      case "set":
        done = arg !== undefined && (await engine.chooseTemplate(jobId, arg, by));
        break;
      case "cancel":
        done = await engine.cancel(jobId, by);
        if (done) await dropPressed(ctx);
        break;
      case "reopen": {
        const outcome = await engine.reopen(jobId, by);
        if (outcome === "media_gone") {
          await ctx.answerCallbackQuery({ text: M.mediaGone });
          await dropPressed(ctx);
          return;
        }
        if (outcome === "template_gone") {
          await ctx.answerCallbackQuery({ text: M.reopenTemplateGone, show_alert: true });
          await dropPressed(ctx);
          return;
        }
        if (outcome === "fetching") {
          // The files are on their way from the archive: a message in the chat says how it ends.
          await ctx.answerCallbackQuery({ text: M.fetching(jobId) });
          await dropPressed(ctx);
          return;
        }
        done = outcome === "queued";
        if (done) await dropPressed(ctx);
        break;
      }
      case "retry": {
        const outcome = await engine.retry(jobId, by);
        if (outcome === "media_gone") {
          await ctx.answerCallbackQuery({ text: M.mediaGone });
          return;
        }
        done = outcome;
        break;
      }
    }
    await ctx.answerCallbackQuery(done ? {} : { text: M.stale });
  });
}

/** The buttons that wait while their request is being designed. [إلغاء] and [إيقاف التصميم] do not. */
const WAITS_FOR_DESIGN = new Set([
  ...["go", "edit", "ok", "tpl", "back", "set", "style", "story", "stories"],
  ...["outlets", "for", "look"],
]);

/** What a text is answered with when its job cannot take it now. */
const TURNED_AWAY: Partial<Record<Said, (jobId: number) => string>> = {
  busy: M.busyEditing,
  designing: M.busyDesigning,
  working: M.stillWorking,
  late: M.tooLate,
  finished: M.finished,
  unchosen: M.chooseStoryFirst,
};

/** What this person is awaited for where they speak. In a group a wait ends after a while. */
function awaitedOf(deps: AppDeps, where: Where, msg: Message | undefined): Awaiting | undefined {
  const { store, clock, config } = deps;
  const since = typeof where === "number" ? 0 : clock.now() - config.pendingTextMs;
  const awaited = store.awaiting(where, since);
  return awaited !== undefined && mayAnswer(store, msg, awaited.jobId) ? awaited : undefined;
}

/**
 * Decides whether a text belongs to a job: first the job whose message it replies to, then
 * the job the person is awaited by. False: it is material for a request.
 */
export function textRouter(deps: AppDeps, engine: JobEngine): IntakeHooks["text"] {
  const { store, config } = deps;
  return async (ctx, text) => {
    const chatId = ctx.chat?.id;
    const by = ctx.from?.id;
    const where = whereIn(ctx);
    if (chatId === undefined || by === undefined || where === undefined) return false;

    const awaited = awaitedOf(deps, where, ctx.message);
    // A reply to any message of a job is for that job: the answer to its question, or a change to make.
    const replied = ctx.message === undefined ? undefined : answered(ctx.message);
    const linked = replied === undefined ? undefined : store.jobOfMessage(chatId, replied.message_id)?.jobId;
    // A reply to the bot's own question answers it: it is no change to make.
    const question: string | undefined =
      awaited?.kind === "style"
        ? M.typeStyle(awaited.jobId)
        : awaited?.kind === "name"
          ? M.typeTemplateName(awaited.jobId)
          : undefined;
    const describes =
      question !== undefined &&
      linked === awaited?.jobId &&
      replied !== undefined &&
      "text" in replied &&
      // In a group the question begins with the name of who is asked.
      replied.text?.endsWith(question) === true;
    // A request that still waits for its text takes these words as that.
    if (linked !== undefined && store.getJob(linked)?.state === "collecting") return false;
    if (linked !== undefined && !describes) {
      const said = await engine.say(linked, text, by);
      if (said !== "none") {
        const reply = TURNED_AWAY[said];
        if (reply !== undefined) await answerIn(ctx, reply(linked));
        return true;
      }
    }

    if (awaited === undefined) return false;
    // People of a group also talk to each other. Without a model to tell the two apart, only
    // what is said to the bot is an answer to it, as a reply is; the question goes on waiting.
    if (
      isGroup(chatId) &&
      ctx.message !== undefined &&
      !callsBot(ctx.message, itself(ctx), config.groupNames)
    ) {
      return false;
    }
    if (awaited.kind === "answer") {
      if (await engine.answer(awaited.jobId, text, by)) return true;
      // What the chat was awaited for is over.
      store.setAwaiting(where, null);
      return false;
    }
    if (awaited.kind === "name") {
      const outcome = await engine.nameTemplate(awaited.jobId, text, by);
      // Saved, or not to be saved: the engine said so. Another name is waited for otherwise.
      if (outcome === "empty") await answerIn(ctx, M.templateNameEmpty);
      else if (outcome === "long") await answerIn(ctx, M.templateNameLong(TEMPLATE_NAME_MAX));
      else if (outcome === "taken") await answerIn(ctx, M.templateNameTaken(cleanTemplateName(text)));
      else if (outcome === "gone") {
        store.setAwaiting(where, null);
        await answerIn(ctx, M.noStyleToSave(awaited.jobId));
      }
      return true;
    }
    const said =
      awaited.kind === "style"
        ? await engine.requestStyle(awaited.jobId, { words: text }, by)
        : await engine.requestEdit(awaited.jobId, text, by);
    if (said === "started") return true;
    store.setAwaiting(where, null);
    const reply = TURNED_AWAY[said];
    if (reply === undefined) return false;
    await answerIn(ctx, reply(awaited.jobId));
    return true;
  };
}

/**
 * Takes a picture a person sent while they were asked for a new style: the reference of that
 * style. It is no request of its own, whatever comes of it.
 */
export function referenceRouter(deps: AppDeps, engine: JobEngine): IntakeHooks["reference"] {
  const { store, clock } = deps;
  return async (ctx, picture, words) => {
    const by = ctx.from?.id;
    const where = whereIn(ctx);
    const awaited = where === undefined ? undefined : awaitedOf(deps, where, ctx.message);
    if (where === undefined || by === undefined || awaited?.kind !== "style") return;
    // The answer has come, and the wait ends before the picture is fetched: what the chat
    // sends meanwhile is not taken for a second answer.
    store.setAwaiting(where, null);
    const said = await engine.requestStyleFrom(awaited.jobId, picture, words, by);
    if (said === "started") return;
    if (said === "unreadable") {
      // The question stands again: another picture, or words, can follow.
      if (store.awaiting(where) === undefined) store.setAwaiting(where, awaited, clock.now());
      await answerIn(ctx, M.referenceUnreadable);
      return;
    }
    const reply = TURNED_AWAY[said];
    if (reply !== undefined) await answerIn(ctx, reply(awaited.jobId));
  };
}
