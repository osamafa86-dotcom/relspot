import type { Bot, Context } from "grammy";
import type { Message } from "grammy/types";
import type { AppDeps } from "./app.ts";
import { M } from "./messages.ts";
import type { JobRow } from "./store/store.ts";
import { transferLimits } from "./telegram-files.ts";

export type IntakeDeps = Pick<AppDeps, "config" | "store" | "clock" | "log"> & {
  track(work: Promise<unknown>): void;
};

export interface IntakeHooks {
  /** The job has its media and its text. */
  ready(jobId: number): void | Promise<void>;
  /**
   * Lets someone else claim a text (an edit, an answer, a turn of a conversation). False:
   * not claimed. `rawLength` is the message's length as it arrived, before it was trimmed.
   */
  text(ctx: Context, text: string, rawLength: number): Promise<boolean>;
  /**
   * Lets someone else claim a voice message: a conversation that listens. False: not
   * claimed, and it is answered as any file the bot does not take.
   */
  voice?(ctx: Context, voice: { fileId: string; seconds: number; mime: string | null }): Promise<boolean>;
  /**
   * A picture sent while the chat is asked for a new style, with the words that came with
   * it: the reference of that style. It begins no request.
   */
  reference(
    ctx: Context,
    picture: { fileId: string; mime: string | null; fileName: string | null },
    words: string,
  ): Promise<void>;
  /**
   * Whether the disk has room for a new request whose first file is this large; for a clip,
   * with how many seconds it runs.
   */
  admit(inputBytes: number, videoSeconds?: number): Promise<"ok" | "disk_guard" | "over_budget">;
}

export interface Intake {
  /**
   * The text of the chat's gathering request, as a message with that text would give it:
   * the request starts, or waits for the rest when the message was long enough to have
   * been split (`rawLength` is its length as it arrived). False: no request is gathering.
   */
  giveText(chatId: number, text: string, rawLength: number): Promise<boolean>;
  /**
   * The chat's gathering request has a text and still waits: for the rest of a text that
   * Telegram split, or for the rest of its album. The chat's next text belongs to it.
   */
  continues(chatId: number): boolean;
  /** Takes up the requests that were still gathering when the last process ended. */
  recover(): void;
  /** Forgets every wait: what still gathers is taken up at the next start. */
  stop(): void;
}

/** A request holds as many pictures and clips as an album does. */
export const MAX_MEDIA = 10;
/**
 * Telegram cuts a message at 4096 characters, and its desktop app cuts earlier: at a break
 * in the second half of that length. A text this long may be the first part of a longer one.
 */
const MAY_CONTINUE = 2000;
const PICTURE_NAME = /\.(jpe?g|png|webp|gif|bmp|tiff?|avif|heic|heif)$/i;
const CLIP_NAME = /\.(mp4|mov|m4v|webm|mkv|avi|mpe?g|3gp|ts|wmv|flv)$/i;
const MB = 1024 * 1024;
/** A reference picture is looked at, not published: one far larger than a picture is, is not fetched. */
export const REFERENCE_MAX_BYTES = 50 * MB;

/** A picture or a clip, as Telegram describes it when it arrives. */
interface Taken {
  kind: "image" | "video";
  fileId: string;
  fileName: string | null;
  mime: string | null;
  sentAsFile: boolean;
  width: number | null;
  height: number | null;
  bytes: number | null;
  /** How long a clip runs, when Telegram says. */
  seconds: number | null;
}

type Incoming = Taken | { kind: "other" };

