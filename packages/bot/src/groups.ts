import { type Bot, type Context, GrammyError, InlineKeyboard } from "grammy";
import type { Chat, Message } from "grammy/types";
import type { AppDeps } from "./app.ts";
import { B, M } from "./messages.ts";
import { answerIn, isGroup, notModified, type Place, threadOf, whereOf } from "./places.ts";
import type { GroupRow, Store } from "./store/store.ts";

/**
 * Who Telegram names as the writer when an administrator of a group hides who they are. Which
 * person it is cannot be known.
 */
export const ANONYMOUS_ADMIN = 1087968824;

/**
 * Whether several people may stand behind this one: the administrators who hide. What the bot
 * waits for from one of them is not to be taken from another, so they answer by a reply.
 */
export const isShared = (userId: number): boolean => userId === ANONYMOUS_ADMIN;

/** What a person of a group is called before the others. */
export function memberName(store: Pick<Store, "personName">, userId: number): string {
  return userId === ANONYMOUS_ADMIN ? M.hiddenAdmin : (store.personName(userId) ?? M.someone);
}

/** Telegram shows this many buttons under one message, and the last two are no styles. */
const STYLES_OFFERED = 98;
/** Of those, how many pages may take at most. */
const OUTLETS_OFFERED = 40;

/** An edit that changes nothing is not a failure. */
const unchanged = (error: unknown): boolean => error instanceof GrammyError && notModified(error.description);

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The bot as Telegram describes it. A bot always has a name; the type allows for none, and
 * then nothing written can be the call of it.
 */
export const itself = (ctx: Context): { id: number; username: string } => ({
  id: ctx.me.id,
  username: ctx.me.username ?? "",
});

/** Finds "@name" and each of the names the bot is called by, as words of their own. */
function callPattern(username: string, names: readonly string[]): RegExp {
  const called = names.map((name) => name.trim().split(/\s+/).map(escaped).join("\\s+"));
  return new RegExp(
    [
      ...(username === "" ? [] : [`(?<![\\p{L}\\p{N}_.])@${escaped(username)}(?![\\p{L}\\p{N}_])`]),
      ...called.filter(Boolean).map((name) => `(?<![\\p{L}\\p{N}_])${name}(?![\\p{L}\\p{N}_])`),
    ].join("|"),
    "giu",
  );
}

/** The message this one answers. The one a topic began with is not answered by all that follows in it. */
export function answered(msg: Message): Message["reply_to_message"] {
  const replied = msg.reply_to_message;
  return replied === undefined || "forum_topic_created" in replied ? undefined : replied;
}

/**
 * Whether a message can be what its writer was asked for about this request. Of those who
 * hide, it is so only when it answers a message of that request.
 */
export function mayAnswer(
  store: Pick<Store, "jobOfMessage">,
  msg: Message | undefined,
  jobId: number,
): boolean {
  if (msg?.from === undefined || !isShared(msg.from.id)) return true;
  const replied = answered(msg);
  return replied !== undefined && store.jobOfMessage(msg.chat.id, replied.message_id)?.jobId === jobId;
}

/** Whether a message of a group speaks to the bot: it answers the bot, or calls it. */
export function callsBot(
  msg: Message,
  me: { id: number; username: string },
  names: readonly string[],
): boolean {
  if (answered(msg)?.from?.id === me.id) return true;
  const said = msg.text ?? msg.caption;
  return said !== undefined && callPattern(me.username, names).test(said);
}

/** What is said, without the call that makes it the bot's. A call alone stays as it is. */
export function withoutCall(text: string, username: string, names: readonly string[]): string {
  const left = text
    // The pause after a name goes with it.
    .replace(new RegExp(`(?:${callPattern(username, names).source})[ \\t]*[،,:؛]?[ \\t]*`, "giu"), "")
    .trim();
  return left === "" ? text.trim() : left;
}

/** What a linked place is called: its group, and its topic if the topic has a link of its own. */
const titleOf = (group: GroupRow): string =>
  group.threadId === 0 ? group.title : `${group.title} › ${group.topic ?? M.topicNumber(group.threadId)}`;

/** What people call the place a request was made in. */
export function placeName(store: Pick<Store, "groupOf">, place: Place): string {
  const link = store.groupOf(place);
  return link === undefined ? M.groupGone : titleOf(link);
}

/** The commands a group knows. The others are for the bot only when they name it. */
const GROUP_COMMANDS = new Set([
  "start",
  "help",
  "montage",
  "templates",
  "names",
  "status",
  "history",
  "cancel",
  "link",
  "users",
  "deltemplate",
  "voices",
  "signature",
  "outlets",
  "groups",
]);

