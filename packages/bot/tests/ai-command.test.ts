import { describe, expect, it } from "vitest";
import type { FallbackEvent } from "../src/ai/router.ts";
import { M } from "../src/messages.ts";
import { makeApp } from "./helpers/app.ts";
import { FakeClock } from "./helpers/fake-clock.ts";
import { photo } from "./helpers/paths.ts";

const KEYS = {
  RELSPOT_AI_PROVIDER: "gemini",
  GEMINI_API_KEY: "made-up-gemini",
  ANTHROPIC_API_KEY: "made-up-claude",
};
const HOUR = 3_600_000;

describe("/ai", () => {
  it("shows an admin who does each step, at what price, and what it cost today and this month", async () => {
    const t = await makeApp({ env: KEYS, clock: new FakeClock(Date.UTC(2027, 0, 20, 12)) });
    const job = t.store.createJob({ ownerId: 1, chatId: 1, now: 1 });
    const usage = {
      step: "understand" as const,
      model: "gemini-flash-latest",
      servedModel: "gemini-3.8-flash",
      inputTokens: 1_000_000,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      stopReason: "STOP",
    };
    t.store.addUsage(job.id, { ...usage, provider: "gemini", costUsd: 0.5 }, t.clock.now() - HOUR);
    // Yesterday's, from before a cost was kept: the public price of its model counts.
    t.store.addUsage(job.id, usage, t.clock.now() - 24 * HOUR);
    // The month before.
    t.store.addUsage(job.id, { ...usage, costUsd: 99 }, Date.UTC(2026, 11, 31, 23));
    await t.tg.text(t.admin, "/ai");
    const card = t.tg.to(t.admin.id).at(-1);
    expect(card?.text).toContain("gemini-flash-latest");
    expect(card?.text).toContain("$0.75");
    expect(card?.text).toContain("$0.50");
    expect(card?.text).toContain("$1.25");
    expect(card?.text).not.toContain("99");
    expect(card?.buttons.flat().map((b) => b.data)).toEqual([
      "ai:cheap",
      "ai:balanced",
      "ai:strong",
      "ai:settings",
    ]);
  });

  it("changes who does the steps at a press, for good, and the card says so", async () => {
    const t = await makeApp({ env: KEYS });
    await t.tg.text(t.admin, "/ai");
    const card = t.tg.to(t.admin.id).at(-1);
    await t.tg.pressData(t.admin, card?.id as number, "ai:strong");
    expect(t.store.getMeta("ai-preset")).toBe("strong");
    expect(t.tg.to(t.admin.id).at(-1)?.text).toContain("claude-fable-5-2");
    await t.tg.pressData(t.admin, card?.id as number, "ai:settings");
    expect(t.store.getMeta("ai-preset")).toBe("");
    expect(t.tg.to(t.admin.id).at(-1)?.text).not.toContain("claude-fable-5-2");
  });

  it("is the admins' alone, and its buttons too", async () => {
    const t = await makeApp({ env: KEYS });
    await t.tg.text(t.editor, "/ai");
    expect(t.tg.to(t.editor.id).map((m) => m.text)).toEqual([M.adminsOnly]);
    await t.tg.text(t.admin, "/ai");
    const card = t.tg.to(t.admin.id).at(-1);
    await t.tg.pressData(t.editor, card?.id as number, "ai:strong");
    expect(t.store.getMeta("ai-preset")).toBeUndefined();
  });
});

describe("a provider that is out of order", () => {
  const event = (code: FallbackEvent["code"]): FallbackEvent => ({
    step: "chat",
    from: { provider: "claude", model: "claude-opus-5-6" },
    to: { provider: "gemini", model: "gemini-flash-latest" },
    code,
  });

  it("is told to the admins once, with who stands in for it", async () => {
    const t = await makeApp({ env: KEYS });
    t.app.engine.stoodIn(event("credit"));
    t.app.engine.stoodIn(event("credit"));
    await t.app.settled();
    for (const admin of [t.admin, t.admin2]) {
      expect(t.tg.to(admin.id).map((m) => m.text)).toEqual([M.adminProvider("credit", "Claude", "Gemini")]);
    }
    // That it cannot be reached passes by itself: it is told again only after some hours.
    t.app.engine.stoodIn(event("unavailable"));
    t.app.engine.stoodIn(event("unavailable"));
    await t.app.settled();
    expect(t.tg.to(t.admin.id)).toHaveLength(2);
    t.clock.advance(7 * HOUR);
    t.app.engine.stoodIn(event("unavailable"));
    await t.app.settled();
    expect(t.tg.to(t.admin.id)).toHaveLength(3);
  });

  it("whose credit is used up, with nobody to stand in, is told to the admins and not as a refused key", async () => {
    const t = await makeApp();
    t.claude.fail("understand", "credit");
    await t.tg.photo(t.editor, {
      file: photo,
      caption: "خبر",
    });
    await t.app.settled();
    expect(t.tg.to(t.editor.id).at(-1)?.text).toBe(M.claudeUnavailable(1));
    expect(t.tg.to(t.admin.id).map((m) => m.text)).toEqual([M.adminProvider("credit", "Claude")]);
  });
});
