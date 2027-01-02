import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { Ask } from "../src/ai/port.ts";
import { createRouter, type FallbackEvent } from "../src/ai/router.ts";
import type { Route } from "../src/ai/routes.ts";
import { ClaudeError } from "../src/claude/client.ts";
import type { AiProvider } from "../src/config.ts";
import type { StepUsage } from "../src/store/store.ts";

const schema = z.strictObject({ said: z.string() });
const request = { system: "s", content: [{ type: "text" as const, text: "t" }] };
const usage = (model: string): StepUsage => ({
  step: "chat",
  model,
  servedModel: model,
  inputTokens: 1000,
  outputTokens: 100,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  stopReason: "stop",
});

type Act = { said: string } | ClaudeError;

function router(
  acts: Partial<Record<AiProvider, Act[]>>,
  routes: { chat: Route; fallback?: Route; hears?: boolean },
) {
  const asked: string[] = [];
  const events: FallbackEvent[] = [];
  const asker =
    (provider: AiProvider): Ask =>
    async (_step, _request, shape, opts) => {
      asked.push(`${provider}:${opts?.model}`);
      const act = acts[provider]?.shift();
      if (act === undefined) throw new Error(`${provider} was asked more than the test allows`);
      if (act instanceof ClaudeError) throw act;
      return { output: shape.parse(act), usage: [usage(opts?.model ?? "")] };
    };
  const ask = createRouter({
    askers: { claude: asker("claude"), gemini: asker("gemini") },
    route: () => routes.chat,
    fallback: () => routes.fallback,
    names: { claude: "Claude", gemini: "Gemini", openai: "Other" },
    onFallback: (event) => events.push(event),
  });
  return { ask, asked, events };
}

const claude: Route = { provider: "claude", model: "claude-opus-5-6" };
const gemini: Route = { provider: "gemini", model: "gemini-flash-latest" };

describe("asking whoever does the step", () => {
  it("asks the route's provider for the route's model, and says what it cost", async () => {
    const { ask, asked, events } = router({ claude: [{ said: "hi" }] }, { chat: claude, fallback: gemini });
    const { output, usage } = await ask("chat", request, schema);
    expect(output).toEqual({ said: "hi" });
    expect(asked).toEqual(["claude:claude-opus-5-6"]);
    expect(usage[0]).toMatchObject({ provider: "claude", costUsd: 0.006 });
    expect(events).toEqual([]);
  });

  it.each(["auth", "credit", "unavailable"] as const)("%s: the fallback is asked, once", async (code) => {
    const failed = new ClaudeError(code, "no", [usage("claude-opus-5-6")]);
    const { ask, asked, events } = router(
      { claude: [failed], gemini: [{ said: "here" }] },
      { chat: claude, fallback: gemini },
    );
    const { output, usage: spent } = await ask("chat", request, schema);
    expect(output).toEqual({ said: "here" });
    expect(asked).toEqual(["claude:claude-opus-5-6", "gemini:gemini-flash-latest"]);
    // What the first one used before it failed is paid for too.
    expect(spent.map((entry) => entry.provider)).toEqual(["claude", "gemini"]);
    expect(events).toEqual([{ step: "chat", from: claude, to: gemini, code }]);
  });

  it.each(["refused", "bad_output"] as const)("%s is an answer: nobody else is asked", async (code) => {
    const { ask, asked } = router(
      { claude: [new ClaudeError(code, "no", [])] },
      { chat: claude, fallback: gemini },
    );
    await expect(ask("chat", request, schema)).rejects.toMatchObject({ code, by: "Claude" });
    expect(asked).toHaveLength(1);
  });

  it("when the fallback fails as well, the error is the fallback's with the usage of both", async () => {
    const { ask } = router(
      {
        claude: [new ClaudeError("unavailable", "first", [usage("claude-opus-5-6")])],
        gemini: [new ClaudeError("unavailable", "second", [usage("gemini-flash-latest")])],
      },
      { chat: claude, fallback: gemini },
    );
    const error = await ask("chat", request, schema).catch((e: unknown) => e as ClaudeError);
    expect(error).toMatchObject({ message: "second", by: "Gemini" });
    expect((error as ClaudeError).usage).toHaveLength(2);
  });

  it("is not asked twice when it is the route itself, nor after the request was called off", async () => {
    const same = router(
      { claude: [new ClaudeError("unavailable", "no", [])] },
      { chat: claude, fallback: claude },
    );
    await expect(same.ask("chat", request, schema)).rejects.toMatchObject({ code: "unavailable" });
    expect(same.asked).toHaveLength(1);

    const stop = new AbortController();
    stop.abort();
    const off = router(
      { claude: [new ClaudeError("unavailable", "no", [])] },
      { chat: claude, fallback: gemini },
    );
    await expect(off.ask("chat", request, schema, { signal: stop.signal })).rejects.toBeInstanceOf(
      ClaudeError,
    );
    expect(off.asked).toHaveLength(1);
  });
});
