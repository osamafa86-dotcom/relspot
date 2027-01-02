import { describe, expect, it } from "vitest";
import { type ChatState, chatState } from "../src/chat/state.ts";
import type { Draft } from "../src/claude/schemas.ts";
import type { JobState } from "../src/job-states.ts";
import { B } from "../src/messages.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import type { FakeUser } from "./helpers/fake-telegram.ts";
import { delivered, last, ONE_SIZE, previewed, requested, usualDraft, withHeadline } from "./helpers/flow.ts";
import { photo } from "./helpers/paths.ts";

const state = (t: TestApp, by: FakeUser = t.editor, more: { repliedTo?: number } = {}): ChatState =>
  chatState(t, t.app.engine, { chatId: by.id, by: by.id, voice: false, ...more });
const request = (t: TestApp, id = 1, by: FakeUser = t.editor) => {
  const found = state(t, by).requests.find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`the state holds no request ${id}`);
  return found;
};

/** The moves that take a proposed request to each state, made in the database alone: nothing works on it. */
const WAYS: Partial<Record<JobState, JobState[]>> = {
  understanding: ["understanding"],
  asking: ["understanding", "asking"],
  proposed: [],
  preview_queued: ["preview_queued"],
  previewing: ["preview_queued", "previewing"],
  preview_ready: ["preview_queued", "previewing", "preview_ready"],
  editing: ["editing"],
  designing: ["designing"],
  final_queued: ["preview_queued", "previewing", "preview_ready", "final_queued"],
  rendering_final: ["preview_queued", "previewing", "preview_ready", "final_queued", "rendering_final"],
  delivering: [
    "preview_queued",
    "previewing",
    "preview_ready",
    "final_queued",
    "rendering_final",
    "delivering",
  ],
  delivered: [
    "preview_queued",
    "previewing",
    "preview_ready",
    "final_queued",
    "rendering_final",
    "delivering",
    "delivered",
  ],
  cancelled: ["cancelled"],
};

async function at(to: JobState): Promise<TestApp> {
  const t = await requested({ env: ONE_SIZE });
  let from: JobState = "proposed";
  for (const next of WAYS[to] ?? []) {
    expect(t.store.moveJob(1, from, next, { actor: "test", now: t.clock.now() })).toBe(true);
    from = next;
  }
  return t;
}

describe("what can be done with a request", () => {
  const CAN: [JobState, string[]][] = [
    ["understanding", ["cancel"]],
    ["asking", ["answer", "cancel"]],
    ["proposed", ["go", "edit", "template", "style", "languages", "cancel"]],
    ["preview_queued", ["edit", "style", "cancel"]],
    ["previewing", ["edit", "style", "cancel"]],
    ["preview_ready", ["approve", "edit", "template", "style", "languages", "cancel"]],
    ["editing", ["cancel"]],
    ["designing", ["stop", "cancel"]],
    ["final_queued", ["languages", "cancel"]],
    ["rendering_final", ["languages", "cancel"]],
    ["delivering", ["languages"]],
    ["delivered", ["reopen", "languages"]],
    ["cancelled", ["reopen"]],
  ];
  for (const [to, can] of CAN) {
    it(`is ${can.join(", ") || "nothing"} while it is ${to}`, async () => {
      const t = await at(to);
      expect(request(t).can).toEqual(can);
    });
  }

  it("is a new try, a cancellation or a reopening for one that failed where a try can help", async () => {
    const t = await at("previewing");
    const failure = { stage: "preview" as const, code: "render_failed", detail: "the browser closed" };
    t.store.moveJob(1, "previewing", "failed", { actor: "test", now: t.clock.now() }, { failure });
    expect(request(t)).toMatchObject({
      state: "failed",
      can: ["retry", "cancel", "reopen"],
      failure: { stage: "preview", detail: "render_failed: the browser closed" },
    });
  });

  it("is its text for a request whose pictures wait for it, and nothing once it expired", async () => {
    const t = await makeApp();
    await t.tg.photo(t.editor, { file: photo });
    expect(request(t)).toMatchObject({
      state: "waiting for its text",
      can: ["start", "cancel"],
      pictures: 1,
    });
    expect(state(t).waitingFor).toEqual({ what: "text", jobId: 1 });

    t.clock.advance(t.config.pendingTextMs + 1);
    expect(state(t).waitingFor).toBeUndefined();
    expect(request(t).can).toEqual(["cancel"]);
    await t.tg.text(t.editor, "نص متأخر");
    expect(request(t)).toMatchObject({ state: "expired: its text never came", can: [] });
  });

  it("is saving its look for a delivered one whose style the team has not saved", async () => {
    const t = await previewed({ env: ONE_SIZE });
    await t.app.engine.requestStyle(1, { words: "بطاقة داكنة" }, t.editor.id);
    await t.app.settled();
    await t.tg.press(t.editor, last(t), B.approve);
    await t.app.settled();
    expect(request(t)).toMatchObject({ state: "delivered", can: ["reopen", "save", "languages"] });
  });

  it("is taking back what the chat is asked for it", async () => {
    const t = await previewed({ env: ONE_SIZE });
    await t.tg.press(t.editor, t.preview, B.edit);
    expect(state(t).waitingFor).toEqual({ what: "edit", jobId: 1 });
    expect(request(t).can).toEqual([
      "approve",
      "edit",
      "template",
      "style",
      "languages",
      "cancel",
      "withdraw",
    ]);
  });
});

