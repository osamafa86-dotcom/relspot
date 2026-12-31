import type { Context } from "grammy";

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
