import { describe, expect, it } from "vitest";
import { ClaudeError } from "../src/claude/client.ts";
import type { Draft } from "../src/claude/schemas.ts";
import { B, M } from "../src/messages.ts";
import { makeApp } from "./helpers/app.ts";
import { delivered, last, now, ONE_SIZE, previewed, requested, usualDraft } from "./helpers/flow.ts";
import { photo } from "./helpers/paths.ts";

const question: Draft = {
  ...usualDraft,
  outcome: "question",
  question: "من القائل؟",
  templateId: null,
  fields: [],
};

describe("waiting for a request to rest", () => {
  it("gives the job at once when it waits for its editor", async () => {
    const t = await requested();
    expect(await t.app.engine.rested(1, 0)).toMatchObject({ id: 1, state: "proposed" });
  });

  it("gives the job once its proposal is there", async () => {
    const t = await makeApp();
    const gate = t.claude.hold("understand");
    await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
    await t.claude.held("understand");
    const waiting = t.app.engine.rested(1, 120_000);
    let settled = false;
    void waiting.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    gate.release();
    expect(await waiting).toMatchObject({ id: 1, state: "proposed" });
    // The proposal is in the chat by then.
    expect(
      last(t)
        .buttons.flat()
        .map((button) => button.label),
    ).toContain(B.go);
  });

  it("gives up when the time is over, and when it is told to", async () => {
    const t = await makeApp();
    const gate = t.claude.hold("understand");
    await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
    await t.claude.held("understand");

    const timed = t.app.engine.rested(1, 120_000);
    t.clock.advance(120_000);
    expect(await timed).toBeUndefined();

    const hurry = new AbortController();
    const cut = t.app.engine.rested(1, 120_000, hurry.signal);
    hurry.abort();
    expect(await cut).toBeUndefined();

    // With no time to wait it does not wait at all.
    expect(await t.app.engine.rested(1, 0)).toBeUndefined();
    gate.release();
    await t.app.settled();
  });

  it("never waits for a design in the making, nor for a request that does not exist", async () => {
    const t = await previewed({ env: ONE_SIZE });
    const gate = t.claude.hold("design");
    await t.app.engine.requestStyle(1, { words: "بطاقة داكنة" }, t.editor.id);
    await t.claude.held("design");
    expect(t.store.getJob(1)?.state).toBe("designing");
    expect(await t.app.engine.rested(1, 120_000)).toBeUndefined();
    expect(await t.app.engine.rested(99, 120_000)).toBeUndefined();
    gate.release();
    await t.app.settled();
  });

  it("gives a finished job as it is", async () => {
    const t = await delivered({ env: ONE_SIZE });
    expect(await t.app.engine.rested(1, 120_000)).toMatchObject({ state: "delivered" });
  });
});

describe("an admin on a colleague's request", () => {
  it("cancels it, and the owner's chat says who did", async () => {
    const t = await requested();
    expect(await t.app.engine.cancel(1, t.admin.id)).toBe(true);
    expect(now(t, t.card)).toMatchObject({ text: `${M.byAdmin}\n${M.cancelled(1)}`, buttons: [] });
  });

  it("starts it again, and the owner's chat says who did", async () => {
    const t = await makeApp();
    t.claude.fail("understand", "unavailable");
    await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("failed");
    const card = last(t);
    const gate = t.claude.hold("understand");
    expect(await t.app.engine.retry(1, t.admin.id)).toBe(true);
    expect(now(t, card).text).toBe(`${M.byAdmin}\n${M.receiptWorking(1)}`);
    gate.release();
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });

  it("says nothing of the kind when the owner does it", async () => {
    const t = await requested();
    await t.app.engine.cancel(1, t.editor.id);
    expect(now(t, t.card).text).toBe(M.cancelled(1));
  });
});

