import { GrammyError, HttpError } from "grammy";
import { describe, expect, it, vi } from "vitest";
import { B, M } from "../src/messages.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import { documents, labels, last, ONE_SIZE, previewed, requested } from "./helpers/flow.ts";
import { photo } from "./helpers/paths.ts";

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

const BLOCKED = { code: 403, description: "Forbidden: bot was blocked by the user" };
const MINUTE = 60_000;
const said = (t: TestApp): (string | undefined)[] => t.tg.to(t.editor.id).map((m) => m.text);

/** A request whose proposal Telegram would not take: the job is left in "understanding". */
async function leftUnderstanding(): Promise<TestApp> {
  const t = await makeApp();
  const gate = t.claude.hold("understand");
  await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
  await t.claude.held("understand");
  t.tg.failNext("editMessageText", BLOCKED);
  gate.release();
  await t.app.settled();
  expect(t.store.getJob(1)?.state).toBe("understanding");
  return t;
}

describe("a job left unfinished because Telegram took nothing", () => {
  it("is taken up again a minute later, without a restart: the proposal arrives", async () => {
    const t = await leftUnderstanding();
    t.clock.advance(MINUTE - 1);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("understanding");

    t.clock.advance(1);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(labels(last(t))).toEqual([B.go, B.otherTemplate, B.newStyle, B.cancel]);
    // Nothing is said about a restart: there was none.
    expect(said(t)).not.toContain(M.resumed(1));
    expect(warnings(t, "a job was left unfinished")).toMatchObject([
      { level: "warn", jobId: 1, state: "understanding", attempt: 1 },
    ]);
    expect(t.clock.pending).toBe(0);
  });

  it("is not worked on again while its editor is out of reach, and is looked at less often", async () => {
    const t = await leftUnderstanding();
    t.tg.failNext("sendChatAction", BLOCKED, 2);
    // After one minute, then two more, the editor is asked for and not found.
    t.clock.advance(MINUTE);
    await t.app.settled();
    expect(t.tg.calls("sendChatAction")).toHaveLength(1);
    t.clock.advance(2 * MINUTE - 1);
    await t.app.settled();
    expect(t.tg.calls("sendChatAction")).toHaveLength(1);
    t.clock.advance(1);
    await t.app.settled();
    expect(t.tg.calls("sendChatAction")).toHaveLength(2);
    // Claude was not asked again for an answer nobody could be shown.
    expect(t.claude.inputs("understand")).toHaveLength(1);
    expect(t.store.getJob(1)?.state).toBe("understanding");

    // Four minutes later the editor is back.
    t.clock.advance(4 * MINUTE);
    await t.app.settled();
    expect(t.claude.inputs("understand")).toHaveLength(2);
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });

  it("gets its preview: the render is queued again, and one preview arrives", async () => {
    const t = await requested({ env: ONE_SIZE });
    const gate = t.renderer.hold();
    await t.tg.press(t.editor, t.card, B.go);
    await t.renderer.held();
    t.tg.failNext("sendPhoto", BLOCKED);
    t.tg.failNext("editMessageText", BLOCKED);
    gate.release();
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("previewing");

    t.clock.advance(MINUTE);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
    expect(t.tg.to(t.editor.id).filter((m) => m.method === "sendPhoto")).toHaveLength(1);
    expect(labels(last(t))).toEqual([B.approve, B.edit, B.otherTemplate, B.newStyle]);
    const back = t.store.events(1).find((e) => e.from === "previewing" && e.to === "preview_queued");
    expect(back).toMatchObject({ actor: "bot", note: "taken up again after a failure" });
    expect(said(t)).not.toContain(M.resumed(1));
  });

  it("gets its files without a second render when the delivery was cut off", async () => {
    const t = await previewed();
    const upload = t.tg.gate("sendDocument");
    await t.tg.press(t.editor, t.preview, B.approve);
    await upload.reached;
    // Neither the first file nor the news of that failure gets through.
    t.tg.failNext("sendDocument", BLOCKED);
    t.tg.failNext("editMessageText", BLOCKED);
    upload.release();
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("delivering");
    expect(documents(t)).toEqual([]);

    t.clock.advance(MINUTE);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("delivered");
    expect(documents(t)).toHaveLength(2);
    expect(t.renderer.renders.filter((r) => r.quality === "final")).toHaveLength(1);
  });

  it("is left alone after its work ended unfinished five times with its editor in reach", async () => {
    const t = await leftUnderstanding();
    // The editor's chat answers, and still no card is taken: waiting longer will not change that.
    t.tg.failNext("editMessageText", BLOCKED, 1000);
    for (let i = 0; i < 12; i++) {
      t.clock.advance(30 * MINUTE);
      await t.app.settled();
    }
    // Claude was asked five more times, not once for every look.
    expect(t.claude.inputs("understand")).toHaveLength(6);
    expect(t.store.getJob(1)?.state).toBe("understanding");
    expect(t.clock.pending).toBe(0);
    expect(warnings(t, "a job is left as it is until the next start")).toMatchObject([
      { level: "error", jobId: 1, state: "understanding" },
    ]);
  });

  it("is left for the next start when the bot stops", async () => {
    const t = await leftUnderstanding();
    expect(t.clock.pending).toBe(1);
    await t.app.start();
    await t.app.stop();
    expect(t.clock.pending).toBe(0);
  });
});
