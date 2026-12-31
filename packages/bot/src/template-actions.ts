import path from "node:path";
import { type Api, type Bot, type Context, GrammyError, InlineKeyboard } from "grammy";
import type { AppDeps } from "./app.ts";
import { removeTemplateFolder } from "./design-files.ts";
import { B, M } from "./messages.ts";
import type { Store, TeamTemplateRow } from "./store/store.ts";
import { teamTemplatesDir } from "./team-templates.ts";

/** Telegram refuses an edit that changes nothing: the message already says it. */
const unchanged = (error: unknown): boolean =>
  error instanceof GrammyError && error.description.includes("message is not modified");

interface View {
  text: string;
  keyboard?: InlineKeyboard;
}

/** The question before a template of the team is deleted: its name, the deletion and a way back. */
function confirmation(saved: TeamTemplateRow): View {
  return {
    text: M.confirmDeleteTemplate(saved.name),
    keyboard: new InlineKeyboard().text(B.deleteTemplate, `t:delok:${saved.id}`).text(B.back, "t:back"),
  };
}

/**
 * Asks the chat whether to delete this template of the team, in a message of its own with
 * the buttons /deltemplate shows after a press: only a press on them deletes anything, and
 * only an admin's. False, and nothing is sent, when the team saved no such template.
 */
export async function askDeleteTemplate(
  api: Api,
  store: Store,
  chatId: number,
  templateId: string,
): Promise<boolean> {
  const saved = store.teamTemplate(templateId);
  if (saved === undefined) return false;
  const view = confirmation(saved);
  await api.sendMessage(
    chatId,
    view.text,
    view.keyboard === undefined ? {} : { reply_markup: view.keyboard },
  );
  return true;
}

/**
 * /deltemplate, for the admins: the templates the team saved, one button each; a press asks,
 * and the confirmation deletes the template for everyone. A template an unfinished request
 * is made in stays until that request is over. The templates the bot ships with are not
 * the team's to delete: no button names one, and a press that does is refused.
 */
export function registerTemplateActions(bot: Bot, deps: AppDeps): void {
  const { store, config, renderer, log } = deps;
  const isAdmin = (id: number): boolean => config.adminIds.includes(id);

  function listView(): View {
    const saved = store.teamTemplates();
    if (saved.length === 0) return { text: M.noTeamTemplates };
    const keyboard = new InlineKeyboard();
    for (const template of saved) keyboard.text(template.name, `t:del:${template.id}`).row();
    return { text: M.chooseTemplateToDelete, keyboard };
  }

  /** Puts the view in place of the message whose button was pressed. */
  async function show(ctx: Context, view: View): Promise<void> {
    try {
      await ctx.editMessageText(
        view.text,
        view.keyboard === undefined ? {} : { reply_markup: view.keyboard },
      );
    } catch (error) {
      if (!unchanged(error)) throw error;
    }
  }

  bot.command("deltemplate", async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) {
      await ctx.reply(M.adminsOnly);
      return;
    }
    const view = listView();
    await ctx.reply(view.text, view.keyboard === undefined ? {} : { reply_markup: view.keyboard });
  });

  bot.callbackQuery(/^t:(del|delok|back)(?::(.+))?$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: M.adminsOnly });
      return;
    }
    const [, action, id] = ctx.match;
    if (action === "back") {
      await show(ctx, listView());
      await ctx.answerCallbackQuery();
      return;
    }
    // Only a template the team saved has a row: a built-in one, or one already deleted, has none.
    const saved = id === undefined ? undefined : store.teamTemplate(id);
    if (saved === undefined) {
      await ctx.answerCallbackQuery({ text: M.stale });
      return;
    }
    if (action === "del") {
      await show(ctx, confirmation(saved));
      await ctx.answerCallbackQuery();
      return;
    }

    const using = store.jobsUsingTemplate(saved.id);
    if (using > 0) {
      await ctx.answerCallbackQuery({ text: M.templateInUse(saved.name, using), show_alert: true });
      return;
    }
    if (!store.deleteTeamTemplate(saved.id)) {
      await ctx.answerCallbackQuery({ text: M.stale });
      return;
    }
    // The row is what makes a template: with it gone, the folder and the renderer's copy follow.
    try {
      await removeTemplateFolder(path.join(teamTemplatesDir(config.dataDir), saved.id));
    } catch (error) {
      // The next start removes a folder that belongs to no saved template.
      log.warn("a deleted template's folder could not be removed", { id: saved.id, error });
    }
    try {
      await renderer.reload();
    } catch (error) {
      log.error("the templates could not be read again after a deletion", { id: saved.id, error });
    }
    log.info("a template of the team was deleted", { id: saved.id, name: saved.name, by: ctx.from.id });
    await show(ctx, { text: M.templateDeleted(saved.name) });
    await ctx.answerCallbackQuery();
  });
}
