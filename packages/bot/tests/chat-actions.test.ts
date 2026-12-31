import { describe, expect, it } from "vitest";
import { runAction, shownPreviews, type TurnContext } from "../src/chat/actions.ts";
import type { ChatDone } from "../src/claude/prompts.ts";
import type { ChatAction, ChatDo, Draft } from "../src/claude/schemas.ts";
import { createLogger } from "../src/log.ts";
import { B, M } from "../src/messages.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import type { FakeUser } from "./helpers/fake-telegram.ts";
import {
  datas,
  delivered,
  last,
  ONE_SIZE,
  previewed,
  requested,
  SAVED_ID,
  savedStyle,
  usualDraft,
  withHeadline,
} from "./helpers/flow.ts";
import { photo } from "./helpers/paths.ts";

const quiet = createLogger({ secrets: [], write: () => {} });
const deps = (t: TestApp) => ({
  config: t.config,
  store: t.store,
  clock: t.clock,
  renderer: t.renderer,
  log: quiet,
});

/** Carries out one action as the conversation would: for this speaker, in their own chat. */
function run(
  t: TestApp,
  action: Partial<ChatAction> & { do: ChatDo },
  more: Partial<TurnContext> & { as?: FakeUser } = {},
): Promise<ChatDone> {
  const { as = t.editor, ...turn } = more;
  return runAction(
    deps(t),
    { engine: t.app.engine, giveText: t.app.intake.giveText, api: t.app.bot.api },
    { jobId: null, text: null, templateId: null, ...action },
    {
      chatId: as.id,
      by: as.id,
      said: "كلام المحرّر",
      rawLength: 12,
      shown: shownPreviews(deps(t), as.id),
      hurry: new AbortController().signal,
      ...turn,
    },
  );
}

const stateOf = (t: TestApp, id = 1): string | undefined => t.store.getJob(id)?.state;
/** Everything a refused action must leave alone: the job, the chat's messages and its wait. */
const snapshot = (t: TestApp, id = 1): string =>
  JSON.stringify({
    job: t.store.getJob(id),
    events: t.store.events(id).length,
    messages: t.tg.to(t.editor.id).map((message) => [message.id, message.text, message.buttons]),
    awaiting: t.store.awaiting(t.editor.id) ?? null,
  });

/** Another editor of the team, who has opened the bot. */
function colleague(t: TestApp): FakeUser {
  const other: FakeUser = { id: 2002, first_name: "هدى" };
  t.store.upsertUser({ telegramId: other.id, name: other.first_name, username: null });
  t.store.setUserStatus(other.id, "allowed", t.admin.id, t.clock.now());
  t.tg.open(other);
  return other;
}

const question: Draft = {
  ...usualDraft,
  outcome: "question",
  question: "من القائل؟",
  templateId: null,
  fields: [],
};

/** A request whose picture waits for its text. */
async function gathering(): Promise<TestApp> {
  const t = await makeApp({ env: ONE_SIZE });
  await t.tg.photo(t.editor, { file: photo });
  return t;
}

/** A request held while it is being understood. */
async function understanding(): Promise<TestApp & { gate: { release(): void } }> {
  const t = await makeApp({ env: ONE_SIZE });
  const gate = t.claude.hold("understand");
  await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
  await t.claude.held("understand");
  return { ...t, gate };
}

/** A request held while a look of its own is being designed. */
async function designing(): Promise<TestApp & { gate: { release(): void } }> {
  const t = await previewed({ env: ONE_SIZE });
  const gate = t.claude.hold("design");
  await t.app.engine.requestStyle(1, { words: "بطاقة داكنة" }, t.editor.id);
  await t.claude.held("design");
  return { ...t, gate };
}

/** A request delivered with a look of its own that the team has not saved. */
async function ownLook(): Promise<TestApp> {
  const t = await previewed({ env: ONE_SIZE });
  await t.app.engine.requestStyle(1, { words: "بطاقة داكنة بخط عريض" }, t.editor.id);
  await t.app.settled();
  await t.tg.press(t.editor, last(t), B.approve);
  await t.app.settled();
  return t;
}