function classify(msg: Message): Incoming {
  if (msg.photo !== undefined && msg.photo.length > 0) {
    // Telegram offers a compressed photo in several sizes: the largest is the one to keep.
    const largest = msg.photo.reduce((best, size) =>
      size.width * size.height > best.width * best.height ? size : best,
    );
    return {
      kind: "image",
      fileId: largest.file_id,
      fileName: null,
      mime: "image/jpeg",
      sentAsFile: false,
      width: largest.width,
      height: largest.height,
      bytes: largest.file_size ?? null,
      seconds: null,
    };
  }
  // An animation also carries a document, so it is looked at first.
  const played = msg.animation ?? msg.video;
  if (played !== undefined) {
    return {
      kind: "video",
      fileId: played.file_id,
      fileName: played.file_name ?? null,
      mime: played.mime_type?.toLowerCase() ?? "video/mp4",
      sentAsFile: false,
      width: played.width,
      height: played.height,
      bytes: played.file_size ?? null,
      seconds: played.duration,
    };
  }
  if (msg.video_note !== undefined) {
    // A round note is a square MPEG-4 clip.
    return {
      kind: "video",
      fileId: msg.video_note.file_id,
      fileName: null,
      mime: "video/mp4",
      sentAsFile: false,
      width: msg.video_note.length,
      height: msg.video_note.length,
      bytes: msg.video_note.file_size ?? null,
      seconds: msg.video_note.duration,
    };
  }
  if (msg.document !== undefined) {
    const mime = msg.document.mime_type?.toLowerCase() ?? null;
    const fileName = msg.document.file_name ?? null;
    const named = (pattern: RegExp): boolean => fileName !== null && pattern.test(fileName);
    const kind = mime?.startsWith("video/")
      ? "video"
      : mime?.startsWith("image/")
        ? "image"
        : named(CLIP_NAME)
          ? "video"
          : named(PICTURE_NAME)
            ? "image"
            : undefined;
    if (kind !== undefined) {
      return {
        kind,
        fileId: msg.document.file_id,
        fileName,
        mime,
        sentAsFile: true,
        width: null,
        height: null,
        bytes: msg.document.file_size ?? null,
        seconds: null,
      };
    }
  }
  return { kind: "other" };
}

/** Whether a message brings a picture or a clip, in whatever form it was sent. */
export const bringsMedia = (msg: Message): boolean => classify(msg).kind !== "other";

/**
 * The seconds a clip is taken to run when room is asked for it: what Telegram names, else a
 * second for each megabyte of the file, as footage from a phone weighs about that or more.
 */
function clipSeconds(clip: Taken): number {
  return clip.seconds ?? Math.max(1, Math.ceil((clip.bytes ?? 0) / MB));
}

/** An album sent in answer to "which style": one picture of it is the reference. */
/** How long a picture of an album that was taken as a reference may still come: ten minutes. */
const LATE_PART_MS = 10 * 60_000;

interface Look {
  ctx: Context;
  /** The first picture of it that can be taken. */
  picture?: Taken;
  /** Its words, whichever of its files carried them. */
  words: string;
  /** A picture of it was too large to take. */
  tooBig: boolean;
  cancel(): void;
}

interface Album {
  chatId: number;
  jobId?: number;
  others: number;
  /** Files larger than Telegram hands over. */
  tooBig: number;
  /** The caption of a file that was left out: it is still the text of the rest. */
  text: string;
  /** A file of it was turned away, and its sender was told why. */
  refused: boolean;
  /** The disk had no room for it: the rest of it is turned away without another word. */
  noRoom: boolean;
  cancel(): void;
}

/**
 * Turns messages into requests. A picture or a clip is recorded in its job the moment it
 * arrives; the job starts once it has a text: the caption, or the next text within the
 * waiting time. Media that arrives before the text belongs to the request that text
 * completes. A file larger than Telegram hands to a bot is refused when it arrives.
 * Must be registered after every command and every handler that answers a text itself.
 */
