import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { JobSpec, MediaItem, TemplateManifest } from "@relspot/core";
import { type Bot, type Context, InlineKeyboard, InputFile } from "grammy";
import type { Message } from "grammy/types";
import type { AppDeps } from "./app.ts";
import { inputName } from "./job-files.ts";
import { M } from "./messages.ts";
import { answerIn, isGroup } from "./places.ts";
import type { SignatureKind, Store } from "./store/store.ts";
import { DownloadError, type TelegramFiles } from "./telegram-files.ts";

/**
 * A template's signature: what the team keeps for it and the bot puts in everything made in
 * it. Its sound, which is always the same one, and the ground it moves over where the request
 * brought no picture and no clip.
 */
export type Signature = Partial<Record<SignatureKind, { file: string; seconds: number }>>;

/** What the signature's files are called in the description of a job. */
export const SIGNATURE_ID: Record<SignatureKind, string> = {
  sound: "signature-sound",
  ground: "signature-ground",
};
const KIND_OF = new Map(Object.entries(SIGNATURE_ID).map(([kind, id]) => [id, kind as SignatureKind]));

export const signatureOf = (store: Store, templateId: string): Signature =>
  Object.fromEntries(
    store.signatures(templateId).map(({ kind, file, seconds }) => [kind, { file, seconds }]),
  );

export const signatureMedia = (kind: SignatureKind, { file }: { file: string }): MediaItem => ({
  id: SIGNATURE_ID[kind],
  kind: kind === "sound" ? "audio" : "video",
  file,
});

/** Puts the files of the signature that a job names into its input folder. */
export async function layOutSignature(dir: string, spec: JobSpec, store: Store): Promise<void> {
  const [piece] = spec.pieces;
  for (const { id, file } of spec.media) {
    const kind = KIND_OF.get(id);
    if (kind === undefined || piece === undefined) continue;
    const target = path.join(dir, "input", file);
    if (existsSync(target)) continue;
    const bytes = store.signatureBytes(piece.templateId, kind);
    if (bytes === undefined) throw new Error(`the ${kind} of "${piece.templateId}" is not kept`);
    await mkdir(path.dirname(target), { recursive: true });
    const temp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(temp, bytes);
      await rename(temp, target);
    } finally {
      await rm(temp, { force: true });
    }
  }
}

const MB = 1024 * 1024;
/** Every backup of the database carries them, so they are not any file. */
const MOST_BYTES: Record<SignatureKind, number> = { sound: 20 * MB, ground: 40 * MB };
/** A ground is drawn slower where a text takes longer than it lasts: from a shorter one it would show. */
const LEAST_GROUND_SEC = 6;
/** What ends before the news is there is a noise, and not a signature. */
const LEAST_SOUND_SEC = 3;
const MOST_SEC = 60;
/** After the command alone the files that follow are for it, for this long. */
const WAIT_MS = 5 * 60_000;

/** The sound or the video a message holds. */
function heldBy(
  msg: Message | undefined,
):
  | { kind: SignatureKind; fileId: string; bytes: number; mime: string | null; name: string | null }
  | undefined {
  const file = msg?.audio ?? msg?.video ?? msg?.document;
  if (file === undefined) return undefined;
  const mime = file.mime_type ?? null;
  const name = file.file_name ?? null;
  const ending = inputName("x", mime, name).split(".").at(-1) ?? "";
  const sound =
    msg?.audio !== undefined ||
    ["mp3", "m4a", "aac", "wav", "ogg", "oga", "opus", "flac", "aif", "aiff"].includes(ending);
  const video = msg?.video !== undefined || ["mp4", "mov", "m4v", "webm", "mkv"].includes(ending);
  if (!sound && !video) return undefined;
  return { kind: sound ? "sound" : "ground", fileId: file.file_id, bytes: file.file_size ?? 0, mime, name };
}

/**
 * /signature, an admin's: as the caption of a sound or a video, or as the answer to one, it
 * keeps the file for the template that has a signature; by itself it shows what is kept, and
 * takes the files that come next: an iPhone sends what is written under a file as a message of
 * its own, ahead of it. Registered before every other command, for any of them ends the wait.
 */
