import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { type Api, InlineKeyboard, InputFile } from "grammy";
import { z } from "zod";
import type { AppDeps } from "../app.ts";
import type { Card } from "../cards.ts";
import { jobDir } from "../job-files.ts";
import { B, M } from "../messages.ts";
import { gatheringNotes } from "../montage/gather.ts";
import { addressOf, isGroup } from "../places.ts";
import type { JobRow, NarrationOf, Store, VoiceRow } from "../store/store.ts";
import { VoiceError } from "../voice.ts";
import { leftOut, narrationAsked, scriptOf } from "./asked.ts";
import { compareHeard, type Heard } from "./check.ts";
import { findNames, plainName, spokenPieces, toldNames, wordsOf } from "./pronounce.ts";
import type { Reading, ReadingInput } from "./reading.ts";
import type { Spoken, TimedPiece } from "./speech.ts";

/**
 * voice: nobody knows whose voice is meant. script: there is nothing to read yet, or too much.
 * names: a name's pronunciation is asked for. reading, making: the bot is at work.
 * shown: the sound waits to be approved. failed: no sound could be made.
 * approved, declined: it is settled, and the montage may begin.
 */
const STATES = [
  "voice",
  "script",
  "names",
  "reading",
  "making",
  "shown",
  "failed",
  "approved",
  "declined",
] as const;
type State = (typeof STATES)[number];

const recordSchema = z.object({
  state: z.enum(STATES),
  /** Who asked for it, or for its last change. */
  by: z.number(),
  /** What the editor called the voice. */
  called: z.string(),
  voice: z.number().nullable(),
  script: z.string(),
  /** The script was given as such: nothing in it is an instruction. */
  whole: z.boolean(),
  /** What of the editor's text is not read aloud: the sound says so. */
  left: z.array(z.string()),
  /** What the request was before a voice nobody knows seemed to be asked for in its text. */
  before: z.object({ text: z.string(), rest: z.string(), post: z.boolean() }).nullable(),
  /** The places named in the script that a machine may say wrong. Null: nobody looked yet. */
  names: z.array(z.string()).nullable(),
  /** Of them, those to be read as they are written. */
  asIs: z.array(z.string()),
  /** Grows with each sound that is made. */
  rev: z.number(),
  /** What the bot sent about it: a reply to one of these is about the narration. */
  messages: z.array(z.number()),
  /** The last of them, until the next takes its place: a line of work, a question, or the sound. */
  card: z
    .object({ chatId: z.number(), messageId: z.number(), kind: z.enum(["work", "question", "sound"]) })
    .nullable(),
  sent: z
    .object({
      fileId: z.string(),
      messageId: z.number(),
      bytes: z.number(),
      durationSec: z.number(),
      lines: z.array(z.object({ fromSec: z.number(), toSec: z.number(), text: z.string() })),
    })
    .nullable(),
  failure: z.enum(["auth", "unavailable", "refused"]).nullable(),
});
type Kept = z.infer<typeof recordSchema>;

/** What a conversation is told of a narration. */
export interface NarrationView {
  state: State;
  /** Nothing of the montage is made while it is: somebody has to approve the sound, or do without. */
  open: boolean;
  voice: string | null;
  script: string;
  rev: number;
  /** Names whose pronunciation is asked for. */
  asks: string[];
}

export type NarrationEnd = "begun" | "empty" | "gone" | "stale";

export interface NarrationDesk {
  /**
   * Whether the montage has to wait for a narration. The first time one is asked for in its
   * text, the work on that begins.
   */
  hold(job: JobRow, by: number): Promise<boolean>;
  /** The montage waits for its narration. */
  waits(jobId: number): boolean;
  /** The bot is at work on it: nobody is waited for. */
  atWork(jobId: number): boolean;
  /** A message that may be about a narration: a name, a script. False: it is about something else. */
  text(at: {
    chatId: number;
    text: string;
    by: number;
    repliedTo?: number;
    /** No conversation is there to understand it: what it says is taken by its place. */
    alone?: boolean;
  }): Promise<boolean>;
  approve(jobId: number, rev: number, by: number): Promise<NarrationEnd>;
  decline(jobId: number, by: number): Promise<NarrationEnd>;
  /** Reads the names nobody knows as they are written. */
  asItStands(jobId: number, by: number): Promise<boolean>;
  choose(jobId: number, voiceId: number, by: number): Promise<boolean>;
  again(jobId: number, by: number): Promise<boolean>;
  /** Asks for a narration, or for another text of it, in the words of a conversation. */
  narrate(jobId: number, ask: { voiceIn: string; script: string }, by: number): Promise<"gone" | "started">;
  /** Keeps how names are said, and reads the text again. Undefined: no names were given. */
  say(jobId: number, text: string, by: number): Promise<"gone" | "none" | "kept" | "unclear">;
  /** Takes up what was being made when the last process ended. */
  recover(): void;
  stop(): void;
}

