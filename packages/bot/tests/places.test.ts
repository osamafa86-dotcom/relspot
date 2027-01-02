import { describe, expect, it } from "vitest";
import { addressOf, isGroup, seatOf, threadOf, whereOf } from "../src/places.ts";

describe("places", () => {
  it("tells a group from a private chat by the sign of its number", () => {
    expect(isGroup(-1001234567890)).toBe(true);
    expect(isGroup(-55)).toBe(true);
    expect(isGroup(2001)).toBe(false);
  });

  it("a private chat is the seat of the one person in it", () => {
    expect(seatOf(2001)).toEqual({ chatId: 2001, threadId: 0, userId: 2001 });
    expect(whereOf({ id: 2001 }, 0, 2001)).toBe(2001);
    const seat = { chatId: -100, threadId: 7, userId: 2001 };
    expect(whereOf({ id: -100 }, 7, 2001)).toEqual(seat);
    expect(seatOf(seat)).toEqual(seat);
  });

  it("a topic is a topic only when Telegram says so", () => {
    expect(threadOf({ message_thread_id: 7, is_topic_message: true })).toBe(7);
    // Replies in a supergroup carry a thread of their own that is no topic.
    expect(threadOf({ message_thread_id: 7 })).toBe(0);
    expect(threadOf({})).toBe(0);
    expect(threadOf(undefined)).toBe(0);
  });

  it("what is sent for a job of a group goes to its topic, as a reply to the message it began with", () => {
    expect(addressOf({ chatId: -100, threadId: 7, replyTo: 31 })).toEqual({
      message_thread_id: 7,
      reply_parameters: { message_id: 31, allow_sending_without_reply: true },
    });
    expect(addressOf({ chatId: -100, threadId: 0, replyTo: 31 })).toEqual({
      reply_parameters: { message_id: 31, allow_sending_without_reply: true },
    });
    // After the group changed its number the first message cannot be replied to.
    expect(addressOf({ chatId: -100, threadId: 7, replyTo: null })).toEqual({ message_thread_id: 7 });
    expect(addressOf({ chatId: 2001, threadId: 0, replyTo: null })).toEqual({});
  });
});
