import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { type Api, InlineKeyboard, InputFile, InputMediaBuilder } from "grammy";
import type { Message } from "grammy/types";
import type { AppDeps } from "../app.ts";
import { ClaudeError } from "../claude/client.ts";
import { isDocument, textOfDocument } from "../documents.ts";
import { driveLinks } from "../drive.ts";
import { B, type IdentityNames, M } from "../messages.ts";
import { PLATFORMS } from "../platforms.ts";
import type { KitReading } from "../renderer-port.ts";
import type { OutletRow } from "../store/store.ts";
import { type TelegramFiles, transferLimits } from "../telegram-files.ts";
import {
  answerOf,
  type FontReading,
  type KitNotice,
  type Lack,
  lacksOf,
  type PictureReading,
  settleAnswer,
} from "./answer.ts";
import { layOutBrand } from "./kit.ts";
import { oneSpelling } from "./names.ts";
import { filesOf, type OutletProfile } from "./profile.ts";
import type { OutletProfileInput } from "./prompts.ts";
import { samplePiece, sampleTemplate } from "./sample.ts";
import type { OutletAnswer } from "./schemas.ts";
import { newSession, type OutletSession, type SessionFile } from "./session.ts";

export type WorkshopDeps = Pick<AppDeps, "config" | "store" | "clock" | "log" | "claude" | "renderer"> & {
  api: Api;
  files: TelegramFiles;
  track(work: Promise<unknown>): void;
  /** A model could not be asked: what the admins have to see to, they are told. */
  askFailed(error: ClaudeError): void;
};

/**
 * Where an admin adds a page to those the team publishes on, or changes one: in their own
 * chat, out of files and words, until the sample drawn of it is as they want it.
 */
export interface Workshop {
  /** Begins a page, or a change to one; or says that another is not finished. */
  open(userId: number, outletId?: number): Promise<"open" | "unfinished" | "gone">;
  /** Takes the session up where it was left. False: there is none. */
  resume(userId: number): Promise<boolean>;
  /** What the admin is at, when what they send now belongs to it. */
  live(userId: number, replyTo?: number): OutletSession | undefined;
  /** A file of a message that belongs to the session. False: it does not. */
  takeFile(msg: Message): Promise<boolean>;
  /** A text that belongs to the session: words about the page, or the word that goes on with it. */
  takeText(userId: number, text: string, replyTo?: number): Promise<boolean>;
  /** Adds words about the page. */
  tell(userId: number, words: string): boolean;
  /** Draws a sample of what the session has. False: there is nothing to draw it of. */
  prepare(userId: number): boolean;
  /** Adds the page as its sample shows it. `rev`: the card whose button was pressed. */
  approve(userId: number, rev?: number): Promise<"done" | "stale" | "lacks" | "gone" | "again">;
  /** Puts the session aside with what it has: what comes next is no part of it. False: there is none. */
  later(userId: number): Promise<boolean>;
  /** Gives the session up. False: there is none. */
  cancel(userId: number): Promise<boolean>;
  /** Takes up what a restart cut off. */
  recover(): void;
  stop(): void;
}

/** What an admin sends this long after they last did something with a page is not for it any more. */
export const SESSION_IDLE_MS = 30 * 60_000;
/** A few words on a picture that say it is the page's: a better logo, say. In the spelling of `oneSpelling`. */
const ON_THE_PAGE = /شعار|لوغو|لوجو|logo|هوي/;
const FEW_WORDS = 60;
const MAX_FILES = 30;
const MB = 1024 * 1024;
/** A logo, a typeface or a picture of a post: one far larger than any of them is not fetched. */
const MAX_BYTES = 50 * MB;
/** As much as is read of one document. */
const MAX_WORDS = 30_000;
const FONT_NAME = /\.(ttf|otf|woff2?)$/i;
const PICTURE_NAME = /\.(jpe?g|png|webp|gif|bmp|tiff?|avif|heic|heif|svg)$/i;
const PICTURE_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/avif": "avif",
  "image/tiff": "tiff",
  "image/bmp": "bmp",
};

