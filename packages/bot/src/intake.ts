import type { Bot, Context } from "grammy";
import type { Message } from "grammy/types";
import type { AppDeps } from "./app.ts";
import { type Card, gatheringCard, gatheringOverCard } from "./cards.ts";
import { isDocument } from "./documents.ts";
import { driveLinks, withoutDriveLinks } from "./drive.ts";
import { answered, callsBot, isShared, itself, mayAnswer, withoutCall } from "./groups.ts";
import { type Gathered, M } from "./messages.ts";
import {
  canBeApart,
  GATHERING_MS,
  gathered,
  gatheringNotes,
  hasFootage,
  MAX_MEDIA,
  takeFromDrive,
} from "./montage/gather.ts";
import { narrationAsked } from "./narration/asked.ts";
import type { NarrationDesk } from "./narration/desk.ts";
import {
  type Address,
  addressOf,
  answerIn,
  isGroup,
  seatAt,
  seatOf,
  threadOf,
  type Where,
  whereOf,
} from "./places.ts";
import type { JobRow } from "./store/store.ts";
import { transferLimits } from "./telegram-files.ts";

export type IntakeDeps = Pick<AppDeps, "config" | "store" | "clock" | "log" | "drive"> & {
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
  /**
   * What an admin sends for the page they are adding or changing, in their own chat. False:
   * it is none of that, and goes where it always did.
   */
  workshop?: { file(msg: Message): Promise<boolean>; text(msg: Message, text: string): Promise<boolean> };
  /** Holds a montage back whose text asks for a narration, until somebody approved the sound. */
  narration?: Pick<NarrationDesk, "hold" | "waits" | "atWork" | "text">;
}

export interface Intake {
  /**
   * The text of the person's gathering request, as a message with that text would give it:
   * the request starts, or waits for the rest when the message was long enough to have
   * been split (`rawLength` is its length as it arrived). False: no request is gathering.
   * In a group `jobId` names a colleague's request whose text this is.
   */
  giveText(where: Where, text: string, rawLength: number, jobId?: number): Promise<boolean>;
  /**
   * The person's gathering request has a text and still waits: for the rest of a text that
   * Telegram split, or for the rest of its album. Their next text belongs to it.
   */
  continues(where: Where): boolean;
  /**
   * Opens a montage that gathers files and words until it is told to begin; what the person
   * is gathering already becomes one. Gives its number, or why there is none. `words` is
   * what was said with it, `messageId` the message it answers in a group.
   */
  openMontage(
    where: Where,
    opts?: { words?: string; messageId?: number },
  ): Promise<number | "disk_guard" | "over_budget">;
  /**
   * Begins a montage that gathers. "empty": nothing has come that can be shown. "voice": its
   * narration has to be approved first. While something is still on its way it begins as
   * soon as that is here. `post`: a request that turned out to be no montage begins as well.
   */
  begin(jobId: number, by: number, opts?: { post?: boolean }): Promise<"begun" | "voice" | "empty" | "gone">;
  /** A video for each clip instead of a montage of them, while the request still gathers. */
  apart(jobId: number): Promise<boolean>;
  /** Takes up the requests that were still gathering when the last process ended. */
  recover(): void;
  /** Forgets every wait: what still gathers is taken up at the next start. */
  stop(): void;
}

/**
 * Telegram cuts a message at 4096 characters, and its desktop app cuts earlier: at a break
 * in the second half of that length. A text this long may be the first part of a longer one.
 */
const MAY_CONTINUE = 2000;
const PICTURE_NAME = /\.(jpe?g|png|webp|gif|bmp|tiff?|avif|heic|heif)$/i;
const CLIP_NAME = /\.(mp4|mov|m4v|webm|mkv|avi|mpe?g|3gp|ts|wmv|flv)$/i;
const SOUND_NAME = /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac|aiff?|wma)$/i;
const MB = 1024 * 1024;
/** A reference picture is looked at, not published: one far larger than a picture is, is not fetched. */
export const REFERENCE_MAX_BYTES = 50 * MB;