describe("taking a question back", () => {
  it("removes the question for a new style, and the chat is asked nothing", async () => {
    const t = await requested();
    await t.tg.press(t.editor, t.card, B.newStyle);
    const asked = last(t);
    expect(t.store.awaiting(t.editor.id)).toEqual({ kind: "style", jobId: 1 });
    expect(await t.app.engine.withdraw(1)).toBe(true);
    expect(t.store.awaiting(t.editor.id)).toBeUndefined();
    expect(t.tg.to(t.editor.id).some((message) => message.id === asked.id)).toBe(false);
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });

  it("ends the wait for a change in words and for a template's name", async () => {
    const t = await previewed({ env: ONE_SIZE });
    await t.tg.press(t.editor, t.preview, B.edit);
    expect(t.store.awaiting(t.editor.id)).toEqual({ kind: "edit", jobId: 1 });
    expect(await t.app.engine.withdraw(1)).toBe(true);
    expect(t.store.awaiting(t.editor.id)).toBeUndefined();
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
  });

  it("is false when the chat is asked nothing for that request", async () => {
    const t = await requested({ setup: (app) => app.claude.reply("understand", question) });
    expect(await t.app.engine.withdraw(99)).toBe(false);
    // The request's own question is not taken back: it is answered, or the request is cancelled.
    expect(t.store.awaiting(t.editor.id)).toEqual({ kind: "answer", jobId: 1 });
    expect(await t.app.engine.withdraw(1)).toBe(false);
    expect(t.store.awaiting(t.editor.id)).toEqual({ kind: "answer", jobId: 1 });
  });
});

describe("what a conversation is told of a request", () => {
  it("is the design of a proposed one", async () => {
    const t = await requested({ env: ONE_SIZE });
    const job = t.store.getJob(1);
    if (job === undefined) throw new Error("no job");
    expect(t.app.engine.view(job)).toEqual({
      template: {
        id: "news",
        name: t.renderer.templates().find((x) => x.manifest.id === "news")?.manifest.name,
      },
      sizes: ["1:1"],
      slides: 1,
      clips: 0,
      fields: [
        { label: "العنوان", value: "افتتاح الخط الجديد" },
        { label: "العبارة المميّزة", value: "من المركز إلى المطار" },
        { label: "التصنيف", value: "عاجل" },
      ],
      retryable: false,
      reopenable: false,
      unsavedStyle: false,
      language: "ar",
      translatable: true,
      subtitlable: false,
      outlets: t.store.outlets().map(({ profile }) => profile.name),
      asksOutlet: false,
      outletable: false,
    });
  });

  it("is the question of one that waits for an answer", async () => {
    const t = await requested({ setup: (app) => app.claude.reply("understand", question) });
    const job = t.store.getJob(1);
    if (job === undefined) throw new Error("no job");
    expect(t.app.engine.view(job)).toEqual({
      sizes: [],
      slides: 0,
      clips: 0,
      fields: [],
      question: "من القائل؟",
      retryable: false,
      reopenable: false,
      unsavedStyle: false,
      translatable: false,
      subtitlable: false,
      outlets: t.store.outlets().map(({ profile }) => profile.name),
      asksOutlet: false,
      outletable: false,
    });
  });

  it("is what went wrong with a failed one", async () => {
    const t = await makeApp();
    t.claude.reply("understand", new ClaudeError("unavailable", "the provider is down", []));
    await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
    await t.app.settled();
    const job = t.store.getJob(1);
    if (job === undefined) throw new Error("no job");
    expect(t.app.engine.view(job)).toMatchObject({
      failure: { stage: "understanding", detail: expect.stringContaining("unavailable") },
      retryable: true,
      fields: [],
    });
  });

  it("says that a delivered one can be opened again, and whether its style is unsaved", async () => {
    const t = await delivered({ env: ONE_SIZE });
    const job = t.store.getJob(1);
    if (job === undefined) throw new Error("no job");
    expect(t.app.engine.view(job)).toMatchObject({
      template: { id: "news" },
      reopenable: true,
      unsavedStyle: false,
    });
  });
});

describe("a refused key", () => {
  it("is told to the admins once", async () => {
    const t = await makeApp();
    t.app.engine.askFailed(new ClaudeError("auth", "made up", []));
    t.app.engine.askFailed(new ClaudeError("auth", "made up", []));
    await t.app.settled();
    const told = [t.admin, t.admin2].map((admin) => t.tg.to(admin.id).map((message) => message.text));
    expect(told).toEqual([
      [M.adminProvider("auth", t.config.aiName)],
      [M.adminProvider("auth", t.config.aiName)],
    ]);
  });
});