/** What a text says that is not about the page, but to the program: as the whole of it. */
const PREPARE = /^(جهز(ها|ه)?( الهويه| العينه)?|ابدا|prepare|hazirla)$/;
const APPROVE = /^(اعتمد(ها|ه)?( المنصه| الهويه)?|اعتماد( المنصه)?|approve|onayla)$/;
const CANCEL = /^(الغ(اء|ها|ي|يها)?( المنصه)?|cancel|iptal)$/;

type Incoming =
  | { kind: "picture" | "font" | "document"; fileId: string; ext: string; name: string | null; bytes: number }
  | undefined;

/** What a message brings for an identity: a picture, a typeface, or a document of words. */
function incomingOf(msg: Message): Incoming {
  if (msg.photo !== undefined && msg.photo.length > 0) {
    const largest = msg.photo.reduce((best, one) =>
      one.width * one.height > best.width * best.height ? one : best,
    );
    return {
      kind: "picture",
      fileId: largest.file_id,
      ext: "jpg",
      name: null,
      bytes: largest.file_size ?? 0,
    };
  }
  // An animation also carries a document.
  if (msg.document === undefined || msg.animation !== undefined) return undefined;
  const { file_id: fileId, file_name: name, mime_type, file_size } = msg.document;
  const mime = mime_type?.toLowerCase() ?? "";
  const file = { fileId, name: name ?? null, bytes: file_size ?? 0 };
  const ext = path
    .extname(name ?? "")
    .slice(1)
    .toLowerCase();
  if (FONT_NAME.test(name ?? "")) return { kind: "font", ext, ...file };
  if (PICTURE_NAME.test(name ?? "")) return { kind: "picture", ext, ...file };
  if (mime in PICTURE_TYPES) return { kind: "picture", ext: PICTURE_TYPES[mime] as string, ...file };
  if (isDocument(name ?? "", mime)) return { kind: "document", ext: ext === "docx" ? ext : "txt", ...file };
  return undefined;
}

