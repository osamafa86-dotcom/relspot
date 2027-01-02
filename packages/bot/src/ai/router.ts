import { ClaudeError, type ClaudeErrorCode } from "../claude/client.ts";
import type { StepUsage } from "../store/store.ts";
import type { Ask } from "./port.ts";
import { costOf, type Prices } from "./prices.ts";
import { type Route, routeText } from "./routes.ts";
import type { AiProvider, AiStep } from "./steps.ts";

/** A provider could not do a step, and another was asked. */
export interface FallbackEvent {
  step: AiStep;
  from: Route;
  to: Route;
  code: ClaudeErrorCode;
}

/** A provider that answers so is out of order. A refusal is an answer, and is not taken elsewhere. */
const OUT_OF_ORDER: readonly ClaudeErrorCode[] = ["auth", "credit", "unavailable"];

/**
 * Asks whoever does the step. A provider that is out of order (its key refused, its credit
 * used up, no answer) is stood in for by the fallback, once. Each request's usage says who
 * answered it and what it cost, and an error says whose it is.
 */
export function createRouter(opts: {
  askers: Partial<Record<AiProvider, Ask>>;
  route(step: AiStep): Route | undefined;
  fallback(step: AiStep): Route | undefined;
  names: Record<AiProvider, string>;
  prices?: Prices;
  onFallback?(event: FallbackEvent): void;
}): Ask {
  const priced = (provider: AiProvider, usage: StepUsage[]): StepUsage[] =>
    usage.map((entry) => ({
      ...entry,
      provider,
      costUsd:
        entry.costUsd ??
        costOf(entry.servedModel, entry, opts.prices) ??
        // A fallback within a provider may answer under a name without a price.
        costOf(entry.model, entry, opts.prices),
    }));

  const one = async (...[step, request, schema, given, route]: [...Parameters<Ask>, Route]) => {
    const ask = opts.askers[route.provider];
    if (ask === undefined) {
      throw new ClaudeError("auth", `there is no key for ${route.provider} (${step})`, []);
    }
    try {
      const { output, usage } = await ask(step, request, schema, { ...given, model: route.model });
      return { output, usage: priced(route.provider, usage) };
    } catch (error) {
      if (error instanceof ClaudeError) {
        error.usage = priced(route.provider, error.usage);
        error.by = opts.names[route.provider];
      }
      throw error;
    }
  };

  return (async (step, request, schema, given = {}) => {
    const route = opts.route(step);
    if (route === undefined) throw new ClaudeError("unavailable", `no provider does "${step}"`, []);
    try {
      return await one(step, request, schema, given, route);
    } catch (error) {
      const instead = opts.fallback(step);
      if (
        !(error instanceof ClaudeError) ||
        !OUT_OF_ORDER.includes(error.code) ||
        given.signal?.aborted ||
        instead === undefined ||
        routeText(instead) === routeText(route)
      ) {
        throw error;
      }
      opts.onFallback?.({ step, from: route, to: instead, code: error.code });
      try {
        const { output, usage } = await one(step, request, schema, given, instead);
        return { output, usage: [...error.usage, ...usage] };
      } catch (second) {
        if (second instanceof ClaudeError) second.usage = [...error.usage, ...second.usage];
        throw second;
      }
    }
  }) as Ask;
}
