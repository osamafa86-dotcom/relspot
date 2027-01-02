import { type Bot, GrammyError, InlineKeyboard } from "grammy";
import type { AppDeps } from "../app.ts";
import { M } from "../messages.ts";
import type { SpentRow } from "../store/store.ts";
import { costOf, priceOf } from "./prices.ts";
import { AI_PRESETS, type AiPreset, aiRoutes, fallbackOf } from "./routes.ts";
import { choosePreset, presetOf } from "./service.ts";
import { AI_STEPS, type AiStep } from "./steps.ts";

/** The moment a day or a month of `timeZone` began, for the day `now` is in. */
export function startOf(unit: "day" | "month", now: number, timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((part) => [part.type, Number(part.value)]),
  ) as Record<"year" | "month" | "day" | "hour" | "minute" | "second", number>;
  const { year, month, day, hour, minute, second } = parts;
  // How far that zone's clock is from UTC now; a day on which it changes is an hour off, at most.
  const ahead = Date.UTC(year, month - 1, day, hour, minute, second) - Math.floor(now / 1000) * 1000;
  return Date.UTC(year, month - 1, unit === "day" ? day : 1) - ahead;
}

/** What these requests cost: a cost that was not kept is reckoned from the model's price. */
function total(rows: SpentRow[], prices: AppDeps["config"]["aiPrices"]): { usd: number; unpriced: number } {
  let usd = 0;
  let unpriced = 0;
  for (const row of rows) {
    const cost = row.costUsd ?? costOf(row.servedModel, row, prices) ?? costOf(row.model, row, prices);
    if (cost === null) unpriced += row.requests;
    else usd += cost;
  }
  return { usd, unpriced };
}

/**
 * /ai, for the admins: who does each step and at what price, what the models cost today and
 * this month, and the three choices. A press changes the choice for everyone, at once.
 */
export function registerAi(bot: Bot, deps: Pick<AppDeps, "config" | "store" | "clock" | "log">): void {
  const { config, store, clock, log } = deps;
  const isAdmin = (id: number): boolean => config.adminIds.includes(id);

  function card(): { text: string; keyboard: InlineKeyboard } {
    const preset = presetOf(store);
    const routes = aiRoutes(config, preset);
    // The steps one model does stand on one line.
    const doers = new Map<string, { name: string; model: string; steps: AiStep[] }>();
    for (const step of AI_STEPS) {
      const route = routes[step];
      if (route === undefined) continue;
      const key = `${route.provider}:${route.model}`;
      const doer = doers.get(key) ?? { name: config.aiNames[route.provider], model: route.model, steps: [] };
      doer.steps.push(step);
      doers.set(key, doer);
    }
    const now = clock.now();
    const spent = (unit: "day" | "month") =>
      total(store.usageSince(startOf(unit, now, config.timeZone)), config.aiPrices);
    const fallback = fallbackOf(config, routes.understand, "understand");
    const keyboard = new InlineKeyboard();
    for (const offered of AI_PRESETS) keyboard.text(M.aiPreset(offered, offered === preset), `ai:${offered}`);
    keyboard.row().text(M.aiPreset(undefined, preset === undefined), "ai:settings");
    return {
      text: M.aiCard({
        preset,
        doers: [...doers.values()].map((doer) => {
          const price = priceOf(doer.model, config.aiPrices);
          return { ...doer, ...(price === undefined ? {} : { price }) };
        }),
        ...(fallback === undefined
          ? {}
          : { fallback: { name: config.aiNames[fallback.provider], model: fallback.model } }),
        today: spent("day"),
        month: spent("month"),
      }),
      keyboard,
    };
  }

  bot.command("ai", async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) {
      await ctx.reply(M.adminsOnly);
      return;
    }
    const { text, keyboard } = card();
    await ctx.reply(text, { reply_markup: keyboard });
  });

  bot.callbackQuery(/^ai:(\w+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: M.adminsOnly });
      return;
    }
    const preset: AiPreset | undefined = AI_PRESETS.find((known) => known === ctx.match[1]);
    choosePreset(store, preset);
    log.info("an admin chose who does the steps", { by: ctx.from.id, preset: preset ?? "settings" });
    const { text, keyboard } = card();
    try {
      await ctx.editMessageText(text, { reply_markup: keyboard });
    } catch (error) {
      if (!(error instanceof GrammyError) || !error.description.includes("message is not modified"))
        throw error;
    }
    await ctx.answerCallbackQuery({ text: M.aiChosen });
  });
}