/** A text that is nothing but links, or that leads to Drive: of an identity nothing is read behind one. */
export const onlyLinks = (text: string): boolean =>
  (/https?:\/\//.test(text) && withoutLinks(text) === "") || driveLinks(text).length > 0;
const withoutLinks = (text: string): string => text.replace(/https?:\/\/\S+/g, "").trim();

/** What is thrown to leave a sample that nobody waits for any more. */
class GivenUp extends Error {}

export function createWorkshop(deps: WorkshopDeps): Workshop {
  const { config, store, clock, log, api, files, renderer, claude, track } = deps;
  const limit = Math.min(MAX_BYTES, transferLimits(config.telegram.apiRoot).downloadBytes);
  /** Who waits for the rest of what is being sent. */
  const waits = new Map<number, () => void>();
  /** The last album of each admin, and whether it is the page's: its pictures are not told apart. */
  const albums = new Map<number, { group: string; mine: boolean }>();
  /** The samples in the making, by who asked for them. */
  const runs = new Map<number, AbortController>();
  /** One message after the other for each admin: each takes the place of the one before. */
  const turns = new Map<number, Promise<unknown>>();
  let stopped = false;

  const folderOf = (userId: number): string => path.join(config.dataDir, "jobs", `outlet-${userId}`);
  const isAdmin = (userId: number): boolean => config.adminIds.includes(userId);
  const say = (userId: number, text: string): Promise<unknown> => api.sendMessage(userId, text);

  /** The outlet a session changes, while it is there. */
  const targetOf = ({ outletId }: OutletSession): OutletRow | undefined => {
    const row = outletId === null ? undefined : store.outlet(outletId);
    return row?.deletedAt === null ? row : undefined;
  };
  const othersOf = (session: OutletSession): OutletProfile[] =>
    store
      .outlets()
      .filter(({ id }) => id !== session.outletId)
      .map(({ profile }) => profile);

  /** Changes what is kept of the session, if it is still there. */
  function update(userId: number, change: (session: OutletSession) => void): OutletSession | undefined {
    const session = store.outletSession(userId);
    if (session === undefined) return undefined;
    change(session);
    store.saveOutletSession(userId, session);
    return session;
  }

  // ----- the message that carries the buttons

  function inTurn<T>(userId: number, work: () => Promise<T>): Promise<T> {
    const done = (turns.get(userId) ?? Promise.resolve()).then(work, work);
    const quiet = done.catch(() => undefined);
    turns.set(userId, quiet);
    void quiet.then(() => {
      if (turns.get(userId) === quiet) turns.delete(userId);
    });
    return done;
  }

  /** Takes the buttons of an earlier card away; one that says nothing of its own goes with them. */
  async function retire(userId: number, card: OutletSession["card"]): Promise<void> {
    if (card === null) return;
    try {
      if (card.stays) await api.editMessageReplyMarkup(userId, card.id);
      else await api.deleteMessage(userId, card.id);
    } catch (error) {
      log.warn("an earlier card of a page's identity could not be removed", { userId, error });
      if (!card.stays) await api.editMessageReplyMarkup(userId, card.id).catch(() => undefined);
    }
  }

  /** Puts a card at the bottom of the chat, in place of the one before it. */
  const show = (userId: number, text: string, keyboard: InlineKeyboard, stays = false): Promise<void> =>
    inTurn(userId, async () => {
      const sent = await api.sendMessage(userId, text, { reply_markup: keyboard });
      let before: OutletSession["card"] = null;
      const there = update(userId, (session) => {
        before = session.card;
        session.card = { id: sent.message_id, stays };
      });
      // It was given up meanwhile: what was just sent has nothing to do any more.
      await retire(userId, there === undefined ? { id: sent.message_id, stays } : before);
    });

  const cancelButton = (): InlineKeyboard => new InlineKeyboard().text(B.cancel, "o:cancel");
  /** The ways out of a session that waits for the admin. */
  const waysOut = (keyboard = new InlineKeyboard()): InlineKeyboard =>
    keyboard.text(B.laterOutlet, "o:later").text(B.cancel, "o:cancel");

  async function showGathered(userId: number, session: OutletSession): Promise<void> {
    const sent = session.files.filter(({ sha }) => sha === undefined);
    await show(
      userId,
      M.outletGathered({
        pictures: sent.filter(({ kind }) => kind === "picture").length,
        fonts: sent.filter(({ kind }) => kind === "font").map(({ name, file }) => name ?? file),
        documents: session.words.filter((one) => "fileId" in one).length,
        words: session.words.some((one) => "text" in one),
      }),
      waysOut(new InlineKeyboard().text(B.prepareOutlet, "o:prepare").row()),
    );
  }

  /** What files, templates and networks are called, for whoever reads of an identity. */
  const names = (families?: Record<string, string>): IdentityNames => ({
    ...(families === undefined ? {} : { families }),
    templates: Object.fromEntries(renderer.templates().map(({ manifest }) => [manifest.id, manifest.name])),
    networks: Object.fromEntries(Object.values(PLATFORMS).map(({ id, name }) => [id, name])),
  });

  async function showIdentity(userId: number, session: OutletSession): Promise<void> {
    const { shown, present, rev } = session;
    if (shown === null || present === null) return;
    const keyboard = new InlineKeyboard();
    if (shown.lacks.length === 0) keyboard.text(B.approveOutlet, `o:ok:${rev}`).row();
    await show(
      userId,
      M.outletCard(
        {
          profile: shown.profile,
          nameless: shown.lacks.includes("name"),
          said: present.said,
          notices: shown.notices.map(M.outletKitNotice),
          lacks: shown.lacks.map(M.outletLacks),
          remarks: present.remarks,
          change: session.outletId !== null,
        },
        names(shown.families),
      ),
      waysOut(keyboard),
      true,
    );
  }

  // ----- what comes

  function live(userId: number, replyTo?: number): OutletSession | undefined {
    if (stopped || !isAdmin(userId)) return undefined;
    const session = store.outletSession(userId);
    if (session === undefined || session.aside === true) return undefined;
    if (replyTo !== undefined && replyTo === session.card?.id) return session;
    if (clock.now() - session.updatedAt > SESSION_IDLE_MS) return undefined;
    // What they turned to after it has their next message.
    const gathers = store.findCollecting(userId);
    if (gathers !== undefined && gathers.updatedAt > session.updatedAt) return undefined;
    if (store.awaiting(userId, session.updatedAt + 1) !== undefined) return undefined;
    if (replyTo !== undefined && store.jobOfMessage(userId, replyTo) !== undefined) return undefined;
    return session;
  }

  /** Something new came: a sample in the making is given up, and what follows it is waited for. */
  function came(userId: number, change: (session: OutletSession) => void): void {
    runs.get(userId)?.abort();
    update(userId, (session) => {
      change(session);
      session.state = "gathering";
      session.unanswered = true;
      session.rev += 1;
      session.updatedAt = clock.now();
      session.aside = false;
    });
    waitForMore(userId);
  }

  function waitForMore(userId: number): void {
    waits.get(userId)?.();
    waits.set(
      userId,
      clock.after(config.albumWaitMs, () => {
        waits.delete(userId);
        const session = store.outletSession(userId);
        if (session === undefined) return;
        if (session.wanted) prepare(userId);
        else track(gatheredCard(userId, session));
      }),
    );
  }

  async function gatheredCard(userId: number, session: OutletSession): Promise<void> {
    update(userId, (now) => {
      now.unanswered = false;
    });
    await showGathered(userId, session);
  }

  /**
   * Whether a file is the page's or the material of a post: an admin is an editor as well, and
   * news does not wait for a page to be finished. While the page is gathered what comes is for
   * it. Once its sample is there a picture with its text is a post, and so is a clip, unless it
   * answers the page's messages or says that it is the logo.
   */
  function isOfThePage(session: OutletSession, msg: Message, incoming: Incoming): boolean {
    const caption = oneSpelling(msg.caption ?? "");
    return (
      session.state === "gathering" ||
      msg.reply_to_message !== undefined ||
      (incoming !== undefined &&
        (incoming.kind !== "picture" ||
          incoming.ext === "svg" ||
          caption === "" ||
          (caption.length <= FEW_WORDS && ON_THE_PAGE.test(caption))))
    );
  }

  /** The session a file is for. */
  function sessionFor(msg: Message, incoming: Incoming): OutletSession | undefined {
    const userId = msg.chat.id;
    // Nothing else is made of a typeface.
    if (incoming?.kind === "font" && isAdmin(userId)) return store.outletSession(userId);
    const group = msg.media_group_id;
    const known = albums.get(userId);
    const session = live(userId, msg.reply_to_message?.message_id);
    if (group !== undefined && known?.group === group) return known.mine ? session : undefined;
    const mine = session !== undefined && isOfThePage(session, msg, incoming);
    if (group !== undefined) albums.set(userId, { group, mine });
    return mine ? session : undefined;
  }

  async function takeFile(msg: Message): Promise<boolean> {
    const userId = msg.chat.id;
    const incoming = incomingOf(msg);
    const session = sessionFor(msg, incoming);
    if (session === undefined) return false;
    const caption = msg.caption?.trim() ?? "";
    if (incoming === undefined) {
      await say(userId, M.outletFileUnknown);
      return true;
    }
    if (incoming.bytes > limit) {
      await say(userId, M.outletFileTooBig(Math.floor(limit / MB)));
      return true;
    }
    const messageId = msg.message_id;
    const known = [...session.files, ...session.words.filter((one) => "fileId" in one)];
    // Delivered before; when that broke halfway, nobody waits for what follows it.
    if (known.some((one) => one.messageId === messageId)) {
      if (session.unanswered && !waits.has(userId)) waitForMore(userId);
      return true;
    }
    if (known.length >= MAX_FILES) {
      await say(userId, M.outletFull(MAX_FILES));
      return true;
    }
    const { kind, fileId, ext, name } = incoming;
    came(userId, (now) => {
      if (kind === "document") now.words.push({ fileId, name: name ?? `words.${ext}`, messageId });
      else {
        const id = `f${now.files.filter(({ sha }) => sha === undefined).length + 1}`;
        now.files.push({
          id,
          kind,
          file: `${id}.${ext}`,
          name,
          ...(caption === "" ? {} : { caption }),
          compressed: msg.photo !== undefined,
          fileId,
          messageId,
        });
      }
      if (caption !== "") now.words.push({ text: caption });
    });
    return true;
  }

  function tell(userId: number, words: string): boolean {
    const text = words.trim();
    if (text === "" || store.outletSession(userId) === undefined) return false;
    came(userId, (session) => {
      session.words.push({ text: text.slice(0, MAX_WORDS) });
    });
    return true;
  }

  async function takeText(userId: number, text: string, replyTo?: number): Promise<boolean> {
    if (live(userId, replyTo) === undefined) return false;
    const word = oneSpelling(text);
    if (PREPARE.test(word)) {
      if (!prepare(userId)) await say(userId, M.outletEmpty);
      return true;
    }
    if (APPROVE.test(word)) {
      if ((await approve(userId)) === "stale") await say(userId, M.outletNoSample);
      return true;
    }
    if (CANCEL.test(word)) return cancel(userId);
    if (onlyLinks(text)) await say(userId, M.outletNoLinks);
    if (withoutLinks(text) !== "") tell(userId, text);
    return true;
  }

  // ----- a sample

  function prepare(userId: number): boolean {
    const session = store.outletSession(userId);
    if (session === undefined) return false;
    if (session.files.length === 0 && session.words.length === 0 && session.present === null) return false;
    waits.get(userId)?.();
    waits.delete(userId);
    runs.get(userId)?.abort();
    const run = new AbortController();
    runs.set(userId, run);
    update(userId, (now) => {
      now.state = "preparing";
      now.aside = false;
      now.wanted = true;
      now.unanswered = false;
      now.rev += 1;
    });
    track(
      draw(userId, run.signal).finally(() => {
        if (runs.get(userId) === run) runs.delete(userId);
      }),
    );
    return true;
  }

  async function draw(userId: number, signal: AbortSignal): Promise<void> {
    const step = <T>(value: T): T => {
      if (signal.aborted) throw new GivenUp();
      return value;
    };
    const failed = async (text: string): Promise<void> => {
      update(userId, (now) => {
        now.state = "gathering";
      });
      await show(
        userId,
        text,
        new InlineKeyboard().text(B.retry, "o:prepare").row().text(B.cancel, "o:cancel"),
      );
    };
    try {
      await show(userId, M.outletWorking, cancelButton());
      step(undefined);
      const session = await identity(userId, signal);
      step(undefined);
      const pictures = await sample(userId, session.shown?.profile as OutletProfile, signal);
      step(undefined);
      await api.sendChatAction(userId, "upload_photo").catch(() => undefined);
      const [only] = pictures;
      if (pictures.length === 1 && only !== undefined) {
        await api.sendPhoto(userId, new InputFile(only.path), { caption: only.size });
      } else {
        await api.sendMediaGroup(
          userId,
          pictures.map((one) => InputMediaBuilder.photo(new InputFile(one.path), { caption: one.size })),
        );
      }
      step(undefined);
      const ready = update(userId, (now) => {
        now.state = "shown";
      });
      if (ready !== undefined) await showIdentity(userId, ready);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ClaudeError) {
        log.warn("a model gave no identity of a page", { userId, code: error.code, error });
        await failed(M.outletModelDown(error.by ?? config.aiName));
        return;
      }
      log.error("the sample of a page's identity could not be drawn", { userId, error });
      await failed(M.outletNotDrawn);
    }
  }

  /** Brings what was sent into the session's folder. Gives what Telegram did not hand over. */
  async function fetchFiles(
    userId: number,
    session: OutletSession,
    signal: AbortSignal,
  ): Promise<KitNotice[]> {
    const input = path.join(folderOf(userId), "input");
    await mkdir(input, { recursive: true });
    const lost: KitNotice[] = [];
    const bring = async (fileId: string, name: string | null, dest: string): Promise<boolean> => {
      try {
        if (!existsSync(dest)) await files.fetch(fileId, dest);
        return true;
      } catch (error) {
        if (signal.aborted) throw new GivenUp();
        log.warn("a file of a page's identity could not be fetched", { userId, error });
        lost.push({ code: "file_lost", name });
        return false;
      }
    };
    for (const { file, fileId, sha, name } of session.files) {
      const dest = path.join(input, file);
      const kept = sha === undefined ? undefined : store.outletFile(sha);
      if (kept !== undefined) await writeFile(dest, kept);
      else if (fileId !== undefined) await bring(fileId, name, dest);
    }
    for (const [index, one] of session.words.entries()) {
      if (!("fileId" in one)) continue;
      const dest = path.join(input, `words-${one.messageId}`);
      if (!(await bring(one.fileId, one.name, dest))) continue;
      const text = textOfDocument(await readFile(dest), one.name);
      if (signal.aborted) throw new GivenUp();
      if (text === undefined) lost.push({ code: "file_lost", name: one.name });
      update(userId, (now) => {
        now.words[index] = { text: (text ?? "").slice(0, MAX_WORDS) };
      });
    }
    return lost;
  }

  /** What the session's files and words make of the page, and its brand laid out to be drawn in. */
  async function identity(userId: number, signal: AbortSignal): Promise<OutletSession> {
    const folder = folderOf(userId);
    const lost = await fetchFiles(userId, store.outletSession(userId) as OutletSession, signal);
    const session = store.outletSession(userId);
    if (session === undefined || signal.aborted) throw new GivenUp();
    const there = session.files.filter(({ file }) => existsSync(path.join(folder, "input", file)));
    const readings =
      there.length === 0
        ? []
        : await renderer.kit(
            folder,
            there.map(({ id, kind, file }) => ({ id, kind, file })),
          );
    if (signal.aborted) throw new GivenUp();

    const { words, asked, files: sent } = session;
    let { raw, base } = session;
    const nothingSaid = raw === null && session.present === null;
    if (nothingSaid || words.length > asked.words || sent.length > asked.files) {
      base = session.present;
      raw = await ask(userId, session, there, readings, signal);
    }
    const target = targetOf(session);
    const settled = settleAnswer(raw ?? (session.present as OutletAnswer), {
      readings,
      sent: session.files,
      templates: renderer.templates().map(({ manifest }) => manifest.id),
      others: othersOf(session),
      builtin: target?.builtin === true,
      ...(base === null ? {} : { present: base }),
    });
    await layOutBrand(folder, { profile: settled.profile, files: settled.files }, (file) => {
      const at = path.join(folder, file);
      return existsSync(at) ? readFileSync(at) : undefined;
    });
    const ready = signal.aborted
      ? undefined
      : update(userId, (now) => {
          now.raw = raw;
          now.base = base;
          now.asked = { words: words.length, files: sent.length };
          now.present = settled.answer;
          now.shown = {
            profile: settled.profile,
            families: settled.families,
            notices: [...lost, ...settled.notices],
            lacks: settled.lacks,
          };
        });
    if (ready === undefined) throw new GivenUp();
    return ready;
  }

  async function ask(
    userId: number,
    session: OutletSession,
    there: SessionFile[],
    readings: KitReading[],
    signal: AbortSignal,
  ): Promise<OutletAnswer> {
    const pictures: OutletProfileInput["pictures"] = [];
    const fonts: OutletProfileInput["fonts"] = [];
    for (const { id, name, caption, compressed } of there) {
      const reading = readings.find((one) => one.id === id);
      if (reading?.ok !== true) continue;
      const file = { id, name, ...(caption === undefined ? {} : { caption }) };
      if (reading.kind === "font") fonts.push({ ...file, reading: reading as FontReading });
      else {
        const look = await readFile(
          path.join(folderOf(userId), (reading as PictureReading).snapshot),
          "base64",
        );
        pictures.push({
          ...file,
          compressed,
          reading: reading as PictureReading,
          look: { mediaType: "image/jpeg", base64: look },
        });
      }
    }
    const said = session.words.map((one) => ("text" in one ? one.text : "")).map((text) => text.trim());
    const written = (from: number, to?: number): string[] =>
      said.slice(from, to).filter((text) => text !== "");
    if (signal.aborted) throw new GivenUp();
    try {
      const { output, usage } = await claude.outletProfile(
        {
          before: written(0, session.asked.words),
          now: written(session.asked.words),
          pictures,
          fonts,
          templates: renderer.templates().map(({ manifest }) => manifest),
          networks: Object.values(PLATFORMS).map(({ id, name }) => ({ id, name })),
          ...(session.present === null ? {} : { present: session.present }),
        },
        signal,
      );
      store.addOutletUsage(userId, usage, clock.now());
      return output;
    } catch (error) {
      if (error instanceof ClaudeError) {
        store.addOutletUsage(userId, error.usage, clock.now());
        if (!signal.aborted) deps.askFailed(error);
      }
      throw error;
    } finally {
      if (signal.aborted)
        log.info("an identity of a page was given up while a model worked on it", { userId });
    }
  }

  /** Draws a made-up post of the page. */
  async function sample(
    userId: number,
    profile: OutletProfile,
    signal: AbortSignal,
  ): Promise<{ path: string; size: string }[]> {
    const folder = folderOf(userId);
    const templates = renderer.templates();
    const manifest = sampleTemplate(
      profile,
      templates.map((info) => info.manifest),
    );
    const builtin = templates.find((info) => info.builtin);
    if (manifest === undefined || builtin === undefined) throw new Error("there is no template to draw in");
    await copyFile(
      path.join(path.dirname(builtin.dir), "_shared", "sample.jpg"),
      path.join(folder, "input", "sample.jpg"),
    );
    const piece = samplePiece(profile, manifest, config.defaultSizes, "photo");
    const spec = { version: 1, media: [{ id: "photo", kind: "image", file: "sample.jpg" }], pieces: [piece] };
    await writeFile(path.join(folder, "job.json"), `${JSON.stringify(spec, null, 2)}\n`);
    const result = await renderer.render(folder, "preview", { signal });
    if (signal.aborted) throw new GivenUp();
    if (result.failures.length > 0) {
      log.warn("a size of a page's sample could not be drawn", { userId, failures: result.failures });
    }
    if (result.outputs.length === 0) throw new Error("no size of the sample could be drawn");
    return result.outputs.map(({ file, size }) => ({ path: path.join(folder, file), size }));
  }

  // ----- the end of it

  /** The session is over: its folder goes, and its last card has no buttons any more. */
  async function over(userId: number, session: OutletSession): Promise<void> {
    runs.get(userId)?.abort();
    waits.get(userId)?.();
    waits.delete(userId);
    store.dropOutletSession(userId);
    await inTurn(userId, () => retire(userId, session.card));
    await rm(folderOf(userId), { recursive: true, force: true }).catch((error: unknown) =>
      log.warn("the folder of a page's identity could not be removed", { userId, error }),
    );
  }

  async function approve(
    userId: number,
    rev?: number,
  ): Promise<"done" | "stale" | "lacks" | "gone" | "again"> {
    const session = store.outletSession(userId);
    if (session?.shown == null || session.state !== "shown" || (rev !== undefined && rev !== session.rev))
      return "stale";
    const { profile } = session.shown;
    const target = targetOf(session);
    if (session.outletId !== null && target === undefined) {
      await over(userId, session);
      await say(userId, M.outletGone);
      return "gone";
    }
    const lacks: Lack[] = lacksOf(profile, othersOf(session), target?.builtin === true);
    if (lacks.length > 0) {
      await say(userId, lacks.map(M.outletLacks).join("\n"));
      return "lacks";
    }
    const made: Record<string, Buffer> = {};
    for (const name of filesOf(profile)) {
      const file = path.join(folderOf(userId), "brand", name);
      if (!existsSync(file)) {
        // What was shown is not there any more to be kept: it is drawn again, and judged again.
        prepare(userId);
        return "again";
      }
      made[name] = readFileSync(file);
    }
    const version = { profile, files: made, by: userId };
    if (target === undefined) store.addOutlet(version, clock.now());
    else store.changeOutlet(target.id, version, clock.now());
    log.info(target === undefined ? "a page was added" : "a page was changed", {
      name: profile.name,
      by: userId,
    });
    await over(userId, session);
    await say(userId, target === undefined ? M.outletAdded(profile.name) : M.outletChanged(profile.name));
    return "done";
  }

  async function later(userId: number): Promise<boolean> {
    const session = update(userId, (now) => {
      now.aside = true;
      now.unanswered = false;
    });
    if (session === undefined) return false;
    waits.get(userId)?.();
    waits.delete(userId);
    await show(
      userId,
      M.outletAside,
      new InlineKeyboard().text(B.resumeOutlet, "o:resume").text(B.cancel, "o:cancel"),
    );
    return true;
  }

  async function cancel(userId: number): Promise<boolean> {
    const session = store.outletSession(userId);
    if (session === undefined) return false;
    await over(userId, session);
    await say(userId, M.outletCancelled);
    return true;
  }

  return {
    async open(userId, outletId) {
      const earlier = store.outletSession(userId);
      const empty =
        earlier === undefined ||
        (earlier.words.length === 0 && earlier.files.every(({ sha }) => sha !== undefined));
      if (!empty) return "unfinished";
      const outlet = outletId === undefined ? undefined : store.outlet(outletId);
      if (outletId !== undefined && outlet?.deletedAt !== null) return "gone";
      if (earlier !== undefined) await over(userId, earlier);
      // What an earlier one left behind is not this one's.
      await rm(folderOf(userId), { recursive: true, force: true });
      const session = newSession(clock.now());
      if (outlet !== undefined) {
        const ids = new Map(filesOf(outlet.profile).map((file, index) => [file, `k${index + 1}`]));
        session.outletId = outlet.id;
        session.wanted = true;
        session.files = [...ids].map(([file, id]) => ({
          id,
          kind: FONT_NAME.test(file) ? "font" : "picture",
          file: `${id}${path.extname(file)}`,
          name: null,
          compressed: false,
          sha: outlet.files[file] ?? "",
        }));
        session.asked.files = session.files.length;
        session.present = answerOf(outlet.profile, (file) => ids.get(file) ?? "");
      }
      store.saveOutletSession(userId, session);
      await show(userId, M.outletOpened(outlet?.profile.name), waysOut(), true);
      return "open";
    },
    async resume(userId) {
      const session = update(userId, (now) => {
        now.updatedAt = clock.now();
        now.aside = false;
      });
      if (session === undefined) return false;
      if (session.state === "preparing") {
        if (!runs.has(userId)) prepare(userId);
        else await show(userId, M.outletWorking, cancelButton());
      } else if (session.state === "shown") await showIdentity(userId, session);
      else if (session.files.some(({ sha }) => sha === undefined) || session.words.length > 0)
        await showGathered(userId, session);
      else await show(userId, M.outletOpened(targetOf(session)?.profile.name), waysOut(), true);
      return true;
    },
    live,
    takeFile,
    takeText,
    tell,
    prepare,
    approve,
    later,
    cancel,
    recover() {
      for (const userId of store.outletSessionsOpen()) {
        const session = store.outletSession(userId);
        if (session?.state === "preparing") prepare(userId);
        else if (session?.unanswered === true) waitForMore(userId);
      }
    },
    stop() {
      stopped = true;
      for (const cancelWait of waits.values()) cancelWait();
      waits.clear();
      for (const run of runs.values()) run.abort();
    },
  };
}