export function registerSignature(
  bot: Bot,
  deps: Pick<AppDeps, "store" | "clock" | "config" | "log" | "renderer">,
  files: TelegramFiles,
  limitBytes: number,
): void {
  const { store, clock, config, log, renderer } = deps;
  const isAdmin = (id: number): boolean => config.adminIds.includes(id);
  /** The admins whose next files are for a signature: which template's, and until when. */
  const waiting = new Map<number, { words: string; until: number }>();
  const signed = (): TemplateManifest[] =>
    renderer.templates().flatMap(({ manifest }) => (manifest.sound === undefined ? [] : [manifest]));

  /** The template meant: by its name or its id, or the only one there is. */
  function meant(words: string): TemplateManifest | undefined {
    const all = signed();
    const called = words.trim().replace(/^[«"]|[»"]$/gu, "");
    return called === "" && all.length === 1
      ? all[0]
      : all.find(({ id, name }) => id === called.toLowerCase() || name === called);
  }

  function listed(): { text: string; keyboard: InlineKeyboard } {
    const keyboard = new InlineKeyboard();
    const shown = signed().map(({ id, name }) => {
      const kept = signatureOf(store, id);
      for (const kind of ["sound", "ground"] as const) {
        if (kept[kind] === undefined) continue;
        keyboard
          .text(M.signatureShow(kind, name), `sig:${id}:${kind}:show`)
          .text(M.signatureDelete(kind), `sig:${id}:${kind}:delete`)
          .row();
      }
      return { name, sound: kept.sound?.seconds, ground: kept.ground?.seconds };
    });
    return { text: M.signatures(shown), keyboard };
  }

  async function keep(ctx: Context, msg: Message, by: number, words: string): Promise<void> {
    const held = heldBy(msg);
    const template = meant(words);
    if (template === undefined) {
      await ctx.reply(M.signatureWhose(signed().map(({ name }) => name)));
      return;
    }
    if (held === undefined) {
      await ctx.reply(M.signatureHow);
      return;
    }
    const { kind } = held;
    const most = Math.min(limitBytes, MOST_BYTES[kind]);
    if (held.bytes > most) {
      await ctx.reply(M.signatureTooBig(kind, Math.floor(most / MB)));
      return;
    }
    const dir = path.join(config.dataDir, "jobs", `signature-${randomBytes(6).toString("hex")}`);
    try {
      const file = inputName("signature", held.mime, held.name);
      const target = path.join(dir, "input", file);
      await mkdir(path.dirname(target), { recursive: true });
      await files.fetch(held.fileId, target);
      const item: MediaItem = { id: "signature", kind: kind === "sound" ? "audio" : "video", file };
      const [read] = await renderer.scout(dir, [item], { soundOnly: true });
      if (read?.ok !== true || read.kind === "image") {
        await ctx.reply(M.signatureUnread(kind));
        return;
      }
      const least = kind === "sound" ? LEAST_SOUND_SEC : LEAST_GROUND_SEC;
      if (read.durationSec < least || read.durationSec > MOST_SEC) {
        await ctx.reply(M.signatureLength(kind, least, MOST_SEC));
        return;
      }
      const bytes = await readFile(target);
      const sum = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
      const kept = { file: inputName(`signature-${sum}`, held.mime, held.name), seconds: read.durationSec };
      store.setSignature({ templateId: template.id, kind, ...kept, bytes, by }, clock.now());
      log.info("a template's signature was kept", { templateId: template.id, kind, by, bytes: bytes.length });
      await ctx.reply(M.signatureSaved(kind, template.name, read.durationSec));
    } catch (error) {
      if (!(error instanceof DownloadError)) throw error;
      log.warn("a file for a signature could not be fetched", { code: error.code });
      await ctx.reply(M.signatureUnread(kind));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async function asked(ctx: Context, msg: Message, words: string): Promise<void> {
    const by = ctx.from?.id;
    if (by === undefined || !isAdmin(by)) {
      await answerIn(ctx, M.adminsOnly);
      return;
    }
    if (isGroup(msg.chat.id)) {
      await answerIn(ctx, M.signaturePrivate);
      return;
    }
    const answered = msg.reply_to_message as Message | undefined;
    const source = [msg, answered].find((one) => heldBy(one) !== undefined);
    const template = meant(words);
    if (source !== undefined) await keep(ctx, source, by, words);
    else if (answered !== undefined || msg.text === undefined) await ctx.reply(M.signatureHow);
    else if (words.trim() !== "" && template === undefined)
      await ctx.reply(M.signatureWhose(signed().map(({ name }) => name)));
    else {
      waiting.set(by, { words, until: clock.now() + WAIT_MS });
      const { text, keyboard } = listed();
      await ctx.reply(text, { reply_markup: keyboard });
    }
  }

  bot.on("message", async (ctx, next) => {
    const wait = waiting.get(ctx.from.id);
    if (wait === undefined || isGroup(ctx.chat.id)) return next();
    const { message } = ctx;
    // With words of its own, or with others, it is a request like any other.
    const bare = message.caption === undefined && message.media_group_id === undefined;
    if (clock.now() < wait.until && bare && heldBy(message) !== undefined) {
      // The wait goes on: the other of the two files may follow.
      await keep(ctx, message, ctx.from.id, wait.words);
      return;
    }
    waiting.delete(ctx.from.id);
    await next();
  });
  bot.on("callback_query:data", async (ctx, next) => {
    if (!ctx.callbackQuery.data.startsWith("sig:")) waiting.delete(ctx.from.id);
    await next();
  });
  bot.command("signature", (ctx) => asked(ctx, ctx.msg, ctx.match));
  // Under a file the command is a caption, which is no command to Telegram.
  bot.on("message:caption", async (ctx, next) => {
    const found = /^\/signature(?:@([A-Za-z0-9_]+))?(?:\s+(.*))?$/isu.exec(ctx.message.caption.trim());
    const at = found?.[1];
    if (found === null || (at !== undefined && at.toLowerCase() !== (ctx.me.username ?? "").toLowerCase()))
      return next();
    await asked(ctx, ctx.message, found[2] ?? "");
  });

  bot.callbackQuery(/^sig:([a-z0-9-]+):(sound|ground):(show|delete)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: M.adminsOnly });
      return;
    }
    const [, templateId = "", kind, action] = ctx.match as unknown as [string, string, SignatureKind, string];
    const row = store.signatures(templateId).find((one) => one.kind === kind);
    const again = async (): Promise<void> => {
      const { text, keyboard } = listed();
      await ctx.editMessageText(text, { reply_markup: keyboard });
    };
    if (row === undefined) {
      await ctx.answerCallbackQuery({ text: M.stale });
      await again().catch(() => undefined);
      return;
    }
    if (action === "show") {
      await ctx.answerCallbackQuery();
      const file = new InputFile(store.signatureBytes(templateId, kind) as Buffer, row.file);
      await ctx.replyWithDocument(file);
      return;
    }
    store.deleteSignature(templateId, kind);
    log.info("a template's signature was deleted", { templateId, kind, by: ctx.from.id });
    await again();
    await ctx.answerCallbackQuery();
  });
}