/** The command a text begins with, if it does, and whether this bot is meant. */
function commandOf(text: string | undefined, username: string): { name: string; named: boolean } | undefined {
  const found = /^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?=\s|$)/.exec(text ?? "");
  if (found === null) return undefined;
  const [, name = "", at] = found;
  if (at !== undefined && at.toLowerCase() !== username.toLowerCase()) return { name: "", named: false };
  return { name: name.toLowerCase(), named: at !== undefined };
}

/**
 * Decides which updates of groups go on. In a group nobody linked: what linking needs, and
 * presses, which are owed an answer. In a linked one also the material, the commands and what is
 * said to the bot. The rest is people talking to each other: nothing of it is looked at further.
 */
export function groupGate(
  deps: Pick<AppDeps, "config" | "store" | "clock">,
  takes: (msg: Message) => boolean,
): (ctx: Context) => boolean {
  const { config, store, clock } = deps;
  return (ctx) => {
    if (ctx.myChatMember !== undefined || ctx.callbackQuery !== undefined) return true;
    const msg = ctx.message;
    const chat = ctx.chat;
    if (msg === undefined || chat === undefined) return false;
    if (
      msg.migrate_to_chat_id !== undefined ||
      msg.migrate_from_chat_id !== undefined ||
      msg.new_chat_title !== undefined
    ) {
      return true;
    }
    const from = msg.from;
    // Other bots, and what a channel posts into its group. Someone who hides is a person.
    if (from === undefined || msg.is_automatic_forward === true) return false;
    if (from.is_bot && from.id !== ANONYMOUS_ADMIN) return false;

    const command = commandOf(msg.text, itself(ctx).username);
    if (command?.name === "link") return true;
    const threadId = threadOf(msg);
    if (store.groupOf({ chatId: chat.id, threadId }) === undefined) return false;
    if (command !== undefined) {
      return command.named || GROUP_COMMANDS.has(command.name);
    }
    if (msg.text === undefined && msg.voice === undefined) {
      // A picture under a command is material for the bot whose command it is.
      return takes(msg) && commandOf(msg.caption, itself(ctx).username)?.named !== false;
    }
    if (callsBot(msg, itself(ctx), config.groupNames)) return true;

    // The bot waits for this person's words. What they answer to someone else is not those.
    const replied = answered(msg);
    const where = whereOf(chat, threadId, from.id);
    if (isShared(from.id)) {
      // The text of the picture this answers, or the rest of a text that Telegram split.
      const jobId = replied === undefined ? undefined : store.jobOfMedia(chat.id, replied.message_id);
      return jobId === undefined
        ? (store.findCollecting(where)?.editorText ?? "") !== ""
        : store.getJob(jobId)?.state === "collecting";
    }
    if (replied !== undefined && replied.from?.id !== from.id) return false;
    const since = clock.now() - config.pendingTextMs;
    return (
      store.awaiting(where, since) !== undefined || (store.findCollecting(where)?.updatedAt ?? -1) >= since
    );
  };
}

/**
 * Linking a group, or one topic of it, to the style its requests are made in. An admin of the
 * bot does it, by a button under the offer: it is made when they add the bot, and at /link.
 * /groups shows an admin what is linked. Must be registered before the access gate: in a
 * group the membership is the permission, and a group nobody linked asks for none.
 */