describe("start", () => {
  it("gives the person's own message to the request that waits for its text", async () => {
    const t = await gathering();
    const done = await run(
      t,
      { do: "start", jobId: 1, text: "كلمات من عند النموذج" },
      { said: "نص الخبر العاجل", rawLength: 15 },
    );
    expect(done).toMatchObject({ do: "start", jobId: 1, done: true });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ editorText: "نص الخبر العاجل", state: "proposed" });
  });

  it("waits for the rest of a message long enough to have been split", async () => {
    const t = await gathering();
    const said = "ن".repeat(2500);
    const done = await run(t, { do: "start", jobId: 1 }, { said, rawLength: said.length });
    expect(done).toMatchObject({ done: true, result: expect.stringMatching(/rest/) });
    expect(t.store.getJob(1)).toMatchObject({ editorText: said, state: "collecting" });
    expect(t.claude.inputs("understand")).toHaveLength(0);
  });

  it("is turned away when no request waits for its text, or another one was named", async () => {
    const t = await requested({ env: ONE_SIZE });
    expect(await run(t, { do: "start", jobId: 1 })).toMatchObject({
      done: false,
      result: expect.stringMatching(/waiting for its text/),
    });

    await t.tg.photo(t.editor, { file: photo });
    const before = snapshot(t, 2);
    expect(await run(t, { do: "start", jobId: 1 })).toMatchObject({
      done: false,
      result: expect.stringMatching(/#2/),
    });
    expect(snapshot(t, 2)).toBe(before);
  });
});

describe("create", () => {
  it("makes a request of the text alone, and the bot proposes", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    t.tg.open(t.editor);
    t.claude.reply("understand", {
      ...usualDraft,
      templateId: "quote",
      fields: [
        { key: "quote", value: "المدينة تستحق أفضل" },
        { key: "speaker", value: "رئيس البلدية" },
      ],
    });
    const done = await run(t, { do: "create", text: "«المدينة تستحق أفضل» — رئيس البلدية" });
    expect(done).toMatchObject({ do: "create", jobId: 1, done: true });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({
      ownerId: t.editor.id,
      editorText: "«المدينة تستحق أفضل» — رئيس البلدية",
      state: "proposed",
    });
  });

  it("uses the template the person named", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    t.tg.open(t.editor);
    expect(await run(t, { do: "create", text: "قول مأثور", templateId: "quote" })).toMatchObject({
      done: true,
    });
    await t.app.settled();
    expect(t.claude.inputs("understand")[0]).toMatchObject({ pinnedTemplateId: "quote" });
  });

  it("is turned away without a text, for an unknown template, and for one that needs a picture", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    t.tg.open(t.editor);
    expect(await run(t, { do: "create" })).toMatchObject({
      done: false,
      result: expect.stringMatching(/text/),
    });
    expect(await run(t, { do: "create", text: "  " })).toMatchObject({ done: false });
    expect(await run(t, { do: "create", text: "خبر", templateId: "nope" })).toMatchObject({
      done: false,
      result: expect.stringMatching(/no template "nope"/),
    });
    expect(await run(t, { do: "create", text: "خبر", templateId: "news" })).toMatchObject({
      done: false,
      result: expect.stringMatching(/picture/),
    });
    expect(t.store.listJobs({})).toHaveLength(0);
    expect(t.tg.to(t.editor.id)).toHaveLength(0);
  });

  it("is turned away when the disk has no room", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    t.tg.open(t.editor);
    t.disk.freeBytes = 0;
    expect(await run(t, { do: "create", text: "خبر" })).toMatchObject({
      done: false,
      result: expect.stringMatching(/room|space/),
    });
    expect(t.store.listJobs({})).toHaveLength(0);
  });
});

