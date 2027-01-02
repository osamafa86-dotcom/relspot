import path from "node:path";
import { SIZES, type SizeId, type SubtitleLook } from "@relspot/core";
import type { JobOutput, JobResult } from "@relspot/renderer";
import { type Api, GrammyError, InlineKeyboard, InputFile, InputMediaBuilder } from "grammy";
import { previewButtons } from "./cards.ts";
import type { Clock } from "./clock.ts";
import { M } from "./messages.ts";
import { addressOf, isGroup, movedTo, notModified } from "./places.ts";
import type { Platform } from "./platforms.ts";
import type { JobRow, Store } from "./store/store.ts";

/** Telegram takes at most this many pictures in one album. */
const ALBUM = 10;

const chunks = <T>(items: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

/** The names of a job's pictures: the size, and the slide when it has several. */
function labelsOf(outputs: JobOutput[]): (pieceId: string, size: string) => string {
  const pieces = [...new Set(outputs.map((output) => output.pieceId))];
  return (pieceId, size) => M.pictureLabel(size, pieces.length > 1 ? pieces.indexOf(pieceId) + 1 : undefined);
}

/**
 * Sends the pictures of a preview as albums of up to ten, one alone as a photo. Under each
 * stands its size. Gives the ids of the messages sent.
 */
export async function sendStills(
  api: Api,
  job: JobRow,
  stills: JobOutput[],
  opts: { dir: string },
): Promise<number[]> {
  const label = labelsOf(stills);
  const picture = (file: string): InputFile => new InputFile(path.join(opts.dir, file));
  const ids: number[] = [];
  for (const group of chunks(stills, ALBUM)) {
    const [single] = group;
    if (group.length === 1 && single !== undefined) {
      const sent = await api.sendPhoto(job.chatId, picture(single.file), {
        ...addressOf(job),
        caption: label(single.pieceId, single.size),
      });
      ids.push(sent.message_id);
      continue;
    }
    const sent = await api.sendMediaGroup(
      job.chatId,
      group.map((output) =>
        InputMediaBuilder.photo(picture(output.file), { caption: label(output.pieceId, output.size) }),
      ),
      addressOf(job),
    );
    ids.push(...sent.map((message) => message.message_id));
  }
  return ids;
}

/** Sends the sheets of a montage's numbered shots as one album, with a caption under the first. */
export async function sendSheets(api: Api, job: JobRow, files: string[], dir: string): Promise<number[]> {
  const picture = (file: string): InputFile => new InputFile(path.join(dir, file));
  const sheets = files.slice(0, ALBUM);
  const [only] = sheets;
  if (only === undefined) return [];
  const caption = M.sheets(job.id);
  if (sheets.length === 1) {
    const sent = await api.sendPhoto(job.chatId, picture(only), { ...addressOf(job), caption });
    return [sent.message_id];
  }
  const sent = await api.sendMediaGroup(
    job.chatId,
    sheets.map((file, index) => InputMediaBuilder.photo(picture(file), index === 0 ? { caption } : {})),
    addressOf(job),
  );
  return sent.map((message) => message.message_id);
}

/**
 * Sends a job's preview pictures, in the order the renderer listed them (piece, then size).
 * One picture goes as a photo with the text and the buttons under it; several go as
 * albums of up to ten, followed by one message that carries the text and the buttons.
 * A clip is previewed as its stills, which go with the pictures, and as one small moving
 * clip, which follows them as a video; the message with the buttons comes last. `shown` says
 * that the pictures are in the chat already, sent while the clip was made.
 * Gives the ids of the messages sent; the buttons are under the last one.
 */
export async function sendPreview(
  api: Api,
  job: JobRow,
  result: JobResult,
  opts: {
    dir: string;
    note?: string;
    lowRes: "none" | "photo" | "file";
    shown?: boolean;
    /** The montage has other stories to choose from. */
    stories?: boolean;
    /** The page it is for, where there are several. */
    outlet?: string | undefined;
    /** There are several, so it can be taken to another. */
    several?: boolean;
    /** What its subtitles are drawn in, when it has some. */
    look?: SubtitleLook | undefined;
  },
): Promise<number[]> {
  const notes = [
    ...(opts.note === undefined ? [] : [opts.note]),
    ...(opts.lowRes === "photo" ? [M.sendAsFile] : opts.lowRes === "file" ? [M.lowResFile] : []),
  ];
  const text = M.preview(job.id, notes, opts.outlet);
  const buttons = previewButtons(job.id, job.specRev, {
    stories: opts.stories === true,
    several: opts.several === true,
    look: opts.look,
  });
  const picture = (file: string): InputFile => new InputFile(path.join(opts.dir, file));

  const pictures = result.outputs.filter((output) => output.kind !== "video");
  const moving = result.outputs.filter((output) => output.kind === "video");
  const [only] = pictures;
  if (result.outputs.length === 1 && only !== undefined) {
    const sent = await api.sendPhoto(job.chatId, picture(only.file), {
      ...addressOf(job),
      caption: text,
      reply_markup: buttons,
    });
    return [sent.message_id];
  }

  const pieces = [...new Set(result.outputs.map((output) => output.pieceId))];
  const ids = opts.shown === true ? [] : await sendStills(api, job, pictures, opts);
  for (const output of moving) {
    const sent = await api.sendVideo(job.chatId, picture(output.file), {
      ...addressOf(job),
      caption: M.previewClip(job.id, pieces.length > 1 ? pieces.indexOf(output.pieceId) + 1 : undefined),
      width: output.width,
      height: output.height,
      ...(output.durationSec === undefined ? {} : { duration: Math.max(1, Math.round(output.durationSec)) }),
      // It plays while it is still arriving.
      supports_streaming: true,
    });
    ids.push(sent.message_id);
  }
  const closing = await api.sendMessage(job.chatId, text, { ...addressOf(job), reply_markup: buttons });
  ids.push(closing.message_id);
  return ids;
}

/** The name a delivered file carries: the job, the piece and the size, so that a folder of them sorts itself. */
export function finalFileName(jobId: number, pieceId: string, size: SizeId, ext: string): string {
  return `relspot-${jobId}-${pieceId}-${SIZES[size].slug}.${ext}`;
}

/**
 * Sends one finished picture or clip as a file: Telegram compresses what is sent as a photo
 * or as a video. `slide` counts from one and is given for albums only. Gives the message's id.
 */
export async function sendFinal(
  api: Api,
  job: JobRow,
  output: JobOutput,
  opts: { dir: string; slide?: number; outlet?: string | undefined },
): Promise<number> {
  const ext = path.extname(output.file).slice(1) || "jpg";
  const name = finalFileName(job.id, output.pieceId, output.size, ext);
  const sent = await api.sendDocument(job.chatId, new InputFile(path.join(opts.dir, output.file), name), {
    ...addressOf(job),
    caption: M.fileCaption(job.id, output.size, opts),
    // Telegram must not look into the file and decide that it is a picture or a video to compress.
    disable_content_type_detection: true,
  });
  return sent.message_id;
}

/**
 * Sends one platform's text: the message is the post and nothing else, ready to copy. The
 * one button under it does nothing; it says where the text goes and how long it is there.
 */
export async function sendPost(
  api: Api,
  job: JobRow,
  platform: Platform,
  text: string,
  outlet?: string,
): Promise<number> {
  const label = M.platformButton(platform.name, platform.count(text), platform.maxChars, outlet);
  const sent = await api.sendMessage(job.chatId, text, {
    ...addressOf(job),
    reply_markup: new InlineKeyboard().text(label, "n"),
    link_preview_options: { is_disabled: true },
  });
  return sent.message_id;
}

/** Sends a text as a file of its own: the lines of a clip, or its SRT. Gives the message's id. */
export async function sendTextFile(
  api: Api,
  job: JobRow,
  file: { name: string; text: string; caption: string },
): Promise<number> {
  const sent = await api.sendDocument(job.chatId, new InputFile(Buffer.from(file.text, "utf8"), file.name), {
    ...addressOf(job),
    caption: file.caption,
    disable_content_type_detection: true,
  });
  return sent.message_id;
}

/** Telegram lets a bot edit one message about this often before it starts refusing. */
const STATUS_INTERVAL_MS = 1000;
/**
 * In a group it takes about twenty messages and edits a minute from a bot, and the progress of
 * one request must not use them up: the files of another wait for their turn there too.
 */
const GROUP_STATUS_INTERVAL_MS = 4000;

/**
 * A job's one status message, for progress that comes faster than Telegram lets a message
 * change: it is edited at most once a second (in a group every four), and of the texts that came in between only
 * the newest is shown. Progress is worth no failure: an edit Telegram refuses is reported
 * to `onError` and the work goes on. With `onlyEdit` it never writes a message of its own.
 */
export class StatusMessage {
  #api: Api;
  #store: Store;
  #clock: Clock;
  #job: JobRow;
  #messageId: number | null;
  #buttons: InlineKeyboard | undefined;
  #onlyEdit: boolean;
  #onError: ((error: unknown) => void) | undefined;
  #lastAt: number;
  #waiting: string | null = null;
  #cancelTimer: (() => void) | null = null;
  #work: Promise<void> = Promise.resolve();
  #stopped = false;

  constructor(
    api: Api,
    store: Store,
    clock: Clock,
    job: JobRow,
    opts: { buttons?: InlineKeyboard; onlyEdit?: boolean; onError?: (error: unknown) => void } = {},
  ) {
    this.#api = api;
    this.#store = store;
    this.#clock = clock;
    this.#job = job;
    this.#messageId = job.statusMessageId;
    this.#buttons = opts.buttons;
    this.#onlyEdit = opts.onlyEdit ?? false;
    this.#onError = opts.onError;
    // Whoever made the message has only just written it.
    this.#lastAt = clock.now();
  }

  /** Shows this text now, or once enough time has passed since the last change if no newer text came by then. */
  async set(text: string): Promise<void> {
    if (this.#stopped) return;
    const interval = isGroup(this.#job.chatId) ? GROUP_STATUS_INTERVAL_MS : STATUS_INTERVAL_MS;
    const wait = this.#lastAt + interval - this.#clock.now();
    if (wait <= 0) {
      this.#waiting = null;
      await this.#write(text);
      return;
    }
    this.#waiting = text;
    this.#cancelTimer ??= this.#clock.after(wait, () => {
      this.#cancelTimer = null;
      const newest = this.#waiting;
      this.#waiting = null;
      if (newest !== null) void this.#write(newest);
    });
  }

  /** Drops what was waiting to be shown, and waits for a change that is on its way. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#cancelTimer?.();
    this.#cancelTimer = null;
    this.#waiting = null;
    await this.#work;
  }

  #write(text: string): Promise<void> {
    this.#lastAt = this.#clock.now();
    this.#work = this.#work.then(async () => {
      if (this.#stopped) return;
      try {
        await this.#send(text);
      } catch (error) {
        const same = error instanceof GrammyError && notModified(error.description);
        if (!same) this.#onError?.(error);
      }
    });
    return this.#work;
  }

  async #send(text: string): Promise<void> {
    const extra = this.#buttons === undefined ? {} : { reply_markup: this.#buttons };
    if (this.#messageId !== null) {
      try {
        await this.#api.editMessageText(this.#job.chatId, this.#messageId, text, extra);
        return;
      } catch (error) {
        // The group has a new number since, and nothing of what was written under the old one.
        if (movedTo(error) === undefined) throw error;
        this.#job = this.#store.getJob(this.#job.id) ?? this.#job;
        this.#messageId = null;
      }
    }
    if (this.#onlyEdit) return;
    const sent = await this.#api.sendMessage(this.#job.chatId, text, { ...addressOf(this.#job), ...extra });
    this.#messageId = sent.message_id;
    this.#store.patchJob(this.#job.id, { statusMessageId: sent.message_id }, this.#clock.now());
    this.#store.linkMessage(this.#job.chatId, sent.message_id, this.#job.id, "status", this.#job.specRev);
  }
}
