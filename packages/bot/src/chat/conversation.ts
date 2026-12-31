import type { Context } from "grammy";
import type { AppDeps } from "../app.ts";
import { ClaudeError } from "../claude/client.ts";
import type { ChatDone, ChatTurn } from "../claude/prompts.ts";
import type { ChatAction, ChatAnswer, ChatDo } from "../claude/schemas.ts";
import type { Intake, IntakeHooks } from "../intake.ts";
import { M } from "../messages.ts";
import type { StepUsage } from "../store/store.ts";
import { type ActionOps, runAction, STOPPED, shownPreviews, type TurnContext } from "./actions.ts";
import { chatState } from "./state.ts";

/** The bot's conversations: every message is a turn, one at a time in each chat. */
export interface Conversation {
  /**
   * Takes a message for a turn of its own. Returns at once. `shown` is given when the
   * message arrived earlier than this call: the previews the person had before them then.
   */
  take(
    ctx: Context,
    said: string,
    heard: "text" | "voice",
    rawLength: number,
    shown?: Map<number, number>,
  ): void;
  /** Forgets what waits: a stop. The turns in hand end without waiting for anything more. */
  stop(): void;
}

export interface ConversationOps extends ActionOps {
  /** How a text is handled when the model cannot be asked: as before there was a conversation. */
  fallback: IntakeHooks["text"];
  /** Whether the chat's gathering request still takes the rest of its text. */
  continues: Intake["continues"];
  /** Whether a voice message is understood. */
  voice: boolean;
}

/** One answer's actions beyond this many are not carried out. */
const MAX_ACTIONS = 8;
/** A chat's messages beyond this many are not kept waiting for their turn. */
const MAX_WAITING = 5;
/** The longest text Telegram takes in one message. */
const TELEGRAM_TEXT = 4096;
/** Telegram shows "typing" for about five seconds: it is shown again before that ends. */
const TYPING_EVERY_MS = 4000;
/** After `create`, an action of these that names no request means the one just made. */
const ON_A_REQUEST: ReadonlySet<ChatDo> = new Set<ChatDo>([
  "go",
  "approve",
  "edit",
  "answer",
  "template",
  "style",
  "stop",
  "save",
  "cancel",
  "retry",
  "reopen",
]);

interface Waiting {
  ctx: Context;
  chatId: number;
  by: number;
  said: string;
  heard: "text" | "voice";
  rawLength: number;
  repliedTo: number | undefined;
  /** The previews the person had before them when they wrote. */
  shown: Map<number, number>;
  at: number;
}

/** How a turn ended. "failed" is a turn that threw: its error has a line of its own. */
type Ended = "answered" | "as before" | "cut" | "the person wrote again" | "the bot stopped" | "failed";

interface Line {
  waiting: Waiting[];
  /** Ends the waits of the turn in hand. */
  hurry?: AbortController;
}

/** A long text as the messages Telegram takes: cut at a line or a word where one is near. */
export function pieces(text: string, most = TELEGRAM_TEXT): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > most) {
    let at = rest.lastIndexOf("\n", most);
    if (at < most / 2) at = rest.lastIndexOf(" ", most);
    if (at < most / 2) at = most;
    // Never between the two halves of one character.
    if (/[\uD800-\uDBFF]/.test(rest.charAt(at - 1))) at -= 1;
    out.push(rest.slice(0, at));
    rest = rest.slice(at).trimStart();
  }
  if (rest !== "") out.push(rest);
  return out;
}

/**
 * Reads every message with the chat's state and memory, has the model answer, carries out
 * what it asked for, and sends its reply only when all of that was done. A turn runs
 * outside the update that brought its message; a chat's turns run one after the other, and
 * no chat waits for another. When the model cannot be asked the message is handled as it
 * was before there was a conversation.
 */
