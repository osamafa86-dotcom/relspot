import { type Api, type Bot, type Context, GrammyError, InlineKeyboard } from "grammy";
import type { AppDeps } from "../app.ts";
import { ANONYMOUS_ADMIN, memberName } from "../groups.ts";
import { B, M } from "../messages.ts";
import { oneSpelling } from "../outlets/names.ts";
import { type Address, addressOf, isGroup, threadAlone, threadOf } from "../places.ts";
import type { TermRow } from "../store/store.ts";
import { writtenIn } from "./checks.ts";

export type GlossaryDeps = Pick<AppDeps, "store" | "config" | "clock" | "log"> & { api: Api };

/** A name or a term, and not a sentence. */
export const TERM_MAX = 120;
/** So many that wait are shown an admin at a time, each in a message with its buttons. */
const WAITING_SHOWN = 10;

/** «كلمة = مقابلها», as people write it to the bot. */
export function termSaid(text: string): { source: string; target: string } | undefined {
  const at = text.indexOf("=");
  if (at === -1) return undefined;
  const side = (words: string): string =>
    words
      .replace(/\s+/g, " ")
      .replace(/^[\s«"“”]+|[\s»"“”]+$/gu, "")
      .trim();
  const [source, target] = [side(text.slice(0, at)), side(text.slice(at + 1))];
  return oneSpelling(source) === "" || oneSpelling(target) === "" ? undefined : { source, target };
}

/** Why two words cannot stand for each other in the glossary, if they cannot. */
export function unfitTerm(
  { source, target }: Pick<TermRow, "source" | "target">,
  language: string,
): "long" | "letters" | undefined {
  if (source.length > TERM_MAX || target.length > TERM_MAX) return "long";
  return writtenIn(target, language) === false ? "letters" : undefined;
}

/** The question an admin decides about a word: who or what it came from, and what it would replace. */
function question({ store }: Pick<GlossaryDeps, "store">, term: TermRow) {
  const spelled = oneSpelling(term.source);
  const now = store
    .terms({ language: term.language, status: "approved" })
    .find(({ source }) => oneSpelling(source) === spelled);
  const by =
    term.byId === ANONYMOUS_ADMIN
      ? M.hiddenAdmin
      : (store.getUser(term.byId)?.name ?? memberName(store, term.byId));
  return {
    text: M.termAsked({
      source: term.source,
      target: term.target,
      language: term.language,
      ...(term.jobId === null ? { by } : { jobId: term.jobId }),
      ...(now === undefined ? {} : { instead: now.target }),
    }),
    keyboard: new InlineKeyboard()
      .text(B.approveTerm, `t:${term.id}:ok`)
      .text(B.refuseTerm, `t:${term.id}:no`),
  };
}

/**
 * Puts a word before the admins, who decide with two buttons. It is not used until one of them
 * approves it. "known" when the glossary has it, "waits" when they were asked about it before.
 */
export async function proposeTerm(
  deps: GlossaryDeps,
  term: Pick<TermRow, "source" | "language" | "target" | "byId" | "jobId">,
): Promise<"asked" | "waits" | "known"> {
  const { store, config, clock, api, log } = deps;
  const before = new Set(store.terms({ language: term.language }).map(({ id }) => id));
  const added = store.addTerm({ ...term, status: "proposed" }, clock.now());
  if (before.has(added.id)) return added.status === "approved" ? "known" : "waits";
  const { text, keyboard } = question(deps, added);
  for (const adminId of config.adminIds) {
    try {
      await api.sendMessage(adminId, text, { reply_markup: keyboard });
    } catch (error) {
      // It waits in /terms all the same.
      log.warn("an admin could not be asked about a word of the glossary", { adminId, error });
    }
  }
  return "asked";
}

/** Sends what is in the glossary, language by language; to an admin in their own chat also what waits. */
export async function sendTerms(
  { store, config, api }: Pick<GlossaryDeps, "store" | "config" | "api">,
  { chatId, by, address }: { chatId: number; by: number; address: Address },
): Promise<void> {
  const approved = store.terms({ status: "approved" });
  const waiting = store.terms({ status: "proposed" });
  const mayDecide = config.adminIds.includes(by) && !isGroup(chatId);
  const messages = approved.length === 0 ? [M.noTerms] : M.termsList(approved);
  if (mayDecide && waiting.length > WAITING_SHOWN) {
    messages.push(M.termsWaiting(waiting.length, WAITING_SHOWN));
  }
  let here = address;
  for (const text of messages) {
    await api.sendMessage(chatId, text, here);
    here = threadAlone(address);
  }
  if (!mayDecide) return;
  for (const term of waiting.slice(0, WAITING_SHOWN)) {
    const { text, keyboard } = question({ store }, term);
    await api.sendMessage(chatId, text, { reply_markup: keyboard });
  }
}

/** /terms, for everyone, and the two buttons an admin decides about a word with. */
export function registerGlossary(bot: Bot, deps: AppDeps): void {
  const { store, config, log } = deps;

  bot.command("terms", async (ctx) => {
    if (ctx.from === undefined) return;
    await sendTerms(
      { store, config, api: ctx.api },
      {
        chatId: ctx.chat.id,
        by: ctx.from.id,
        address: addressOf({
          chatId: ctx.chat.id,
          threadId: threadOf(ctx.msg),
          replyTo: ctx.msg?.message_id ?? null,
        }),
      },
    );
  });

  /** What was decided stands where the question was, without its buttons. */
  async function settle(ctx: Context, text: string): Promise<void> {
    try {
      await ctx.editMessageText(text);
    } catch (error) {
      if (!(error instanceof GrammyError)) throw error;
      log.warn("a question about the glossary could not be updated", { error });
    }
  }

  bot.callbackQuery(/^t:(\d+):(ok|no)$/, async (ctx) => {
    if (!config.adminIds.includes(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: M.adminsOnly });
      return;
    }
    const term = store.term(Number(ctx.match[1]));
    const approve = ctx.match[2] === "ok";
    // Another admin was first: the glossary stays as they left it.
    if (term === undefined || (term.status === "approved" && !approve)) {
      await ctx.answerCallbackQuery({ text: M.stale });
      await settle(ctx, term === undefined ? M.termGone : M.termApproved(term));
      return;
    }
    if (approve) store.approveTerm(term.id);
    else store.removeTerm(term.id);
    log.info("an admin decided about a word of the glossary", {
      by: ctx.from.id,
      term: term.id,
      approved: approve,
    });
    await ctx.answerCallbackQuery();
    await settle(ctx, approve ? M.termApproved(term) : M.termRefused(term));
  });
}
