import Anthropic from "@anthropic-ai/sdk";
import { askClaude, type ClaudePort } from "../claude/client.ts";
import type { BotConfig } from "../config.ts";
import { askGemini } from "../gemini/client.ts";
import { askOpenAi } from "../openai/client.ts";
import type { Store } from "../store/store.ts";
import { type Ask, portOf } from "./port.ts";
import { createRouter, type FallbackEvent } from "./router.ts";
import { AI_PRESETS, type AiPreset, aiRoutes, fallbackOf } from "./routes.ts";
import type { AiProvider } from "./steps.ts";

/** Under this name the database keeps what an admin chose in /ai. Empty: as the settings say. */
const PRESET_KEY = "ai-preset";

export const presetOf = (store: Pick<Store, "getMeta">): AiPreset | undefined =>
  AI_PRESETS.find((preset) => preset === store.getMeta(PRESET_KEY));
export const choosePreset = (store: Pick<Store, "setMeta">, preset: AiPreset | undefined): void =>
  store.setMeta(PRESET_KEY, preset ?? "");

export interface AiService {
  port: ClaudePort;
  /** Calls `tell` whenever a provider is stood in for. One listener: the last one given. */
  onFallback(tell: (event: FallbackEvent) => void): void;
}

/** The client of each provider that has a key. The keys are read here, and go nowhere else. */
export function askersOf(
  config: BotConfig,
  env: Readonly<Record<string, string | undefined>>,
  opts: { fetch?: typeof fetch; anthropic?: Pick<Anthropic, "beta"> } = {},
): Partial<Record<AiProvider, Ask>> {
  const { design, chat, montage } = config;
  const times = { design, chat, montage, ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }) };
  const makers: Record<AiProvider, () => Ask> = {
    // Claude's client finds its credential in the environment itself.
    claude: () =>
      askClaude({
        client: opts.anthropic ?? new Anthropic(),
        settings: config.claude,
        design,
        chat,
        montage,
      }),
    gemini: () => askGemini({ apiKey: (env.GEMINI_API_KEY ?? "").trim(), settings: config.gemini, ...times }),
    openai: () => askOpenAi({ apiKey: (env.OPENAI_API_KEY ?? "").trim(), settings: config.openai, ...times }),
  };
  return Object.fromEntries(config.aiKeys.map((provider) => [provider, makers[provider]()]));
}

/**
 * The providers of the settings as one: each step goes to whoever the settings and the
 * admin's choice name for it. The choice is read with each request, so a change in /ai
 * takes effect with the next one.
 */
export function createAi(opts: {
  config: BotConfig;
  env: Readonly<Record<string, string | undefined>>;
  store: Pick<Store, "getMeta">;
  fetch?: typeof fetch;
}): AiService {
  const { config, store } = opts;
  let tell: (event: FallbackEvent) => void = () => undefined;
  const ask = createRouter({
    askers: askersOf(config, opts.env, opts.fetch === undefined ? {} : { fetch: opts.fetch }),
    route: (step) => aiRoutes(config, presetOf(store))[step],
    fallback: (step) => fallbackOf(config, aiRoutes(config, presetOf(store))[step], step),
    names: config.aiNames,
    prices: config.aiPrices,
    onFallback: (event) => tell(event),
  });
  return {
    port: portOf(ask),
    onFallback: (listener) => {
      tell = listener;
    },
  };
}