describe("go", () => {
  it("draws the proposal", async () => {
    const t = await requested({ env: ONE_SIZE });
    expect(await run(t, { do: "go", jobId: 1 })).toMatchObject({ do: "go", jobId: 1, done: true });
    await t.app.settled();
    expect(stateOf(t)).toBe("preview_ready");
  });

  it("is turned away where there is no proposal to draw", async () => {
    const t = await previewed({ env: ONE_SIZE });
    const before = snapshot(t);
    expect(await run(t, { do: "go", jobId: 1 })).toMatchObject({
      done: false,
      result: expect.stringMatching(/preview shown/),
    });
    expect(snapshot(t)).toBe(before);
  });

  it("waits for a request that is still being understood, then draws it", async () => {
    const t = await understanding();
    let over = false;
    const going = run(t, { do: "go", jobId: 1 }).finally(() => {
      over = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(over).toBe(false);
    expect(stateOf(t)).toBe("understanding");

    t.gate.release();
    expect(await going).toMatchObject({ done: true });
    await t.app.settled();
    expect(stateOf(t)).toBe("preview_ready");
  });

  it("gives the wait up when the person writes again", async () => {
    const t = await understanding();
    const hurry = new AbortController();
    const going = run(t, { do: "go", jobId: 1 }, { hurry: hurry.signal });
    hurry.abort();
    expect(await going).toMatchObject({ done: false, result: expect.stringMatching(/wrote again/) });
    expect(stateOf(t)).toBe("understanding");
    t.gate.release();
    await t.app.settled();
    expect(stateOf(t)).toBe("proposed");
  });

  it("gives the wait up when its time is over", async () => {
    const t = await understanding();
    const going = run(t, { do: "go", jobId: 1 });
    t.clock.advance(t.config.chat.waitMs);
    expect(await going).toMatchObject({ done: false, result: expect.stringMatching(/120 seconds/) });
    t.gate.release();
    await t.app.settled();
    expect(stateOf(t)).toBe("proposed");
  });

  it("does not wait at all when the wait is set to nothing", async () => {
    const t = await makeApp({ env: { ...ONE_SIZE, RELSPOT_CHAT_WAIT_SECONDS: "0" } });
    const gate = t.claude.hold("understand");
    await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
    await t.claude.held("understand");
    expect(await run(t, { do: "go", jobId: 1 })).toMatchObject({
      done: false,
      result: expect.stringMatching(/being understood/),
    });
    gate.release();
    await t.app.settled();
  });
});

describe("approve", () => {
  it("approves the preview the person was shown", async () => {
    const t = await previewed({ env: ONE_SIZE });
    expect(await run(t, { do: "approve", jobId: 1 })).toMatchObject({ do: "approve", jobId: 1, done: true });
    await t.app.settled();
    expect(stateOf(t)).toBe("delivered");
  });

  it("is turned away where there is no preview", async () => {
    const t = await requested({ env: ONE_SIZE });
    const before = snapshot(t);
    expect(await run(t, { do: "approve", jobId: 1 })).toMatchObject({
      done: false,
      result: expect.stringMatching(/no preview/),
    });
    expect(snapshot(t)).toBe(before);
  });

  it("refuses a preview that appeared after the person wrote", async () => {
    const t = await requested({ env: ONE_SIZE });
    // What the person had before them when their message arrived: a proposal, no preview.
    const shown = shownPreviews(deps(t), t.editor.id);
    expect(shown.size).toBe(0);
    expect(await run(t, { do: "go", jobId: 1 }, { shown })).toMatchObject({ done: true });
    await t.app.settled();
    expect(stateOf(t)).toBe("preview_ready");

    expect(await run(t, { do: "approve", jobId: 1 }, { shown })).toMatchObject({
      done: false,
      result: expect.stringMatching(/after the person wrote/),
    });
    expect(stateOf(t)).toBe("preview_ready");
  });

  it("refuses when a newer preview replaced the one the person saw", async () => {
    const t = await previewed({ env: ONE_SIZE });
    const shown = shownPreviews(deps(t), t.editor.id);
    t.claude.reply("edit", withHeadline("عنوان آخر"));
    await t.app.engine.requestEdit(1, "غيّر العنوان", t.editor.id);
    await t.app.settled();
    expect(stateOf(t)).toBe("preview_ready");
    expect(await run(t, { do: "approve", jobId: 1 }, { shown })).toMatchObject({
      done: false,
      result: expect.stringMatching(/newer preview/),
    });
    expect(stateOf(t)).toBe("preview_ready");
  });

  it("refuses a reply to a still whose preview an edit called off before it was whole", async () => {
    const t = await requested({ env: ONE_SIZE, clip: true });
    const clips = t.renderer.holdClips();
    t.claude.reply("edit", withHeadline("عنوان آخر"));
    await t.tg.press(t.editor, t.card, B.go);
    await expect.poll(() => t.store.messagesOf(1, "still").length).toBe(1);
    const [still] = t.store.messagesOf(1, "still");
    await t.app.engine.requestEdit(1, "غيّر العنوان", t.editor.id);
    clips.release();
    await t.app.settled();
    expect(stateOf(t)).toBe("preview_ready");
    expect(await run(t, { do: "approve", jobId: 1 }, { repliedTo: still?.messageId ?? 0 })).toMatchObject({
      done: false,
      result: expect.stringMatching(/replied to an older preview/),
    });
    expect(stateOf(t)).toBe("preview_ready");
  });

  it("refuses a reply to an older preview, which the button under it refuses too", async () => {
    const t = await previewed({ env: ONE_SIZE });
    const older = t.store.messagesOf(1, "preview").map((message) => message.messageId);
    expect(older.length).toBeGreaterThan(0);
    t.claude.reply("edit", withHeadline("عنوان آخر"));
    await t.app.engine.requestEdit(1, "غيّر العنوان", t.editor.id);
    await t.app.settled();
    expect(stateOf(t)).toBe("preview_ready");
    const rev = t.store.getJob(1)?.specRev;
    const newest = t.store
      .messagesOf(1, "preview")
      .filter((message) => message.rev === rev)
      .map((message) => message.messageId);
    expect(newest.length).toBeGreaterThan(0);
    expect(newest.some((id) => older.includes(id))).toBe(false);

    // The newest preview is before the person, and they answered the one it replaced.
    const before = snapshot(t);
    for (const repliedTo of older) {
      expect(await run(t, { do: "approve", jobId: 1 }, { repliedTo })).toMatchObject({
        done: false,
        result: expect.stringMatching(/replied to an older preview/),
      });
    }
    expect(snapshot(t)).toBe(before);

    // A reply to the newest one approves it.
    expect(await run(t, { do: "approve", jobId: 1 }, { repliedTo: newest[0] as number })).toMatchObject({
      done: true,
    });
    expect(stateOf(t)).not.toBe("preview_ready");
    await t.app.settled();
    expect(stateOf(t)).toBe("delivered");
  });

  it("approves on a reply to a message that is no preview of the request", async () => {
    const t = await previewed({ env: ONE_SIZE });
    await t.tg.text(t.editor, "/status");
    expect(await run(t, { do: "approve", jobId: 1 }, { repliedTo: last(t).id })).toMatchObject({
      done: true,
    });
  });

  it("does not wait for a preview that is still being drawn", async () => {
    const t = await requested({ env: ONE_SIZE });
    const gate = t.renderer.hold();
    await t.app.engine.go(1, t.editor.id);
    expect(await run(t, { do: "approve", jobId: 1 })).toMatchObject({ done: false });
    gate.release();
    await t.app.settled();
    expect(stateOf(t)).toBe("preview_ready");
  });
});

describe("a request whose finished files are on their way", () => {
  it("turns a change away at once: nothing is waited for that could only end in a refusal", async () => {
    const t = await previewed({ env: ONE_SIZE });
    const gate = t.renderer.hold();
    expect(await run(t, { do: "approve", jobId: 1 })).toMatchObject({ done: true });
    expect(["final_queued", "rendering_final"]).toContain(stateOf(t));

    const changes: (Partial<ChatAction> & { do: ChatDo })[] = [
      { do: "go" },
      { do: "edit", text: "غيّر العنوان" },
      { do: "template", templateId: "quote" },
      { do: "style", text: "خلفية داكنة" },
    ];
    for (const change of changes) {
      const waited = new Promise<string>((resolve) => setTimeout(() => resolve("still waiting"), 300));
      expect(await Promise.race([run(t, { ...change, jobId: 1 }), waited])).toMatchObject({
        do: change.do,
        done: false,
        result: expect.stringMatching(/finished files are on their way/),
      });
    }

    gate.release();
    await t.app.settled();
    expect(stateOf(t)).toBe("delivered");
  });
});

describe("edit", () => {
  it("applies the change in the person's words", async () => {
    const t = await previewed({ env: ONE_SIZE });
    t.claude.reply("edit", withHeadline("عنوان آخر"));
    expect(await run(t, { do: "edit", jobId: 1, text: "غيّر العنوان" })).toMatchObject({
      do: "edit",
      jobId: 1,
      done: true,
    });
    await t.app.settled();
    expect(t.claude.inputs("edit")[0]).toMatchObject({ instruction: "غيّر العنوان" });
    expect(stateOf(t)).toBe("preview_ready");
    expect(JSON.stringify(t.store.getJob(1)?.draft)).toContain("عنوان آخر");
  });

  it("is turned away without words, and for a request that is over", async () => {
    const t = await delivered({ env: ONE_SIZE });
    const before = snapshot(t);
    expect(await run(t, { do: "edit", jobId: 1 })).toMatchObject({
      done: false,
      result: expect.stringMatching(/text/),
    });
    expect(await run(t, { do: "edit", jobId: 1, text: "غيّر العنوان" })).toMatchObject({
      done: false,
      result: expect.stringMatching(/reopen/),
    });
    expect(snapshot(t)).toBe(before);
  });

  it("is turned away at once while a look is being designed", async () => {
    const t = await designing();
    expect(await run(t, { do: "edit", jobId: 1, text: "غيّر العنوان" })).toMatchObject({
      done: false,
      result: expect.stringMatching(/design/),
    });
    expect(stateOf(t)).toBe("designing");
    t.gate.release();
    await t.app.settled();
  });

  it("says that a request with a question waits for its answer", async () => {
    const t = await requested({ setup: (app) => app.claude.reply("understand", question) });
    expect(await run(t, { do: "edit", jobId: 1, text: "غيّر العنوان" })).toMatchObject({
      done: false,
      result: expect.stringMatching(/answer/),
    });
    expect(stateOf(t)).toBe("asking");
  });
});

describe("answer", () => {
  it("passes the answer on, and the bot proposes", async () => {
    const t = await requested({ setup: (app) => app.claude.reply("understand", question) });
    expect(await run(t, { do: "answer", jobId: 1, text: "رئيس البلدية" })).toMatchObject({
      do: "answer",
      jobId: 1,
      done: true,
    });
    await t.app.settled();
    expect(stateOf(t)).toBe("proposed");
    expect(t.claude.inputs("understand")[1]).toMatchObject({ exchange: { answer: "رئيس البلدية" } });
  });

  it("is turned away without words, and where nothing was asked", async () => {
    const t = await requested({ env: ONE_SIZE });
    const before = snapshot(t);
    expect(await run(t, { do: "answer", jobId: 1 })).toMatchObject({ done: false });
    expect(await run(t, { do: "answer", jobId: 1, text: "نعم" })).toMatchObject({
      done: false,
      result: expect.stringMatching(/not waiting for an answer/),
    });
    expect(snapshot(t)).toBe(before);
  });
});

describe("template", () => {
  it("has the request made again in the template that was named", async () => {
    const t = await requested({ env: ONE_SIZE });
    expect(await run(t, { do: "template", jobId: 1, templateId: "frame" })).toMatchObject({
      do: "template",
      jobId: 1,
      done: true,
    });
    await t.app.settled();
    expect(stateOf(t)).toBe("proposed");
    expect(JSON.stringify(t.store.getJob(1)?.draft)).toContain('"frame"');
  });

  it("is turned away without a template, for an unknown one, and where none can be chosen", async () => {
    const t = await requested({ env: ONE_SIZE });
    const before = snapshot(t);
    expect(await run(t, { do: "template", jobId: 1 })).toMatchObject({
      done: false,
      result: expect.stringMatching(/templateId/),
    });
    expect(await run(t, { do: "template", jobId: 1, templateId: "nope" })).toMatchObject({
      done: false,
      result: expect.stringMatching(/no template "nope".*frame.*news.*quote/s),
    });
    expect(snapshot(t)).toBe(before);

    await t.app.engine.cancel(1, t.editor.id);
    expect(await run(t, { do: "template", jobId: 1, templateId: "quote" })).toMatchObject({
      done: false,
      result: expect.stringMatching(/cancelled/),
    });
  });

  it("refuses a template that needs a picture for a request that has none", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    t.tg.open(t.editor);
    await t.app.engine.fromText(t.editor.id, t.editor.id, "قول مأثور", "quote");
    await t.app.settled();
    const before = snapshot(t);
    expect(await run(t, { do: "template", jobId: 1, templateId: "news" })).toMatchObject({
      done: false,
      result: expect.stringMatching(/picture/),
    });
    expect(snapshot(t)).toBe(before);
  });

  it("refuses the template for text alone for a request that has a picture or a clip", async () => {
    const t = await requested({ env: ONE_SIZE });
    const before = snapshot(t);
    expect(await run(t, { do: "template", jobId: 1, templateId: "text" })).toMatchObject({
      do: "template",
      jobId: 1,
      done: false,
      result: 'Request #1 has a picture, and the template "text" has no place for one.',
    });
    expect(snapshot(t)).toBe(before);

    const clipped = await requested({ env: ONE_SIZE, clip: true });
    expect(await run(clipped, { do: "template", jobId: 1, templateId: "quote" })).toMatchObject({
      done: false,
      result: 'Request #1 has a clip, and the template "quote" has no place for one.',
    });
    expect(stateOf(clipped)).toBe("proposed");
  });

  it("makes a request of text alone again in the template for text alone", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    t.tg.open(t.editor);
    await t.app.engine.fromText(t.editor.id, t.editor.id, "قول مأثور", "quote");
    await t.app.settled();
    expect(await run(t, { do: "template", jobId: 1, templateId: "text" })).toMatchObject({ done: true });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", draft: { templateId: "text" } });
  });
});