describe("what the state says of a request", () => {
  it("is its number, when it was made, its text and its design", async () => {
    const t = await requested({ env: ONE_SIZE });
    expect(request(t)).toEqual({
      id: 1,
      state: "proposal shown: it waits for the person",
      can: ["go", "edit", "template", "style", "languages", "cancel"],
      created: "2027-01-15 08:00",
      text: "نص الخبر",
      pictures: 1,
      template: { id: "news", name: "خبر" },
      language: "ar",
      sizes: ["1:1"],
      fields: [
        { label: "العنوان", value: "افتتاح الخط الجديد" },
        { label: "العبارة المميّزة", value: "من المركز إلى المطار" },
        { label: "التصنيف", value: "عاجل" },
      ],
    });
  });

  it("is the question of one that asks", async () => {
    const question: Draft = {
      ...usualDraft,
      outcome: "question",
      question: "من القائل؟",
      templateId: null,
      fields: [],
    };
    const t = await requested({ setup: (app) => app.claude.reply("understand", question) });
    expect(request(t)).toMatchObject({ question: "من القائل؟", can: ["answer", "cancel"] });
    expect(state(t).waitingFor).toEqual({ what: "answer", jobId: 1 });
  });

  it("says where a request stands in the queue", async () => {
    const t = await at("preview_queued");
    expect(request(t)).toMatchObject({ queuePlace: 1 });
  });

  it("cuts a long text at 400 characters and a long field at 200", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const said = "ق".repeat(260);
    t.claude.reply("understand", {
      ...usualDraft,
      templateId: "quote",
      fields: [
        { key: "quote", value: said },
        { key: "speaker", value: "رئيس البلدية" },
      ],
    });
    await t.tg.photo(t.editor, { file: photo, caption: "ن".repeat(900) });
    await t.app.settled();
    const shown = request(t);
    expect(shown.state).toBe("proposal shown: it waits for the person");
    expect(shown.text).toBe(`${"ن".repeat(400)}…`);
    expect(shown.fields?.[0]).toEqual({ label: "نص القول", value: `${"ق".repeat(200)}…` });
  });
});

describe("the message a person replies to", () => {
  it("is named with its request, and whether it is the newest preview", async () => {
    const t = await previewed({ env: ONE_SIZE });
    const first = t.preview;
    expect(state(t, t.editor, { repliedTo: first.id }).repliesTo).toEqual({
      jobId: 1,
      message: "preview",
      newestPreview: true,
    });
    expect(state(t, t.editor, { repliedTo: t.card.id }).repliesTo).toMatchObject({
      jobId: 1,
      newestPreview: false,
    });

    t.claude.reply("edit", withHeadline("عنوان آخر"));
    await t.tg.text(t.editor, "غيّر العنوان", { replyTo: first.id });
    await t.app.settled();
    expect(state(t, t.editor, { repliedTo: first.id }).repliesTo).toEqual({
      jobId: 1,
      message: "preview",
      newestPreview: false,
    });
    expect(state(t, t.editor, { repliedTo: last(t).id }).repliesTo).toMatchObject({ newestPreview: true });
  });

  it("is left out when it belongs to no request", async () => {
    const t = await requested();
    expect(state(t, t.editor, { repliedTo: 9999 }).repliesTo).toBeUndefined();
    expect(state(t).repliesTo).toBeUndefined();
  });
});