export function registerIntake(bot: Bot, deps: IntakeDeps, hooks: IntakeHooks): Intake {
  const { config, store, clock } = deps;
  const { downloadBytes } = transferLimits(config.telegram.apiRoot);
  const limitMb = Math.floor(downloadBytes / MB);
  const tooBig = (file: Taken): boolean => file.bytes !== null && file.bytes > downloadBytes;
  /** Albums still arriving, by chat and group. */
  const albums = new Map<string, Album>();
  /** Jobs waiting for the rest of a text Telegram split. */
  const waits = new Map<number, () => void>();
  /** Albums that answer "which style", still arriving, by chat and group. */
  const looks = new Map<string, Look>();
  /**
   * The albums that answered "which style" and were taken. Telegram can hand a picture of
   * one over after that: it belongs to the reference, and is no request of its own.
   */
  const taken = new Set<string>();
  const referenceBytes = Math.min(downloadBytes, REFERENCE_MAX_BYTES);
  const referenceMb = Math.floor(referenceBytes / MB);
  const takenAsReference = (file: Incoming): file is Taken =>
    file.kind === "image" && (file.bytes === null || file.bytes <= referenceBytes);

  const busy = (jobId: number): boolean =>
    waits.has(jobId) || [...albums.values()].some((album) => album.jobId === jobId);

  async function start(job: JobRow): Promise<void> {
    waits.get(job.id)?.();
    waits.delete(job.id);
    const moved = store.moveJob(
      job.id,
      "collecting",
      "understanding",
      { actor: `user:${job.ownerId}`, now: clock.now() },
      { pending: null },
    );
    // Only the delivery that moved the job starts it: a repeat finds it gone.
    if (moved) await hooks.ready(job.id);
  }

  /** Nothing more is on its way for the job: start it, or ask once for its text. */
  async function settle(jobId: number): Promise<void> {
    if (busy(jobId)) return;
    const job = store.getJob(jobId);
    if (job?.state !== "collecting") return;
    if (job.editorText !== "") {
      await start(job);
      return;
    }
    if (job.pending !== null) return;
    await bot.api.sendMessage(job.chatId, M.sendText(job.id));
    // The chat's next text is this job's, whatever it was awaited for before. The stamp
    // stays: the waiting time runs from the last picture.
    store.setAwaiting(job.chatId, null);
    store.patchJob(job.id, { pending: { kind: "text" } }, job.updatedAt);
  }

  function waitForMore(jobId: number): void {
    waits.get(jobId)?.();
    waits.set(
      jobId,
      clock.after(config.albumWaitMs, () => {
        waits.delete(jobId);
        deps.track(settle(jobId));
      }),
    );
  }

  /** Ends the wait of a job whose text is overdue. Nothing is said: the editor has moved on. */
  function expired(job: JobRow): boolean {
    if (job.editorText !== "" || clock.now() - job.updatedAt <= config.pendingTextMs) return false;
    store.moveJob(job.id, "collecting", "expired", {
      actor: "bot",
      note: "no text in time",
      now: clock.now(),
    });
    return true;
  }

  /** The chat's job that still gathers, unless its text is overdue: then it expires. */
  function gathering(chatId: number): JobRow | undefined {
    const job = store.findCollecting(chatId);
    return job === undefined || expired(job) ? undefined : job;
  }

  function addText(job: JobRow, piece: string): JobRow {
    const text = job.editorText === "" ? piece : `${job.editorText}\n${piece}`;
    store.patchJob(job.id, { editorText: text }, clock.now());
    return { ...job, editorText: text };
  }

  /**
   * Records a picture or a clip in its job. Gives the job's number; nothing when it was not
   * taken; "no_room" when it would have begun a request the disk has no room for.
   */
  async function takeMedia(
    ctx: Context,
    msg: Message,
    picture: Taken,
  ): Promise<number | "no_room" | undefined> {
    const chatId = msg.chat.id;
    const groupId = msg.media_group_id;
    let job: JobRow | undefined;

    const recorded = store.jobOfMedia(chatId, msg.message_id);
    if (recorded !== undefined) {
      // Delivered before. If its job is still gathering, the first time broke halfway: carry on.
      job = store.getJob(recorded);
      if (job?.state !== "collecting") return undefined;
    } else {
      const ofAlbum = groupId === undefined ? undefined : store.findByMediaGroup(chatId, groupId);
      if (ofAlbum !== undefined && ofAlbum.state !== "collecting") {
        await ctx.reply(M.lateMedia(ofAlbum.id));
        return undefined;
      }
      job = ofAlbum ?? gathering(chatId);
      if (job !== undefined && store.listMedia(job.id).length >= MAX_MEDIA) {
        await ctx.reply(M.tooMany(MAX_MEDIA));
        return undefined;
      }
      if (job === undefined) {
        // Asked before anything of the request is recorded: a refused request leaves no trace.
        const room =
          picture.kind === "video"
            ? await hooks.admit(picture.bytes ?? 0, clipSeconds(picture))
            : await hooks.admit(picture.bytes ?? 0);
        if (room !== "ok") {
          await ctx.reply(room === "disk_guard" ? M.diskFull : M.noRoom);
          return "no_room";
        }
      }
      if (job === undefined) {
        // The editor has moved on: the next text is this request's, not a template's name.
        if (store.awaiting(chatId)?.kind === "name") store.setAwaiting(chatId, null);
        job = store.createJob({
          ownerId: msg.from?.id ?? chatId,
          chatId,
          ...(groupId === undefined ? {} : { mediaGroupId: groupId }),
          now: clock.now(),
        });
      }
      store.addMedia({
        jobId: job.id,
        chatId,
        messageId: msg.message_id,
        kind: picture.kind,
        fileId: picture.fileId,
        file: null,
        fileName: picture.fileName,
        mime: picture.mime,
        sentAsFile: picture.sentAsFile,
        width: picture.width,
        height: picture.height,
        bytes: picture.bytes,
      });
      // Stamps the job: the wait for its text runs from its last file.
      store.patchJob(job.id, {}, clock.now());
    }

    const caption = msg.caption?.trim() ?? "";
    if (caption !== "" && !job.editorText.includes(caption)) addText(job, caption);
    return job.id;
  }

  async function albumDone(key: string): Promise<void> {
    const album = albums.get(key);
    if (album === undefined) return;
    albums.delete(key);
    if (album.tooBig > 0) await bot.api.sendMessage(album.chatId, M.filesTooBig(album.tooBig, limitMb));
    if (album.jobId === undefined) {
      if (!album.refused && album.tooBig === 0) await bot.api.sendMessage(album.chatId, M.unsupportedKind);
      return;
    }
    if (album.others > 0) await bot.api.sendMessage(album.chatId, M.filesSkipped(album.others));
    const job = store.getJob(album.jobId);
    if (album.text !== "" && job?.state === "collecting" && !job.editorText.includes(album.text)) {
      addText(job, album.text);
    }
    await settle(album.jobId);
  }

  /** The album that answers "which style" is whole: its first picture is the reference. */
  async function lookDone(key: string): Promise<void> {
    const look = looks.get(key);
    if (look === undefined) return;
    looks.delete(key);
    taken.add(key);
    clock.after(LATE_PART_MS, () => taken.delete(key));
    if (look.picture !== undefined) await hooks.reference(look.ctx, look.picture, look.words);
    else await look.ctx.reply(look.tooBig ? M.referenceTooBig(referenceMb) : M.styleNeedsPicture);
  }

  /**
   * What is sent while the chat is asked for a new style is the answer: a picture is the
   * reference, and anything else is turned away while the question stays. Nothing of it
   * begins a request.
   */
  async function onLook(ctx: Context, msg: Message, incoming: Incoming): Promise<void> {
    const groupId = msg.media_group_id;
    const words = msg.caption?.trim() ?? "";
    const large = incoming.kind === "image" && !takenAsReference(incoming);
    if (groupId === undefined) {
      // The picture is fetched as work of its own: Telegram's next update is not kept waiting.
      if (takenAsReference(incoming)) deps.track(hooks.reference(ctx, incoming, words));
      else await ctx.reply(large ? M.referenceTooBig(referenceMb) : M.styleNeedsPicture);
      return;
    }
    const key = `${msg.chat.id}:${groupId}`;
    const look: Look = looks.get(key) ?? { ctx, words: "", tooBig: false, cancel: () => {} };
    looks.set(key, look);
    look.cancel();
    look.cancel = clock.after(config.albumWaitMs, () => deps.track(lookDone(key)));
    if (look.words === "") look.words = words;
    if (large) look.tooBig = true;
    if (look.picture === undefined && takenAsReference(incoming)) look.picture = incoming;
  }

  async function onMedia(ctx: Context, msg: Message): Promise<void> {
    // Something said aloud is words, not material for a request.
    if (msg.voice !== undefined && hooks.voice !== undefined) {
      const { file_id: fileId, duration: seconds, mime_type: mime } = msg.voice;
      if (await hooks.voice(ctx, { fileId, seconds, mime: mime ?? null })) return;
    }
    const incoming = classify(msg);
    const groupId = msg.media_group_id;

    // A straggler of an album that was taken as a reference: nothing is made of it.
    if (groupId !== undefined && taken.has(`${msg.chat.id}:${groupId}`)) return;
    const answersStyle =
      store.awaiting(msg.chat.id)?.kind === "style" ||
      (groupId !== undefined && looks.has(`${msg.chat.id}:${groupId}`));
    if (answersStyle) {
      await onLook(ctx, msg, incoming);
      return;
    }

    if (groupId === undefined) {
      if (incoming.kind === "other") {
        await ctx.reply(M.unsupportedKind);
        return;
      }
      if (tooBig(incoming)) {
        await ctx.reply(
          M.fileTooBig(
            limitMb,
            incoming.kind === "video" ? (incoming.sentAsFile ? "clipAsFile" : "clip") : undefined,
          ),
        );
        return;
      }
      const jobId = await takeMedia(ctx, msg, incoming);
      if (typeof jobId === "number") await settle(jobId);
      return;
    }

    // An album arrives as separate messages: each one puts off the moment it counts as whole.
    const key = `${msg.chat.id}:${groupId}`;
    const album: Album = albums.get(key) ?? {
      chatId: msg.chat.id,
      others: 0,
      tooBig: 0,
      text: "",
      refused: false,
      noRoom: false,
      cancel: () => {},
    };
    albums.set(key, album);
    album.cancel();
    album.cancel = clock.after(config.albumWaitMs, () => deps.track(albumDone(key)));
    const leftOut = incoming.kind === "other" || tooBig(incoming);
    if (leftOut && album.text === "") album.text = msg.caption?.trim() ?? "";
    if (incoming.kind === "other") album.others += 1;
    else if (tooBig(incoming)) album.tooBig += 1;
    else if (!album.noRoom) {
      const jobId = await takeMedia(ctx, msg, incoming);
      if (jobId === "no_room") album.noRoom = true;
      if (typeof jobId === "number") album.jobId = jobId;
      else album.refused = true;
    }
  }

  async function onText(ctx: Context, msg: Message, raw: string): Promise<void> {
    if (raw.startsWith("/")) {
      // The commands the bot knows were handled before this: the help lists them.
      await ctx.reply(M.help);
      return;
    }
    const text = raw.trim();
    if (!continues(msg.chat.id) && (await hooks.text(ctx, text, raw.length))) return;
    if (!(await giveText(msg.chat.id, text, raw.length))) await ctx.reply(M.sendMedia);
  }

  /** The chat's gathering job has a text and still waits: for the rest of it, or for its album. */
  function continues(chatId: number): boolean {
    const current = store.findCollecting(chatId);
    return current !== undefined && current.editorText !== "" && busy(current.id);
  }

  async function giveText(chatId: number, text: string, rawLength: number): Promise<boolean> {
    // The rest of a text Telegram split, or a text sent along with an album, belongs to that job.
    const job = continues(chatId) ? store.findCollecting(chatId) : gathering(chatId);
    if (job === undefined) return false;
    const withText = addText(job, text.trim());
    if (rawLength >= MAY_CONTINUE) {
      waitForMore(job.id);
      return true;
    }
    waits.get(job.id)?.();
    waits.delete(job.id);
    if (!busy(job.id)) await start(withText);
    return true;
  }

  bot.on("message", async (ctx) => {
    const msg = ctx.message;
    if (msg.text !== undefined) await onText(ctx, msg, msg.text);
    else await onMedia(ctx, msg);
  });

  return {
    giveText,
    continues,
    recover() {
      for (const job of store.listJobs({ states: ["collecting"] }).reverse()) {
        // What Telegram still holds of the request arrives right after the start: the job
        // gets the usual quiet period before it begins, or is asked for its text.
        if (!expired(job)) waitForMore(job.id);
      }
    },
    stop() {
      for (const album of albums.values()) album.cancel();
      albums.clear();
      for (const look of looks.values()) look.cancel();
      looks.clear();
      for (const cancel of waits.values()) cancel();
      waits.clear();
    },
  };
}
