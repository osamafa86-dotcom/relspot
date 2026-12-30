import { GrammyError, HttpError } from "grammy";
import { describe, expect, it, vi } from "vitest";
import { M } from "../src/messages.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";

const CONFLICT = {
  code: 409,
  description:
    "Conflict: terminated by other getUpdates request; make sure that only one bot instance is running",
};

const within = <T>(ms: number, work: Promise<T>): Promise<T | "nothing"> =>
  Promise.race([work, new Promise<"nothing">((resolve) => setTimeout(() => resolve("nothing"), ms))]);

/** Lets the wait before the next try pass, `times` times over. */
async function passWaits(t: TestApp, times: number): Promise<void> {
  for (let i = 0; i < times; i++) {
    await vi.waitFor(() => expect(t.clock.pending).toBeGreaterThan(0));
    t.clock.advance(60_000);
  }
}

const warnings = (t: TestApp, text: string): Record<string, unknown>[] =>
  t.logs.filter((line) => line.includes(text)).map((line) => JSON.parse(line));

describe("a call that never reaches Telegram", () => {
  it("is made again after a wait, and the log says so without the token", async () => {
    const t = await makeApp();
    t.tg.cutNext("sendMessage", 2);
    const handled = t.tg.text(t.editor, "/help");
    await passWaits(t, 2);
    await handled;
    expect(t.tg.to(t.editor.id).map((m) => m.text)).toEqual([M.help]);
    expect(t.tg.calls("sendMessage")).toHaveLength(3);
    expect(warnings(t, "Telegram could not be reached")).toMatchObject([
      { level: "warn", method: "sendMessage", attempt: 1 },
      { level: "warn", method: "sendMessage", attempt: 2 },
    ]);
    expect(t.logs.join("\n")).not.toContain(t.tg.token);
  });

  it("is given up after three more tries: whoever made the call hears of it", async () => {
    const t = await makeApp();
    t.tg.cutNext("sendMessage", 99);
    const outcome = t.app.bot.api.sendMessage(t.editor.id, "مرحبا").then(
      () => "sent",
      (error: unknown) => error,
    );
    await passWaits(t, 3);
    expect(await outcome).toBeInstanceOf(HttpError);
    expect(t.tg.calls("sendMessage")).toHaveLength(4);
    expect(t.clock.pending).toBe(0);
  });

  it("is not held back when it is a poll: the polling loop spaces its own tries", async () => {
    const t = await makeApp();
    t.tg.cutNext("getUpdates", 2);
    await expect(t.app.bot.api.getUpdates()).rejects.toBeInstanceOf(HttpError);
    await expect(t.app.bot.api.getUpdates()).rejects.toBeInstanceOf(HttpError);
    expect(t.clock.pending).toBe(0);
    // Said once when it begins and once when it is over, not at every poll.
    expect(warnings(t, "Telegram cannot be reached")).toHaveLength(1);
    await t.app.bot.api.getUpdates();
    expect(warnings(t, "Telegram is reachable again")).toHaveLength(1);
    expect(t.tg.calls("getUpdates")).toHaveLength(3);
  });
});

describe("stop() while Telegram cannot be reached", () => {
  it("still closes the renderer and the database", async () => {
    const t = await makeApp();
    await t.app.start();
    t.tg.cutNext("*", 10_000);
    expect(
      await within(
        8000,
        t.app.stop().then(() => "stopped"),
      ),
    ).toBe("stopped");
    expect(t.renderer.closed).toBe(true);
    expect(() => t.store.getJob(1)).toThrow(/not open/);
    expect(warnings(t, "the bot stopped")).toHaveLength(1);
  });
});

describe("polling that Telegram ends", () => {
  it("is reported: the bot hears nothing any more", async () => {
    const t = await makeApp();
    await t.app.start();
    t.tg.failNext("getUpdates", CONFLICT);
    const reason = await within(3000, t.app.failed);
    expect(reason).toBeInstanceOf(GrammyError);
    expect((reason as GrammyError).error_code).toBe(409);
    expect(warnings(t, "the bot no longer receives updates")).toMatchObject([{ level: "error" }]);
    await t.app.stop();
    // Said once, when it happened.
    expect(t.logs.filter((line) => line.includes("polling"))).toHaveLength(0);
  });

  it("is not reported when the bot was stopped", async () => {
    const t = await makeApp();
    await t.app.start();
    await t.app.stop();
    expect(await within(100, t.app.failed)).toBe("nothing");
    expect(warnings(t, "the bot no longer receives updates")).toEqual([]);
  });
});
