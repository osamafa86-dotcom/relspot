import { type Bot, type Context, GrammyError, InlineKeyboard } from "grammy";
import type { AppDeps } from "./app.ts";
import { ANONYMOUS_ADMIN } from "./groups.ts";
import { B, M, type Person } from "./messages.ts";
import { isGroup } from "./places.ts";
import type { UserRow } from "./store/store.ts";

/** A stranger hears the apology once in this long, however much they write. */
const APOLOGY_EVERY_MS = 60_000;
/** A list longer than this would not fit one message with its buttons. */
const LISTED = 40;

interface Notice {
  chatId: number;
  messageId: number;
}

const fullName = (from: { first_name: string; last_name?: string }): string =>
  [from.first_name, from.last_name].filter(Boolean).join(" ");

/** An edit that changes nothing is not a failure. */
const unchanged = (error: unknown): boolean =>
  error instanceof GrammyError && error.description.includes("message is not modified");

/**
 * Decides who the bot answers, on every message and every button press, and lets the
 * admins decide who else may use it. Must be registered before every other handler.
 */
export function registerAccess(bot: Bot, deps: AppDeps): void {
  const { config, store, clock, log } = deps;
  const isAdmin = (id: number): boolean => config.adminIds.includes(id);
  const apologised = new Map<number, number>();

  const noticesKey = (id: number): string => `access-notices:${id}`;
  const noticesOf = (id: number): Notice[] => JSON.parse(store.getMeta(noticesKey(id)) ?? "[]") as Notice[];

  const requestButtons = (id: number): InlineKeyboard =>
    new InlineKeyboard().text(B.allow, `u:${id}:allow`).text(B.deny, `u:${id}:deny`);

  /** Sends the request to these chats and remembers the messages, to close them all later. */
  async function sendNotices(user: Person, chatIds: number[]): Promise<void> {
    const notices = noticesOf(user.telegramId);
    for (const chatId of chatIds) {
      try {
        const sent = await bot.api.sendMessage(chatId, M.accessRequest(user), {
          reply_markup: requestButtons(user.telegramId),
        });
        notices.push({ chatId, messageId: sent.message_id });
      } catch (error) {
        log.warn("an admin could not be told of an access request", { adminId: chatId, error });
      }
    }
    store.setMeta(noticesKey(user.telegramId), JSON.stringify(notices));
  }

  async function closeNotices(user: Person, text: string, also: Notice | undefined): Promise<void> {
    const notices = noticesOf(user.telegramId);
    if (also && !notices.some((n) => n.chatId === also.chatId && n.messageId === also.messageId))
      notices.push(also);
    store.setMeta(noticesKey(user.telegramId), "[]");
    for (const notice of notices) {
      try {
        await bot.api.editMessageText(notice.chatId, notice.messageId, text);
      } catch (error) {
        if (!unchanged(error)) log.warn("an access notice could not be closed", { ...notice, error });
      }
    }
  }

  // ----- the gate

  bot.use(async (ctx, next) => {
    const from = ctx.from;
    if (!from) return;
    if (ctx.chat !== undefined && isGroup(ctx.chat.id)) {
      // In a group an admin linked, being there is the permission. Only the name is kept,
      // to say who asked and who approved.
      if (from.id !== ANONYMOUS_ADMIN) {
        store.sawPerson({ telegramId: from.id, name: fullName(from), username: from.username ?? null });
      }
      return next();
    }
    if (from.is_bot) return;
    const identity = { telegramId: from.id, name: fullName(from), username: from.username ?? null };
    if (isAdmin(from.id)) {
      store.upsertUser({ ...identity, role: "admin" });
      return next();
    }

    if (ctx.callbackQuery) {
      // A press writes nothing: only someone already allowed gets through.
      if (store.getUser(from.id)?.status === "allowed") return next();
      await ctx.answerCallbackQuery({ text: M.notAllowed });
      return;
    }

    const { user, created } = store.upsertUser(identity);
    if (user.status === "allowed") return next();
    if (!ctx.message) return;

    const asksAgain = user.status === "removed";
    if (asksAgain) store.setUserStatus(from.id, "pending", from.id, clock.now());
    const fresh = created || asksAgain;

    const last = apologised.get(from.id);
    if (fresh || last === undefined || clock.now() - last >= APOLOGY_EVERY_MS) {
      apologised.set(from.id, clock.now());
      try {
        await ctx.reply(user.status === "denied" ? M.denied : M.notAllowed);
      } catch (error) {
        log.warn("a stranger could not be answered", { userId: from.id, error });
      }
    }
    if (fresh) {
      log.info("access requested", { userId: from.id });
      await sendNotices(identity, config.adminIds);
    }
  });

  // ----- the admins' decisions

  bot.callbackQuery(/^u:(\d+):(allow|deny|remove)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: M.adminsOnly });
      return;
    }
    const id = Number(ctx.match[1]);
    const action = ctx.match[2] as "allow" | "deny" | "remove";
    const target = store.getUser(id);
    const pressed = ctx.callbackQuery.message;

    if (action === "remove") {
      if (isAdmin(id)) {
        await ctx.answerCallbackQuery({ text: M.adminsStay });
        return;
      }
      if (!target || (target.status !== "allowed" && target.status !== "denied")) {
        await ctx.answerCallbackQuery({ text: M.alreadyDecided });
      } else {
        store.setUserStatus(id, "removed", ctx.from.id, clock.now());
        log.info("user removed", { userId: id, by: ctx.from.id, was: target.status });
        await ctx.answerCallbackQuery({ text: M.removed(target.name) });
      }
      if (pressed) await showUsers(ctx, pressed.message_id);
      return;
    }

    if (target?.status !== "pending") {
      await ctx.answerCallbackQuery({ text: M.alreadyDecided });
      return;
    }
    store.setUserStatus(id, action === "allow" ? "allowed" : "denied", ctx.from.id, clock.now());
    log.info("access decided", { userId: id, decision: action, by: ctx.from.id });
    await ctx.answerCallbackQuery();
    await closeNotices(
      target,
      M.accessClosed(target, action, fullName(ctx.from)),
      pressed ? { chatId: pressed.chat.id, messageId: pressed.message_id } : undefined,
    );
    if (action === "allow") {
      try {
        await bot.api.sendMessage(id, M.welcome);
      } catch (error) {
        log.warn("a new editor could not be welcomed", { userId: id, error });
      }
    }
  });

  // ----- /users

  function usersView(): { text: string; keyboard: InlineKeyboard } {
    const editors = (status: UserRow["status"]): UserRow[] =>
      store.listUsers(status).filter((user) => !isAdmin(user.telegramId));
    const allowed = editors("allowed");
    const denied = editors("denied");
    const shown = { allowed: allowed.slice(0, LISTED), denied: denied.slice(0, LISTED) };
    const keyboard = new InlineKeyboard();
    for (const user of [...shown.allowed, ...shown.denied]) {
      keyboard.text(M.removeButton(user.name), `u:${user.telegramId}:remove`).row();
    }
    const text = M.users({
      ...shown,
      pending: editors("pending").length,
      hidden: allowed.length + denied.length - shown.allowed.length - shown.denied.length,
    });
    return { text, keyboard };
  }

  /** Sends the list, or brings the list already on screen up to date. */
  async function showUsers(ctx: Context, messageId?: number): Promise<void> {
    const view = usersView();
    if (messageId === undefined) {
      await ctx.reply(view.text, { reply_markup: view.keyboard });
      return;
    }
    try {
      await ctx.editMessageText(view.text, { reply_markup: view.keyboard });
    } catch (error) {
      if (!unchanged(error)) throw error;
    }
  }

  bot.command("users", async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) {
      await ctx.reply(M.adminsOnly);
      return;
    }
    await showUsers(ctx);
    // Requests still waiting are shown again: a notice may never have arrived.
    for (const pending of store.listUsers("pending")) {
      if (!isAdmin(pending.telegramId)) await sendNotices(pending, [ctx.from.id]);
    }
  });
}
