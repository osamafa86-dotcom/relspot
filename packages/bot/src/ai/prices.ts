/** What a model costs, in dollars for a million tokens. */
export interface Price {
  input: number;
  output: number;
  /** Words read again from the provider's cache. */
  cached: number;
}

export type Prices = ReadonlyMap<string, Price>;

export class PriceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PriceError";
  }
}

/** One name for a model, however a service writes it: no maker before it, no dots in it. */
const plain = (model: string): string =>
  model.toLowerCase().replace(/^.*\//, "").replace(/:.*$/, "").replaceAll(".", "-");

const price = (input: number, output: number, cached = input / 10): Price => ({ input, output, cached });

/**
 * The public prices of the models a team is likely to choose, as of January 2027. They change:
 * RELSPOT_AI_PRICES gives the current one, and a service that says what a request cost is believed.
 */
const PUBLIC: Prices = new Map(
  Object.entries({
    "claude-fable-5.2": price(8, 40, 0.2),
    "claude-opus-5.6": price(4, 20, 0.2),
    "claude-opus-5.5": price(4, 20, 0.2),
    "claude-sonnet-5.6": price(2, 10, 0.1),
    "claude-sonnet-5.5": price(2, 10, 0.1),
    "claude-haiku-5.5": price(0.1, 0.5),
    "gemini-pro-latest": price(2, 12),
    "gemini-flash-latest": price(0.75, 3.75),
    "gemini-3.8-flash": price(0.75, 3.75),
    "gemini-3.7-flash": price(0.75, 3.75),
    "gemini-3.6-flash": price(0.75, 3.75),
    "gemini-flash-lite-latest": price(0.3, 2.5),
    "gemini-3.5-flash-lite": price(0.3, 2.5),
    "gpt-6.3-astra": price(8, 40, 0.4),
    "gpt-6.2-astra": price(8, 40, 0.4),
    "gpt-6.2-sol": price(2, 10, 0.1),
    "gpt-6.1-sol": price(2, 10, 0.1),
    "gpt-6.1-terra": price(1, 5, 0.05),
    "gpt-6-luna": price(0.1, 0.5),
    "deepseek-v4-pro": price(1.32, 3.96, 0.044),
    "deepseek-v4-flash": price(0.3, 1.2, 0.006),
    "grok-5-beta": price(1, 3),
    "grok-4.7": price(2, 6, 0.5),
    "qwen3.8-max": price(2, 6, 0.25),
    "qwen3.8-flash": price(0.15, 0.47, 0.016),
  }).map(([model, cost]) => [plain(model), cost]),
);

/** What may follow a model's name without making it another model: a date, a number, "latest". */
const SAME_MODEL = /^-(\d+|latest|preview|exp)(-\d+)*$/;

/** What a model costs, or nothing when that is not known. A price of the settings comes first. */
export function priceOf(model: string, own?: Prices): Price | undefined {
  const name = plain(model);
  for (const prices of own === undefined ? [PUBLIC] : [own, PUBLIC]) {
    const exact = prices.get(name);
    if (exact !== undefined) return exact;
    const longest = [...prices.keys()]
      .filter((known) => name.startsWith(known) && SAME_MODEL.test(name.slice(known.length)))
      .sort((a, b) => b.length - a.length)[0];
    if (longest !== undefined) return prices.get(longest);
  }
  return undefined;
}

/** What one request cost, in dollars; null when the model's price is not known. */
export function costOf(
  model: string,
  used: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number },
  own?: Prices,
): number | null {
  const cost = priceOf(model, own);
  if (cost === undefined) return null;
  return (
    (used.inputTokens * cost.input +
      used.outputTokens * cost.output +
      used.cacheReadTokens * cost.cached +
      used.cacheWriteTokens * cost.input * 1.25) /
    1e6
  );
}

/** Reads `model=input/output,…`, in dollars for a million tokens. */
export function parsePrices(text: string): Map<string, Price> {
  const prices = new Map<string, Price>();
  for (const part of text.split(",").map((item) => item.trim())) {
    if (part === "") continue;
    const found = /^([^=]+)=([\d.]+)\/([\d.]+)$/.exec(part);
    const [input, output] = [Number(found?.[2]), Number(found?.[3])];
    if (found === null || !Number.isFinite(input) || !Number.isFinite(output)) {
      throw new PriceError(
        `"${part}" is not a price: write model=input/output, in dollars for a million tokens`,
      );
    }
    prices.set(plain((found[1] as string).trim()), price(input, output));
  }
  return prices;
}