describe("style", () => {
  it("has a look of its own designed from the person's words", async () => {
    const t = await previewed({ env: ONE_SIZE });
    expect(await run(t, { do: "style", jobId: 1, text: "بطاقة داكنة" })).toMatchObject({
      do: "style",
      jobId: 1,
      done: true,
    });
    await t.app.settled();
    expect(stateOf(t)).toBe("preview_ready");
    expect(t.store.ownTemplate(1)).toBeDefined();
    expect(t.claude.inputs("design")[0]).toMatchObject({ brief: "بطاقة داكنة" });
  });

  it("asks for the description when there are no words", async () => {
    const t = await previewed({ env: ONE_SIZE });
    expect(await run(t, { do: "style", jobId: 1 })).toMatchObject({
      done: true,
      result: expect.stringMatching(/asked/),
    });
    expect(t.store.awaiting(t.editor.id)).toEqual({ kind: "style", jobId: 1 });
    expect(last(t).text).toBe(M.typeStyle(1));
    expect(stateOf(t)).toBe("preview_ready");
  });

  it("is turned away for a request that is over", async () => {
    const t = await delivered({ env: ONE_SIZE });
    const before = snapshot(t);
    expect(await run(t, { do: "style", jobId: 1, text: "بطاقة داكنة" })).toMatchObject({ done: false });
    expect(await run(t, { do: "style", jobId: 1 })).toMatchObject({ done: false });
    expect(snapshot(t)).toBe(before);
  });
});

