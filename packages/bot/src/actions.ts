import type { Bot, Context } from "grammy";
import type { AppDeps } from "./app.ts";
import type { JobEngine, Said } from "./engine.ts";
import type { IntakeHooks } from "./intake.ts";
import { M } from "./messages.ts";

/**
 * The buttons under a job's messages: `j:<job>:<action>`, with the template for `set`.
 * Only the job's owner and the admins may press them. A press is answered at once; a
 * button whose moment has passed is answered "no longer valid" and changes nothing.
 */
export function registerJobActions(bot: Bot, deps: AppDeps, engine: JobEngine): void {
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
    if (by !== job.ownerId && !config.adminIds.includes(by)) {
      await ctx.answerCallbackQuery({ text: M.notYours });
      return;
    }

    let done = false;
    switch (action) {
      case "go":
        done = await engine.go(jobId, by);
        break;
      case "edit":
        done = await engine.askEdit(jobId);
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

/** What a text is answered with when its job cannot take it now. */
const TURNED_AWAY: Partial<Record<Said, (jobId: number) => string>> = {
  busy: M.busyEditing,
  designing: M.busyDesigning,
  working: M.stillWorking,
  late: M.tooLate,
  finished: M.finished,
};

/**
 * Decides whether a text belongs to a job: first the job whose message it replies to, then
 * the job the chat is awaited by. False: it is material for a request.
 */
export function textRouter(deps: AppDeps, engine: JobEngine): IntakeHooks["text"] {
  const { store } = deps;
  return async (ctx, text) => {
    const chatId = ctx.chat?.id;
    const by = ctx.from?.id;
    if (chatId === undefined || by === undefined) return false;

    // A reply to any message of a job is for that job: the answer to its question, or a change to make.
    const repliedTo = ctx.message?.reply_to_message?.message_id;
    const linked = repliedTo === undefined ? undefined : store.jobOfMessage(chatId, repliedTo)?.jobId;
    if (linked !== undefined) {
      const said = await engine.say(linked, text, by);
      if (said !== "none") {
        const reply = TURNED_AWAY[said];
        if (reply !== undefined) await ctx.reply(reply(linked));
        return true;
      }
    }

    const awaited = store.awaiting(chatId);
    if (awaited === undefined) return false;
    if (awaited.kind === "answer") {
      if (await engine.answer(awaited.jobId, text)) return true;
      // What the chat was awaited for is over.
      store.setAwaiting(chatId, null);
      return false;
    }
    const said = await engine.requestEdit(awaited.jobId, text, by);
    if (said === "started") return true;
    store.setAwaiting(chatId, null);
    const reply = TURNED_AWAY[said];
    if (reply === undefined) return false;
    await ctx.reply(reply(awaited.jobId));
    return true;
  };
}
