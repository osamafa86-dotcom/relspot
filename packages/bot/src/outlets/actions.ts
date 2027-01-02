import { type Bot, type Context, GrammyError, InlineKeyboard } from "grammy";
import type { AppDeps } from "../app.ts";
import { B, type IdentityNames, M } from "../messages.ts";
import { notModified } from "../places.ts";
import { PLATFORMS } from "../platforms.ts";
import type { Workshop } from "./workshop.ts";

interface View {
  text: string;
  keyboard: InlineKeyboard;
}

/**
 * /outlets, for the admins: the pages the team publishes on, what is known of each, and the
 * ways to add one, change one and delete one. Each is done in the admin's own chat.
 */
export function registerOutletActions(bot: Bot, deps: AppDeps, workshop: Workshop): void {
  const { store, config, renderer, clock, log } = deps;
  const isAdmin = (id: number | undefined): boolean => id !== undefined && config.adminIds.includes(id);
  const names = (): IdentityNames => ({
    templates: Object.fromEntries(renderer.templates().map(({ manifest }) => [manifest.id, manifest.name])),
    networks: Object.fromEntries(Object.values(PLATFORMS).map(({ id, name }) => [id, name])),
  });

  function listView(userId: number): View {
    const outlets = store.outlets();
    const keyboard = new InlineKeyboard();
    for (const { id, profile } of outlets) keyboard.text(profile.name, `o:show:${id}`).row();
    if (store.outletSession(userId) === undefined) keyboard.text(B.newOutlet, "o:new");
    else keyboard.text(B.resumeOutlet, "o:resume");
    return { text: M.outlets(outlets.map(({ profile }) => profile.name)), keyboard };
  }

  async function show(ctx: Context, { text, keyboard }: View): Promise<void> {
    try {
      await ctx.editMessageText(text, { reply_markup: keyboard });
    } catch (error) {
      if (!(error instanceof GrammyError && notModified(error.description))) throw error;
    }
  }

  /** The admin has a page half done: it is finished or given up before another one. */
  async function unfinished(ctx: Context, userId: number): Promise<void> {
    const outletId = store.outletSession(userId)?.outletId ?? null;
    const name = outletId === null ? undefined : store.outlet(outletId)?.profile.name;
    await ctx.reply(M.outletUnfinished(name), {
      reply_markup: new InlineKeyboard().text(B.resumeOutlet, "o:resume").text(B.cancel, "o:cancel"),
    });
  }

  bot.command("outlets", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) {
      await ctx.reply(M.adminsOnly);
      return;
    }
    const { text, keyboard } = listView(ctx.chat.id);
    await ctx.reply(text, { reply_markup: keyboard });
  });

  bot.callbackQuery(
    /^o:(new|list|show|edit|del|delok|prepare|ok|later|cancel|resume)(?::(\d+))?$/,
    async (ctx) => {
      const say = (text?: string): Promise<true> =>
        ctx.answerCallbackQuery(text === undefined ? undefined : { text });
      const userId = ctx.from.id;
      if (!isAdmin(userId)) return say(M.adminsOnly);
      const [, action, given] = ctx.match;
      const id = given === undefined ? undefined : Number(given);

      switch (action) {
        case "list":
          await show(ctx, listView(userId));
          return say();
        case "resume":
          return say((await workshop.resume(userId)) ? undefined : M.stale);
        case "prepare":
          if (store.outletSession(userId) === undefined) return say(M.stale);
          return say(workshop.prepare(userId) ? undefined : M.outletEmpty);
        case "ok":
          return say((await workshop.approve(userId, id)) === "stale" ? M.stale : undefined);
        case "later":
          return say((await workshop.later(userId)) ? undefined : M.stale);
        case "cancel":
          return say((await workshop.cancel(userId)) ? undefined : M.stale);
        case "new": {
          if ((await workshop.open(userId)) === "unfinished") await unfinished(ctx, userId);
          return say();
        }
      }

      const outlet = id === undefined ? undefined : store.outlet(id);
      if (outlet?.deletedAt !== null) return say(M.outletGone);
      const { name } = outlet.profile;
      switch (action) {
        case "show":
          await show(ctx, {
            text: M.outletDetails(outlet.profile, names()),
            keyboard: new InlineKeyboard()
              .text(B.editOutlet, `o:edit:${outlet.id}`)
              .row()
              .text(B.deleteTemplate, `o:del:${outlet.id}`)
              .text(B.back, "o:list"),
          });
          return say();
        case "edit":
          if ((await workshop.open(userId, outlet.id)) === "unfinished") await unfinished(ctx, userId);
          return say();
        case "del": {
          const groups = store.groups().filter(({ outletId }) => outletId === outlet.id).length;
          await show(ctx, {
            text: M.confirmDeleteOutlet(name, groups),
            keyboard: new InlineKeyboard()
              .text(B.deleteTemplate, `o:delok:${outlet.id}`)
              .text(B.back, `o:show:${outlet.id}`),
          });
          return say();
        }
        case "delok":
          if (!store.deleteOutlet(outlet.id, clock.now())) return say(M.lastOutlet);
          log.info("a page was deleted", { id: outlet.id, name, by: userId });
          await show(ctx, { text: M.outletDeleted(name), keyboard: new InlineKeyboard() });
          return say();
      }
    },
  );
}
