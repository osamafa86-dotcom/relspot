import type { TestApp } from "./app.ts";
import type { FakeGroup, FakeUser, Sent } from "./fake-telegram.ts";

export const GROUP_ID = -1001000;

/** People of a group. None of them is a user of the bot. */
export const salem: FakeUser = { id: 4001, first_name: "سالم", username: "salem" };
export const huda: FakeUser = { id: 4002, first_name: "هدى" };

/** A group the bot is an administrator of, linked to this style; null lets the bot choose. */
export function linkedGroup(
  t: TestApp,
  opts: { templateId?: string | null; threadId?: number; group?: Partial<FakeGroup> } = {},
): FakeGroup {
  const group: FakeGroup = {
    id: GROUP_ID,
    title: "أخبار",
    ...(opts.threadId === undefined ? {} : { forum: true }),
    ...opts.group,
  };
  t.tg.settle(group);
  t.store.linkGroup({
    chatId: group.id,
    threadId: opts.threadId ?? 0,
    templateId: opts.templateId === undefined ? "news" : opts.templateId,
    title: group.title,
    topic: null,
    linkedBy: t.admin.id,
    linkedAt: t.clock.now(),
  });
  return group;
}

/** The newest message in the group. */
export function lastIn(t: TestApp, group: FakeGroup): Sent {
  const message = t.tg.to(group.id).at(-1);
  if (message === undefined) throw new Error("nothing was sent to the group");
  return message;
}