/** A file of a request, as Telegram describes it when it arrives. */
interface Taken {
  /** A sound or a document ("text") has its place in a montage only. */
  kind: "image" | "video" | "audio" | "text";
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
  if (msg.audio !== undefined) {
    return {
      kind: "audio",
      fileId: msg.audio.file_id,
      fileName: msg.audio.file_name ?? null,
      mime: msg.audio.mime_type?.toLowerCase() ?? "audio/mpeg",
      sentAsFile: true,
      width: null,
      height: null,
      bytes: msg.audio.file_size ?? null,
      seconds: msg.audio.duration,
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
        : mime?.startsWith("audio/")
          ? "audio"
          : named(CLIP_NAME)
            ? "video"
            : named(PICTURE_NAME)
              ? "image"
              : named(SOUND_NAME)
                ? "audio"
                : isDocument(fileName ?? "", mime ?? "")
                  ? "text"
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

const isMaterial = (kind: Incoming["kind"]): boolean => kind === "image" || kind === "video";

/** Whether a message brings a picture or a clip, in whatever form it was sent. */
export const bringsMedia = (msg: Message): boolean => !isTalk(msg) && isMaterial(classify(msg).kind);

/** The montage that gathers and that this message of a group answers: by its card, or by a file of it. */
function answeredMontage(store: AppDeps["store"], msg: Message): JobRow | undefined {
  const replied = isGroup(msg.chat.id) ? answered(msg) : undefined;
  if (replied === undefined) return undefined;
  const jobId =
    store.jobOfMessage(msg.chat.id, replied.message_id)?.jobId ??
    store.jobOfMedia(msg.chat.id, replied.message_id);
  const job = jobId === undefined ? undefined : store.getJob(jobId);
  return job?.state === "collecting" && job.kind === "montage" ? job : undefined;
}

/** The montage a file goes to: the one its message answers, else what its sender is gathering. */
function montageFor(store: AppDeps["store"], msg: Message): JobRow | undefined {
  const named = answeredMontage(store, msg);
  if (named !== undefined) return named;
  const by = msg.from?.id ?? msg.chat.id;
  if (isShared(by)) return undefined;
  const own = store.findCollecting(whereOf(msg.chat, threadOf(msg), by));
  return own?.kind === "montage" ? own : undefined;
}

/** Whether a message brings a sound or a document to a montage that gathers. */
export const bringsToMontage = (store: AppDeps["store"], msg: Message): boolean => {
  const { kind } = classify(msg);
  return (kind === "audio" || kind === "text") && montageFor(store, msg) !== undefined;
};

/** In a group: a round note is speech, and a moving picture without a word is a reaction. */
const isTalk = (msg: Message): boolean =>
  isGroup(msg.chat.id) &&
  (msg.video_note !== undefined || (msg.animation !== undefined && (msg.caption ?? "").trim() === ""));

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
  /** What is said of it answers its first file, in a group. */
  address: Address;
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
  /** Montages whose links to Drive are being read. */
  const reading = new Set<number>();
  /** Requests whose last words were long enough to be the first part of a longer text. */
  const split = new Set<number>();
  /** What came of what was sent, for the next card of a montage or for the chat when it begins. */
  const notes = new Map<number, string[]>();
  const note = (jobId: number, text: string): void => {
    notes.set(jobId, [...(notes.get(jobId) ?? []), text]);
  };
  const stopping = new AbortController();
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
    waits.has(jobId) || reading.has(jobId) || [...albums.values()].some((album) => album.jobId === jobId);

  /** Gives whether it began. It does not while its narration waits to be approved. */
  async function start(job: JobRow, by = job.ownerId): Promise<boolean> {
    waits.get(job.id)?.();
    waits.delete(job.id);
    split.delete(job.id);
    if (await hooks.narration?.hold(job, by)) return false;
    const moved = store.moveJob(
      job.id,
      job.state === "expired" ? "expired" : "collecting",
      "understanding",
      { actor: `user:${by}`, now: clock.now() },
      { pending: null },
    );
    const said = notes.get(job.id);
    notes.delete(job.id);
    // Only the delivery that moved the job starts it: a repeat finds it gone.
    if (!moved) return true;
    if (said !== undefined) await bot.api.sendMessage(job.chatId, said.join("\n\n"), addressOf(job));
    await hooks.ready(job.id);
    return true;
  }

  // ----- montages

  /**
   * Puts a card of a montage at the bottom of its chat, in place of the one before: files
   * went on coming below that.
   */
  async function showBelow(job: JobRow, card: Card): Promise<void> {
    const sent = await bot.api.sendMessage(job.chatId, card.text, {
      ...addressOf(job),
      ...(card.buttons === undefined ? {} : { reply_markup: card.buttons }),
    });
    const before = store.getJob(job.id)?.receiptMessageId ?? null;
    store.linkMessage(job.chatId, sent.message_id, job.id, "receipt", job.specRev);
    store.patchJob(job.id, { receiptMessageId: sent.message_id }, job.updatedAt);
    if (before === null) return;
    await bot.api.deleteMessage(job.chatId, before).catch(async (error: unknown) => {
      deps.log.warn("an earlier card of a montage could not be removed", { jobId: job.id, error });
      await bot.api.editMessageReplyMarkup(job.chatId, before).catch(() => undefined);
    });
  }

  /** What a montage has so far, with what begins it. */
  async function showGathered(job: JobRow): Promise<void> {
    const said = notes.get(job.id);
    notes.delete(job.id);
    await showBelow(
      job,
      gatheringCard(gathered(store, job), {
        apart: canBeApart(store, job),
        ...(said === undefined ? {} : { notes: said }),
      }),
    );
  }

  /** Reads the links in a montage's words, records what they lead to, and takes them out of the words. */
  async function readLinks(job: JobRow): Promise<void> {
    const { drive } = deps;
    if (drive === undefined) return;
    const links = driveLinks(job.editorText);
    const read = new Set(links.map((link) => link.id));
    try {
      const outcome = await takeFromDrive(
        { store, drive, limits: config.montage, admit: hooks.admit },
        job.id,
        links,
        stopping.signal,
      );
      const now = store.getJob(job.id);
      if (now?.state !== "collecting") return;
      for (const code of new Set(outcome.troubles)) note(job.id, M.driveTrouble(code, drive.account));
      if (outcome.room !== "ok") note(job.id, outcome.room === "disk_guard" ? M.diskFull : M.noRoom);
      if (outcome.empty) note(job.id, M.driveEmpty);
      if (outcome.left > 0) note(job.id, M.driveLeft(outcome.left));
      if (outcome.others > 0) note(job.id, M.filesSkipped(outcome.others));
      // What could not be read is waited for: the words that came with it do not begin anything yet.
      const waits = outcome.troubles.length > 0 || outcome.room !== "ok";
      store.patchJob(
        job.id,
        {
          // A link that came meanwhile stays, and is read next.
          editorText: withoutDriveLinks(now.editorText, read),
          ...(waits ? { pending: { ...gatheringNotes(now), kind: "button" } } : {}),
        },
        clock.now(),
      );
    } catch (error) {
      // The process is stopping: the links stay where they are, and the next run reads them.
      if (!stopping.signal.aborted) {
        deps.log.error("the links of a montage could not be read", { jobId: job.id, error });
        note(job.id, M.driveTrouble("unavailable", drive.account));
        const text = withoutDriveLinks(store.getJob(job.id)?.editorText ?? "");
        store.patchJob(job.id, { editorText: text, pending: { kind: "button" } }, clock.now());
      }
    } finally {
      reading.delete(job.id);
    }
    if (!stopping.signal.aborted) await settle(job.id);
  }

  /** Nothing more is on its way for a montage: begin it, or show what it has and what it waits for. */
  async function settleMontage(job: JobRow): Promise<void> {
    if (hooks.narration?.waits(job.id)) {
      const said = [...(notes.get(job.id) ?? []), M.narrationWaits(job.id)];
      notes.delete(job.id);
      await bot.api.sendMessage(job.chatId, said.join("\n\n"), addressOf(job));
      return;
    }
    const waits = gatheringNotes(job)?.kind;
    const has = gathered(store, job);
    if (hasFootage(has) && (waits === "begun" || (waits !== "button" && has.text))) {
      await start(job);
      return;
    }
    await showGathered(job);
    if (job.pending !== null) return;
    store.setAwaiting(seatAt(job, job.ownerId), null);
    store.patchJob(job.id, { pending: { kind: "text" } }, job.updatedAt);
  }

  /** Nothing more is on its way for the job: start it, or ask once for its text. */
  async function settle(jobId: number): Promise<void> {
    if (busy(jobId)) return;
    split.delete(jobId);
    let job = store.getJob(jobId);
    if (job?.state !== "collecting") return;
    const links = deps.drive !== undefined && driveLinks(job.editorText).length > 0;
    if (job.kind === "post" && gatheringNotes(job)?.apart !== true) {
      const clips = store.listMedia(job.id).filter((file) => file.kind === "video").length;
      // A narration is laid over what is seen: that is a montage, of one file as well.
      const narrated =
        narrationAsked(
          job.editorText,
          store.voices().map(({ name }) => name),
        ) !== undefined;
      if (clips > 1 || links || narrated) {
        // A request that was asked for its text says anew what it waits for, now that it is a montage.
        store.patchJob(job.id, { kind: "montage", pending: null }, job.updatedAt);
        job = { ...job, kind: "montage", pending: null };
      }
    }
    if (job.kind === "montage") {
      if (!links) return settleMontage(job);
      reading.add(job.id);
      await showBelow(job, { text: M.readingDrive(job.id) });
      deps.track(readLinks(job));
      return;
    }
    if (job.editorText !== "") {
      await start(job);
      return;
    }
    if (job.pending !== null) return;
    const asked = await bot.api.sendMessage(job.chatId, M.sendText(job.id, askedOf(job)), addressOf(job));
    // Whoever answers this message gives the text of this request.
    if (isGroup(job.chatId)) store.linkMessage(job.chatId, asked.message_id, job.id, "status", job.specRev);
    // The owner's next text is this job's, whatever they were awaited for before. The stamp
    // stays: the waiting time runs from the last picture.
    store.setAwaiting(seatAt(job, job.ownerId), null);
    store.patchJob(job.id, { pending: { kind: "text" } }, job.updatedAt);
  }

  /** Who may give a request its text. */
  const askedOf = (job: JobRow): "sender" | "anyone" | "reply" =>
    !isGroup(job.chatId) ? "sender" : isShared(job.ownerId) ? "reply" : "anyone";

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

  /**
   * Ends the wait of a job whose text is overdue, or of a montage nobody has added to for
   * long. Nothing is said of a job without its text: the editor has moved on. What a montage
   * has gathered may be an hour's work: that it waits no more is said, with the button that
   * begins it as it is.
   */
  function expired(job: JobRow): boolean {
    const byButton = gatheringNotes(job)?.kind === "button";
    const byVoice = hooks.narration?.waits(job.id) === true;
    if ((job.editorText !== "" && !byButton && !byVoice) || busy(job.id)) return false;
    if (hooks.narration?.atWork(job.id)) return false;
    const limit =
      job.kind === "montage" ? Math.max(GATHERING_MS, config.pendingTextMs) : config.pendingTextMs;
    if (clock.now() - job.updatedAt <= limit) return false;
    const moved = store.moveJob(job.id, "collecting", "expired", {
      actor: "bot",
      note: job.kind === "montage" ? "nothing more came in time" : "no text in time",
      now: clock.now(),
    });
    const has = gathered(store, job);
    if (moved && job.kind === "montage" && hasFootage(has)) deps.track(sayOver(job, has));
    return true;
  }

  async function sayOver(job: JobRow, has: Gathered): Promise<void> {
    const { text, buttons } = gatheringOverCard(has);
    try {
      const sent = await bot.api.sendMessage(job.chatId, text, { ...addressOf(job), reply_markup: buttons });
      store.linkMessage(job.chatId, sent.message_id, job.id, "status", job.specRev);
    } catch (error) {
      deps.log.warn("nobody could be told that a montage waits no more", { jobId: job.id, error });
    }
  }

  /** The person's job that still gathers, unless its text is overdue: then it expires. */
  function gathering(where: Where): JobRow | undefined {
    const job = store.findCollecting(where);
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
    const ownerId = msg.from?.id ?? chatId;
    const threadId = threadOf(msg);
    const where = whereOf(msg.chat, threadId, ownerId);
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
        await answerIn(ctx, M.lateMedia(ofAlbum.id));
        return undefined;
      }
      if (isShared(ownerId)) {
        // Another of those who hide may have sent the earlier picture: each has its own request.
        for (const earlier of store.listJobs({ ownerId, chatId, states: ["collecting"] })) expired(earlier);
        job = ofAlbum ?? answeredMontage(store, msg);
      } else job = ofAlbum ?? answeredMontage(store, msg) ?? gathering(where);
      if (job !== undefined) {
        const refused = await refusal(job, picture);
        if (refused !== undefined) {
          await answerIn(ctx, refused.text);
          return refused.noRoom ? "no_room" : undefined;
        }
      }
      if (job === undefined) {
        // Asked before anything of the request is recorded: a refused request leaves no trace.
        const room =
          picture.kind === "video"
            ? await hooks.admit(picture.bytes ?? 0, clipSeconds(picture))
            : await hooks.admit(picture.bytes ?? 0);
        if (room !== "ok") {
          await answerIn(ctx, room === "disk_guard" ? M.diskFull : M.noRoom);
          return "no_room";
        }
      }
      if (job === undefined) {
        // The editor has moved on: the next text is this request's, not a template's name.
        if (store.awaiting(where)?.kind === "name") store.setAwaiting(where, null);
        job = store.createJob({
          ownerId,
          chatId,
          threadId,
          ...(isGroup(chatId) ? { replyTo: msg.message_id } : {}),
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

    const caption = captionOf(ctx, msg);
    if (caption !== "" && !job.editorText.includes(caption)) addText(job, caption);
    return job.id;
  }

  /** Why a file cannot join what a request has, if it cannot. */
  async function refusal(job: JobRow, file: Taken): Promise<{ text: string; noRoom: boolean } | undefined> {
    const media = store.listMedia(job.id);
    const clips = [...media, file].filter(({ kind }) => kind === "video").length;
    if (job.kind !== "montage" && (clips < 2 || gatheringNotes(job)?.apart === true)) {
      return media.length < MAX_MEDIA ? undefined : { text: M.tooMany(MAX_MEDIA), noRoom: false };
    }
    const { maxFiles, maxBytes } = config.montage;
    // A document is words, and takes none of the places of the footage.
    if (file.kind === "text") {
      const full = store.listDocuments(job.id).length >= maxFiles;
      return full ? { text: M.montageFull(maxFiles), noRoom: false } : undefined;
    }
    if (media.length >= maxFiles) return { text: M.montageFull(maxFiles), noRoom: false };
    const bytes = media.reduce((sum, { bytes: own }) => sum + (own ?? 0), file.bytes ?? 0);
    if (bytes > maxBytes) return { text: M.montageHeavy(Math.round(maxBytes / MB)), noRoom: false };
    const room = await hooks.admit(bytes);
    return room === "ok" ? undefined : { text: room === "disk_guard" ? M.diskFull : M.noRoom, noRoom: true };
  }

  async function albumDone(key: string): Promise<void> {
    const album = albums.get(key);
    if (album === undefined) return;
    albums.delete(key);
    const tell = (text: string): Promise<unknown> => bot.api.sendMessage(album.chatId, text, album.address);
    if (album.tooBig > 0) await tell(M.filesTooBig(album.tooBig, limitMb));
    if (album.jobId === undefined) {
      if (!album.refused && album.tooBig === 0) await tell(M.unsupportedKind);
      return;
    }
    if (album.others > 0) await tell(M.filesSkipped(album.others));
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
    else await answerIn(look.ctx, look.tooBig ? M.referenceTooBig(referenceMb) : M.styleNeedsPicture);
  }

  /**
   * What a person sends while they are asked for a new style is the answer: a picture is the
   * reference, and anything else is turned away while the question stays. Nothing of it
   * begins a request.
   */
  async function onLook(ctx: Context, msg: Message, incoming: Incoming): Promise<void> {
    const groupId = msg.media_group_id;
    const words = captionOf(ctx, msg);
    const large = incoming.kind === "image" && !takenAsReference(incoming);
    if (groupId === undefined) {
      // The picture is fetched as work of its own: Telegram's next update is not kept waiting.
      if (takenAsReference(incoming)) deps.track(hooks.reference(ctx, incoming, words));
      else await answerIn(ctx, large ? M.referenceTooBig(referenceMb) : M.styleNeedsPicture);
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
    if (!isGroup(msg.chat.id) && (await hooks.workshop?.file(msg))) return;
    const found = classify(msg);
    const forMontage = found.kind === "audio" || found.kind === "text";
    const homeless = forMontage && montageFor(store, msg) === undefined;
    const incoming: Incoming = homeless ? { kind: "other" } : found;
    const groupId = msg.media_group_id;
    const inGroup = isGroup(msg.chat.id);
    // In a group a file the bot does not take is most likely meant for the others there.
    if (inGroup && incoming.kind === "other") return;

    // A straggler of an album that was taken as a reference: nothing is made of it.
    if (groupId !== undefined && taken.has(`${msg.chat.id}:${groupId}`)) return;
    const where = whereOf(msg.chat, threadOf(msg), msg.from?.id ?? msg.chat.id);
    const since = inGroup ? clock.now() - config.pendingTextMs : 0;
    const awaited = store.awaiting(where, since);
    const answersStyle =
      (awaited?.kind === "style" && mayAnswer(store, msg, awaited.jobId)) ||
      (groupId !== undefined && looks.has(`${msg.chat.id}:${groupId}`));
    if (answersStyle) {
      await onLook(ctx, msg, incoming);
      return;
    }

    if (groupId === undefined) {
      if (incoming.kind === "other") {
        await ctx.reply(homeless ? M.montageOnly : M.unsupportedKind);
        return;
      }
      if (tooBig(incoming)) {
        await answerIn(
          ctx,
          M.fileTooBig(
            limitMb,
            incoming.kind === "video" ? (incoming.sentAsFile ? "clipAsFile" : "clip") : undefined,
          ),
        );
        return;
      }
      const jobId = await takeMedia(ctx, msg, incoming);
      if (typeof jobId !== "number") return;
      // Files of a montage come one after another: it says what it has when they have come.
      if (awaitsButton(jobId)) waitForMore(jobId);
      else await settle(jobId);
      return;
    }

    // An album arrives as separate messages: each one puts off the moment it counts as whole.
    const key = `${msg.chat.id}:${groupId}`;
    const album: Album = albums.get(key) ?? {
      chatId: msg.chat.id,
      address: addressOf({ chatId: msg.chat.id, threadId: threadOf(msg), replyTo: msg.message_id }),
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
    if (leftOut && album.text === "") album.text = captionOf(ctx, msg);
    if (incoming.kind === "other") album.others += 1;
    else if (tooBig(incoming)) album.tooBig += 1;
    else if (!album.noRoom) {
      const jobId = await takeMedia(ctx, msg, incoming);
      if (jobId === "no_room") album.noRoom = true;
      if (typeof jobId === "number") album.jobId = jobId;
      else album.refused = true;
    }
  }

  const awaitsButton = (jobId: number): boolean => {
    const job = store.getJob(jobId);
    return job?.kind === "montage" && gatheringNotes(job)?.kind === "button";
  };

  /** A text without the call that makes it the bot's, in a group. */
  const spoken = (ctx: Context, msg: Message, text: string): string =>
    isGroup(msg.chat.id) ? withoutCall(text, itself(ctx).username, config.groupNames) : text.trim();

  const captionOf = (ctx: Context, msg: Message): string => spoken(ctx, msg, msg.caption ?? "");

  /** In a group: the gathering request whose message or picture this one answers, whoever sent it. */
  function repliedRequest(msg: Message): number | undefined {
    const replied = isGroup(msg.chat.id) ? answered(msg) : undefined;
    if (replied === undefined) return undefined;
    const jobId =
      store.jobOfMessage(msg.chat.id, replied.message_id)?.jobId ??
      store.jobOfMedia(msg.chat.id, replied.message_id);
    return jobId !== undefined && store.getJob(jobId)?.state === "collecting" ? jobId : undefined;
  }

  async function onText(ctx: Context, msg: Message, raw: string): Promise<void> {
    if (raw.startsWith("/")) {
      // The commands the bot knows were handled before this: the help lists them.
      await answerIn(ctx, M.help);
      return;
    }
    const text = spoken(ctx, msg, raw);
    if (!isGroup(msg.chat.id) && (await hooks.workshop?.text(msg, text))) return;
    const repliedTo = answered(msg)?.message_id;
    const aboutSound = { chatId: msg.chat.id, text, by: msg.from?.id ?? msg.chat.id };
    if (await hooks.narration?.text({ ...aboutSound, ...(repliedTo === undefined ? {} : { repliedTo }) }))
      return;
    const where = whereOf(msg.chat, threadOf(msg), msg.from?.id ?? msg.chat.id);
    if (await takeLinks(ctx, msg, where, text, raw.length)) return;
    if (!continues(where) && (await hooks.text(ctx, text, raw.length))) return;
    if (await giveText(where, text, raw.length, repliedRequest(msg))) return;
    // Someone the bot waits for, who did not speak to it: most likely they spoke to the others.
    if (isGroup(msg.chat.id) && !callsBot(msg, itself(ctx), config.groupNames)) return;
    const unread = deps.drive === undefined && driveLinks(text).length > 0;
    await answerIn(ctx, unread ? M.driveOff : M.sendMedia);
  }

  /**
   * A message with a link to Drive brings material: it joins what the person is gathering, or
   * begins a montage. False: it has none, or it is about something else.
   */
  async function takeLinks(
    ctx: Context,
    msg: Message,
    where: Where,
    text: string,
    rawLength: number,
  ): Promise<boolean> {
    if (driveLinks(text).length === 0) return false;
    const inGroup = isGroup(msg.chat.id);
    const by = msg.from?.id ?? msg.chat.id;
    const named = repliedRequest(msg);
    const own = isShared(by) ? undefined : gathering(where);
    if (named === undefined && own === undefined) {
      // People of a group send each other links too.
      if (inGroup && !callsBot(msg, itself(ctx), config.groupNames)) return false;
      // An answer to what the bot asked, or a change to a request: the link is part of what is said.
      if (store.awaiting(where, inGroup ? clock.now() - config.pendingTextMs : 0) !== undefined) return false;
      const replied = answered(msg);
      if (replied !== undefined && store.jobOfMessage(msg.chat.id, replied.message_id) !== undefined)
        return false;
    }
    if (deps.drive === undefined) {
      const words = withoutDriveLinks(text);
      const gathers = (named === undefined ? own : store.getJob(named))?.kind === "montage";
      // In the words of a story a link is a part of them: they go where every text goes.
      if (words !== "" && !gathers) return false;
      if (words !== "") await giveText(where, words, rawLength, named);
      await answerIn(ctx, M.driveOff);
      return true;
    }
    if (named !== undefined || own !== undefined) return giveText(where, text, rawLength, named);
    const room = await hooks.admit(0);
    if (room !== "ok") {
      await answerIn(ctx, room === "disk_guard" ? M.diskFull : M.noRoom);
      return true;
    }
    const { chatId, threadId, userId } = seatOf(where);
    const job = store.createJob({
      ownerId: userId,
      chatId,
      threadId,
      kind: "montage",
      ...(inGroup ? { replyTo: msg.message_id } : {}),
      now: clock.now(),
    });
    addText(job, text);
    if (rawLength >= MAY_CONTINUE) waitForMore(job.id);
    else await settle(job.id);
    return true;
  }

  async function openMontage(
    where: Where,
    opts: { words?: string; messageId?: number } = {},
  ): Promise<number | "disk_guard" | "over_budget"> {
    const { chatId, threadId, userId } = seatOf(where);
    let job = isShared(userId) ? undefined : gathering(where);
    if (job === undefined) {
      const room = await hooks.admit(0);
      if (room !== "ok") return room;
      job = store.createJob({
        ownerId: userId,
        chatId,
        threadId,
        kind: "montage",
        ...(isGroup(chatId) ? { replyTo: opts.messageId ?? null } : {}),
        now: clock.now(),
      });
    }
    store.patchJob(job.id, { kind: "montage", pending: { kind: "button" } }, clock.now());
    store.setAwaiting(where, null);
    const words = opts.words?.trim() ?? "";
    if (words !== "") addText(job, words);
    await settle(job.id);
    return job.id;
  }

  async function begin(
    jobId: number,
    by: number,
    { post = false }: { post?: boolean } = {},
  ): Promise<"begun" | "voice" | "empty" | "gone"> {
    const job = store.getJob(jobId);
    if (job === undefined || (job.kind !== "montage" && !(post && job.kind === "post"))) return "gone";
    if (job.state !== "collecting" && job.state !== "expired") return "gone";
    if (reading.has(jobId) || [...albums.values()].some((album) => album.jobId === jobId)) {
      store.patchJob(jobId, { pending: { kind: "begun" } }, clock.now());
      return "begun";
    }
    if (!hasFootage(gathered(store, job))) return "empty";
    return (await start(job, by)) ? "begun" : "voice";
  }

  async function apart(jobId: number): Promise<boolean> {
    const job = store.getJob(jobId);
    if (job?.state !== "collecting" || !canBeApart(store, job)) return false;
    store.patchJob(jobId, { kind: "post", pending: { kind: "text", apart: true } }, clock.now());
    const now = store.getJob(jobId) as JobRow;
    if (now.editorText !== "") {
      if (!busy(jobId)) await start(now);
      return true;
    }
    if (now.receiptMessageId !== null) {
      await bot.api.editMessageText(now.chatId, now.receiptMessageId, M.sendText(jobId, askedOf(now)));
    }
    // The card has become the question for the text. What is said when work begins is a message of its own.
    store.patchJob(jobId, { receiptMessageId: null }, clock.now());
    return true;
  }

  bot.command("montage", async (ctx) => {
    const where = whereOf(ctx.chat, threadOf(ctx.msg), ctx.from?.id ?? ctx.chat.id);
    const words = spoken(ctx, ctx.msg, ctx.match);
    const opened = await openMontage(where, { words, messageId: ctx.msg.message_id });
    if (typeof opened !== "number") await answerIn(ctx, opened === "disk_guard" ? M.diskFull : M.noRoom);
  });

  /**
   * The person's gathering job has a text and still waits: for the rest of it, or for its
   * album. What is said to a montage that waits for its button stands on its own, unless
   * Telegram split it: it can be the word to begin.
   */
  function continues(where: Where): boolean {
    const current = store.findCollecting(where);
    if (current === undefined || current.editorText === "" || !busy(current.id)) return false;
    return !awaitsButton(current.id) || split.has(current.id);
  }

  async function giveText(where: Where, text: string, rawLength: number, jobId?: number): Promise<boolean> {
    // The rest of a text Telegram split, or a text sent along with an album, belongs to that job.
    const named = jobId === undefined ? undefined : store.getJob(jobId);
    const { chatId, threadId } = seatOf(where);
    const colleagues =
      named?.state === "collecting" &&
      named.chatId === chatId &&
      named.threadId === threadId &&
      !expired(named)
        ? named
        : undefined;
    const own = (): JobRow | undefined => {
      if (continues(where)) return store.findCollecting(where);
      // Of several who hide, only a reply shows whose picture a text is for.
      return typeof where !== "number" && isShared(where.userId) ? undefined : gathering(where);
    };
    const job = colleagues ?? own();
    if (job === undefined) return false;
    addText(job, text.trim());
    if (rawLength >= MAY_CONTINUE) split.add(job.id);
    else split.delete(job.id);
    if (rawLength >= MAY_CONTINUE || awaitsButton(job.id)) {
      waitForMore(job.id);
      return true;
    }
    waits.get(job.id)?.();
    waits.delete(job.id);
    await settle(job.id);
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
    openMontage,
    begin,
    apart,
    recover() {
      for (const job of store.listJobs({ states: ["collecting"] }).reverse()) {
        // What Telegram still holds of the request arrives right after the start: the job
        // gets the usual quiet period before it begins, or is asked for its text.
        // One whose narration waits goes on waiting: it was told so.
        if (!expired(job) && hooks.narration?.waits(job.id) !== true) waitForMore(job.id);
      }
    },
    stop() {
      stopping.abort();
      for (const album of albums.values()) album.cancel();
      albums.clear();
      for (const look of looks.values()) look.cancel();
      looks.clear();
      for (const cancel of waits.values()) cancel();
      waits.clear();
    },
  };
}