export function createConversation(
  deps: AppDeps & { track(work: Promise<unknown>): void },
  ops: ConversationOps,
): Conversation {
  const { config, store, clock, claude, log } = deps;
  const lines = new Map<number, Line>();
  let stopped = false;

  async function send(chatId: number, text: string): Promise<void> {
    for (const piece of pieces(text)) await ops.api.sendMessage(chatId, piece);
  }

  /** Shows that the bot is writing until the returned function is called. */
  function typing(chatId: number): () => void {
    let over = false;
    let cancel: (() => void) | undefined;
    const show = (): void => {
      if (over || stopped) return;
      deps.track(ops.api.sendChatAction(chatId, "typing").catch(() => undefined));
      cancel = clock.after(TYPING_EVERY_MS, show);
    };
    show();
    return () => {
      over = true;
      cancel?.();
    };
  }

  /** The message as the bot took it before it could talk: an edit, an answer, the text of a request. */
  async function asBefore(item: Waiting): Promise<void> {
    if (await ops.fallback(item.ctx, item.said, item.rawLength)) return;
    if (await ops.giveText(item.chatId, item.said, item.rawLength)) return;
    await send(item.chatId, M.chatDown);
  }

  async function turn(item: Waiting, hurry: AbortSignal): Promise<void> {
    const { chatId, by } = item;
    // The rest of a text that Telegram split belongs to its request, as it does on arrival.
    if (item.heard === "text" && ops.continues(chatId)) {
      await ops.giveText(chatId, item.said, item.rawLength);
      return;
    }

    const acts: ChatDone[] = [];
    const usage: StepUsage[] = [];
    const history: ChatTurn[] = store.turns(chatId, config.chat.memory).map((past) => ({
      at: past.at,
      said: past.said,
      heard: past.heard,
      reply: past.reply,
      acts: past.acts,
    }));
    const context: TurnContext = {
      chatId,
      by,
      said: item.said,
      rawLength: item.rawLength,
      shown: item.shown,
      hurry,
      ...(item.repliedTo === undefined ? {} : { repliedTo: item.repliedTo }),
    };
    const keep = (reply: string): void => {
      store.addTurn({
        chatId,
        userId: by,
        at: item.at,
        heard: item.heard,
        said: item.said,
        reply,
        acts,
        usage,
      });
    };

    /** Goes through an answer's actions in order. True when one of them was not carried out. */
    const carry = async (actions: ChatAction[]): Promise<boolean> => {
      let refused = false;
      let made: number | undefined;
      for (const [index, asked] of actions.entries()) {
        const untried = (result: string): void => {
          acts.push({ do: asked.do, jobId: asked.jobId, done: false, result });
        };
        if (index >= MAX_ACTIONS) {
          untried(`Not tried: at most ${MAX_ACTIONS} actions of one answer are carried out.`);
          refused = true;
        } else if (refused) {
          untried("Not tried: an action before it was turned away.");
        } else {
          const action =
            asked.jobId === null && made !== undefined && ON_A_REQUEST.has(asked.do)
              ? { ...asked, jobId: made }
              : asked;
          const done = await runAction(deps, ops, action, context);
          acts.push(done);
          if (!done.done) refused = true;
          else if (action.do === "create" && done.jobId !== null) made = done.jobId;
        }
      }
      return refused;
    };

    // How the turn went, for its line in the log.
    let rounds = 0;
    let ended: Ended = "failed";
    // The person sees that the bot is at work for the whole turn: while the model is asked,
    // and while a request is waited for.
    const written = typing(chatId);
    try {
      for (let round = 1; round <= config.chat.rounds; round++) {
        rounds = round;
        // The last of several rounds only says where things stand.
        const last = round > 1 && round === config.chat.rounds;
        let answer: ChatAnswer;
        try {
          const result = await claude.chat({
            state: chatState(deps, ops.engine, {
              chatId,
              by,
              voice: ops.voice,
              ...(item.repliedTo === undefined ? {} : { repliedTo: item.repliedTo }),
            }),
            history,
            said: item.said,
            heard: item.heard,
            done: acts,
            last,
            timeZone: config.timeZone,
          });
          usage.push(...result.usage);
          answer = result.output;
        } catch (error) {
          const known = error instanceof ClaudeError;
          if (known) usage.push(...error.usage);
          if (known && error.code === "auth") ops.engine.keyRefused();
          // What the provider said can quote the message: only the kind of failure is logged.
          log.warn("the conversation's model could not be asked", {
            chatId,
            round,
            ...(known ? { code: error.code } : { error }),
          });
          if (acts.some((act) => act.done)) {
            // Something was already done for this message: it is not handled a second time.
            await send(chatId, M.chatCut);
            keep(M.chatCut);
            ended = "cut";
          } else {
            await asBefore(item);
            ended = "as before";
          }
          return;
        }

        // An answer with neither a word nor an action is no answer: the person is not left
        // looking at nothing, and the message is taken as it was before the bot could talk.
        if (acts.length === 0 && answer.actions.length === 0 && answer.reply.trim() === "") {
          log.warn("the conversation's model answered with nothing", { chatId, round });
          await asBefore(item);
          ended = "as before";
          return;
        }
        if (last || answer.actions.length === 0) {
          // Silence after something was turned away would leave the person not knowing.
          const reply = answer.reply.trim() === "" && acts.length > 0 ? M.chatCut : answer.reply.trim();
          await send(chatId, reply);
          keep(reply);
          ended = reply === M.chatCut ? "cut" : "answered";
          return;
        }
        if (!(await carry(answer.actions))) {
          const reply = answer.reply.trim();
          await send(chatId, reply);
          keep(reply);
          ended = "answered";
          return;
        }
        if (hurry.aborted) {
          // The person has written again: this turn says no more, and the next one knows what
          // was done. A bot that is stopping has no next turn: it says that it did not finish.
          const reply = hurry.reason === STOPPED ? M.chatCut : "";
          if (reply !== "") {
            await send(chatId, reply).catch((error: unknown) =>
              log.warn("a chat could not be told that its turn was cut", { chatId, error }),
            );
          }
          keep(reply);
          ended = hurry.reason === STOPPED ? "the bot stopped" : "the person wrote again";
          return;
        }
      }
      await send(chatId, M.chatCut);
      keep(M.chatCut);
      ended = "cut";
    } finally {
      written();
      const sum = (of: (use: StepUsage) => number): number =>
        usage.reduce((total, use) => total + of(use), 0);
      // What the turn took and what it did, also when the model never answered. Nothing of
      // what was said: not the message, not the reply, not what an action answered.
      log.info("a turn of a conversation", {
        chatId,
        userId: by,
        heard: item.heard,
        rounds,
        ended,
        actions: acts.map((act) => ({ do: act.do, jobId: act.jobId, done: act.done })),
        inputTokens: sum((use) => use.inputTokens),
        outputTokens: sum((use) => use.outputTokens),
        cacheReadTokens: sum((use) => use.cacheReadTokens),
        cacheWriteTokens: sum((use) => use.cacheWriteTokens),
      });
    }
  }

  async function drain(chatId: number, line: Line): Promise<void> {
    try {
      for (let item = line.waiting.shift(); item !== undefined; item = line.waiting.shift()) {
        const hurry = new AbortController();
        line.hurry = hurry;
        // A message already waits behind this one: nothing is waited for on this one's account.
        if (stopped) hurry.abort(STOPPED);
        else if (line.waiting.length > 0) hurry.abort();
        try {
          await turn(item, hurry.signal);
        } catch (error) {
          log.error("a turn of a conversation failed", { chatId, error });
          await send(chatId, M.unexpected).catch(() => undefined);
        }
      }
    } finally {
      lines.delete(chatId);
    }
  }

  return {
    take(ctx, said, heard, rawLength, shown) {
      const chatId = ctx.chat?.id;
      const by = ctx.from?.id;
      if (stopped || chatId === undefined || by === undefined) return;
      const item: Waiting = {
        ctx,
        chatId,
        by,
        said,
        heard,
        rawLength,
        repliedTo: ctx.message?.reply_to_message?.message_id,
        shown: shown ?? shownPreviews(deps, by),
        at: clock.now(),
      };
      const line = lines.get(chatId);
      if (line === undefined) {
        const fresh: Line = { waiting: [item] };
        lines.set(chatId, fresh);
        deps.track(drain(chatId, fresh));
        return;
      }
      // The person wrote again: the turn in hand stops waiting for a request.
      line.hurry?.abort();
      if (line.waiting.length >= MAX_WAITING) {
        deps.track(
          send(chatId, M.chatBusy).catch((error: unknown) =>
            log.warn("a chat could not be told that it writes too fast", { chatId, error }),
          ),
        );
        return;
      }
      line.waiting.push(item);
    },
    stop() {
      stopped = true;
      for (const [chatId, line] of lines) {
        line.hurry?.abort(STOPPED);
        // Nobody is left without a word: what waited is told that it was not read.
        for (const _ of line.waiting.splice(0)) {
          deps.track(
            send(chatId, M.chatDown).catch((error: unknown) =>
              log.warn("a chat could not be told that its message was not read", { chatId, error }),
            ),
          );
        }
      }
    },
  };
}