describe("stop", () => {
  it("gives up the design in the making, and the request is where it was", async () => {
    const t = await designing();
    expect(await run(t, { do: "stop", jobId: 1 })).toMatchObject({ do: "stop", jobId: 1, done: true });
    t.gate.release();
    await t.app.settled();
    expect(stateOf(t)).toBe("preview_ready");
    expect(t.store.ownTemplate(1)).toBeUndefined();
  });

  it("is turned away where no design is being made", async () => {
    const t = await requested({ env: ONE_SIZE });
    const before = snapshot(t);
    expect(await run(t, { do: "stop", jobId: 1 })).toMatchObject({
      done: false,
      result: expect.stringMatching(/No design/),
    });
    expect(snapshot(t)).toBe(before);
  });
});

describe("save", () => {
  it("keeps the request's own look as a template of the team", async () => {
    const t = await ownLook();
    expect(await run(t, { do: "save", jobId: 1, text: "بطاقة داكنة" })).toMatchObject({
      do: "save",
      jobId: 1,
      done: true,
    });
    expect(t.store.teamTemplate(SAVED_ID)).toMatchObject({ name: "بطاقة داكنة", savedBy: t.editor.id });
    expect(last(t).text).toBe(M.templateSaved("بطاقة داكنة"));
  });

  it("asks for the name when none was given", async () => {
    const t = await ownLook();
    expect(await run(t, { do: "save", jobId: 1 })).toMatchObject({
      done: true,
      result: expect.stringMatching(/asked/),
    });
    expect(t.store.awaiting(t.editor.id)).toEqual({ kind: "name", jobId: 1 });
    expect(t.store.teamTemplates()).toHaveLength(0);
  });

  it("is turned away for a name that is taken or too long, and saves nothing", async () => {
    const t = await ownLook();
    expect(await run(t, { do: "save", jobId: 1, text: "خبر" })).toMatchObject({
      done: false,
      result: expect.stringMatching(/already/),
    });
    expect(await run(t, { do: "save", jobId: 1, text: "ا".repeat(41) })).toMatchObject({
      done: false,
      result: expect.stringMatching(/40/),
    });
    expect(t.store.teamTemplates()).toHaveLength(0);
  });

  it("is turned away for a request that has no look of its own", async () => {
    const t = await delivered({ env: ONE_SIZE });
    const before = snapshot(t);
    expect(await run(t, { do: "save", jobId: 1, text: "اسم" })).toMatchObject({
      done: false,
      result: expect.stringMatching(/look of its own/),
    });
    expect(await run(t, { do: "save", jobId: 1 })).toMatchObject({ done: false });
    expect(snapshot(t)).toBe(before);
  });
});