type Deps = Pick<AppDeps, "store" | "clock" | "config" | "log" | "transcriber" | "speaker"> & {
  api: Api;
  track(work: Promise<unknown>): void;
  reading(jobId: number, input: ReadingInput): Promise<Reading>;
  /** Begins the montage, now that nothing holds it. */
  begin(jobId: number, by: number, opts?: { post?: boolean }): Promise<"begun" | "voice" | "empty" | "gone">;
};

/** A reply of fewer words than this is no new script: it is said about the one there is. */
const SCRIPT_WORDS = 6;
/** A few words that want no voice are no text to be read in one. */
const REFUSES = /(?:بدون|بلا|من دون|من غير)\s+(?:ال)?(?:صوت|تعليق)/u;
/** So many messages of a narration are remembered. */
const REMEMBERED = 30;

const read = (store: Store, jobId: number): Kept | undefined => {
  const kept = recordSchema.safeParse(store.narration(jobId));
  return kept.success ? kept.data : undefined;
};

/** The names of the script nobody has said how to read. */
function unknownNames(store: Store, kept: Kept): string[] {
  const known = new Set([...store.pronunciations().map(({ name }) => name), ...kept.asIs].map(plainName));
  return (kept.names ?? []).filter((name) => !known.has(plainName(name)));
}

/** Where the narration of a request stands. Undefined: it has none. */
export function narrationView(store: Store, jobId: number): NarrationView | undefined {
  const kept = read(store, jobId);
  const job = store.getJob(jobId);
  if (kept === undefined || job === undefined) return undefined;
  const { state, script, rev } = kept;
  const settled = state === "approved" || state === "declined";
  return {
    ...{ state, script, rev },
    open: !settled && job.kind === "montage" && (job.state === "collecting" || job.state === "expired"),
    voice: kept.voice === null ? null : (store.voice(kept.voice)?.name ?? null),
    asks: state === "names" ? unknownNames(store, kept) : [],
  };
}

