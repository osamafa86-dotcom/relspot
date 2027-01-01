import { onTestFinished } from "vitest";
import type { Archive } from "../../src/archive.ts";
import type { Draft } from "../../src/claude/schemas.ts";
import type { Drive } from "../../src/drive.ts";
import { B } from "../../src/messages.ts";
import { makeApp, type TestApp } from "./app.ts";
import { FakeClaude } from "./fake-claude.ts";
import { FakeClock } from "./fake-clock.ts";
import { FakeRenderer } from "./fake-renderer.ts";
import type { FakeUser, Sent } from "./fake-telegram.ts";
import { clip, photo } from "./paths.ts";

/** What the fake Claude proposes for a request unless a test scripts something else. */
export const usualDraft: Draft = {
  outcome: "proposal",
  question: null,
  language: "ar",
  templateId: "news",
  sizes: [],
  fields: [
    { key: "category", value: "عاجل" },
    { key: "headline", value: "افتتاح الخط الجديد" },
    { key: "highlight", value: "من المركز إلى المطار" },
  ],
  slideFields: [],
  placements: [],
};

/** The same draft with another headline. */
export const withHeadline = (headline: string, draft: Draft = usualDraft): Draft => ({
  ...draft,
  fields: draft.fields.map((field) => (field.key === "headline" ? { ...field, value: headline } : field)),
});

export const last = (t: TestApp, user: FakeUser = t.editor): Sent => {
  const message = t.tg.to(user.id).at(-1);
  if (!message) throw new Error("nothing was sent");
  return message;
};
export const labels = (message: Sent): string[] => message.buttons.flat().map((button) => button.label);
export const datas = (message: Sent): string[] => message.buttons.flat().map((button) => button.data);
/** The message as it is now. */
export const now = (t: TestApp, message: Sent): Sent => {
  const current = t.tg.to(message.chatId).find((candidate) => candidate.id === message.id);
  if (!current) throw new Error(`message ${message.id} is gone`);
  return current;
};

export interface FlowOptions {
  env?: Record<string, string>;
  /** Runs before the request is sent. */
  setup?: (t: TestApp) => void;
  /** How many pictures the request has. More than one is an album. */
  pictures?: number;
  /** The request's files are clips instead of pictures. */
  clip?: boolean;
  /** The permanent archive, for a bot that has one. */
  archive?: Archive;
  /** The key of the speech-to-text service, for a bot that understands voice messages. */
  voiceKey?: string;
  /** Google Drive, for a bot that has a key to it. */
  drive?: Drive;
}

/** A request sent and worked on until the bot has nothing more to do: its card shows the proposal. */
export async function requested(opts: FlowOptions = {}): Promise<TestApp & { card: Sent }> {
  const t = await makeApp({
    ...(opts.env === undefined ? {} : { env: opts.env }),
    ...(opts.archive === undefined ? {} : { archive: opts.archive }),
    ...(opts.voiceKey === undefined ? {} : { voiceKey: opts.voiceKey }),
  });
  opts.setup?.(t);
  const pictures = opts.pictures ?? 1;
  const send = (extras: { caption?: string; groupId?: string }): Promise<number> =>
    opts.clip === true
      ? t.tg.video(t.editor, { file: clip, seconds: 13, ...extras })
      : t.tg.photo(t.editor, { file: photo, ...extras });
  if (pictures === 1) {
    await send({ caption: "نص الخبر" });
  } else {
    for (let i = 0; i < pictures; i++) {
      await send({ groupId: "album", ...(i === 0 ? { caption: "نص الخبر" } : {}) });
    }
    t.clock.advance(t.config.albumWaitMs);
  }
  await t.app.settled();
  if (opts.clip === true && pictures > 1) await apart(t);
  return { ...t, card: last(t) };
}

/** Several clips sent at once are taken for a montage: asks for a video of each instead. */
export async function apart(t: TestApp): Promise<void> {
  await t.tg.press(t.editor, last(t), B.apart);
  await t.app.settled();
}

/** A montage of clips, begun by its button: what it still has in hand is not waited for. */
export async function begunMontage(
  opts: FlowOptions & { clips?: number; text?: string; renderer?: FakeRenderer } = {},
): Promise<TestApp & { card: Sent }> {
  const t = await makeApp({
    ...(opts.env === undefined ? {} : { env: opts.env }),
    ...(opts.voiceKey === undefined ? {} : { voiceKey: opts.voiceKey }),
    ...(opts.drive === undefined ? {} : { drive: opts.drive }),
    ...(opts.renderer === undefined ? {} : { renderer: opts.renderer }),
  });
  await t.tg.text(t.editor, "/montage");
  for (let i = 0; i < (opts.clips ?? 2); i++) await t.tg.video(t.editor, { file: clip, seconds: 13 });
  if (opts.text !== undefined) await t.tg.text(t.editor, opts.text);
  t.clock.advance(t.config.albumWaitMs);
  await t.app.settled();
  opts.setup?.(t);
  await t.tg.press(t.editor, last(t), B.beginMontage);
  return { ...t, card: last(t) };
}

