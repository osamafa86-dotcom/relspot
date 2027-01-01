import { type Bot, type Context, InlineKeyboard } from "grammy";
import type { AppDeps } from "../app.ts";
import { M } from "../messages.ts";
import { answerIn, isGroup } from "../places.ts";
import { toldNames } from "./pronounce.ts";

/** So many names fit in one message. */
const NAMES_SHOWN = 80;
/** An id of the speech service, as its page shows it. */
const VOICE_ID = /^[A-Za-z0-9]{10,40}$/;
const MAX_VOICE_NAME = 40;

/**
 * /names, where the whole team sees and corrects how names are read aloud, and /voices, where
 * an admin keeps whose voices there are and who agreed to being published.
 */
export function registerNarrationCommands(
  bot: Bot,
  { store, clock, config, log }: Pick<AppDeps, "store" | "clock" | "config" | "log">,
): void {
  const isAdmin = (id: number): boolean => config.adminIds.includes(id);

  bot.command("names", async (ctx) => {
    if (!ctx.from) return;
    const given = ctx.match.trim();
    if (given === "") {
      const names = store.pronunciations();
      for (let at = 0; at === 0 || at < names.length; at += NAMES_SHOWN) {
        await answerIn(ctx, M.dictionary(names.slice(at, at + NAMES_SHOWN), names.length));
      }
      return;
    }
    const gone = /^حذف\s+(.+)$/su.exec(given)?.[1]?.trim();
    if (gone !== undefined) {
      const deleted = store.deletePronunciation(gone);
      if (deleted) log.info("the pronunciation of a name was deleted", { by: ctx.from.id });
      await answerIn(ctx, deleted ? M.nameDeleted(gone) : M.nameUnknown(gone));
      return;
    }
    const names = toldNames(given);
    if (names === undefined) {
      await answerIn(ctx, M.nameHow);
      return;
    }
    const saved: string[] = [];
    const answer: string[] = [];
    for (const one of names) {
      if ("lacks" in one) answer.push(M.nameLacks(one.name, one.lacks));
      else {
        store.setPronunciation({ ...one, by: ctx.from.id }, clock.now());
        saved.push(one.marked === "" ? one.name : one.marked);
      }
    }
    if (saved.length > 0) {
      log.info("the pronunciation of names was kept", { names: saved.length, by: ctx.from.id });
      answer.unshift(M.namesSaved(saved));
    }
    await answerIn(ctx, answer.join("\n\n").slice(0, 4096));
  });

  function listed(): { text: string; keyboard: InlineKeyboard } {
    const voices = store.voices();
    const keyboard = new InlineKeyboard();
    for (const { id, name, agreed } of voices) {
      keyboard
        .text(agreed ? M.voiceTakesBack(name) : M.voiceAgrees(name), `v:${id}:${agreed ? "stop" : "agree"}`)
        .row()
        .text(M.voiceDelete(name), `v:${id}:delete`)
        .row();
    }
    return { text: M.voices(voices), keyboard };
  }

  bot.command("voices", async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) {
      await answerIn(ctx, M.adminsOnly);
      return;
    }
    // Whose voices there are is not for a group to read.
    if (isGroup(ctx.chat.id)) {
      await answerIn(ctx, M.voicesPrivate);
      return;
    }
    const given = ctx.match.trim();
    if (given !== "") {
      const [, name = "", id = ""] = /^([^=\n]+?)\s*=\s*(\S+)$/u.exec(given) ?? [];
      if (name === "" || name.length > MAX_VOICE_NAME || !VOICE_ID.test(id)) {
        await ctx.reply(M.voiceHow);
        return;
      }
      const voice = store.setVoice({ name, voiceId: id, by: ctx.from.id }, clock.now());
      log.info("a voice was kept", { voice: voice.id, by: ctx.from.id });
      await ctx.reply(M.voiceSaved(voice.name));
    }
    const { text, keyboard } = listed();
    await ctx.reply(text, { reply_markup: keyboard });
  });

  async function again(ctx: Context): Promise<void> {
    const { text, keyboard } = listed();
    await ctx.editMessageText(text, { reply_markup: keyboard });
  }

  bot.callbackQuery(/^v:(\d+):(agree|stop|delete)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: M.adminsOnly });
      return;
    }
    const id = Number(ctx.match[1]);
    const action = ctx.match[2];
    const voice = store.voice(id);
    // Two admins can have the list open: what a button says is done only while it is so.
    if (voice === undefined || (action !== "delete" && voice.agreed === (action === "agree"))) {
      await ctx.answerCallbackQuery({ text: M.stale });
      await again(ctx).catch(() => undefined);
      return;
    }
    if (action === "delete") store.deleteVoice(id);
    else store.setVoiceAgreed(id, action === "agree");
    log.info("a voice was changed", { voice: id, action, by: ctx.from.id });
    await again(ctx);
    await ctx.answerCallbackQuery();
  });
}
