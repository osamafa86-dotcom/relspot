import type { Context } from "grammy";
import type { AppDeps } from "../app.ts";
import { ClaudeError } from "../claude/client.ts";
import type { ChatDone, ChatTurn } from "../claude/prompts.ts";
import type { ChatAction, ChatAnswer, ChatDo } from "../claude/schemas.ts";
import { ANONYMOUS_ADMIN, answered, callsBot, itself, memberName } from "../groups.ts";
import type { Intake, IntakeHooks } from "../intake.ts";
import { M } from "../messages.ts";
import { type Address, addressOf, isGroup, threadAlone, threadOf, type Where, whereOf } from "../places.ts";
import type { StepUsage } from "../store/store.ts";
import { type ActionOps, runAction, type Seen, STOPPED, seenBy, type TurnContext } from "./actions.ts";
import { chatState } from "./state.ts";

/** What is known of a message that arrived earlier than it is taken. */
export interface Earlier {
  /** What the person had before them then. */
  seen: Seen;
  /** Shows the person what was heard. Given when that must wait until the message proves to be the bot's. */
  echo?: () => Promise<unknown>;
}

/** The bot's conversations: every message is a turn, one at a time for each person in a place. */
export interface Conversation {
  /**
   * Takes a message for a turn of its own. Returns at once. `earlier` is given when the
   * message arrived earlier than this call.
   */
  take(ctx: Context, said: string, heard: "text" | "voice", rawLength: number, earlier?: Earlier): void;
  /** Forgets what waits: a stop. The turns in hand end without waiting for anything more. */
  stop(): void;
}

export interface ConversationOps extends ActionOps {
  /** How a text is handled when the model cannot be asked: as before there was a conversation. */
  fallback: IntakeHooks["text"];
  /** Whether the person's gathering request still takes the rest of its text. */
  continues: Intake["continues"];
  /** Whether a voice message is understood. */
  voice: boolean;
}

/** One answer's actions beyond this many are not carried out. */
const MAX_ACTIONS = 8;
/** A person's messages beyond this many are not kept waiting for their turn. */
const MAX_WAITING = 5;
/** The longest text Telegram takes in one message. */
const TELEGRAM_TEXT = 4096;
/** Telegram shows "typing" for about five seconds: it is shown again before that ends. */
const TYPING_EVERY_MS = 4000;
/** After `create` or `montage`, an action of these that names no request means the one just made. */
const ON_A_REQUEST: ReadonlySet<ChatDo> = new Set<ChatDo>([
  "go",
  "approve",
  "edit",
  "answer",
  "story",
  "stories",
  "apart",
  "template",
  "style",
  "stop",
  "save",
  "cancel",
  "retry",
  "reopen",
  "outlet",
]);

interface Waiting {
  ctx: Context;
  chatId: number;
  threadId: number;
  /** The seat the person speaks from. */
  where: Where;
  by: number;
  /** What the replies carry: in a group they answer the message, in its topic. */
  address: Address;
  /** The message speaks to the bot. In a group it may only come from someone the bot waits for. */
  called: boolean;
  quoted: { by: string; text: string } | undefined;
  echo: (() => Promise<unknown>) | undefined;
  said: string;
  heard: "text" | "voice";
  rawLength: number;
  repliedTo: number | undefined;
  /** What the person had before them when they wrote. */
  seen: Seen;
  at: number;
}

/** How a turn ended. "failed" is a turn that threw: its error has a line of its own. */
type Ended =
  | "answered"
  | "as before"
  | "cut"
  | "not for the bot"
  | "the person wrote again"
  | "the bot stopped"
  | "failed";

interface Line {
  waiting: Waiting[];
  /** Ends the waits of the turn in hand. */
  hurry?: AbortController;
}