/** The same, worked on until its stories are offered: the card is the one they are chosen on. */
export async function offeredStories(
  opts: Parameters<typeof begunMontage>[0] = {},
): Promise<TestApp & { card: Sent }> {
  const t = await begunMontage(opts);
  await t.app.settled();
  return { ...t, card: last(t) };
}

/** A montage whose first story was chosen, worked on until the bot has nothing more to do. */
export async function previewedMontage(
  opts: Parameters<typeof begunMontage>[0] = {},
): Promise<TestApp & { card: Sent; preview: Sent }> {
  const t = await offeredStories(opts);
  await t.tg.press(t.editor, t.card, B.story(1));
  await t.app.settled();
  return { ...t, preview: last(t) };
}

/** A request whose proposal was accepted, worked on until the bot has nothing more to do. */
export async function previewed(opts: FlowOptions = {}): Promise<TestApp & { card: Sent; preview: Sent }> {
  const t = await requested(opts);
  await t.tg.press(t.editor, t.card, B.go);
  await t.app.settled();
  return { ...t, preview: last(t) };
}

/** A request whose preview was approved, worked on until the bot has nothing more to do. */
export async function delivered(opts: FlowOptions = {}): Promise<TestApp & { card: Sent; preview: Sent }> {
  const t = await previewed(opts);
  await t.tg.press(t.editor, t.preview, B.approve);
  await t.app.settled();
  return t;
}

/**
 * The process dies and a new one starts: a new bot over the same database, folder and
 * chats, with a Claude and a renderer of its own, and a clock of its own that shows the
 * same time: the timers of the old process died with it. The new bot is started, and
 * stopped when the test ends. What the old one still had in hand is never finished.
 */
export async function restarted(
  old: TestApp,
  opts: { claude?: FakeClaude; renderer?: FakeRenderer; archive?: Archive } = {},
): Promise<TestApp> {
  old.drop();
  const next = await makeApp({
    env: old.env,
    store: old.store,
    dataDir: old.dataDir,
    tg: old.tg,
    clock: new FakeClock(old.clock.now()),
    claude: opts.claude ?? new FakeClaude(),
    renderer: opts.renderer ?? new FakeRenderer(),
    ...(opts.archive === undefined ? {} : { archive: opts.archive }),
  });
  await next.app.start();
  onTestFinished(() => next.app.stop());
  return next;
}

/** The name the helper below saves the style under, and the id the bot gives it. */
export const SAVED_NAME = "بطاقة داكنة";
export const SAVED_ID = "team-1";

/**
 * The request #1 was given a style of its own, delivered with it, and its editor saved
 * that style as a template of the team: `SAVED_NAME`, under the id `SAVED_ID`.
 */
export async function savedStyle(opts: FlowOptions = {}): Promise<TestApp & { card: Sent; preview: Sent }> {
  const t = await previewed({ env: ONE_SIZE, ...opts });
  await t.app.engine.requestStyle(1, { words: "بطاقة داكنة بخط عريض" }, t.editor.id);
  await t.app.settled();
  await t.tg.press(t.editor, last(t), B.approve);
  await t.app.settled();
  const done = t.tg.to(t.editor.id).find((message) => message.text?.startsWith("✅ الطلب #1 "));
  if (done === undefined) throw new Error("the request #1 was not delivered");
  await t.tg.press(t.editor, done, B.saveStyle);
  await t.tg.text(t.editor, SAVED_NAME);
  await t.app.settled();
  if (t.store.teamTemplate(SAVED_ID)?.name !== SAVED_NAME) throw new Error("the style was not saved");
  return t;
}

/** What the bot sent after the proposal's card, in order. */
export const after = (t: TestApp & { card: Sent }): Sent[] =>
  t.tg.to(t.editor.id).filter((message) => message.id > t.card.id);

/** The files the bot sent, in the order it sent them. */
export const documents = (t: TestApp, user: FakeUser = t.editor): Sent[] =>
  t.tg.to(user.id).filter((message) => message.method === "sendDocument");
/** The platform texts the bot sent: each is a message with the one button that does nothing. */
export const posts = (t: TestApp, user: FakeUser = t.editor): Sent[] =>
  t.tg.to(user.id).filter((message) => message.buttons.flat().some((button) => button.data === "n"));

/** One picture in one size: the preview is a single photo message. */
export const ONE_SIZE = { RELSPOT_DEFAULT_SIZES: "1:1" };
