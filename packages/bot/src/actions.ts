import type { Bot } from "grammy";
import type { AppDeps } from "./app.ts";
import type { JobEngine } from "./engine.ts";
import type { IntakeHooks } from "./intake.ts";
import { M } from "./messages.ts";

/**
 * The buttons under a job's messages: `j:<job>:<action>`, with the template for `set`.
 * Only the job's owner and the admins may press them. A press is answered at once; a
 * button whose moment has passed is answered "no longer valid" and changes nothing.
 */
export function registerJobActions(bot: Bot, deps: AppDeps, engine: JobEngine): void {
  const { store, config } = deps;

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
        break;
      case "retry":
        done = await engine.retry(jobId, by);
        break;
    }
    await ctx.answerCallbackQuery(done ? {} : { text: M.stale });
  });
}

/**
 * Decides whether a text belongs to a job that waits for one: first the job whose message
 * it replies to, then the job the chat is awaited by. False: it is material for a request.
 */
export function textRouter(deps: AppDeps, engine: JobEngine): IntakeHooks["text"] {
  const { store } = deps;
  return async (ctx, text) => {
    const chatId = ctx.chat?.id;
    if (chatId === undefined) return false;
    const repliedTo = ctx.message?.reply_to_message?.message_id;
    const linked = repliedTo === undefined ? undefined : store.jobOfMessage(chatId, repliedTo)?.jobId;
    if (linked !== undefined && (await engine.answer(linked, text))) return true;

    const awaited = store.awaiting(chatId);
    if (awaited === undefined) return false;
    if (awaited.kind === "answer" && (await engine.answer(awaited.jobId, text))) return true;
    // What the chat was awaited for is over.
    store.setAwaiting(chatId, null);
    return false;
  };
}