describe("cancel", () => {
  it("calls the request off, and says that it can be opened again", async () => {
    const t = await requested({ env: ONE_SIZE });
    expect(await run(t, { do: "cancel", jobId: 1 })).toMatchObject({
      do: "cancel",
      jobId: 1,
      done: true,
      result: expect.stringMatching(/can be opened again/),
    });
    expect(stateOf(t)).toBe("cancelled");
  });

  it("says so when the cancelled request cannot be opened again", async () => {
    const t = await gathering();
    expect(await run(t, { do: "cancel", jobId: 1 })).toMatchObject({
      done: true,
      result: expect.stringMatching(/cannot be opened again/),
    });
    expect(stateOf(t)).toBe("cancelled");
  });

  it("is turned away for a request that is over", async () => {
    const t = await delivered({ env: ONE_SIZE });
    const before = snapshot(t);
    expect(await run(t, { do: "cancel", jobId: 1 })).toMatchObject({
      done: false,
      result: expect.stringMatching(/delivered/),
    });
    expect(snapshot(t)).toBe(before);
  });
});

describe("retry", () => {
  it("starts a failed request again", async () => {
    const t = await requested({ setup: (app) => app.claude.fail("understand", "unavailable") });
    expect(stateOf(t)).toBe("failed");
    expect(await run(t, { do: "retry", jobId: 1 })).toMatchObject({ do: "retry", jobId: 1, done: true });
    await t.app.settled();
    expect(stateOf(t)).toBe("proposed");
  });

  it("is turned away for a request that did not fail", async () => {
    const t = await requested({ env: ONE_SIZE });
    const before = snapshot(t);
    expect(await run(t, { do: "retry", jobId: 1 })).toMatchObject({
      done: false,
      result: expect.stringMatching(/did not fail/),
    });
    expect(snapshot(t)).toBe(before);
  });
});