describe("whose requests the state holds", () => {
  async function two(): Promise<TestApp> {
    const t = await requested({ env: ONE_SIZE });
    await t.tg.photo(t.admin, { file: photo, caption: "خبر المشرف" });
    await t.app.settled();
    return t;
  }

  it("is the speaker's own for an editor, with no word of the team's", async () => {
    const t = await two();
    const seen = state(t);
    expect(seen.editor).toEqual({ name: "سلمى", admin: false });
    expect(seen.requests.map((entry) => entry.id)).toEqual([1]);
    expect(seen.team).toBeUndefined();
    expect(JSON.stringify(seen)).not.toContain("خبر المشرف");
  });

  it("adds the colleagues' unfinished requests for an admin, without their text", async () => {
    const t = await two();
    const seen = state(t, t.admin);
    expect(seen.editor).toEqual({ name: "ريم", admin: true });
    expect(seen.requests.map((entry) => entry.id)).toEqual([2]);
    expect(seen.team).toEqual([
      { id: 1, owner: "سلمى", state: "proposal shown: it waits for the person", can: ["cancel"] },
    ]);
    expect(JSON.stringify(seen)).not.toContain("نص الخبر");
  });

  it("offers an admin a new try of a colleague's failed request, and leaves out a delivered one", async () => {
    const t = await two();
    const failure = { stage: "understanding" as const, code: "unavailable", detail: "down" };
    t.store.moveJob(1, "proposed", "understanding", { actor: "test", now: t.clock.now() });
    t.store.moveJob(1, "understanding", "failed", { actor: "test", now: t.clock.now() }, { failure });
    expect(state(t, t.admin).team).toEqual([
      { id: 1, owner: "سلمى", state: "failed", can: ["cancel", "retry"] },
    ]);
    t.store.moveJob(1, "failed", "cancelled", { actor: "test", now: t.clock.now() });
    expect(state(t, t.admin).team).toEqual([]);
  });

  it("holds every unfinished request and the eight latest finished ones, newest first", async () => {
    const t = await makeApp();
    for (let n = 1; n <= 11; n++) {
      await t.tg.photo(t.editor, { file: photo, caption: `خبر ${n}` });
      await t.app.settled();
      if (n <= 10) await t.app.engine.cancel(n, t.editor.id);
    }
    expect(state(t).requests.map((entry) => entry.id)).toEqual([11, 10, 9, 8, 7, 6, 5, 4, 3]);
  });
});

describe("the rest of the state", () => {
  it("is the time on the team's clock, the templates, and whether voice is heard", async () => {
    const t = await delivered({ env: { ...ONE_SIZE, RELSPOT_TIME_ZONE: "Asia/Riyadh" } });
    const seen = chatState(t, t.app.engine, { chatId: t.editor.id, by: t.editor.id, voice: true });
    expect(seen.now).toBe("2027-01-15 11:00, Friday (Asia/Riyadh)");
    expect(seen.voice).toBe(true);
    expect(state(t).voice).toBe(false);
    expect(seen.waitingFor).toBeUndefined();
    expect(seen.templates.map((template) => [template.id, template.needsPicture, template.team])).toEqual([
      ["breaking", false, false],
      ["frame", true, false],
      ["news", true, false],
      ["quote", false, false],
      ["speech", true, false],
      ["subtitles", true, false],
      ["text", false, false],
    ]);
    // Only the template for text alone has no place for a picture or a clip.
    expect(
      seen.templates.filter((template) => !template.takesPicture).map((template) => template.id),
    ).toEqual(["text"]);
    expect(seen.templates[2]).toMatchObject({
      name: "خبر",
      takes: ["image", "video"],
      sizes: ["9:16", "4:5", "1:1", "16:9"],
    });
    expect(seen.templates[2]?.description.length).toBeGreaterThan(10);
  });
});
