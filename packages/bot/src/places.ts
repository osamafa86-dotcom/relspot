import { type Context, GrammyError } from "grammy";

/**
 * Where something is said. A place is a chat and a topic of it; a seat is one person in a
 * place. A private chat has one person and no topics, so there a seat is the chat itself and
 * is written as its number.
 */
export interface Place {
  chatId: number;
  /** The topic of a group that has topics. 0: no topic. */
  threadId: number;
}

export interface Seat extends Place {
  userId: number;
}

/** A seat, or the number of a private chat. */
export type Where = number | Seat;

/** Telegram numbers groups below zero, and a private chat by the person in it. */
export const isGroup = (chatId: number): boolean => chatId < 0;

export const seatOf = (where: Where): Seat =>
  typeof where === "number" ? { chatId: where, threadId: 0, userId: where } : where;

export const whereOf = (chat: { id: number }, threadId: number, userId: number): Where =>
  isGroup(chat.id) ? { chatId: chat.id, threadId, userId } : chat.id;

/** The topic a message stands in. The replies to a message of a group have a thread too, and that is none. */
export const threadOf = (
  message: { message_thread_id?: number; is_topic_message?: boolean } | undefined,
): number => (message?.is_topic_message === true ? (message.message_thread_id ?? 0) : 0);

/** A person's seat where a job is. In a private chat it is the chat's, whoever acts. */
export const seatAt = (job: Place, userId: number): Where =>
  isGroup(job.chatId) ? { chatId: job.chatId, threadId: job.threadId, userId } : job.chatId;

/** Where a person of a chat speaks from, by their message or their press. */
export function whereIn(ctx: Context): Where | undefined {
  const { chat, from, msg } = ctx;
  return chat === undefined || from === undefined ? undefined : whereOf(chat, threadOf(msg), from.id);
}

/**
 * The number a group has now, when Telegram refused something because it was made a
 * supergroup: that gives a group a new number and closes the old one.
 */
/** Whether a chat is a group of the kind that can still become a supergroup, and get a new number. */
export const mayMove = (chatId: number): boolean => chatId < 0 && chatId > -1_000_000_000_000;

/** Telegram's answer to an edit that changes nothing, which is no failure. */
export const notModified = (description: string): boolean => /message is not modified/i.test(description);

export const movedTo = (error: unknown): number | undefined =>
  error instanceof GrammyError ? error.parameters.migrate_to_chat_id : undefined;

/** What a message carries to stand where it belongs. */
export interface Address {
  message_thread_id?: number;
  reply_parameters?: { message_id: number; allow_sending_without_reply: true };
}

/** In a group, all that is said of a job is a reply to the message it began with, in its topic. */
export function addressOf(job: Place & { replyTo: number | null }): Address {
  if (!isGroup(job.chatId)) return {};
  return {
    ...(job.threadId === 0 ? {} : { message_thread_id: job.threadId }),
    ...(job.replyTo === null
      ? {}
      : { reply_parameters: { message_id: job.replyTo, allow_sending_without_reply: true } }),
  };
}

/** The same place, without answering a message again: for what follows the first message of an answer. */
export const threadAlone = (address: Address): Address =>
  address.message_thread_id === undefined ? {} : { message_thread_id: address.message_thread_id };

/** Answers the message or the press at hand: in a group as a reply to it, so that it is seen whom it is for. */
export function answerIn(
  ctx: Context,
  text: string,
  extra: Parameters<Context["reply"]>[1] = {},
): ReturnType<Context["reply"]> {
  const messageId = ctx.msg?.message_id;
  const inGroup = ctx.chat !== undefined && isGroup(ctx.chat.id);
  return ctx.reply(text, {
    ...(inGroup && messageId !== undefined
      ? { reply_parameters: { message_id: messageId, allow_sending_without_reply: true } }
      : {}),
    ...extra,
  });
}
