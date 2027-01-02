import type { BotConfig } from "../config.ts";
import { priceOf } from "./prices.ts";
import { AI_PROVIDERS, AI_STEPS, type AiProvider, type AiStep } from "./steps.ts";

export { AI_STEPS } from "./steps.ts";

/** Who does a step, with which model. */
export interface Route {
  provider: AiProvider;
  model: string;
}
/** A route as the settings may write it: without a model, it is the provider's own for the step. */
export interface NamedRoute {
  provider: AiProvider;
  model?: string;
}

export class RouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RouteError";
  }
}

export const routeText = (route: NamedRoute): string =>
  route.model === undefined ? route.provider : `${route.provider}:${route.model}`;

/** Reads `provider` or `provider:model`. A model may hold colons and slashes of its own. */
export function parseRoute(text: string): NamedRoute {
  const at = text.indexOf(":");
  const name = (at < 0 ? text : text.slice(0, at)).trim().toLowerCase();
  const provider = AI_PROVIDERS.find((known) => known === name);
  if (provider === undefined) {
    throw new RouteError(`"${text}" names no provider; they are ${AI_PROVIDERS.join(", ")}`);
  }
  if (at < 0) return { provider };
  const model = text.slice(at + 1).trim();
  if (model === "") throw new RouteError(`"${text}" names no model after the colon`);
  return { provider, model };
}

/** Reads `step=provider:model,…`. */
export function parseRoutes(text: string): Map<AiStep, NamedRoute> {
  const routes = new Map<AiStep, NamedRoute>();
  for (const part of text.split(",").map((item) => item.trim())) {
    if (part === "") continue;
    const at = part.indexOf("=");
    const name = part.slice(0, Math.max(0, at)).trim();
    const step = AI_STEPS.find((known) => known === name);
    if (step === undefined) {
      throw new RouteError(`"${part}" is not step=provider:model; the steps are ${AI_STEPS.join(", ")}`);
    }
    routes.set(step, parseRoute(part.slice(at + 1).trim()));
  }
  return routes;
}

/** What an admin may choose in one tap: the least money, the best for it, the best there is. */
export const AI_PRESETS = ["cheap", "balanced", "strong"] as const;
export type AiPreset = (typeof AI_PRESETS)[number];

/** How demanding each step is under each choice: 1 asks the least of a model, 4 the most. */
const LEVELS: Record<AiPreset, { light: number; main: number; design: number }> = {
  cheap: { light: 1, main: 2, design: 2 },
  balanced: { light: 2, main: 2, design: 3 },
  strong: { light: 3, main: 3, design: 4 },
};
const LIGHT: readonly AiStep[] = ["chat", "texts", "footage"];

/** The models a choice picks from, and how much can be asked of each. In the order of preference. */
const MODELS: readonly (Route & { level: number })[] = [
  { provider: "claude", model: "claude-fable-5-2", level: 4 },
  { provider: "claude", model: "claude-opus-5-6", level: 3 },
  { provider: "claude", model: "claude-sonnet-5-6", level: 2 },
  { provider: "claude", model: "claude-haiku-5-5", level: 1 },
  { provider: "gemini", model: "gemini-pro-latest", level: 3 },
  { provider: "gemini", model: "gemini-flash-latest", level: 2 },
  { provider: "gemini", model: "gemini-flash-lite-latest", level: 1 },
];

type Settings = Pick<
  BotConfig,
  "ai" | "aiKeys" | "aiRoutes" | "aiFallback" | "aiPrices" | "claude" | "gemini" | "openai"
>;

/** The model a provider's own settings give a step. */
function ownModel(config: Settings, provider: AiProvider, step: AiStep): string {
  if (provider === "gemini") return step === "design" ? config.gemini.designModel : config.gemini.model;
  if (provider === "openai") return config.openai.model;
  return config.claude.models[step === "listen" ? "footage" : step];
}

/** How much can be asked of a model that is not in the list above, by what it costs. */
function levelOf(config: Settings, model: string): number {
  const output = priceOf(model, config.aiPrices)?.output;
  if (output === undefined) return 2;
  return output <= 1 ? 1 : output <= 5 ? 2 : output <= 20 ? 3 : 4;
}

function chosen(config: Settings, preset: AiPreset, step: AiStep): Route | undefined {
  const levels = LEVELS[preset];
  const wanted = step === "design" ? levels.design : LIGHT.includes(step) ? levels.light : levels.main;
  const offered = [
    ...MODELS,
    ...(config.openai.model === ""
      ? []
      : [
          {
            provider: "openai" as const,
            model: config.openai.model,
            level: levelOf(config, config.openai.model),
          },
        ]),
  ].filter((route) => config.aiKeys.includes(route.provider));
  // The level asked for; else the nearest above it; else the best there is.
  const above = offered.filter((route) => route.level >= wanted).map((route) => route.level);
  const level = above.length > 0 ? Math.min(...above) : Math.max(...offered.map((route) => route.level));
  const fit = offered.filter((route) => route.level === level);
  const cost = (route: Route): number => {
    const price = priceOf(route.model, config.aiPrices);
    // A step reads a few times what it writes.
    return price === undefined ? Number.POSITIVE_INFINITY : price.input * 4 + price.output;
  };
  const best = preset === "strong" ? fit[0] : [...fit].sort((a, b) => cost(a) - cost(b))[0];
  return best === undefined ? undefined : { provider: best.provider, model: best.model };
}

/**
 * Who does each step: whom the settings name for it; else the admin's choice, among the
 * providers that have a key; else the default provider with the models of its settings.
 * Listening needs a model that hears: of the three, Gemini's do, and a service that the
 * settings name for it. Nobody does it when there is none.
 */
export function aiRoutes(config: Settings, preset?: AiPreset): Record<AiStep, Route | undefined> {
  const route = (step: AiStep): Route | undefined => {
    const named = config.aiRoutes.get(step);
    if (named !== undefined) return routeOf(config, named, step);
    if (step === "listen") {
      return config.aiKeys.includes("gemini")
        ? { provider: "gemini", model: config.gemini.model }
        : undefined;
    }
    const picked = preset === undefined ? undefined : chosen(config, preset, step);
    return picked ?? { provider: config.ai, model: ownModel(config, config.ai, step) };
  };
  return Object.fromEntries(AI_STEPS.map((step) => [step, route(step)])) as Record<AiStep, Route | undefined>;
}

/**
 * Who is asked when `route` is out of order: whom the settings name, or else another
 * provider with a key. Nobody, when the settings say "off" or there is only one key.
 */
export function fallbackOf(config: Settings, route: Route | undefined, step: AiStep): Route | undefined {
  const named = config.aiFallback;
  if (named === "off" || route === undefined) return undefined;
  if (named !== undefined) {
    return step === "listen" && named.provider === "claude" ? undefined : routeOf(config, named, step);
  }
  if (step === "listen") return undefined;
  const other = config.aiKeys.find((provider) => provider !== route.provider);
  return other === undefined ? undefined : { provider: other, model: ownModel(config, other, step) };
}

/** A route as it is written, with the provider's own model for the step when it names none. */
export const routeOf = (config: Settings, named: NamedRoute, step: AiStep): Route => ({
  provider: named.provider,
  model: named.model ?? ownModel(config, named.provider, step),
});