/** What a person of a group replied to, when another person wrote it. */
function quotedIn(ctx: Context): { by: string; text: string } | undefined {
  const replied = ctx.message === undefined ? undefined : answered(ctx.message);
  const text = (replied?.text ?? replied?.caption ?? "").trim();
  if (replied === undefined || text === "" || replied.from?.id === ctx.me.id) return undefined;
  const { from, sender_chat: channel } = replied;
  const name =
    from?.id === ANONYMOUS_ADMIN
      ? M.hiddenAdmin
      : channel !== undefined && "title" in channel
        ? channel.title
        : [from?.first_name, from?.last_name].filter(Boolean).join(" ");
  return { by: name === undefined || name === "" ? M.someone : name, text };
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
 * outside the update that brought its message; a person's turns run one after the other, and
 * nobody waits for another chat's, nor for another person's in a group. When the model cannot
 * be asked the message is handled as it was before there was a conversation. In a group a
 * message that turns out to be for someone else is met with silence, and nothing is kept of it.
 */
export function createConversation(
  deps: AppDeps & { track(work: Promise<unknown>): void },
  ops: ConversationOps,
): Conversation {
  const { config, store, clock, claude, log } = deps;
  /** By seat. */
  const lines = new Map<string, Line>();
  let stopped = false;

  const keyOf = (where: Where): string =>
    typeof where === "number" ? String(where) : `${where.chatId}:${where.threadId}:${where.userId}`;

  async function send(item: Waiting, text: string): Promise<void> {
    for (const [index, piece] of pieces(text).entries()) {
      await ops.api.sendMessage(item.chatId, piece, index === 0 ? item.address : threadAlone(item.address));
    }
  }

  /** Shows that the bot is writing until the returned function is called. */
  function typing(item: Waiting): () => void {
    let over = false;
    let cancel: (() => void) | undefined;
    const show = (): void => {
      if (over || stopped) return;
      deps.track(
        ops.api.sendChatAction(item.chatId, "typing", threadAlone(item.address)).catch(() => undefined),
      );
      cancel = clock.after(TYPING_EVERY_MS, show);
    };
    show();
    return () => {
      over = true;
      cancel?.();
    };
  }

  /**
   * The message as the bot took it before it could talk: an edit, an answer, the text of a
   * request. False when it was none of these.
   */
  async function asBefore(item: Waiting): Promise<boolean> {
    if (await ops.fallback(item.ctx, item.said, item.rawLength)) return true;
    if (await ops.giveText(item.where, item.said, item.rawLength, repliedRequest(item))) return true;
    // Someone who did not speak to the bot is not told that it could not answer.
    if (item.called) await send(item, M.chatDown);
    return false;
  }

  /** In a group: the request whose message or picture was replied to, for the text it may wait for. */
  function repliedRequest(item: Waiting): number | undefined {
    if (!isGroup(item.chatId) || item.repliedTo === undefined) return undefined;
    return (
      store.jobOfMessage(item.chatId, item.repliedTo)?.jobId ?? store.jobOfMedia(item.chatId, item.repliedTo)
    );
  }

  async function turn(item: Waiting, hurry: AbortSignal): Promise<void> {
    const { chatId, threadId, by } = item;
    const inGroup = isGroup(chatId);
    // The rest of a text that Telegram split belongs to its request, as it does on arrival.
    if (item.heard === "text" && ops.continues(item.where)) {
      await ops.giveText(item.where, item.said, item.rawLength);
      return;
    }

    const acts: ChatDone[] = [];
    const usage: StepUsage[] = [];
    const history: ChatTurn[] = store.turns({ chatId, threadId }, config.chat.memory).map((past) => ({
      ...(inGroup ? { by: memberName(store, past.userId) } : {}),
      at: past.at,
      said: past.said,
      heard: past.heard,
      reply: past.reply,
      acts: past.acts,
    }));
    const context: TurnContext = {
      chatId,
      threadId,
      by,
      ...(item.ctx.msg === undefined ? {} : { messageId: item.ctx.msg.message_id }),
      said: item.said,
      rawLength: item.rawLength,
      ...item.seen,
      hurry,
      ...(item.repliedTo === undefined ? {} : { repliedTo: item.repliedTo }),
    };
    const keep = (reply: string): void => {
      store.addTurn({
        chatId,
        threadId,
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
          else if ((action.do === "create" || action.do === "montage") && done.jobId !== null)
            made = done.jobId;
        }
      }
      return refused;
    };

    // How the turn went, for its line in the log.
    let rounds = 0;
    let ended: Ended = "failed";
    // The person sees that the bot is at work for the whole turn: while the model is asked,
    // and while a request is waited for. Someone who may be speaking to a colleague sees it
    // only once the model has taken the message for the bot's.
    let written = item.called ? typing(item) : undefined;
    const claim = async (): Promise<void> => {
      written ??= typing(item);
      const { echo } = item;
      item.echo = undefined;
      await echo?.();
    };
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
              threadId,
              by,
              voice: ops.voice,
              ...(ops.workshop === undefined ? {} : { workshop: ops.workshop }),
              ...(item.quoted === undefined ? {} : { quoted: item.quoted }),
              ...(item.repliedTo === undefined ? {} : { repliedTo: item.repliedTo }),
            }),
            history,
            said: item.said,
            heard: item.heard,
            group: inGroup,
            called: item.called,
            done: acts,
            last,
            timeZone: config.timeZone,
          });
          usage.push(...result.usage);
          answer = result.output;
        } catch (error) {
          const known = error instanceof ClaudeError;
          if (known) usage.push(...error.usage);
          if (known) ops.engine.askFailed(error);
          // What the provider said can quote the message: only the kind of failure is logged.
          log.warn("the conversation's model could not be asked", {
            chatId,
            round,
            ...(known ? { code: error.code } : { error }),
          });
          if (acts.some((act) => act.done)) {
            // Something was already done for this message: it is not handled a second time.
            await send(item, M.chatCut);
            keep(M.chatCut);
            ended = "cut";
          } else {
            if (item.called) await claim();
            const taken = await asBefore(item);
            // What was heard is written out before everyone only once it proved to be for the bot.
            if (taken) await claim();
            ended = taken || item.called ? "as before" : "not for the bot";
          }
          return;
        }

        // An answer with neither a word nor an action is no answer: the person is not left
        // looking at nothing, and the message is taken as it was before the bot could talk.
        if (acts.length === 0 && answer.actions.length === 0 && answer.reply.trim() === "") {
          if (!item.called) {
            // It was for someone else in the group: nothing is said, and nothing is kept.
            ended = "not for the bot";
            return;
          }
          log.warn("the conversation's model answered with nothing", { chatId, round });
          await asBefore(item);
          ended = "as before";
          return;
        }
        await claim();
        if (last || answer.actions.length === 0) {
          // Silence after something was turned away would leave the person not knowing.
          const reply = answer.reply.trim() === "" && acts.length > 0 ? M.chatCut : answer.reply.trim();
          await send(item, reply);
          keep(reply);
          ended = reply === M.chatCut ? "cut" : "answered";
          return;
        }
        if (!(await carry(answer.actions))) {
          const reply = answer.reply.trim();
          await send(item, reply);
          keep(reply);
          ended = "answered";
          return;
        }
        if (hurry.aborted) {
          // The person has written again: this turn says no more, and the next one knows what
          // was done. A bot that is stopping has no next turn: it says that it did not finish.
          const reply = hurry.reason === STOPPED ? M.chatCut : "";
          if (reply !== "") {
            await send(item, reply).catch((error: unknown) =>
              log.warn("a chat could not be told that its turn was cut", { chatId, error }),
            );
          }
          keep(reply);
          ended = hurry.reason === STOPPED ? "the bot stopped" : "the person wrote again";
          return;
        }
      }
      await send(item, M.chatCut);
      keep(M.chatCut);
      ended = "cut";
    } finally {
      written?.();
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

  async function drain(key: string, line: Line): Promise<void> {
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
          log.error("a turn of a conversation failed", { chatId: item.chatId, error });
          if (item.called) await send(item, M.unexpected).catch(() => undefined);
        }
      }
    } finally {
      lines.delete(key);
    }
  }

  return {
    take(ctx, said, heard, rawLength, earlier) {
      const chatId = ctx.chat?.id;
      const by = ctx.from?.id;
      const msg = ctx.message;
      if (stopped || chatId === undefined || by === undefined || msg === undefined) return;
      const inGroup = isGroup(chatId);
      const threadId = inGroup ? threadOf(msg) : 0;
      const where = whereOf({ id: chatId }, threadId, by);
      const item: Waiting = {
        ctx,
        chatId,
        threadId,
        where,
        by,
        address: addressOf({ chatId, threadId, replyTo: msg.message_id }),
        called: !inGroup || callsBot(msg, itself(ctx), config.groupNames),
        quoted: inGroup ? quotedIn(ctx) : undefined,
        echo: earlier?.echo,
        said,
        heard,
        rawLength,
        repliedTo: answered(msg)?.message_id,
        seen: earlier?.seen ?? seenBy(deps, by, { chatId, threadId }),
        at: clock.now(),
      };
      const key = keyOf(where);
      const line = lines.get(key);
      if (line === undefined) {
        const fresh: Line = { waiting: [item] };
        lines.set(key, fresh);
        deps.track(drain(key, fresh));
        return;
      }
      // The person wrote again: the turn in hand stops waiting for a request.
      line.hurry?.abort();
      if (line.waiting.length >= MAX_WAITING) {
        if (!item.called) return;
        deps.track(
          send(item, M.chatBusy).catch((error: unknown) =>
            log.warn("a chat could not be told that it writes too fast", { chatId, error }),
          ),
        );
        return;
      }
      line.waiting.push(item);
    },
    stop() {
      stopped = true;
      for (const line of lines.values()) {
        line.hurry?.abort(STOPPED);
        // Nobody is left without a word: what waited is told that it was not read.
        for (const item of line.waiting.splice(0)) {
          if (!item.called) continue;
          deps.track(
            send(item, M.chatDown).catch((error: unknown) =>
              log.warn("a chat could not be told that its message was not read", {
                chatId: item.chatId,
                error,
              }),
            ),
          );
        }
      }
    },
  };
}
