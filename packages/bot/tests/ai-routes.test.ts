import { describe, expect, it } from "vitest";
import { AI_STEPS, aiRoutes, parseRoutes, RouteError, routeText } from "../src/ai/routes.ts";
import { type AiProvider, loadBotConfig } from "../src/config.ts";

const config = (env: Record<string, string> = {}) =>
  loadBotConfig(
    { RELSPOT_BOT_TOKEN: "t", RELSPOT_ADMIN_IDS: "1", ANTHROPIC_API_KEY: "a", ...env },
    { renderConcurrency: 1 },
  );
const GEMINI = { RELSPOT_AI_PROVIDER: "gemini", GEMINI_API_KEY: "g" };
const both = { ...GEMINI, ANTHROPIC_API_KEY: "a" };
const providersOf = (routes: ReturnType<typeof aiRoutes>): Set<AiProvider> =>
  new Set(Object.values(routes).flatMap((route) => (route === undefined ? [] : [route.provider])));

describe("who does which step", () => {
  it("with nothing chosen, the default provider does every step with the models of its settings", () => {
    const routes = aiRoutes(config({ ...GEMINI, ANTHROPIC_API_KEY: "", RELSPOT_GEMINI_DESIGN_MODEL: "pro" }));
    expect(routes.chat).toEqual({ provider: "gemini", model: "gemini-flash-latest" });
    expect(routes.design).toEqual({ provider: "gemini", model: "pro" });
    expect(Object.keys(routes).sort()).toEqual([...AI_STEPS].sort());

    const claude = aiRoutes(config({ RELSPOT_MODEL_EDIT: "claude-haiku-5-5" }));
    expect(claude.edit).toEqual({ provider: "claude", model: "claude-haiku-5-5" });
    expect(claude.understand).toEqual({ provider: "claude", model: "claude-opus-5-6" });
  });

  it("gives listening only to a provider that hears", () => {
    expect(aiRoutes(config()).listen).toBeUndefined();
    expect(aiRoutes(config({ GEMINI_API_KEY: "g" })).listen).toEqual({
      provider: "gemini",
      model: "gemini-flash-latest",
    });
  });

  it("a step named in the settings beats the preset, and the preset the default", () => {
    const named = config({ ...both, RELSPOT_AI_ROUTES: "design=claude:claude-fable-5-2,chat=gemini" });
    const routes = aiRoutes(named, "cheap");
    expect(routes.design).toEqual({ provider: "claude", model: "claude-fable-5-2" });
    expect(routes.chat).toEqual({ provider: "gemini", model: "gemini-flash-latest" });
    expect(aiRoutes(config(both), "strong").understand).toEqual({
      provider: "claude",
      model: "claude-opus-5-6",
    });
  });

  it("a preset uses only providers that have a key", () => {
    expect(providersOf(aiRoutes(config({ ...GEMINI, ANTHROPIC_API_KEY: "" }), "strong"))).toEqual(
      new Set(["gemini"]),
    );
    expect(providersOf(aiRoutes(config(), "cheap"))).toEqual(new Set(["claude"]));
  });

  it("the cheaper presets never cost more than the stronger ones", () => {
    const text = (preset: "cheap" | "balanced" | "strong") => aiRoutes(config(both), preset);
    expect(text("cheap").design?.model).not.toBe(text("strong").design?.model);
    expect(text("strong").design).toEqual({ provider: "claude", model: "claude-fable-5-2" });
  });

  it("another service joins with the model its settings name", () => {
    const openai = config({
      RELSPOT_AI_PROVIDER: "openai",
      OPENAI_API_KEY: "o",
      RELSPOT_OPENAI_MODEL: "openai/gpt-6.2-sol",
      ANTHROPIC_API_KEY: "",
    });
    expect(aiRoutes(openai).story).toEqual({ provider: "openai", model: "openai/gpt-6.2-sol" });
    expect(aiRoutes(openai, "cheap").story).toEqual({ provider: "openai", model: "openai/gpt-6.2-sol" });
  });

  it("reads routes as they are written, a model's own colons and slashes included", () => {
    expect(parseRoutes("story=openai:x-ai/grok-5-beta:free, chat=gemini")).toEqual(
      new Map([
        ["story", { provider: "openai", model: "x-ai/grok-5-beta:free" }],
        ["chat", { provider: "gemini" }],
      ]),
    );
    expect(routeText({ provider: "openai", model: "x-ai/grok-5-beta:free" })).toBe(
      "openai:x-ai/grok-5-beta:free",
    );
    for (const wrong of ["story", "dance=claude", "chat=llama:x", "chat=claude:"]) {
      expect(() => parseRoutes(wrong), wrong).toThrow(RouteError);
    }
  });

  it("a route or a fallback to a provider without a key is a settings error, said by name", () => {
    expect(() => config({ RELSPOT_AI_ROUTES: "chat=gemini" })).toThrow(/RELSPOT_AI_ROUTES.*GEMINI_API_KEY/);
    expect(() => config({ RELSPOT_AI_FALLBACK: "gemini" })).toThrow(/RELSPOT_AI_FALLBACK.*GEMINI_API_KEY/);
    expect(() => config({ RELSPOT_AI_PROVIDER: "openai", OPENAI_API_KEY: "o" })).toThrow(
      /RELSPOT_OPENAI_MODEL/,
    );
    expect(config({ GEMINI_API_KEY: "g", RELSPOT_AI_FALLBACK: "gemini" }).aiFallback).toEqual({
      provider: "gemini",
    });
  });
});