/** The words of the sound as sentences with their times: what a story is told from. */
export function linesOf(words: readonly TimedPiece[]): NarrationOf["lines"] {
  const lines: NarrationOf["lines"] = [];
  let run: TimedPiece[] = [];
  const close = (): void => {
    const [first] = run;
    const last = run.at(-1);
    if (first !== undefined && last !== undefined) {
      const round = (sec: number): number => Math.round(sec * 100) / 100;
      lines.push({
        fromSec: round(first.from),
        toSec: round(last.to),
        text: run.map(({ written }) => written).join(" "),
      });
    }
    run = [];
  };
  for (const word of words) {
    run.push(word);
    if (/[.!?؟؛…]["»”)]*$/.test(word.written) || (run.length >= 12 && /[،,:]$/.test(word.written))) close();
  }
  close();
  return lines;
}

/** The course of a narration, from the words that ask for one to the sound somebody approved. */
export function createNarrationDesk(deps: Deps): NarrationDesk {
  const { store, clock, config, log, api, track, speaker, transcriber } = deps;
  const running = new Map<number, AbortController>();
  let stopped = false;

  const keep = (jobId: number, kept: Kept, patch: Partial<Kept> = {}): Kept => {
    const next = { ...kept, ...patch };
    next.messages = next.messages.slice(-REMEMBERED);
    store.setNarration(jobId, next, clock.now());
    return next;
  };
  const isOpen = (kept: Kept | undefined): kept is Kept =>
    kept !== undefined && kept.state !== "approved" && kept.state !== "declined";
  /** The request, as long as it gathers. */
  const gathers = (jobId: number): JobRow | undefined => {
    const job = store.getJob(jobId);
    return job !== undefined && (job.state === "collecting" || job.state === "expired") ? job : undefined;
  };
  const open = (jobId: number): { job: JobRow; kept: Kept } | undefined => {
    const job = gathers(jobId);
    const kept = read(store, jobId);
    return job !== undefined && job.kind === "montage" && isOpen(kept) ? { job, kept } : undefined;
  };
  /** Whether it would have been a post, had nothing in it asked for a voice: one clip, or pictures. */
  const wasPost = (job: JobRow): boolean => {
    const media = store.listMedia(job.id);
    return (
      gatheringNotes(job)?.kind !== "button" &&
      media.length > 0 &&
      media.every(({ kind, source }) => kind !== "audio" && source === undefined) &&
      media.filter(({ kind }) => kind === "video").length < 2 &&
      store.listDocuments(job.id).length === 0
    );
  };
  const voiceOf = (kept: Kept): VoiceRow | undefined =>
    kept.voice === null ? undefined : store.voice(kept.voice);

  const declineRow = (jobId: number, buttons = new InlineKeyboard()): InlineKeyboard =>
    buttons.text(B.noVoice, `j:${jobId}:novoice`);

  // ----- what the chat shows

  /** Only the newest message can be pressed: the one before loses its buttons, and a line of work goes. */
  async function retire({ card }: Pick<Kept, "card">, text: string): Promise<void> {
    if (card === null) return;
    const { chatId, messageId, kind } = card;
    try {
      if (kind === "work") await api.deleteMessage(chatId, messageId);
      else if (kind === "sound") await api.editMessageCaption(chatId, messageId, { caption: text });
      else await api.editMessageReplyMarkup(chatId, messageId);
    } catch (error) {
      log.warn("an earlier message of a narration could not be changed", { error });
    }
  }

  /** Sends a message of a narration, in place of the one that had its buttons. */
  async function show(
    job: JobRow,
    state: State,
    card: Card,
    signal: AbortSignal,
    patch: Partial<Kept> = {},
  ): Promise<void> {
    signal.throwIfAborted();
    const sent = await api.sendMessage(job.chatId, card.text, {
      ...addressOf(job),
      ...(card.buttons === undefined ? {} : { reply_markup: card.buttons }),
    });
    const before = read(store, job.id);
    if (signal.aborted || before === undefined) {
      // Somebody settled it, or asked for something else, while this was being sent.
      await api.deleteMessage(job.chatId, sent.message_id).catch(() => undefined);
      signal.throwIfAborted();
      return;
    }
    store.linkMessage(job.chatId, sent.message_id, job.id, "status", job.specRev);
    keep(job.id, before, {
      ...patch,
      state,
      messages: [...before.messages, sent.message_id],
      card: {
        chatId: job.chatId,
        messageId: sent.message_id,
        kind: state === "making" ? "work" : "question",
      },
    });
    // The time a montage waits for somebody runs from the last thing it was told.
    store.patchJob(job.id, {}, clock.now());
    await retire(before, M.narrationOld(job.id));
    signal.throwIfAborted();
  }

  const askWhose = (job: JobRow, kept: Kept, signal: AbortSignal): Promise<void> => {
    const voices = store.voices();
    const buttons = new InlineKeyboard();
    for (const voice of voices.slice(0, 20)) buttons.text(voice.name, `j:${job.id}:voice:${voice.id}`).row();
    const text = M.narrationWhose(job.id, kept.called, voices.length);
    return show(job, "voice", { text, buttons: declineRow(job.id, buttons) }, signal);
  };

  // ----- the work

  /** Runs one piece of work on a narration, in place of any that runs for it. */
  function run(jobId: number, work: (signal: AbortSignal) => Promise<void>): void {
    running.get(jobId)?.abort(new Error("superseded"));
    if (stopped) return;
    const control = new AbortController();
    running.set(jobId, control);
    track(
      (async () => {
        try {
          await work(control.signal);
        } catch (error) {
          if (control.signal.aborted) return;
          log.error("a narration could not be made", { jobId, error });
          const now = open(jobId);
          if (now !== undefined)
            await fail(now.job, error instanceof VoiceError ? error.code : "unavailable", control.signal);
        } finally {
          if (running.get(jobId) === control) running.delete(jobId);
        }
      })(),
    );
  }

  const fail = (job: JobRow, code: VoiceError["code"], signal: AbortSignal): Promise<void> =>
    show(
      job,
      "failed",
      {
        text: M.narrationFailed(job.id, code),
        buttons: declineRow(job.id, new InlineKeyboard().text(B.voiceAgain, `j:${job.id}:revoice`).row()),
      },
      signal,
      { failure: code },
    );

  /** From whatever is known to the next thing that is needed: a voice, a script, its names, the sound. */
  function proceed(jobId: number): void {
    const now = open(jobId);
    if (now === undefined) return;
    keep(jobId, now.kept, { state: "reading" });
    run(jobId, async (signal) => {
      const at = open(jobId);
      if (at === undefined) return;
      const { job } = at;
      let { kept } = at;
      if (speaker === undefined) {
        await show(job, "failed", { text: M.narrationOff(jobId), buttons: declineRow(jobId) }, signal);
        return;
      }
      const voice = voiceOf(kept);
      if (voice === undefined) return askWhose(job, kept, signal);
      if (kept.names === null && kept.script.trim() !== "") {
        const found = await reading(job, kept);
        signal.throwIfAborted();
        kept = keep(jobId, read(store, jobId) ?? kept, { ...found, whole: true });
      }
      const ask = async (text: string): Promise<void> =>
        show(job, "script", { text, buttons: declineRow(jobId) }, signal, { names: null });
      if (wordsOf(kept.script).length === 0) return ask(M.narrationScript(jobId, voice.name));
      const long = kept.script.length;
      if (long > config.voice.speechMaxChars) {
        return ask(M.narrationLong(jobId, long, config.voice.speechMaxChars));
      }
      const asks = unknownNames(store, kept);
      if (asks.length > 0) {
        const buttons = declineRow(jobId, new InlineKeyboard().text(B.readAsIs, `j:${jobId}:asis`).row());
        return show(job, "names", { text: M.narrationNames(jobId, asks), buttons }, signal);
      }
      await make(job, kept, voice, signal);
    });
  }

  /** What of the text is read aloud, and the names in it. Without a model: all of it, and none. */
  async function reading(job: JobRow, kept: Kept): Promise<Pick<Kept, "script" | "names" | "left">> {
    /** What is read where no model said it, and what that leaves out. */
    const unaided = (): Pick<Kept, "script" | "left"> => {
      const script = kept.whole ? kept.script : scriptOf(kept.script);
      return { script, left: kept.whole ? kept.left : (leftOut(kept.script, script) ?? []) };
    };
    try {
      const { script, names } = await deps.reading(job.id, { text: kept.script, whole: kept.whole });
      // The words that are heard are the editor's: an answer with others in it is not used.
      const own = kept.whole ? kept.script : script.trim();
      const left = kept.whole ? kept.left : own === "" ? [] : leftOut(kept.script, own);
      if (left === undefined) {
        log.warn("what was to be read aloud was not the editor's text", { jobId: job.id });
        return { ...unaided(), names: inText(kept.script, names) };
      }
      return { script: own, names: inText(own, names), left };
    } catch (error) {
      log.warn("the names in a narration could not be looked for", { jobId: job.id, error });
      return { ...unaided(), names: null };
    }
  }
  const inText = (script: string, names: readonly string[]): string[] => [
    ...new Map(
      names
        .map((name) => name.trim())
        .filter((name) => findNames(script, [name]).length > 0)
        .map((name) => [plainName(name), name]),
    ).values(),
  ];

  async function make(job: JobRow, before: Kept, voice: VoiceRow, signal: AbortSignal): Promise<void> {
    if (speaker === undefined) return;
    await show(job, "making", { text: M.narrationMaking(job.id, voice.name) }, signal);
    const rev = before.rev + 1;
    const working = keep(job.id, read(store, job.id) ?? before, { rev });
    const dictionary = store.pronunciations();
    const pieces = spokenPieces(working.script, dictionary);
    let best: { spoken: Spoken; heard: Heard | undefined } | undefined;
    // A sound that lacks words is made once more; of two that lack some, the fuller one is shown.
    for (let attempt = 0; attempt < 2; attempt++) {
      const spoken = await speaker.speak(voice.voiceId, pieces, signal);
      const heard = await listened(job, working.script, spoken.sound);
      signal.throwIfAborted();
      const lacks = (one: Heard | undefined): number => one?.missing.join(" ").length ?? 0;
      if (best === undefined || lacks(heard) < lacks(best.heard)) best = { spoken, heard };
      if (lacks(heard) === 0) break;
    }
    if (best === undefined || gathers(job.id) === undefined) return;
    const { spoken, heard } = best;
    const known = new Set(
      findNames(
        working.script,
        dictionary.map(({ name }) => name),
      ).map(({ name }) => name),
    );
    const buttons = new InlineKeyboard().text(B.approveVoice, `j:${job.id}:hear:${rev}`).row();
    const sent = await api.sendAudio(
      job.chatId,
      new InputFile(spoken.sound, `narration-${job.id}-${rev}.mp3`),
      {
        ...addressOf(job),
        title: `#${job.id}`,
        performer: `صوت مولّد · ${voice.name}`,
        duration: Math.max(1, Math.round(spoken.durationSec)),
        caption: M.narrationCard({
          jobId: job.id,
          voice: voice.name,
          agreed: voice.agreed,
          known: [...known],
          left: working.left,
          asIs: working.asIs.filter((name) => findNames(working.script, [name]).length > 0),
          missing: heard?.missing ?? [],
          numbers: heard?.numbers ?? [],
          unread: working.names === null,
          unchecked: heard === undefined,
        }),
        reply_markup: declineRow(job.id, buttons),
      },
    );
    if (signal.aborted) {
      // It was called off while it was being sent: nobody is to approve it.
      await api.deleteMessage(job.chatId, sent.message_id).catch(() => undefined);
      return;
    }
    store.linkMessage(job.chatId, sent.message_id, job.id, "status", job.specRev);
    keep(job.id, read(store, job.id) ?? working, {
      state: "shown",
      rev,
      messages: [...working.messages, sent.message_id],
      card: { chatId: job.chatId, messageId: sent.message_id, kind: "sound" },
      sent: {
        fileId: sent.audio.file_id,
        messageId: sent.message_id,
        bytes: spoken.sound.length,
        durationSec: spoken.durationSec,
        lines: linesOf(spoken.words),
      },
    });
    store.patchJob(job.id, {}, clock.now());
    await retire(working, "");
    log.info("a narration was made", {
      jobId: job.id,
      rev,
      seconds: spoken.durationSec,
      characters: pieces.reduce((sum, piece) => sum + piece.spoken.length, 0),
      missing: heard?.missing.length ?? null,
    });
  }

  /** The sound written out and held against the script. Undefined: nobody could write it out. */
  async function listened(job: JobRow, script: string, sound: Buffer): Promise<Heard | undefined> {
    if (transcriber === undefined) return undefined;
    const dir = path.join(jobDir(config.dataDir, job.id), "work");
    const file = path.join(dir, "narration.mp3");
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(file, sound);
      const { text } = await transcriber.transcribe(file, "audio/mpeg");
      return compareHeard(script, text);
    } catch (error) {
      log.warn("a narration could not be checked", { jobId: job.id, error });
      return undefined;
    } finally {
      await rm(file, { force: true }).catch(() => undefined);
    }
  }

  // ----- what people say to it

  function begin(
    job: JobRow,
    asked: { called: string; voice: number | null; script: string; before?: Kept["before"] },
    by: number,
  ): void {
    const before = read(store, job.id);
    // One that was approved already, of a montage that could not begin yet, is not what is heard.
    store.dropNarration(job.id);
    store.setNarration(
      job.id,
      {
        state: "reading",
        by,
        called: asked.called,
        voice: asked.voice,
        script: asked.script,
        whole: false,
        left: [],
        before: asked.before ?? null,
        names: null,
        asIs: [],
        rev: before?.rev ?? 0,
        messages: before?.messages ?? [],
        card: before?.card ?? null,
        sent: null,
        failure: null,
      } satisfies Kept,
      clock.now(),
    );
    proceed(job.id);
  }

  async function finish(jobId: number, state: "approved" | "declined", by: number): Promise<NarrationEnd> {
    const now = open(jobId);
    if (now === undefined) return "gone";
    running.get(jobId)?.abort(new Error("settled"));
    // Settled before anything is sent: a second press finds it so.
    keep(jobId, now.kept, { state, card: null });
    await retire(
      now.kept,
      state === "approved"
        ? M.narrationApproved(jobId, voiceOf(now.kept)?.name ?? now.kept.called)
        : M.narrationDeclined(jobId),
    );
    if (state === "declined" && now.kept.before !== null) {
      // Most likely nobody had asked for a voice: the text tells who is heard in the footage.
      const { text, rest, post } = now.kept.before;
      const untouched = now.job.editorText === rest;
      store.patchJob(
        jobId,
        {
          ...(untouched ? { editorText: text } : {}),
          ...(untouched && post && wasPost(now.job) ? { kind: "post" } : {}),
        },
        clock.now(),
      );
    }
    const outcome = await deps.begin(jobId, by, { post: true });
    return outcome === "voice" ? "gone" : outcome;
  }

  /** Keeps the names that were told and are in the text, and answers about the others. */
  async function told(
    job: JobRow,
    kept: Kept,
    text: string,
    by: number,
    sure: boolean,
  ): Promise<"none" | "kept" | "unclear"> {
    const names = toldNames(text);
    if (names === undefined) return "none";
    const there = names.filter(({ name }) => findNames(kept.script, [name]).length > 0);
    // «ممتاز جداً» has a mark as well: words of which none is in the text are no names of it.
    if (there.length === 0 && !sure) return "none";
    const answer: string[] = [];
    const saved: string[] = [];
    for (const one of there) {
      if ("lacks" in one) answer.push(M.nameLacks(one.name, one.lacks));
      else {
        store.setPronunciation({ ...one, by }, clock.now());
        saved.push(one.marked === "" ? one.name : one.marked);
      }
    }
    const others = names.filter((name) => !there.includes(name)).map(({ name }) => name);
    if (others.length > 0) answer.push(M.namesNotThere(others));
    if (saved.length > 0) answer.unshift(M.namesSaved(saved));
    const sent = await api.sendMessage(job.chatId, answer.join("\n\n"), addressOf(job));
    store.linkMessage(job.chatId, sent.message_id, job.id, "status", job.specRev);
    const plain = new Set(there.map(({ name }) => plainName(name)));
    const after = keep(job.id, read(store, job.id) ?? kept, {
      messages: [...kept.messages, sent.message_id],
      ...(saved.length > 0 ? { asIs: kept.asIs.filter((name) => !plain.has(plainName(name))) } : {}),
    });
    if (saved.length === 0) return "unclear";
    log.info("the pronunciation of names was kept", { jobId: job.id, names: saved.length, by });
    if (after.state !== "voice" && after.state !== "script") proceed(job.id);
    return "kept";
  }

  function rewrite(job: JobRow, kept: Kept, script: string): void {
    const voices = store.voices();
    const asked = narrationAsked(
      script,
      voices.map(({ name }) => name),
    );
    keep(job.id, kept, {
      ...{ script: asked?.rest ?? script.trim(), whole: true, left: [], names: null },
      // A voice nobody knows is asked about, like one in the request's text.
      ...(asked === undefined
        ? {}
        : { called: asked.called, voice: asked.voice === null ? null : (voices[asked.voice]?.id ?? null) }),
    });
    proceed(job.id);
  }

  return {
    async hold(job, by) {
      const kept = read(store, job.id);
      if (job.kind !== "montage") return false;
      if (kept !== undefined) {
        // In the chat a group has become, nothing of it is to be seen: it is shown anew.
        if (isOpen(kept) && kept.card !== null && kept.card.chatId !== job.chatId && !running.has(job.id)) {
          keep(job.id, kept, { card: null, messages: [] });
          proceed(job.id);
        }
        // Work that ended without a word, while Telegram could not be reached, is taken up again.
        if ((kept.state === "reading" || kept.state === "making") && !running.has(job.id)) proceed(job.id);
        return isOpen(kept);
      }
      const voices = store.voices();
      const asked = narrationAsked(
        job.editorText,
        voices.map(({ name }) => name),
      );
      if (asked === undefined) return false;
      // What asks for the voice is no part of the story.
      store.patchJob(job.id, { editorText: asked.rest }, clock.now());
      begin(
        job,
        {
          called: asked.called,
          voice: asked.voice === null ? null : (voices[asked.voice]?.id ?? null),
          script: asked.rest,
          before:
            asked.voice === null ? { text: job.editorText, rest: asked.rest, post: wasPost(job) } : null,
        },
        by,
      );
      return true;
    },
    waits: (jobId) => open(jobId) !== undefined,
    atWork: (jobId) => running.has(jobId),
    async text({ chatId, text, by, repliedTo, alone = !config.chat.enabled }) {
      const linked = repliedTo === undefined ? undefined : store.jobOfMessage(chatId, repliedTo)?.jobId;
      const jobId = linked ?? (isGroup(chatId) ? undefined : store.findCollecting(chatId)?.id);
      const now = jobId === undefined ? undefined : open(jobId);
      if (now === undefined) return false;
      const { job, kept } = now;
      const answers = repliedTo !== undefined && kept.messages.includes(repliedTo);
      if (repliedTo !== undefined && !answers) return false;
      if ((await told(job, kept, text, by, alone && answers)) !== "none") return true;
      const words = wordsOf(text).length;
      if (words < 15 && REFUSES.test(text)) return false;
      // A conversation understands what is said about a sound, and what is no text for one.
      if (kept.state === "script" && words >= 3 && (answers || alone)) {
        rewrite(job, kept, text);
        return true;
      }
      // Without one a long reply is a new text.
      if (!answers || !alone || words < SCRIPT_WORDS) return false;
      rewrite(job, kept, text);
      return true;
    },
    async approve(jobId, rev, by) {
      const now = open(jobId);
      if (now === undefined) return "gone";
      const { job, kept } = now;
      const { sent } = kept;
      const voice = voiceOf(kept);
      if (kept.state !== "shown" || sent === null || rev !== kept.rev || kept.voice === null) return "stale";
      store.addMedia({
        ...{ jobId, chatId: job.chatId, messageId: sent.messageId, kind: "audio", fileId: sent.fileId },
        ...{ file: null, fileName: `narration-${jobId}.mp3`, mime: "audio/mpeg", sentAsFile: true },
        ...{ width: null, height: null, bytes: sent.bytes },
        narration: { voice: kept.voice, name: voice?.name ?? kept.called, lines: sent.lines },
      });
      log.info("a narration was approved", { jobId, rev, by });
      return finish(jobId, "approved", by);
    },
    decline: (jobId, by) => finish(jobId, "declined", by),
    async asItStands(jobId, by) {
      const now = open(jobId);
      if (now === undefined || now.kept.state !== "names") return false;
      keep(jobId, now.kept, { by, asIs: [...now.kept.asIs, ...unknownNames(store, now.kept)] });
      proceed(jobId);
      return true;
    },
    async choose(jobId, voiceId, by) {
      const now = open(jobId);
      if (now === undefined || store.voice(voiceId) === undefined) return false;
      keep(jobId, now.kept, { by, voice: voiceId });
      proceed(jobId);
      return true;
    },
    async again(jobId, by) {
      const now = open(jobId);
      if (now === undefined || now.kept.state !== "failed") return false;
      keep(jobId, now.kept, { by });
      proceed(jobId);
      return true;
    },
    async narrate(jobId, { voiceIn, script }, by) {
      const job = gathers(jobId);
      if (job === undefined) return "gone";
      if (job.kind !== "montage") store.patchJob(jobId, { kind: "montage" }, clock.now());
      const voices = store.voices();
      const asked = narrationAsked(
        voiceIn,
        voices.map(({ name }) => name),
        true,
      );
      const called = typeof asked?.voice === "number" ? voices[asked.voice] : undefined;
      // Whoever names no voice means the only one there is, or the one whose name they said in passing.
      const passing = voices.filter(({ name }) => findNames(voiceIn, [name]).length > 0);
      const only = asked !== undefined || voices.length > 1 ? undefined : voices[0];
      const named = (called ?? (passing.length === 1 ? passing[0] : undefined) ?? only)?.id;
      const kept = read(store, jobId);
      const text = script.trim();
      if (isOpen(kept)) {
        keep(jobId, kept, {
          by,
          ...(named === undefined ? {} : { voice: named }),
          ...(text === "" ? {} : { script: text, whole: true, left: [], names: null }),
        });
        proceed(jobId);
        return "started";
      }
      begin(
        { ...job, kind: "montage" },
        { called: asked?.called ?? "", voice: named ?? null, script: text === "" ? job.editorText : text },
        by,
      );
      return "started";
    },
    async say(jobId, text, by) {
      const now = open(jobId);
      return now === undefined ? "gone" : told(now.job, now.kept, text, by, true);
    },
    recover() {
      for (const jobId of store.narrated()) {
        const kept = read(store, jobId);
        if (kept?.state === "reading" || kept?.state === "making") proceed(jobId);
      }
    },
    stop() {
      stopped = true;
      for (const control of running.values()) control.abort(new Error("the bot is stopping"));
    },
  };
}
