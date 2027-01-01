import { describe, expect, it } from "vitest";
import { costOf, PriceError, parsePrices, priceOf } from "../src/ai/prices.ts";

const used = { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0 };

describe("what a model costs", () => {
  it("knows the models it offers, by any of the names a service gives them", () => {
    expect(priceOf("claude-opus-5-6")).toMatchObject({ input: 4, output: 20 });
    expect(priceOf("anthropic/claude-opus-5.6")).toMatchObject({ input: 4, output: 20 });
    expect(priceOf("gemini-flash-latest")).toMatchObject({ input: 0.75, output: 3.75 });
    expect(priceOf("models/gemini-3.8-flash")).toMatchObject({ input: 0.75, output: 3.75 });
  });

  it("takes a dated or suffixed name for the longest name it starts with", () => {
    expect(priceOf("gemini-3.8-flash-001")).toEqual(priceOf("gemini-3.8-flash"));
    expect(priceOf("gpt-6.1-terra:nitro")).toEqual(priceOf("gpt-6.1-terra"));
    // A longer name that is a model of its own is not taken for the shorter one.
    expect(priceOf("gemini-3.8-flash-lite")).toBeUndefined();
  });

  it("does not guess: an unknown model has no price", () => {
    expect(priceOf("somebody/new-model")).toBeUndefined();
    expect(costOf("somebody/new-model", used)).toBeNull();
  });

  it("adds up what was read, written and read again from the cache", () => {
    expect(costOf("claude-opus-5-6", used)).toBeCloseTo(4 + 2, 6);
    expect(costOf("claude-opus-5-6", { ...used, cacheReadTokens: 1_000_000 })).toBeCloseTo(6.2, 6);
    // Writing to the cache costs a quarter more than reading the same words.
    expect(costOf("claude-opus-5-6", { ...used, cacheWriteTokens: 1_000_000 })).toBeCloseTo(11, 6);
  });

  it("lets a setting give or change a price", () => {
    const own = parsePrices("somebody/new-model=0.2/0.8,claude-opus-5-6=3/15");
    expect(costOf("somebody/new-model", used, own)).toBeCloseTo(0.28, 6);
    expect(costOf("claude-opus-5-6", used, own)).toBeCloseTo(4.5, 6);
    expect(parsePrices("")).toEqual(new Map());
    for (const wrong of ["claude", "claude=3", "claude=3/x", "=1/2", "claude=-1/2"]) {
      expect(() => parsePrices(wrong), wrong).toThrow(PriceError);
    }
  });
});