describe("reopen", () => {
  it("opens a delivered request again", async () => {
    const t = await delivered({ env: ONE_SIZE });
    expect(await run(t, { do: "reopen", jobId: 1 })).toMatchObject({ do: "reopen", jobId: 1, done: true });
    await t.app.settled();
    expect(stateOf(t)).toBe("preview_ready");
  });

  it("is turned away for a request that is not over", async () => {
    const t = await requested({ env: ONE_SIZE });
    const before = snapshot(t);
    expect(await run(t, { do: "reopen", jobId: 1 })).toMatchObject({
      done: false,
      result: expect.stringMatching(/not finished/),
    });
    expect(snapshot(t)).toBe(before);
  });
});

describe("withdraw", () => {
  it("ends the wait for a change in words", async () => {
    const t = await previewed({ env: ONE_SIZE });
    await t.tg.press(t.editor, t.preview, B.edit);
    expect(t.store.awaiting(t.editor.id)).toEqual({ kind: "edit", jobId: 1 });
    expect(await run(t, { do: "withdraw", jobId: 1 })).toMatchObject({
      do: "withdraw",
      jobId: 1,
      done: true,
    });
    expect(t.store.awaiting(t.editor.id)).toBeUndefined();
    expect(stateOf(t)).toBe("preview_ready");
  });

  it("finds the request the chat is asked for when none was named", async () => {
    const t = await previewed({ env: ONE_SIZE });
    await t.tg.press(t.editor, t.preview, B.newStyle);
    expect(await run(t, { do: "withdraw" })).toMatchObject({ jobId: 1, done: true });
    expect(t.store.awaiting(t.editor.id)).toBeUndefined();
  });

  it("is turned away when the chat is asked nothing, and for the request's own question", async () => {
    const t = await requested({ setup: (app) => app.claude.reply("understand", question) });
    const before = snapshot(t);
    expect(await run(t, { do: "withdraw", jobId: 1 })).toMatchObject({
      done: false,
      result: expect.stringMatching(/cancel/),
    });
    expect(snapshot(t)).toBe(before);

    const idle = await requested({ env: ONE_SIZE });
    expect(await run(idle, { do: "withdraw" })).toMatchObject({
      done: false,
      result: expect.stringMatching(/waiting for nothing/),
    });
    expect(await run(idle, { do: "withdraw", jobId: 1 })).toMatchObject({ done: false });
  });

  it("says that pictures waiting for their text are given up by cancelling", async () => {
    const t = await gathering();
    expect(await run(t, { do: "withdraw" })).toMatchObject({
      done: false,
      result: expect.stringMatching(/cancel/),
    });
    expect(stateOf(t)).toBe("collecting");
  });
});

describe("templates", () => {
  it("sends the sample picture of every template", async () => {
    const t = await makeApp();
    t.tg.open(t.editor);
    expect(await run(t, { do: "templates" })).toMatchObject({
      do: "templates",
      jobId: null,
      done: true,
      result: expect.stringMatching(/4 templates/),
    });
    expect(t.tg.to(t.editor.id)).toHaveLength(4);
  });

  it("is a refusal, not a throw, when Telegram will not take the message", async () => {
    // The editor never opened the bot: it cannot write to them first.
    const t = await makeApp();
    expect(await run(t, { do: "templates" })).toMatchObject({
      done: false,
      result: expect.stringMatching(/error/),
    });
  });
});

describe("delete_template", () => {
  it("shows an admin the confirmation, and deletes nothing", async () => {
    const t = await savedStyle();
    expect(await run(t, { do: "delete_template", templateId: SAVED_ID }, { as: t.admin })).toMatchObject({
      do: "delete_template",
      jobId: null,
      done: true,
      result: expect.stringMatching(/Nothing is deleted until/),
    });
    expect(datas(last(t, t.admin))).toContain(`t:delok:${SAVED_ID}`);
    expect(t.store.teamTemplate(SAVED_ID)).toBeDefined();
  });

  it("is refused to an editor", async () => {
    const t = await savedStyle();
    const sent = t.tg.to(t.editor.id).length;
    expect(await run(t, { do: "delete_template", templateId: SAVED_ID })).toMatchObject({
      done: false,
      result: expect.stringMatching(/admin/),
    });
    expect(t.tg.to(t.editor.id)).toHaveLength(sent);
    expect(t.store.teamTemplate(SAVED_ID)).toBeDefined();
  });

  it("is turned away for a template the team did not save, and without one", async () => {
    const t = await savedStyle();
    const sent = t.tg.to(t.admin.id).length;
    expect(await run(t, { do: "delete_template", templateId: "news" }, { as: t.admin })).toMatchObject({
      done: false,
      result: expect.stringMatching(/team-1/),
    });
    expect(await run(t, { do: "delete_template" }, { as: t.admin })).toMatchObject({ done: false });
    expect(t.tg.to(t.admin.id)).toHaveLength(sent);
  });
});