export function registerGroups(
  bot: Bot,
  deps: AppDeps,
  ops: {
    /** The group has a new number: what the bot holds of it goes there. */
    moved(from: number, to: number): void;
    /** The bot is out of the group. Returns the requests that were called off. */
    unserved(chatId: number): number[];
  },
): void {
  const { config, store, renderer, clock, log } = deps;
  const isAdmin = (id: number | undefined): boolean => id !== undefined && config.adminIds.includes(id);
  /** The offer of the styles that stands unanswered in a group: the number of its message. */
  const offerKey = (chatId: number): string => `style-offer:${chatId}`;
  const openOffer = (chatId: number): number => Number(store.getMeta(offerKey(chatId)) ?? 0);
  const offerMade = (place: Place, messageId: number | undefined): void => {
    if (place.threadId === 0) store.setMeta(offerKey(place.chatId), String(messageId ?? 0));
  };
  const topicKey = (place: Place): string => `topic-name:${place.chatId}:${place.threadId}`;

  const styleName = (templateId: string | null): string =>
    templateId === null
      ? M.anyStyle
      : (renderer.templates().find((t) => t.manifest.id === templateId)?.manifest.name ?? M.templateGone);

  /** The link of exactly this place, and not the one it follows. */
  const ownLink = (place: Place): GroupRow | undefined => {
    const link = store.groupOf(place);
    return link?.threadId === place.threadId ? link : undefined;
  };

  /** The page a place is for, as it is told there: nothing while there is no other to tell it from. */
  const outletName = (place: Place): { outlet?: string } => {
    const outlet = store.outlets().length > 1 ? store.outletOf(place) : undefined;
    return outlet === undefined ? {} : { outlet: outlet.profile.name };
  };

  function offer(place: Place): { text: string; keyboard: InlineKeyboard } {
    const current = ownLink(place);
    const listed = renderer.templates();
    const styles = [...listed.filter((t) => t.builtin), ...listed.filter((t) => !t.builtin)];
    const keyboard = new InlineKeyboard();
    const outlets = store.outlets();
    const several = outlets.length > 1;
    if (several) {
      const own = store.outletOf(place)?.id;
      outlets.slice(0, OUTLETS_OFFERED).forEach(({ id, profile: { name } }, index) => {
        keyboard.text(id === own ? `✓ ${name}` : name, `g:${place.threadId}:for:${id}`);
        if (index % 2 === 1) keyboard.row();
      });
      keyboard.row();
    }
    const room = STYLES_OFFERED - (several ? Math.min(outlets.length, OUTLETS_OFFERED) : 0);
    for (const { manifest } of styles.slice(0, room)) {
      keyboard.text(manifest.name, `g:${place.threadId}:set:${manifest.id}`).row();
    }
    keyboard.text(B.anyTemplate, `g:${place.threadId}:any`).row();
    if (current !== undefined) keyboard.text(B.unlink, `g:${place.threadId}:off`);
    return {
      text: M.groupChoose({
        topic: place.threadId !== 0,
        ...(current === undefined ? {} : { current: styleName(current.templateId) }),
        ...(several ? { outlets: true, ...outletName(place) } : {}),
      }),
      keyboard,
    };
  }

  /** Says something in a group. A group that does not let the bot write is no failure of the bot. */
  async function tell(place: Place, text: string, keyboard?: InlineKeyboard): Promise<number | undefined> {
    try {
      const sent = await bot.api.sendMessage(place.chatId, text, {
        ...(place.threadId === 0 ? {} : { message_thread_id: place.threadId }),
        ...(keyboard === undefined ? {} : { reply_markup: keyboard }),
      });
      return sent.message_id;
    } catch (error) {
      log.warn("a group could not be told something", { chatId: place.chatId, error });
      return undefined;
    }
  }

  /** Offers the styles in a group that has not chosen one. */
  async function offerIn(place: Place): Promise<void> {
    const { text, keyboard } = offer(place);
    offerMade(place, await tell(place, text, keyboard));
  }

  /** Whether Telegram shows the bot all that is said there. Unknown counts as yes: no false alarm. */
  async function seesAll(ctx: Context, chatId: number): Promise<boolean> {
    if (ctx.me.can_read_all_group_messages) return true;
    try {
      return (await bot.api.getChatMember(chatId, ctx.me.id)).status === "administrator";
    } catch (error) {
      log.warn("the bot's place in a group could not be read", { chatId, error });
      return true;
    }
  }

  /** What an admin should know of a group that was just linked. */
  async function warnings(ctx: Context, chat: Chat): Promise<string[]> {
    return [
      ...((await seesAll(ctx, chat.id)) ? [] : [M.groupMakeAdmin]),
      ...(chat.type === "supergroup" && chat.username !== undefined ? [M.groupPublic] : []),
    ];
  }

  /** What is said once a place has no link of its own any more. */
  const unlinkedText = (place: Place, cancelled: number[]): string => {
    const follows = store.groupOf(place);
    return M.groupUnlinked({
      ...(follows === undefined ? {} : { follows: styleName(follows.templateId) }),
      cancelled,
    });
  };

  /** Takes the link of a place back, with the work in hand there. Undefined when it had none. */
  const unlink = (place: Place, by: number): number[] | undefined => {
    if (!store.unlinkGroup(place)) return undefined;
    const cancelled = ops.unserved(place.chatId);
    log.info("a group was unlinked", { ...place, by, cancelled });
    return cancelled;
  };

  bot.on("my_chat_member", async (ctx) => {
    const { chat, from, old_chat_member: before, new_chat_member: after } = ctx.myChatMember;
    const place = { chatId: chat.id, threadId: 0 };
    const isOut = (member: typeof after): boolean =>
      member.status === "left" ||
      member.status === "kicked" ||
      (member.status === "restricted" && !member.is_member);
    if (isOut(after)) {
      // A group that was made a supergroup may look the same: its old chat is closed. Telegram
      // says so to a call that writes there, though not to one that asks for the chat, and
      // then everything has gone to the new number.
      await bot.api.sendChatAction(chat.id, "typing").catch(() => undefined);
      const links = store.unlinkChat(chat.id);
      const cancelled = ops.unserved(chat.id);
      log.info("the bot is out of a group", { chatId: chat.id, links, cancelled });
      return;
    }
    if (isOut(before)) {
      log.info("the bot was added to a group", { chatId: chat.id, by: from.id });
      // The new chat of a group that is linked already.
      if (store.groups().some((group) => group.chatId === chat.id)) return;
      if (!isAdmin(from.id)) {
        await tell(place, M.groupNeedsAdmin);
        return;
      }
      await offerIn(place);
      return;
    }
    if (!store.groups().some((group) => group.chatId === chat.id)) return;
    if (after.status === "administrator" && before.status !== "administrator") {
      await tell(place, M.groupSeesAll);
    } else if (before.status === "administrator" && after.status !== "administrator") {
      if (!ctx.me.can_read_all_group_messages) await tell(place, M.groupMakeAdmin);
    }
  });

  // Telegram says it in the old chat and in the new one.
  bot.on(["message:migrate_to_chat_id", "message:migrate_from_chat_id"], async (ctx) => {
    const from = ctx.message.migrate_from_chat_id ?? ctx.chat.id;
    const to = ctx.message.migrate_to_chat_id ?? ctx.chat.id;
    ops.moved(from, to);
    const linked = store.groups().some((group) => group.chatId === to);
    const unanswered = openOffer(from) !== 0;
    const already = openOffer(to);
    store.setMeta(offerKey(from), "0");
    if (linked && already !== 0) {
      // Offered in the new chat before it was known to be this group.
      store.setMeta(offerKey(to), "0");
      await bot.api
        .deleteMessage(to, already)
        .catch((error: unknown) => log.warn("an offer could not be taken back", { chatId: to, error }));
    } else if (!linked && unanswered && already === 0) {
      await offerIn({ chatId: to, threadId: 0 });
    }
  });

  bot.on("message:new_chat_title", (ctx) => {
    store.renameGroup(ctx.chat.id, ctx.message.new_chat_title);
  });

  bot.command("link", async (ctx, next) => {
    if (!isGroup(ctx.chat.id)) {
      if (!isAdmin(ctx.from?.id)) return next();
      await ctx.reply(M.linkInGroup);
      return;
    }
    if (ctx.from?.id === ANONYMOUS_ADMIN) {
      await answerIn(ctx, M.linkNotAnonymous);
      return;
    }
    if (!isAdmin(ctx.from?.id)) {
      await answerIn(ctx, M.adminsOnly);
      return;
    }
    const place = { chatId: ctx.chat.id, threadId: threadOf(ctx.msg) };
    // Telegram gives a topic's name with the message it began with, and nowhere else.
    const replied = ctx.msg.reply_to_message;
    if (replied !== undefined && "forum_topic_created" in replied && replied.forum_topic_created) {
      store.setMeta(topicKey(place), replied.forum_topic_created.name);
    }
    const { text, keyboard } = offer(place);
    offerMade(place, (await answerIn(ctx, text, { reply_markup: keyboard })).message_id);
  });

  bot.callbackQuery(/^g:(\d+):(set|any|off|for)(?::(.+))?$/, async (ctx) => {
    const chat = ctx.chat;
    if (chat === undefined || chat.type === "private" || chat.type === "channel") {
      await ctx.answerCallbackQuery({ text: M.stale });
      return;
    }
    if (!isAdmin(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: M.adminsOnly });
      return;
    }
    const [, thread, action, chosenId] = ctx.match;
    const place = { chatId: chat.id, threadId: Number(thread) };
    const show = async (text: string, keyboard?: InlineKeyboard): Promise<void> => {
      try {
        await ctx.editMessageText(text, keyboard === undefined ? {} : { reply_markup: keyboard });
      } catch (error) {
        if (!unchanged(error)) throw error;
      }
    };
    if (action === "off") {
      const cancelled = unlink(place, ctx.from.id);
      if (cancelled === undefined) {
        await ctx.answerCallbackQuery({ text: M.stale });
        return;
      }
      offerMade(place, 0);
      await show(unlinkedText(place, cancelled));
      await ctx.answerCallbackQuery();
      return;
    }
    const before = ownLink(place);
    const link = (to: Pick<GroupRow, "templateId" | "outletId">): void => {
      store.linkGroup({
        ...place,
        ...to,
        title: chat.title,
        topic: place.threadId === 0 ? null : (store.getMeta(topicKey(place)) ?? null),
        linkedBy: ctx.from.id,
        linkedAt: clock.now(),
      });
      offerMade(place, 0);
      log.info("a group was linked", { ...place, ...to, by: ctx.from.id });
    };
    if (action === "for") {
      const outlet = store.outlets().find(({ id }) => id === Number(chosenId));
      if (outlet === undefined) {
        await ctx.answerCallbackQuery({ text: M.outletGone });
        return;
      }
      // A topic that gets a page of its own goes on in the style it followed until now.
      const style = (before ?? store.groupOf(place))?.templateId ?? null;
      link({ templateId: style, outletId: outlet.id });
      const { text, keyboard } = offer(place);
      await show([text, ...(await warnings(ctx, chat))].join("\n\n"), keyboard);
      await ctx.answerCallbackQuery();
      return;
    }
    const style = renderer.templates().find((t) => t.manifest.id === chosenId);
    if (action === "set" && style === undefined) {
      await ctx.answerCallbackQuery({ text: M.stale });
      return;
    }
    const chosen = action === "set" ? (chosenId ?? null) : null;
    // A topic without a page of its own keeps to the group's, whichever that becomes.
    link({ templateId: chosen, ...(before?.outletId === undefined ? {} : { outletId: before.outletId }) });
    await show(
      [
        M.groupLinked({
          topic: place.threadId !== 0,
          style: styleName(chosen),
          ...outletName(place),
          username: itself(ctx).username,
        }),
        ...(await warnings(ctx, chat)),
      ].join("\n\n"),
    );
    await ctx.answerCallbackQuery();
  });

  // Any other button pressed in a group that is not linked, or no longer.
  bot.on("callback_query", async (ctx, next) => {
    const chat = ctx.chat;
    if (chat === undefined || !isGroup(chat.id)) return next();
    const place = { chatId: chat.id, threadId: threadOf(ctx.callbackQuery.message) };
    if (store.groupOf(place) !== undefined) return next();
    await ctx.answerCallbackQuery({ text: M.groupNotLinked });
  });

  // ----- /groups, for an admin in private

  function listView(): { text: string; keyboard: InlineKeyboard } {
    const groups = store.groups();
    const keyboard = new InlineKeyboard();
    for (const group of groups.slice(0, STYLES_OFFERED)) {
      keyboard.text(M.unlinkButton(titleOf(group)), `gx:${group.chatId}:${group.threadId}`).row();
    }
    return {
      text:
        groups.length === 0
          ? M.noGroups
          : M.groups(
              groups.map((group) => ({
                title: titleOf(group),
                style: styleName(group.templateId),
                ...outletName(group),
              })),
            ),
      keyboard,
    };
  }

  // What is the whole bot's is not shown in front of a group, whoever asks.
  bot.command(["groups", "users", "deltemplate", "outlets"], async (ctx, next) => {
    if (!isGroup(ctx.chat.id)) return next();
    await answerIn(ctx, M.privateOnly);
  });

  bot.command(["start", "help"], async (ctx, next) => {
    const place = { chatId: ctx.chat.id, threadId: threadOf(ctx.msg) };
    const link = isGroup(ctx.chat.id) ? store.groupOf(place) : undefined;
    if (link === undefined) return next();
    await answerIn(
      ctx,
      M.groupHelp({
        style: styleName(link.templateId),
        ...outletName(place),
        username: itself(ctx).username,
      }),
    );
  });

  bot.command("groups", async (ctx, next) => {
    if (!isAdmin(ctx.from?.id)) return next();
    const { text, keyboard } = listView();
    await ctx.reply(text, { reply_markup: keyboard });
  });

  bot.callbackQuery(/^gx:(-\d+):(\d+)$/, async (ctx, next) => {
    if (!isAdmin(ctx.from.id)) return next();
    const place = { chatId: Number(ctx.match[1]), threadId: Number(ctx.match[2]) };
    const cancelled = unlink(place, ctx.from.id);
    if (cancelled !== undefined) await tell(place, unlinkedText(place, cancelled));
    const { text, keyboard } = listView();
    try {
      await ctx.editMessageText(text, { reply_markup: keyboard });
    } catch (error) {
      if (!unchanged(error)) throw error;
    }
    await ctx.answerCallbackQuery(cancelled === undefined ? { text: M.stale } : {});
  });
}