const ON_A_REQUEST: (Partial<ChatAction> & { do: ChatDo })[] = [
  { do: "go" },
  { do: "approve" },
  { do: "edit", text: "غيّر العنوان" },
  { do: "answer", text: "نعم" },
  { do: "template", templateId: "quote" },
  { do: "style", text: "بطاقة داكنة" },
  { do: "style" },
  { do: "stop" },
  { do: "save", text: "اسم" },
  { do: "cancel" },
  { do: "retry" },
  { do: "reopen" },
  { do: "withdraw" },
];

describe("whose request it is", () => {
  it("changes nothing of a colleague's request, and does not say that it exists", async () => {
    const t = await previewed({ env: ONE_SIZE });
    await t.tg.press(t.editor, t.preview, B.edit);
    const other = colleague(t);
    const before = snapshot(t);
    for (const action of ON_A_REQUEST) {
      const done = await run(t, { ...action, jobId: 1 }, { as: other });
      expect(done, action.do).toMatchObject({
        do: action.do,
        jobId: 1,
        done: false,
        result: expect.stringMatching(/no request #1/),
      });
    }
    expect(snapshot(t)).toBe(before);
    expect(t.tg.to(other.id)).toHaveLength(0);
  });

  it("changes nothing for a number no request has, or for no number", async () => {
    const t = await previewed({ env: ONE_SIZE });
    const before = snapshot(t);
    for (const action of ON_A_REQUEST) {
      expect(await run(t, { ...action, jobId: 99 }), action.do).toMatchObject({
        done: false,
        result: expect.stringMatching(/no request #99/),
      });
      if (action.do === "withdraw") continue;
      expect(await run(t, action), action.do).toMatchObject({
        done: false,
        result: expect.stringMatching(/jobId/),
      });
    }
    expect(snapshot(t)).toBe(before);
  });

  it("lets an admin cancel a colleague's request, and nothing else but a new try", async () => {
    const t = await previewed({ env: ONE_SIZE });
    const before = snapshot(t);
    for (const action of ON_A_REQUEST) {
      if (action.do === "cancel" || action.do === "retry") continue;
      expect(await run(t, { ...action, jobId: 1 }, { as: t.admin }), action.do).toMatchObject({
        done: false,
        result: expect.stringMatching(/colleague.*cancel/s),
      });
    }
    expect(snapshot(t)).toBe(before);

    expect(await run(t, { do: "retry", jobId: 1 }, { as: t.admin })).toMatchObject({ done: false });
    expect(await run(t, { do: "cancel", jobId: 1 }, { as: t.admin })).toMatchObject({
      done: true,
      result: expect.stringMatching(/owner/),
    });
    expect(stateOf(t)).toBe("cancelled");
    expect(t.tg.to(t.editor.id).some((message) => message.text?.startsWith(`${M.byAdmin}\n`))).toBe(true);
  });

  it("lets an admin try a colleague's failed request again", async () => {
    const t = await requested({ setup: (app) => app.claude.fail("understand", "unavailable") });
    expect(await run(t, { do: "retry", jobId: 1 }, { as: t.admin })).toMatchObject({ done: true });
    await t.app.settled();
    expect(stateOf(t)).toBe("proposed");
  });
});

describe("the previews a person has before them", () => {
  it("are the newest previews of their own requests that wait at one", async () => {
    const t = await previewed({ env: ONE_SIZE });
    const rev = t.store.getJob(1)?.specRev;
    expect(shownPreviews(deps(t), t.editor.id)).toEqual(new Map([[1, rev]]));
    expect(shownPreviews(deps(t), t.admin.id).size).toBe(0);

    await t.tg.press(t.editor, t.preview, B.approve);
    await t.app.settled();
    expect(shownPreviews(deps(t), t.editor.id).size).toBe(0);
  });
});

describe("a text-only request and the templates", () => {
  it("is offered only the templates that need no picture, and takes no other", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    t.tg.open(t.editor);
    await t.app.engine.fromText(t.editor.id, t.editor.id, "قول مأثور", "quote");
    await t.app.settled();
    expect(await t.app.engine.showTemplates(1)).toBe(true);
    expect(datas(last(t))).toEqual(["j:1:set:quote", "j:1:set:text", "j:1:back"]);
    expect(await t.app.engine.chooseTemplate(1, "news", t.editor.id)).toBe(false);
    expect(stateOf(t)).toBe("proposed");
  });
});
