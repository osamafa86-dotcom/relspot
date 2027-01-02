import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  cutSec,
  type JobSpec,
  type MediaItem,
  OWN_TEMPLATE_ID,
  SIZES,
  type SizeId,
  type SubtitleLook,
  sceneStarts,
  srtOf,
  type TemplateManifest,
  takes,
} from "@relspot/core";
import {
  JobCancelledError,
  type JobOutput,
  type JobResult,
  type Quality,
  type JobFailure as RenderFailure,
  type RenderProgress,
} from "@relspot/renderer";
import { type Api, GrammyError, HttpError, InlineKeyboard } from "grammy";
import type { FallbackEvent } from "./ai/router.ts";
import type { AppDeps } from "./app.ts";
import { ArchiveError, archiveKeys } from "./archive.ts";
import {
  type Card,
  clipIds,
  cutSummaryCard,
  deliveredCard,
  designingCard,
  failureCard,
  outletMenu,
  proposalCard,
  questionCard,
  readingCard,
  renderingCard,
  storiesCard,
  styleQuestion,
  summaryCard,
  templateMenu,
  whichOutletCard,
  withNote,
} from "./cards.ts";
import { ClaudeError, type ClaudeErrorCode, type StepResult } from "./claude/client.ts";
import type {
  DesignInput,
  EditInput,
  MediaBrief,
  Picture,
  TextsInput,
  UnderstandInput,
} from "./claude/prompts.ts";
import { type Draft, keptDraftSchema } from "./claude/schemas.ts";
import {
  finalFileName,
  StatusMessage,
  sendFinal,
  sendPost,
  sendPreview,
  sendSheets,
  sendStills,
  sendTextFile,
} from "./delivery.ts";
import {
  checkDesign,
  type DesignFile,
  readTemplateFolder,
  removeTemplateFolder,
  type StoredFile,
  textFiles,
  writeTemplateFolder,
  written,
} from "./design-files.ts";
import {
  brandOfJob,
  checkProblems,
  type DesignerBasics,
  designFields,
  loadDesignerBasics,
  REFERENCE_ID,
  STYLE_OF_REFERENCE,
  storedManifest,
} from "./designing.ts";
import { buildJobSpec, completeDraft, forSubtitles, misfit, shownFields } from "./draft.ts";
import { DriveError } from "./drive.ts";
import { ANONYMOUS_ADMIN, memberName } from "./groups.ts";
import { folderBytes, inputName, jobDir, removeJobMedia, shareFile, writeJobSpec } from "./job-files.ts";
import { FINISHED, JOB_STATES, type JobState, MOVES, QUEUED, type Stage } from "./job-states.ts";
import { B, M, type MontageStep, type SubtitleStep } from "./messages.ts";
import { canBeApart } from "./montage/gather.ts";
import { type Footage, MontageStage, storyChosen } from "./montage/stage.ts";
import { CUT_ID } from "./montage/story.ts";
import {
  draftProblems,
  headlineFields,
  type OutletNotice,
  roomFor,
  textProblems,
  withEnd,
} from "./outlets/checks.ts";
import { type Identity, identityOf } from "./outlets/identity.ts";
import { layOutBrand } from "./outlets/kit.ts";
import { outletCalled, outletsAnswered, whichOutlets } from "./outlets/which.ts";
import { addressOf, isGroup, movedTo, seatAt, seatOf, type Where } from "./places.ts";
import { RenderQueue } from "./queue.ts";
import { layOutSignature, signatureOf } from "./signature.ts";
import { Stop } from "./stop.ts";
import type { JobFailure, JobMediaRow, JobRow, OutletRow, StepUsage, Wish } from "./store/store.ts";
import {
  checkTemplateName,
  cleanTemplateName,
  layOutTeamTemplate,
  teamTemplatesDir,
} from "./team-templates.ts";
import { DownloadError, type TelegramFiles, transferLimits } from "./telegram-files.ts";
import { writtenIn } from "./translation/checks.ts";
import { cuesOf, inLook } from "./translation/cues.ts";
import { spokenInCut } from "./translation/cut.ts";
import { proposeTerm } from "./translation/glossary.ts";
import { type ClipLines, dividedLines, lineOfCue, linesAsFile, numberedLines } from "./translation/lines.ts";
import {
  type About,
  languageOf,
  sameLanguage,
  type TightUnit,
  TranslationStage,
} from "./translation/stage.ts";
import { asWritten, translatedAlready, unitsOf } from "./translation/units.ts";
import { speaksOfLanguages } from "./translation/wish.ts";

export type EngineDeps = AppDeps & {
  api: Api;
  files: TelegramFiles;
  /** Runs work outside the update that started it. */
  track(work: Promise<unknown>): void;
  /** The team's style guide, which the platform texts follow. */
  voice: string;
  /**
   * Whether the disk has room for a request with inputs of this size, as for a new request.
   * Asked before a job's inputs are fetched from the archive; without it they always are.
   */
  admit?(
    inputBytes: number,
    videoSeconds?: number,
    workBytes?: number,
  ): Promise<"ok" | "disk_guard" | "over_budget">;
};

/** Where a job's inputs are gathered while they come from the archive: below its temporary files. */
const FETCH_FOLDER = path.join("work", "from-archive");

/** Where an edit found the job, which is where the job returns when the edit changes nothing. */
type Origin =
  /** The proposal: the edit changes it in place. */
  | "proposal"
  /** A preview the editor has seen. */
  | "preview"
  /** A preview that was waiting or being rendered. */
  | "render"
  /** The bot itself asked, because the text did not fit. */
  | "shorten";

/** The rounds of automatic shortening a job is in, and what to go back to when they do not help. */
interface Shortening {
  round: number;
  original: Draft;
  /** The field and the size that were too tight first: what the editor is told if nothing helps. */
  label: string;
  size: string;
  /** Words were taken out. A line that was only divided has all of its own. */
  words?: true;
}

/** What a render found too small and the program sees to itself: a line under a clip, by its number, or a translated text. */
type Small = { line: number } | TightUnit;

/** What the designer is asked for. */
interface DesignAsk {
  /** "style": a look of its own. "change": a change to the design the editor has in front of them. */
  kind: "style" | "change";
  /** The editor's own words. */
  brief: string;
  /** The editor's reference picture: a file of the job's input folder. */
  reference?: string;
}

/** What a job carries from one step to the next. Stored in the job's `pending`. */
interface Notes {
  /** The template the editor chose. */
  pinnedTemplateId?: string;
  /** The question the job waits for an answer to. */
  question?: string;
  /** The change being applied, in the words it was asked in. */
  instruction?: string;
  origin?: Origin;
  shortening?: Shortening;
  /** The design being made. */
  design?: DesignAsk;
  /** What the designer said it made: it goes with the preview that shows it. */
  designNote?: string;
  /** What else the next preview is sent with, as the editor reads it. */
  remarks?: string[];
  /** The job waits for its editor to say which outlet it is for. */
  askedOutlet?: true;
  /** More outlets it is for: each gets a request of its own once its material is there. */
  alsoFor?: number[];
  /** More languages it is wanted in: each gets a request of its own once its texts are written. */
  alsoIn?: string[];
  /** The texts of it, written for a request like this one: they are only translated here. */
  base?: Draft;
  /** What was made of its clips' words already. */
  lines?: ClipLines[];
  /** What the last render found too small, as far as the program sees to it. */
  small?: Small[];
  /** The story of a montage that its video is being made from, by its number. */
  story?: number;
  /** The video of a montage stays as it is, and gets the lines or the language it lacks. */
  finish?: true;
}

interface Designed {
  draft: Draft;
  spec: JobSpec;
  manifest: TemplateManifest;
}

interface Failed {
  kind: "failed";
  failure: JobFailure;
  text: string;
  retry: boolean;
}

/** How understanding a request ended. A montage has stories in place of a proposal. */
type Outcome =
  | ({ kind: "proposal"; remarks?: string[] } & Designed)
  | { kind: "stories"; stories: Draft[] }
  | { kind: "question"; question: string }
  /** Nobody can tell which outlet it is for: the editor is asked. */
  | { kind: "which" }
  | Failed;

/**
 * How an edit ended: with a new draft, with the stories of a montage told anew, with a
 * change only the designer can make, or with something to tell the editor and the draft as
 * it was.
 */
type Revision =
  | ({ kind: "draft"; remarks?: string[] } & Designed)
  | { kind: "stories"; stories: Draft[] }
  /** `words`: what is asked of the designer. `draft`: what the same words changed already. */
  | { kind: "designer"; brief: string; words?: string; draft?: Draft }
  | { kind: "note"; text: string };

/** A design that passed its check well enough to be previewed. */
interface Attempt extends Designed {
  /** The whole template, as it is stored and laid out. */
  files: StoredFile[];
  /** What the designer says it made, for the editor. */
  note: string;
}

/**
 * How designing ended: with a design, with something to tell the editor and the job as it
 * was, or given up because the job was cancelled or the bot is stopping.
 */
type DesignEnding = ({ kind: "design" } & Attempt) | { kind: "note"; text: string } | { kind: "dropped" };

/** What became of a text sent for a job. */
export type Said =
  /** It was the answer to the job's question. */
  | "answered"
  /** It is being applied as an edit. */
  | "started"
  /** An earlier edit is still being applied. */
  | "busy"
  /** A design is still being made. */
  | "designing"
  /** The request is still being understood. */
  | "working"
  /** The finals are on their way. */
  | "late"
  | "finished"
  /** A montage whose story is not chosen yet has no video that a look could be given to. */
  | "unchosen"
  /** There is no such job. */
  | "none";

/** What a conversation is told of a job: its design in words, and what can still be done with it. */
export interface JobView {
  template?: { id: string; name: string };
  sizes: string[];
  slides: number;
  clips: number;
  /** The design's text, as its proposal shows it. */
  fields: { label: string; value: string }[];
  /** The question the job waits for an answer to. */
  question?: string;
  failure?: { stage: string; detail: string };
  /** It failed where trying again starts it again. */
  retryable: boolean;
  reopenable: boolean;
  /** Delivered in a style of its own that the team has not saved. */
  unsavedStyle: boolean;
  /** What a montage offers, and the video made of it. */
  montage?: MontageView;
  /** The language its texts are in, once it has a design. */
  language?: string;
  /** The lines under its clips: what they are in, how they are drawn, and how many they are. */
  subtitles?: { language: string; look: SubtitleLook; lines: number };
  /** A request like it can be made in another language. */
  translatable: boolean;
  /** What is said in its clips can be put under them, or is there already. */
  subtitlable: boolean;
  /** The outlets it is for: one, or several while it still gathers. */
  outlets: string[];
  /** It waits for its editor to say which outlet it is for. */
  asksOutlet: boolean;
  /** It can be taken to another outlet, or made for another beside this one. */
  outletable: boolean;
}

/** A montage's stories and the scenes of the one its video is made from, as a conversation is told of them. */
export interface MontageView {
  stories: { title: string; summary: string; seconds: number; scenes: number }[];
  /** What the chat was told of the material: files left out, speech nobody wrote out. */
  remarks: string[];
  /** Once a story is chosen: which one, counted from one, and what is seen when, in seconds. */
  chosen?: number;
  scenes: { from: number; to: number; shot: number; seen?: string; text?: string }[];
}

/** The texts that go with a delivery: one for each platform that got one. */
interface Texts {
  byPlatform: Map<string, string>;
  /** Every network of its outlet has its text. */
  complete: boolean;
  /** Words the outlet never uses that the texts still have. */
  banned: string[];
  /** What translated texts say, in the language they were written in, and what to check of them. */
  written?: { language: string; byPlatform: Map<string, string>; doubts: string[] };
}

/** One Telegram message carries this many UTF-16 units. */
const MESSAGE_LIMIT = 4096;
/** Claude is shown this many of a preview's pictures, and the designer this many of its check's. */
const PREVIEWS_SHOWN = 4;
const MB = 1024 * 1024;
/** That a provider cannot be reached is told to the admins again after this long. */
const TELL_AGAIN_MS = 6 * 3_600_000;
/** The key under which a round records that it said a clip was held under Telegram's limit. */
const LIMITED_NOTE = "note:limited";
/** The same for the word that a voice in it is for trials only. */
const TRIAL_NOTE = "note:trial";
/** How the log of a job calls the choice of a template by its editor. */
const ANOTHER_TEMPLATE = "another template";
/** What its event is noted as when the corrections of a request were gone through for the glossary. */
const LEARNED = "corrections learned from";
/** And the choice of its outlets. */
const FOR_OUTLETS = "for an outlet";
/** And of the word that its posts have words the outlet never uses. */
const BANNED_NOTE = "note:banned";
/** And of the file with every line of its subtitles. */
const LINES_SENT = "the lines in a file";
/** The template of what is said in a clip, and the one that has nothing beside it. */
const SPEECH_TEMPLATE = "speech";
const BARE_TEMPLATE = "subtitles";
/** Before the id of a cue, in the name the renderer gives to its line. */
const CUE_FIELD = "cue:";
/** The name it gives to the lines under a clip together. */
const LINES_FIELD = "subtitles";
/** A text is longer in another language: one that is to be translated is written for this much of the room. */
const BEFORE_TRANSLATION = 0.8;
/** A request that asks nothing of language. */
const AS_IT_IS: Wish = { language: null, subtitles: false, look: null, bare: false, material: true };
/** While a job is here, its design can still be changed in words. */
/** Here a request can be taken to another outlet. */
const RETARGETABLE: JobState[] = ["asking", "proposed", "preview_ready"];
/** Here it is settled what it is: another outlet gets a request of its own beside it. */
/** In one of these a request has a design people were shown. */
const SHOWN: JobState[] = [
  "proposed",
  "preview_ready",
  "final_queued",
  "rendering_final",
  "delivering",
  "delivered",
];
const SETTLED: JobState[] = ["final_queued", "rendering_final", "delivering", "delivered"];
const EDITABLE: JobState[] = ["proposed", "preview_queued", "previewing", "preview_ready"];

/** What is remembered of a job that was left unfinished. */
interface Left {
  /** How often it was found with nothing working on it. */
  tries: number;
  /** How often its work was started again. */
  worked: number;
  /** Calls off the wait for the next look, while one runs. */
  cancel: (() => void) | undefined;
  givenUp: boolean;
}

/** The finished states a job can be opened again from. */
const REOPENABLE = FINISHED.filter((state) => MOVES[state].includes("preview_queued"));
/** Rests under a message of the bot's that has to be pressed or answered. */
const WAITS_FOR_PEOPLE: readonly JobState[] = ["asking", "proposed", "preview_ready"];
const CANCELLABLE = (Object.keys(MOVES) as JobState[]).filter((state) => MOVES[state].includes("cancelled"));
/** Where a montage can still be made a request with a video for each clip. */
const SEPARABLE: readonly JobState[] = ["understanding", "asking", "proposed"];
/** The work on a montage was called off: whoever did so says what becomes of the job. */
const DROPPED = Symbol("dropped");
/** The stages `retry` starts a failed job again at. */
const RETRIED: Stage[] = ["download", "understanding", "preview", "final", "delivery"];
/** A job in one of these waits for a person, or is over: nothing of the bot's own is on its way. */
const RESTING: JobState[] = ["collecting", "asking", "proposed", "preview_ready", ...FINISHED];
/** Before the id of a scene, in the name the renderer gives to its text. */
const SCENE_FIELD = "scene:";
/** How much of a failure's own words a conversation is given. */
const FAILURE_SHOWN = 300;
/** The stages of the bot's own work: a job is in one only while something works on it. */
const WORKING: JobState[] = [
  "understanding",
  "editing",
  "designing",
  "previewing",
  "rendering_final",
  "delivering",
];
/**
 * A job left in such a stage with nothing working on it is looked at again after this
 * long, then after twice as long each time, up to the longest wait.
 */
const TAKE_UP_FIRST_MS = 60_000;
const TAKE_UP_LONGEST_MS = 30 * 60_000;
/**
 * How often such a job's work is done again while its editor can be reached. Work that
 * still ends unfinished then is refused for what it shows, not for whom: doing it again,
 * with a request to Claude each time, would change nothing.
 */
const TAKE_UP_WORK_LIMIT = 5;
/** The states a restart may find a job in and has to look at. A job still gathering is the intake's. */
const UNFINISHED = JOB_STATES.filter((state) => state !== "collecting" && !FINISHED.includes(state));

/** Whether what is said in its clips is written under them. */
const subtitled = (job: Pick<JobRow, "wish">): boolean => job.wish?.subtitles === true;

/** Only the engine writes these notes, so they are read back as they were written. */
const notesOf = (job: JobRow): Notes =>
  job.pending !== null && typeof job.pending === "object" ? (job.pending as Notes) : {};

/** Nothing at all, where there are none. */
const orNone = (notes: Notes): Notes | null => (Object.keys(notes).length === 0 ? null : notes);

/** Of what a request carries, what holds however often it is begun anew. */
const lasting = ({ pinnedTemplateId, alsoIn, base, lines }: Notes): Notes => ({
  ...(pinnedTemplateId === undefined ? {} : { pinnedTemplateId }),
  ...(alsoIn === undefined ? {} : { alsoIn }),
  ...(base === undefined ? {} : { base }),
  ...(lines === undefined ? {} : { lines }),
});

/** Of what a montage carries, what its stories wait with for the choice. */
const waiting = ({ pinnedTemplateId, alsoIn }: Notes): Notes =>
  lasting({
    ...(pinnedTemplateId === undefined ? {} : { pinnedTemplateId }),
    ...(alsoIn === undefined ? {} : { alsoIn }),
  });

/** Telegram no longer has the message, or no longer lets it change: the card goes into a new one. */
const gone = (error: unknown): boolean =>
  // A group that was made a supergroup kept none of its messages where they can be edited.
  movedTo(error) !== undefined ||
  (error instanceof GrammyError &&
    error.error_code === 400 &&
    /message to edit not found|message can't be edited|message_id_invalid/i.test(error.description));
const unchanged = (error: unknown): boolean =>
  error instanceof GrammyError && /message is not modified/i.test(error.description);

/** A text box that is too small for its text: the field, the size, and by how much. */
interface Tight {
  pieceId: string;
  size: SizeId | undefined;
  field: string;
  ratio: number | undefined;
}

/** The text boxes a failed render found too small, when that is all these failures say. */
function tightBoxes(failures: RenderFailure[]): Tight[] | undefined {
  const tight: Tight[] = [];
  for (const failure of failures) {
    if (failure.code !== "overflow" || !Array.isArray(failure.details)) return undefined;
    for (const issue of failure.details as { field?: unknown; kind?: unknown; ratio?: unknown }[]) {
      // A box that leaves the picture is the template's fault: no shorter text mends it.
      if (issue.kind !== "clipped" || typeof issue.field !== "string") return undefined;
      tight.push({
        pieceId: failure.pieceId,
        size: failure.size,
        field: issue.field,
        ratio: typeof issue.ratio === "number" ? issue.ratio : undefined,
      });
    }
  }
  return tight.length > 0 ? tight : undefined;
}

/**
 * Carries a job from one state to the next. Every job has one message that shows where it
 * stands (its card): the receipt, which becomes the proposal, a question or a failure.
 * When a preview arrives the card has said its last: it stays in the chat as the record of
 * what that preview shows, and whatever the job has to say next goes into a new message
 * below, which is then its card.
 *
 * What an editor's message or button starts is decided at once, by moving the job in the
 * database; the slow part then runs as tracked work, one piece at a time for each job.
 * Whoever finishes a piece of work shows its result first and moves the job second, so a
 * crash in between leaves the job where a restart takes it up again.
 */
export class JobEngine {
  #deps: EngineDeps;
  #chains = new Map<number, Promise<void>>();
  #queue: RenderQueue;
  /** Jobs whose card says that they wait for a free slot. */
  #saidToWait = new Set<number>();
  /** The platform texts being written, or written, for a job's delivery. */
  #texts = new Map<number, Promise<Texts>>();
  /** Jobs whose texts are being written again on their own. */
  #rewriting = new Set<number>();
  /** The admins were told that Claude's key is refused, and it has not worked since. */
  /** What the admins were told of the providers, and when: once for each trouble. */
  #told = new Map<string, number>();
  /**
   * Jobs left unfinished: how often each was looked at, how often its work was done again,
   * and the wait for the next look while one runs.
   */
  #left = new Map<number, Left>();
  /** Jobs whose inputs are on their way back from the archive. */
  #fetching = new Set<number>();
  /** The deliveries on their way into the archive. Each resolves with whether the archive took it. */
  #archiving = new Map<number, Promise<boolean>>();
  /** The designs being made: each can be given up. */
  #designs = new Map<number, AbortController>();
  /** The montages being read, told or changed: each can be given up. */
  #readings = new Map<number, AbortController>();
  #montage: MontageStage;
  #translation: TranslationStage;
  /** The jobs whose design the editor stopped, until that design has ended. */
  #halted = new Set<number>();
  /** The open question for a new style, by job: its message, and the clock it waits by. */
  #styleAsks = new Map<number, { messageId: number; cancel(): void }>();
  /** What every designer request carries, once it was read. */
  #basics: Promise<DesignerBasics> | undefined;
  #stopped = false;

  constructor(deps: EngineDeps) {
    this.#deps = deps;
    this.#montage = new MontageStage({ ...deps, ask: (jobId, request) => this.#ask(jobId, request) });
    this.#translation = new TranslationStage({ ...deps, ask: (jobId, request) => this.#ask(jobId, request) });
    this.#queue = new RenderQueue({
      slots: deps.config.queueSlots,
      store: deps.store,
      clock: deps.clock,
      log: deps.log,
      track: deps.track,
      run: (job, quality, signal) => this.#render(job, quality, signal),
      ended: (jobId) => this.#lookAfter(jobId),
    });
  }

  /** Runs `fn` alone for that job: two pieces of work on one job never interleave. */
  exclusive<T>(jobId: number, fn: () => Promise<T>): Promise<T> {
    const before = this.#chains.get(jobId) ?? Promise.resolve();
    const run = before.then(fn);
    const tail: Promise<void> = run
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.#chains.get(jobId) !== tail) return;
        this.#chains.delete(jobId);
        this.#lookAfter(jobId);
      });
    this.#chains.set(jobId, tail);
    return run;
  }

  /**
   * A request with no picture: its text, and the template when the editor named one. Gives
   * the job's number, or why none was made: "empty" for no text, "no_template" for a
   * template that does not exist, "needs_picture" for one that cannot do without a
   * picture, "no_room" while the disk has none. In a group the template is the one it is
   * linked to unless another is named, and `replyTo` is the message that asked. `languages`
   * are those it was asked for in, where its words do not say so themselves.
   */
  async fromText(
    by: number,
    where: Where,
    text: string,
    named?: string,
    replyTo?: number,
    outletIds: readonly number[] = [],
    languages: readonly string[] = [],
  ): Promise<number | "no_room" | "no_template" | "needs_picture" | "empty"> {
    const { store, clock, admit } = this.#deps;
    const words = text.trim();
    if (words === "") return "empty";
    const { chatId, threadId } = seatOf(where);
    const templateId = named ?? store.groupOf({ chatId, threadId })?.templateId ?? undefined;
    if (templateId !== undefined) {
      const manifest = this.#manifests().find((candidate) => candidate.id === templateId);
      if (manifest === undefined) return "no_template";
      if (manifest.media.some((slot) => slot.min > 0)) return "needs_picture";
    }
    // Asked before anything of the request is recorded: a refused request leaves no trace.
    if (admit !== undefined && (await admit(0)) !== "ok") return "no_room";
    const job = store.createJob({
      ownerId: by,
      chatId,
      threadId,
      ...(replyTo === undefined ? {} : { replyTo }),
      now: clock.now(),
    });
    const [language, ...alsoIn] = languages;
    const wish = language === undefined ? {} : { wish: { ...AS_IT_IS, language } };
    store.patchJob(job.id, { editorText: words, ...wish }, clock.now());
    if (outletIds.length > 0) await this.chooseOutlets(job.id, outletIds, by);
    store.moveJob(
      job.id,
      "collecting",
      "understanding",
      { actor: `user:${by}`, now: clock.now(), note: "text alone" },
      {
        pending: orNone({
          ...(templateId === undefined ? {} : { pinnedTemplateId: templateId }),
          ...(alsoIn.length === 0 ? {} : { alsoIn }),
        }),
      },
    );
    await this.accept(job.id);
    return job.id;
  }

  /**
   * Resolves once the job is where it waits for a person, or is over, with that job; with
   * nothing when `ms` passed or `signal` fired first, when a design is being made for it
   * (that takes minutes), or when there is no such job. A job that rests already is given
   * at once; with no time to wait, nothing is waited for.
   */
  rested(jobId: number, ms: number, signal?: AbortSignal): Promise<JobRow | undefined> {
    const { store, clock } = this.#deps;
    /** The job when it rests; "designing" and "gone" end the wait; "working" goes on with it. */
    const look = (): JobRow | "working" | undefined => {
      const job = store.getJob(jobId);
      if (job === undefined || job.state === "designing") return undefined;
      return RESTING.includes(job.state) ? job : "working";
    };
    const first = look();
    if (first !== "working") {
      // Whatever still writes the job's messages is let finish, when there is time for it.
      const busy = first === undefined || ms <= 0 ? undefined : this.#chains.get(jobId);
      if (busy === undefined) return Promise.resolve(first);
    } else if (ms <= 0 || signal?.aborted === true) {
      return Promise.resolve(undefined);
    }
    return new Promise((resolve) => {
      let over = false;
      const end = (found: JobRow | undefined): void => {
        if (over) return;
        over = true;
        unheard();
        cancel();
        signal?.removeEventListener("abort", cut);
        resolve(found);
      };
      const cut = (): void => end(undefined);
      /** The job moved, or its work let go: when it rests and nothing works on it, the wait is over. */
      const check = (): void => {
        if (over) return;
        const found = look();
        if (found === "working") return;
        const busy = found === undefined ? undefined : this.#chains.get(jobId);
        if (busy === undefined) end(found);
        else void busy.then(check);
      };
      const unheard = store.onMove((moved) => {
        if (moved === jobId) check();
      });
      const cancel = clock.after(ms, cut);
      signal?.addEventListener("abort", cut, { once: true });
      check();
    });
  }

  /**
   * Takes back what the chat is asked for this job: the question for a new style goes, and
   * a change in words or a template's name is no longer waited for. False when the chat is
   * asked nothing for it. The job's own question is not taken back: it is answered, or the
   * job is cancelled. In a group, `by` is the person who is asked no longer.
   */
  async withdraw(jobId: number, by?: number): Promise<boolean> {
    const { store } = this.#deps;
    const job = store.getJob(jobId);
    if (job === undefined) return false;
    const seat = seatAt(job, by ?? job.ownerId);
    const awaited = store.awaiting(seat);
    if (awaited === undefined || awaited.jobId !== jobId || awaited.kind === "answer") return false;
    if (awaited.kind === "style") await this.#closeStyleAsk(jobId, "taken back");
    else store.setAwaiting(seat, null);
    return true;
  }

  /** What a conversation is told of a job. */
  view(job: JobRow): JobView {
    const design = this.#design(job);
    const {
      askedOutlet,
      question = askedOutlet === true ? M.whichOutlet(job.id, isGroup(job.chatId)) : undefined,
    } = notesOf(job);
    const clips = design === undefined ? new Set<string>() : clipIds(design.spec);
    const pieces = design?.spec.pieces ?? [];
    const draft = design?.draft;
    const lines = draft?.subtitles ?? [];
    // While the stories of a montage wait, subtitles are wanted for the one that is chosen.
    const waits = job.state === "proposed" && this.#unchosen(job);
    const open = draft !== undefined && !waits && SHOWN.includes(job.state);
    return {
      ...(design === undefined ? {} : { template: { id: design.manifest.id, name: design.manifest.name } }),
      sizes: pieces[0]?.sizes ?? [],
      slides: pieces.length,
      clips: pieces.filter((piece) =>
        Object.values(piece.media).some((placed) => placed.some((p) => clips.has(p.mediaId))),
      ).length,
      fields: design === undefined ? [] : shownFields(design.draft, design.manifest),
      ...(job.state === "asking" && question !== undefined ? { question } : {}),
      ...(job.state === "failed" && job.failure !== null
        ? {
            failure: {
              stage: job.failure.stage,
              detail: `${job.failure.code}: ${job.failure.detail}`.slice(0, FAILURE_SHOWN),
            },
          }
        : {}),
      retryable: this.#retryable(job),
      reopenable: this.reopenable(job),
      unsavedStyle: job.state === "delivered" && this.#unsavedStyle(job) !== undefined,
      ...(job.kind === "montage" ? { montage: this.#montageView(job) } : {}),
      ...(draft === undefined ? {} : { language: draft.language }),
      ...(lines[0] === undefined
        ? {}
        : {
            subtitles: {
              language: lines[0].language,
              look: this.#look(job),
              lines: lines.reduce((sum, clip) => sum + clip.lines.length, 0),
            },
          }),
      translatable: open,
      subtitlable: (open || waits) && this.#kinds(job).includes("video"),
      outlets: (job.outletId === null ? this.#outletsAsked(job) : [job.outletId]).flatMap(
        (id) => this.#deps.store.outlet(id)?.profile.name ?? [],
      ),
      asksOutlet: job.state === "asking" && askedOutlet === true,
      outletable:
        (job.state === "collecting" || RETARGETABLE.includes(job.state) || SETTLED.includes(job.state)) &&
        this.#deps.store.outlets().length > 1,
    };
  }

  #montageView(job: JobRow): MontageView {
    const offer = this.#montage.offerOf(job);
    const draft = keptDraftSchema.safeParse(job.draft).data;
    const cut = draft?.cut;
    const chosen = this.#montage.footage(job.id)?.chosen;
    const starts = cut === undefined ? [] : sceneStarts(cut);
    const shots = draft === undefined ? [] : this.#montage.scenes(job.id, draft);
    return {
      stories: (offer?.stories ?? []).map(({ title, summary, seconds, scenes }) => ({
        title,
        summary,
        seconds,
        scenes,
      })),
      remarks: offer?.remarks ?? [],
      ...(cut === undefined || chosen === undefined ? {} : { chosen }),
      scenes: (cut?.scenes ?? []).map((scene, index) => ({
        from: starts[index] ?? 0,
        to: starts[index + 1] ?? (cut === undefined ? 0 : cutSec(cut)),
        shot: shots[index]?.shot ?? 0,
        ...(shots[index]?.seen === undefined ? {} : { seen: shots[index].seen }),
        ...(scene.text === undefined ? {} : { text: scene.text.text }),
      })),
    };
  }

  /** A request made outside a job's own work failed: what the admins have to see to, they are told. */
  askFailed(error: ClaudeError): void {
    if (error.code === "auth" || error.code === "credit") this.#tellOfProvider(error.code, error.by);
  }

  /** A provider is out of order and another does its work: the admins are told, once. */
  stoodIn({ from, to, code }: FallbackEvent): void {
    const { aiNames } = this.#deps.config;
    this.#tellOfProvider(code, aiNames[from.provider], aiNames[to.provider]);
  }

  /**
   * What the job's chat is told first when someone other than its owner acted on it: in a
   * private chat an admin did, and in a group whoever it was is named.
   */
  #lead(job: JobRow, by: number): string {
    if (by === job.ownerId) return "";
    return `${isGroup(job.chatId) ? M.byMember(memberName(this.#deps.store, by)) : M.byAdmin}\n`;
  }

  /** Sends a message about the job to where the job is. */
  #tell(
    job: JobRow,
    text: string,
    extra: Parameters<Api["sendMessage"]>[2] = {},
  ): Promise<{ message_id: number }> {
    return this.#deps.api.sendMessage(job.chatId, text, { ...addressOf(job), ...extra });
  }

  /**
   * Asks one person for words about the job. In a group they are called by their name, and
   * Telegram lets them know.
   */
  async #askPerson(
    job: JobRow,
    by: number,
    text: string,
    extra: Parameters<Api["sendMessage"]>[2] = {},
  ): Promise<number> {
    const { store } = this.#deps;
    let asked: { message_id: number };
    if (isGroup(job.chatId)) {
      const name = memberName(this.#deps.store, by);
      asked = await this.#tell(job, M.toPerson(name, text), {
        ...extra,
        ...(by === ANONYMOUS_ADMIN
          ? {}
          : {
              entities: [
                {
                  type: "text_mention",
                  offset: 0,
                  length: name.length,
                  user: { id: by, is_bot: false, first_name: name },
                },
              ],
            }),
      });
    } else asked = await this.#tell(job, text, extra);
    store.linkMessage(job.chatId, asked.message_id, job.id, "status", job.specRev);
    return asked.message_id;
  }

  /** This person is waited for, for this job. */
  #await(job: JobRow, by: number, kind: "answer" | "edit" | "style" | "name"): void {
    const { store, clock } = this.#deps;
    // The group may have a new number since this job was read.
    store.setAwaiting(seatAt(store.getJob(job.id) ?? job, by), { kind, jobId: job.id }, clock.now());
  }

  /**
   * This person's words for the job have come. In a group a colleague who is asked for theirs
   * is still waited for.
   */
  #heard(job: JobRow, by: number): void {
    const { store } = this.#deps;
    const seat = seatAt(job, by);
    if (store.awaiting(seat)?.jobId === job.id) store.setAwaiting(seat, null);
  }

  /** A request has its media and its text: says so to the editor, and starts on it. */
  async accept(jobId: number): Promise<void> {
    await this.#announce(jobId);
    this.#deps.track(this.begin(jobId));
  }

  /** Download, inspect, understand, propose. */
  begin(jobId: number): Promise<void> {
    return this.exclusive(jobId, () => this.#understand(jobId));
  }

  /** The answer to the one question, from the editor or, in a group, from whoever gave it. False when the job was not waiting for one. */
  async answer(jobId: number, text: string, by?: number): Promise<boolean> {
    const { store, clock } = this.#deps;
    const job = store.getJob(jobId);
    if (job?.state !== "asking") return false;
    const { question, askedOutlet, ...notes } = notesOf(job);
    if (askedOutlet === true) {
      this.#outletAnswered(job, text, by ?? job.ownerId);
      return true;
    }
    const moved = store.moveJob(
      jobId,
      "asking",
      "understanding",
      {
        actor: `user:${by ?? job.ownerId}`,
        now: clock.now(),
        data: { question: question ?? "", answer: text },
      },
      {
        pending: orNone(lasting(notes)),
        // What is asked of language may have changed with these words.
        ...(speaksOfLanguages(text) ? { wish: null } : {}),
      },
    );
    if (!moved) return false;
    await this.#goOn(job);
    return true;
  }

  /** The job's question was answered: it keeps its words and loses its buttons, and the work is acknowledged below the answer. */
  async #goOn(job: JobRow): Promise<void> {
    const { store, clock, api, log } = this.#deps;
    store.clearAwaiting(job.id);
    if (job.receiptMessageId !== null) {
      await api
        .editMessageReplyMarkup(job.chatId, job.receiptMessageId)
        .catch((error: unknown) =>
          log.warn("a question's button could not be removed", { jobId: job.id, error }),
        );
      store.patchJob(job.id, { receiptMessageId: null }, clock.now());
    }
    await this.accept(job.id);
  }

  // ----- which outlet a request is for

  /**
   * What a person answered to «which outlet?». A bare name is taken at once; of other words
   * the model says whom they name, and what else they say goes with the request.
   */
  #outletAnswered(job: JobRow, text: string, by: number): void {
    const { store, claude, log, track } = this.#deps;
    const outlets = store.outlets();
    const called = outletCalled(text, outlets);
    track(
      this.exclusive(job.id, async () => {
        const meant =
          called === undefined
            ? await outletsAnswered(text, {
                outlets,
                ask: (input) => this.#ask(job.id, () => claude.outletsMeant(input)),
                log,
              })
            : [called];
        // A button may have answered it in the meantime.
        if (store.getJob(job.id)?.state !== "asking") return;
        if (meant.length === 0) {
          const names = outlets.map((outlet) => outlet.profile.name);
          const sent = await this.#tell(job, M.outletNotNamed(job.id, names));
          store.linkMessage(job.chatId, sent.message_id, job.id, "status", job.specRev);
          return;
        }
        await this.chooseOutlets(job.id, meant, by, called === undefined ? text.trim() : undefined);
      }).catch((error: unknown) => log.error("an answer could not be taken", { jobId: job.id, error })),
    );
  }

  /** Shows the outlets a request can be taken to: in place of the proposal, or below a preview. */
  async showOutlets(jobId: number): Promise<boolean> {
    const { store } = this.#deps;
    const job = store.getJob(jobId);
    const outlets = store.outlets();
    if ((job?.state !== "proposed" && job?.state !== "preview_ready") || outlets.length < 2) return false;
    await this.#show(jobId, outletMenu(jobId, outlets, job.outletId));
    return true;
  }

  /**
   * These are the outlets the request is for: the answer to the question about them, or a
   * change of mind. It goes on, or starts over, in the identity of one of them as that is now:
   * its own when that is among them. Each of the others gets a request like it. `said` is what
   * the editor wrote, where that is more than a name. A request that still gathers keeps the
   * choice until it begins.
   */
  async chooseOutlets(
    jobId: number,
    outletIds: readonly number[],
    by: number,
    said?: string,
  ): Promise<"done" | "stale" | "gone"> {
    const { store, clock } = this.#deps;
    const job = store.getJob(jobId);
    const wanted = store.outlets().filter(({ id }) => outletIds.includes(id));
    if (wanted.length === 0 || wanted.length < new Set(outletIds).size) return "gone";
    if (job === undefined) return "stale";
    const own = wanted.find(({ id }) => id === job.outletId);
    const event = {
      actor: `user:${by}`,
      now: clock.now(),
      note: FOR_OUTLETS,
      data: { outlets: wanted.map(({ id }) => id), ...(said === undefined ? {} : { said }) },
    };
    if (job.state === "collecting") {
      store.noteJob(jobId, event);
      return "done";
    }
    if (SETTLED.includes(job.state)) {
      const more = wanted.filter((outlet) => outlet !== own);
      for (const outlet of more) await this.#copyFor(job, { outlet });
      return more.length > 0 ? "done" : "stale";
    }
    const target = own ?? wanted[0];
    if (!RETARGETABLE.includes(job.state) || target === undefined) return "stale";
    const others = wanted.filter((outlet) => outlet !== target);
    const outlet = { outletId: target.id, outletVersion: target.version };
    const pinned = this.#chosenTemplate(job) ?? this.#pinned(job);
    const chosen: Notes = pinned === undefined ? {} : { pinnedTemplateId: pinned };
    const notes: Notes = { ...lasting(notesOf(job)), ...chosen };
    if (job.state === "asking") {
      const alsoFor = others.map(({ id }) => id);
      const pending = alsoFor.length === 0 ? notes : { ...notes, alsoFor };
      if (!store.moveJob(jobId, "asking", "understanding", event, { ...outlet, pending })) return "stale";
      await this.#goOn(job);
      return "done";
    }
    if (target.id === job.outletId && target.version === job.outletVersion) {
      // It is that already: the menu goes, and the card or the preview stands as it was.
      await this.showProposal(jobId);
    } else {
      const draft = this.#redrawable(job, target);
      const base = draft === undefined ? this.#baseOf(job) : undefined;
      const moved =
        draft === undefined
          ? store.moveJob(jobId, job.state, "understanding", event, {
              ...outlet,
              pending: base === undefined ? notes : { ...notes, base },
              // A design the editor has left is not what a later failure goes back to.
              designBefore: null,
              ...(job.kind === "montage" ? { draft: null } : {}),
            })
          : store.moveJob(jobId, job.state, "preview_queued", event, {
              ...outlet,
              specRev: job.specRev + 1,
              pending: null,
              designBefore: null,
            });
      if (!moved) return "stale";
      await this.#movedOn(jobId);
      // A preview in the other identity can no longer be approved.
      await this.#disarmPreviews(jobId);
      if (draft === undefined) {
        await this.#show(jobId, this.#workingCard({ ...job, ...outlet }));
        this.#deps.track(this.begin(jobId));
      } else await this.#enqueued(jobId, "preview");
    }
    for (const other of others) await this.#copyFor(job, { outlet: other, notes: chosen });
    return "done";
  }

  /** The outlets that were chosen for a request while it still gathered, and are still there. */
  #outletsAsked(job: JobRow): number[] {
    const chosen = this.#deps.store
      .events(job.id)
      .filter((event) => event.note === FOR_OUTLETS && event.to === "collecting")
      .at(-1);
    const { outlets = [] } = (chosen?.data ?? {}) as { outlets?: number[] };
    return this.#deps.store
      .outlets()
      .map(({ id }) => id)
      .filter((id) => outlets.includes(id));
  }

  /** The template the editor chose for the job by its button. Undefined when none was, or it is gone. */
  #chosenTemplate(job: JobRow): string | undefined {
    const chosen = this.#deps.store
      .events(job.id)
      .filter((event) => event.note === ANOTHER_TEMPLATE)
      .at(-1);
    const { templateId } = (chosen?.data ?? {}) as { templateId?: unknown };
    const manifest = this.#manifests().find((candidate) => candidate.id === templateId);
    return manifest !== undefined && this.#suits(job, manifest) ? manifest.id : undefined;
  }

  /** The draft of a post in a design of its own. That took work to agree on, and is not made anew. */
  #ownDesign(job: JobRow): Draft | undefined {
    const draft = keptDraftSchema.safeParse(job.draft).data;
    return draft?.cut === undefined && draft?.templateId === OWN_TEMPLATE_ID ? draft : undefined;
  }

  /**
   * What is made for another outlet, or in another language, without being told or written
   * anew: the video of a montage, which finds the lines and texts it has again, and the text of
   * a post in a design of its own.
   */
  #baseOf(job: JobRow): Draft | undefined {
    const draft = keptDraftSchema.safeParse(job.draft).data;
    if (draft?.cut !== undefined) return draft;
    const own = this.#ownDesign(job);
    return own === undefined ? undefined : asWritten(own);
  }

  /**
   * What can be drawn for another outlet as it is: the video of a montage, and a post in a
   * design of its own. What it has against that outlet's rules is said above its preview.
   * Texts in another language than the outlet's are translated first.
   */
  #redrawable(job: JobRow, { profile }: OutletRow): Draft | undefined {
    const draft = this.#ownDesign(job) ?? keptDraftSchema.safeParse(job.draft).data;
    if (draft === undefined || (draft.cut === undefined && draft.templateId !== OWN_TEMPLATE_ID)) {
      return undefined;
    }
    const wanted = job.wish?.language ?? profile.language ?? draft.translation?.from ?? draft.language;
    return sameLanguage(wanted, draft.language) ? draft : undefined;
  }

  /**
   * Makes a request like this one for another outlet, or in another language: with its files,
   * with what was seen and heard in them, and with its design where that can be drawn for it
   * as it is. One that is under way already is not made again: a button is pressed twice.
   */
  async #copyFor(
    job: JobRow,
    {
      outlet,
      language,
      wish = language === undefined ? job.wish : { ...(job.wish ?? AS_IT_IS), language },
      notes = {},
    }: { outlet?: OutletRow; language?: string; wish?: Wish | null; notes?: Notes },
  ): Promise<void> {
    const { store, clock, admit, track, config, log } = this.#deps;
    if (admit !== undefined && (await admit(0)) !== "ok") {
      if (outlet !== undefined) await this.#tell(job, M.noRoomForOutlet(outlet.profile.name));
      else if (language !== undefined) await this.#tell(job, M.noRoomForLanguage(language));
      else await this.#tell(job, M.noRoomForSubtitles);
      return;
    }
    const outletId = outlet?.id ?? job.outletId;
    const what =
      language !== undefined
        ? `in ${language}`
        : outlet !== undefined
          ? "for another outlet"
          : "with subtitles";
    const note = `like #${job.id}, ${what}`;
    const there = store
      .listJobs({ ownerId: job.ownerId, chatId: job.chatId, states: UNFINISHED })
      .some((one) => one.outletId === outletId && store.events(one.id).some((event) => event.note === note));
    if (there) return;
    const draft = outlet === undefined ? undefined : this.#redrawable(job, outlet);
    const base = notes.base ?? (outlet === undefined || draft !== undefined ? undefined : this.#baseOf(job));
    // Its lines as they stand here, corrections and all. In another language they are made anew.
    const lines =
      notes.lines ??
      (job.kind === "montage" ? undefined : keptDraftSchema.safeParse(job.draft).data?.subtitles);
    // Nothing is awaited before it is on its way: as `collecting` it would be open to more files.
    const { id } = store.copyRequest(job.id, clock.now());
    const event = { actor: "bot", now: clock.now(), note };
    const ownTemplate = store.ownTemplate(job.id);
    store.moveJob(id, "collecting", "understanding", event, {
      outletId,
      outletVersion: outlet === undefined ? job.outletVersion : outlet.version,
      pending: orNone({
        ...notes,
        ...(base === undefined ? {} : { base }),
        ...(lines === undefined ? {} : { lines }),
      }),
      wish,
      ...(base?.templateId === OWN_TEMPLATE_ID && ownTemplate !== undefined ? { ownTemplate } : {}),
    });
    const from = jobDir(config.dataDir, job.id);
    const to = jobDir(config.dataDir, id);
    const work = this.exclusive(id, async () => {
      let drawable = false;
      try {
        for (const row of store.listMedia(job.id)) {
          if (row.file === null || !(await shareFile(from, to, path.join("input", row.file)))) continue;
          const { mediaId, file, width, height } = row;
          store.setMediaFile(id, mediaId, {
            file,
            ...(width === null ? {} : { width }),
            ...(height === null ? {} : { height }),
          });
        }
        if (job.kind === "montage") {
          await this.#montage.share(job.id, id, (name) => shareFile(from, to, name));
        } else this.#translation.share(job.id, id);
        const copy = store.getJob(id);
        if (draft !== undefined && copy !== undefined) {
          // What is no longer on the disk comes from where it came from the first time.
          if (copy.kind === "montage") {
            const { lost } = await this.#montage.fetch(copy);
            drawable = lost.size === 0 && this.#montage.footage(id) !== undefined;
          } else {
            await this.#download(copy);
            drawable = true;
          }
        }
      } catch (error) {
        // What could not be given is fetched and read anew.
        log.warn("a request could not be given the files of another", { jobId: id, from: job.id, error });
      }
      await this.#announce(id);
      if (draft !== undefined && drawable) {
        const event = { actor: "bot", now: clock.now(), note: `as #${job.id} is` };
        const patch = {
          draft,
          specRev: 1,
          pending: null,
          ...(ownTemplate === undefined ? {} : { ownTemplate }),
        };
        if (store.moveJob(id, "understanding", "preview_queued", event, patch)) {
          await this.#enqueued(id, "preview");
          return;
        }
      }
      await this.#understand(id);
    });
    track(work);
  }

  /** The further outlets a request is for get a request each. */
  async #spread(job: JobRow): Promise<JobRow> {
    const { store, clock } = this.#deps;
    const { alsoFor = [], ...notes } = notesOf(job);
    if (alsoFor.length === 0) return job;
    const outlets = store.outlets().filter(({ id }) => alsoFor.includes(id));
    for (const outlet of outlets) await this.#copyFor(job, { outlet, notes: lasting(notes) });
    // Cut off before this, a start makes those that are not there yet, and none a second time.
    const pending = orNone(notes);
    store.patchJob(job.id, { pending }, clock.now());
    return { ...job, pending };
  }

  // ----- another language, and what is said in the clips

  /** Keeps this with what the request carries while it is worked on. */
  #note(jobId: number, more: Notes): void {
    const { store, clock } = this.#deps;
    const job = store.getJob(jobId);
    if (job?.state !== "understanding") return;
    store.patchJob(jobId, { pending: { ...notesOf(job), ...more } }, clock.now());
  }

  /** The request with this of its wish changed. */
  #wished(job: JobRow, change: Partial<Wish>): JobRow {
    const wish = { ...(job.wish ?? AS_IT_IS), ...change };
    this.#deps.store.patchJob(job.id, { wish }, this.#deps.clock.now());
    return { ...job, wish };
  }

  /**
   * What the words of a request ask of language and subtitles. It is found out once and kept.
   * A template that is made for what is said in a clip asks for subtitles without a word.
   */
  async #wishes(job: JobRow): Promise<JobRow> {
    const { store, clock } = this.#deps;
    if (job.wish !== null) return job;
    const words = [job.editorText, this.#aside(job.id), this.#exchange(job.id)?.answer]
      .filter((text) => text !== undefined && text.trim() !== "")
      .join("\n");
    const asked = await this.#translation.wish(job, words);
    const { pinnedTemplateId = isGroup(job.chatId) ? store.groupOf(job)?.templateId : undefined } =
      notesOf(job);
    const made = this.#manifests().find(({ id }) => id === pinnedTemplateId)?.subtitles?.only === true;
    const subtitles = asked?.subtitles === true || (made && this.#kinds(job).includes("video"));
    // Words that speak of no language are looked through again in no time.
    if (asked === undefined && !subtitles && !speaksOfLanguages(words)) return job;
    const [language = null, ...alsoIn] = asked?.languages ?? [];
    const wish: Wish = {
      language,
      subtitles,
      look: asked?.look ?? null,
      bare: asked?.bare ?? false,
      material: asked?.material ?? words !== "",
    };
    const pending = alsoIn.length === 0 ? job.pending : { ...notesOf(job), alsoIn };
    store.patchJob(job.id, { wish, pending }, clock.now());
    return { ...job, wish, pending };
  }

  /** The language a request is wanted in: the one that was asked for, or its page's. Undefined: its editor's own. */
  #target(job: JobRow): string | undefined {
    return job.wish?.language ?? this.#identity(job).profile.language ?? undefined;
  }

  /**
   * The language a translator puts the texts of a request in once they are written. Undefined:
   * they stay as they are. Words of the language they are to be in need no translation, and
   * letters alone do not tell two apart.
   */
  #translatedTo(job: JobRow): string | undefined {
    const to = this.#target(job);
    if (to === undefined) return undefined;
    const own = job.editorText.trim() !== "" && writtenIn(job.editorText, to) === true;
    return own && job.wish?.language == null ? undefined : to;
  }

  /** How the lines under its clips are drawn: as was asked, as its page has them, or as usual. */
  #look(job: JobRow): SubtitleLook {
    return job.wish?.look ?? this.#identity(job).profile.subtitleLook ?? "line";
  }

  /** What a translation for the request goes by. */
  #about(job: JobRow, task: "design" | "posts" = "design"): About {
    const { profile, rules } = this.#identity(job);
    return {
      ...(job.editorText.trim() === "" ? {} : { context: job.editorText }),
      ...rules(task),
      banned: profile.banned,
    };
  }

  /** The further languages a request is wanted in get a request each, with its texts as they were written. */
  async #spreadLanguages(job: JobRow, base: Draft): Promise<void> {
    const { store, clock } = this.#deps;
    const { alsoIn = [], lines: _, ...notes } = notesOf(job);
    if (alsoIn.length === 0) return;
    for (const language of alsoIn) {
      await this.#copyFor(job, { language, notes: { ...lasting(notes), base: asWritten(base) } });
    }
    const now = store.getJob(job.id);
    if (now?.state !== "understanding" && now?.state !== "editing") return;
    const { alsoIn: __, ...left } = notesOf(now);
    store.patchJob(job.id, { pending: orNone(left) }, clock.now());
  }

  /** The design with its texts in this language, and its headline within what its page allows. */
  async #translated(
    job: JobRow,
    { draft, manifest }: Pick<Designed, "draft" | "manifest">,
    to: string | undefined,
    opts: { before?: Draft | undefined; signal?: AbortSignal } = {},
  ): Promise<Draft> {
    const { log } = this.#deps;
    if (to === undefined) return draft;
    const texts = unitsOf(draft, manifest);
    if (texts.length === 0) return { ...draft, language: to };
    const words = texts.map(({ text }) => text).join(" ");
    // A tag that does not go with the letters is the tag's mistake.
    const seen = writtenIn(words, draft.language) === false ? languageOf(words) : undefined;
    const from = seen ?? draft.language;
    if (sameLanguage(from, to)) return { ...draft, language: from };
    const about = this.#about(job);
    const made = await this.#translation.texts(job, { ...draft, language: from }, manifest, {
      to,
      about,
      ...opts,
    });
    const { profile } = this.#identity(job);
    const long = draftProblems(profile, made, manifest).notices.find((notice) => notice.code === "long");
    const headline = headlineFields(manifest).filter(
      (key) => made.translation?.source[`field:${key}`] !== undefined,
    );
    const shown = (of: Draft | undefined, key: string): string | undefined =>
      of?.fields.find((entry) => entry.key === key)?.value;
    const fresh = headline.some((key) => shown(made, key) !== shown(opts.before, key));
    if (long === undefined || headline.length === 0 || !fresh) return made;
    const tight = headline.map((key) => ({ id: `field:${key}`, ratio: long.chars / long.max }));
    try {
      return (await this.#translation.shorter(job, made, manifest, tight, about)) ?? made;
    } catch (error) {
      if (opts.signal?.aborted === true) throw error;
      // That it is long is said above the preview.
      log.warn("a translated headline could not be made shorter", { jobId: job.id, error });
      return made;
    }
  }

  /** The lines that were made of these clips already, where they are in this language. */
  #linesKept(job: JobRow, clips: readonly { id: string }[], to: string): ClipLines[] | undefined {
    const kept = notesOf(job).lines ?? keptDraftSchema.safeParse(job.draft).data?.subtitles ?? [];
    const lines = clips.flatMap(
      ({ id }) => kept.find(({ mediaId, language }) => mediaId === id && sameLanguage(language, to)) ?? [],
    );
    return lines.length === clips.length ? lines : undefined;
  }

  /**
   * A request whose clips get what is said in them under them. They are heard once; then the
   * lines are written while the texts of the design are. It can be given up at any moment.
   */
  #subtitle(started: JobRow): Promise<Outcome | typeof DROPPED> {
    return this.#reading(started.id, async (signal) => {
      let job = started;
      // It takes long enough to be given up: the button for that is there from the start.
      await this.#show(job.id, this.#workingCard(job)).catch((error: unknown) =>
        this.#deps.log.warn("a card could not be updated", { jobId: started.id, error }),
      );
      const status = this.#progress(job, signal);
      const onStep = (at: SubtitleStep): void => void status.set(M.subtitleStep(job.id, at));
      let stage: Stage = "download";
      try {
        this.#pinGroupStyle(job);
        const media = await this.#download(job);
        const hearing = this.#translation.hear(job, media.items, { signal, onStep });
        // What is wrong with a file is said first by whoever reads it.
        hearing.catch(() => undefined);
        const briefs = await this.#inspect(job, media);
        stage = "understanding";
        const heard = await hearing;
        // The others need not hear what was heard here.
        job = await this.#spread(job);
        const speaking = heard.filter(({ said = [] }) => said.length > 0);
        const [first] = speaking;
        if (first === undefined && job.wish?.material === false) {
          throw new Stop("no_speech", "nobody speaks in the clips", M.noSpeech(job.id), false, stage);
        }
        if (first === undefined) {
          const { pinnedTemplateId } = notesOf(job);
          const pinned = this.#manifests().find(({ id }) => id === pinnedTemplateId);
          // The template somebody chose is kept, and has no lines.
          if (pinned?.subtitles?.only !== true) job = this.#wished(job, { subtitles: false, bare: false });
        }
        const asked = this.#target(job);
        const to =
          first === undefined
            ? undefined
            : (asked ?? languageOf(job.editorText) ?? this.#translation.spokenLanguage(first));
        const writing =
          to === undefined ? Promise.resolve([]) : this.#linesOf(job, speaking, to, { signal, onStep });
        // It is waited for below; until then nobody would take its failure.
        writing.catch(() => undefined);
        const before = keptDraftSchema.safeParse(job.draft).data;
        const drafted = await this.#written(job, media.items, briefs, {
          ...(to === undefined ? {} : { to }),
          ...(first === undefined ? {} : { said: this.#translation.words(speaking) }),
        });
        if (drafted.kind !== "proposal") {
          // The lines are kept for when the question is answered.
          await writing.catch(() => undefined);
          return drafted;
        }
        await this.#spreadLanguages(job, drafted.draft);
        const bare = unitsOf(drafted.draft, drafted.manifest).length === 0;
        const [subtitles, draft] = await Promise.all([
          writing,
          this.#translated(job, drafted, bare ? (to ?? asked) : asked, { before, signal }),
        ]);
        const made = this.#rebuilt(job, subtitles.length === 0 ? draft : { ...draft, subtitles });
        return {
          kind: "proposal",
          ...made,
          ...(first === undefined ? { remarks: [M.noSpeechGoesOn] } : {}),
        };
      } catch (error) {
        if (signal.aborted) throw error;
        return this.#failed(job, stage, error);
      } finally {
        await status.stop();
      }
    });
  }

  /** The lines under the clips in this language: those that are there, or new ones, which are kept at once. */
  async #linesOf(
    job: JobRow,
    speaking: Parameters<TranslationStage["lines"]>[1],
    to: string,
    run: { signal: AbortSignal; onStep: (at: SubtitleStep) => void },
  ): Promise<ClipLines[]> {
    const kept = this.#linesKept(job, speaking, to);
    if (kept !== undefined) return kept;
    const look = this.#look(job);
    const lines = await this.#translation.lines(job, speaking, { to, look, about: this.#about(job), ...run });
    this.#note(job.id, { lines });
    return lines;
  }

  /**
   * The draft of a request in the words of its editor: the one of a request like it, one
   * without a word where there is none to write, or the model's.
   */
  async #written(
    job: JobRow,
    items: MediaItem[],
    briefs: MediaBrief[],
    clips: { said?: string; to?: string } = {},
  ): Promise<Outcome> {
    const { base } = notesOf(job);
    const like = base === undefined ? undefined : this.#design(job, base);
    if (like !== undefined) return { kind: "proposal", ...like };
    const plain =
      subtitled(job) && job.wish?.material === false ? this.#plain(job, briefs, clips.to) : undefined;
    return plain === undefined ? this.#draft(job, items, briefs, clips.said) : { kind: "proposal", ...plain };
  }

  /** A design without a text of its own for the clips of a request: nobody has to be asked for one. */
  #plain(job: JobRow, briefs: MediaBrief[], language = "ar"): Designed | undefined {
    const pinned = this.#required(job);
    const kinds = this.#kinds(job);
    const wordless = (manifest: TemplateManifest): boolean =>
      misfit(manifest, kinds, true) === undefined && manifest.fields.every((def) => !def.required);
    const all = this.#manifests();
    const offered = this.#offered(job, all, kinds, pinned);
    const named = (among: TemplateManifest[], id: string): TemplateManifest[] =>
      among.filter((manifest) => manifest.id === id);
    const choice =
      pinned === undefined
        ? [...named(offered, SPEECH_TEMPLATE), ...offered, ...named(all, SPEECH_TEMPLATE), ...all]
        : named(all, pinned);
    const manifest = choice.find(wordless);
    if (manifest === undefined) return undefined;
    const draft: Draft = {
      outcome: "proposal",
      question: null,
      language,
      templateId: manifest.id,
      sizes: this.#ownShape(job, briefs, manifest),
      fields: [],
      slideFields: [],
      placements: [],
    };
    return this.#design(job, draft);
  }

  /** The template a request has to be made in: a chosen one, or the one that has nothing beside the lines. */
  #required(job: JobRow): string | undefined {
    const { pinnedTemplateId } = notesOf(job);
    if (pinnedTemplateId !== undefined || job.wish?.bare !== true) return pinnedTemplateId;
    return this.#manifests().some(({ id }) => id === BARE_TEMPLATE) ? BARE_TEMPLATE : undefined;
  }

  /** The size a clip is nearest to, where it is to stay as it is: nothing of it is cut away. */
  #ownShape(job: JobRow, briefs: MediaBrief[], manifest: TemplateManifest): SizeId[] {
    const clip = briefs.find(({ kind }) => kind === "video");
    if (job.wish?.bare !== true || clip === undefined) return [];
    const shape = Math.log(clip.width / clip.height);
    const off = (size: SizeId): number => Math.abs(Math.log(SIZES[size].width / SIZES[size].height) - shape);
    return [...manifest.sizes].sort((a, b) => off(a) - off(b)).slice(0, 1);
  }

  /** The draft with the job it describes, which is checked once more: its texts are others now. */
  #rebuilt(job: JobRow, draft: Draft): Designed {
    const made = this.#design(job, draft);
    if (made !== undefined) return made;
    const detail = "the draft no longer fits its template";
    throw new Stop("bad_draft", detail, M.failed.understanding(job.id), true, "understanding");
  }

  /**
   * Draws the lines of a request in this look. Their words stay as they are. "same" when they
   * are drawn in it already, "stale" where nothing can be drawn anew.
   */
  async setLook(jobId: number, look: SubtitleLook, by: number): Promise<"done" | "same" | "stale"> {
    const { store, clock, config } = this.#deps;
    const job = store.getJob(jobId);
    if (job === undefined || !subtitled(job)) return "stale";
    if (this.#look(job) === look) return "same";
    const wish = { ...(job.wish ?? AS_IT_IS), look };
    if (job.state === "proposed" && this.#unchosen(job)) {
      // Nothing is drawn yet: the video of the story that is chosen has it.
      store.patchJob(jobId, { wish }, clock.now());
      return "done";
    }
    const change = { wish, specRev: job.specRev + 1 };
    if (job.state === "proposed") {
      store.patchJob(jobId, change, clock.now());
      const design = this.#design({ ...job, ...change });
      if (design === undefined) return "stale";
      await writeJobSpec(jobDir(config.dataDir, jobId), design.spec);
      const card = this.#proposalCard({ ...job, ...change }, design);
      await this.#show(jobId, card);
      await this.#linesFile({ ...job, ...change }, design.draft, card);
      return "done";
    }
    const event = { actor: `user:${by}`, now: clock.now(), note: "another look", data: { look } };
    if (!store.moveJob(jobId, "preview_ready", "preview_queued", event, { ...change, pending: null })) {
      return "stale";
    }
    await this.#movedOn(jobId);
    await this.#disarmPreviews(jobId);
    await this.#enqueued(jobId, "preview");
    return "done";
  }

  /**
   * Makes the request in these languages too, each from the texts it was written in. "same"
   * when it is in them already, "stale" while it has no texts yet.
   */
  async inLanguages(
    jobId: number,
    languages: readonly string[],
    by: number,
  ): Promise<"done" | "same" | "stale"> {
    const { store, clock } = this.#deps;
    const job = store.getJob(jobId);
    const draft = keptDraftSchema.safeParse(job?.draft).data;
    if (job === undefined || draft === undefined || this.#unchosen(job)) return "stale";
    const shown = draft.subtitles?.[0]?.language ?? draft.language;
    const wanted = [...new Set(languages)].filter((language) => !sameLanguage(language, shown));
    if (wanted.length === 0) return "same";
    store.noteJob(jobId, {
      actor: `user:${by}`,
      now: clock.now(),
      note: "in more languages",
      data: { languages: wanted },
    });
    const base = this.#baseOf(job) ?? asWritten(draft);
    for (const language of wanted) await this.#copyFor(job, { language, notes: { base } });
    return "done";
  }

  /**
   * Puts what is said in a request's clips under them, in the first of these languages (none:
   * its page's, or its own), and makes a request like it in each of the others. Its texts stay
   * as they are. One that was approved already stays too, and a request like it gets the lines.
   * "no_speech": nobody speaks in it. "unheard": what is said was not written out. "no_place":
   * the template of a montage shows no lines.
   */
  async addSubtitles(
    jobId: number,
    { languages = [], look }: { languages?: readonly string[]; look?: SubtitleLook | undefined },
    by: number,
  ): Promise<"done" | "no_clips" | "no_speech" | "unheard" | "no_place" | "stale"> {
    const { store, clock } = this.#deps;
    const job = store.getJob(jobId);
    if (job === undefined) return "stale";
    const [language = job.wish?.language ?? null, ...alsoIn] = languages;
    const wish: Wish = {
      ...(job.wish ?? AS_IT_IS),
      language,
      subtitles: true,
      look: look ?? job.wish?.look ?? null,
    };
    if (job.kind === "montage") return this.#subtitleCut(job, wish, alsoIn, by);
    const design = this.#design(job);
    if (design === undefined || subtitled(job)) return "stale";
    const kinds = this.#kinds(job);
    if (!kinds.includes("video")) return "no_clips";
    // A template that has no place for lines gives way to one that has.
    const fits = misfit(design.manifest, kinds, true) === undefined;
    const notes: Notes = {
      ...(fits ? { base: asWritten(design.draft) } : {}),
      ...(alsoIn.length === 0 ? {} : { alsoIn }),
    };
    if (SETTLED.includes(job.state)) {
      await this.#copyFor(job, { wish, notes });
      return "done";
    }
    const moved = store.moveJob(
      jobId,
      ["proposed", "preview_ready"],
      "understanding",
      { actor: `user:${by}`, now: clock.now(), note: "with subtitles", data: { languages, look } },
      { wish, pending: orNone(notes), designBefore: null },
    );
    if (!moved) return "stale";
    await this.#movedOn(jobId);
    await this.#disarmPreviews(jobId);
    await this.#show(jobId, { text: M.receiptWorking(jobId) });
    this.#deps.track(this.begin(jobId));
    return "done";
  }

  /** The same for a montage: its video stays as it was cut, and what is said in it is known already. */
  async #subtitleCut(
    job: JobRow,
    wish: Wish,
    alsoIn: string[],
    by: number,
  ): Promise<"done" | "no_speech" | "unheard" | "no_place" | "stale"> {
    const { store, clock } = this.#deps;
    const draft = keptDraftSchema.safeParse(job.draft).data;
    const footage = this.#montage.footage(job.id);
    const unchosen = this.#unchosen(job);
    if (footage === undefined || (draft?.subtitles?.length ?? 0) > 0) return "stale";
    if (unchosen ? job.state !== "proposed" : !SHOWN.includes(job.state)) return "stale";
    const { files } = footage.log;
    const videos = unchosen || draft === undefined ? this.#montage.stories(job.id) : [draft];
    const speaks = ({ cut }: Draft): boolean => cut !== undefined && spokenInCut(cut, files).length > 0;
    if (!videos.some(speaks)) return footage.unheard.length > 0 ? "unheard" : "no_speech";
    const shows = ({ templateId }: Draft): boolean =>
      this.#manifests(job).find(({ id }) => id === templateId)?.subtitles !== undefined;
    if (!videos.every(shows)) return "no_place";
    const also = alsoIn.length === 0 ? {} : { alsoIn };
    const event = { actor: `user:${by}`, now: clock.now(), note: "with subtitles", data: { wish } };
    if (unchosen) {
      const kept = [...new Set([...(notesOf(job).alsoIn ?? []), ...alsoIn])];
      const pending = kept.length === 0 ? job.pending : { ...notesOf(job), alsoIn: kept };
      store.patchJob(job.id, { wish, pending }, clock.now());
      store.noteJob(job.id, event);
      await this.showProposal(job.id);
      return "done";
    }
    if (SETTLED.includes(job.state)) {
      await this.#copyFor(job, { wish, notes: { ...also, ...(draft === undefined ? {} : { base: draft }) } });
      return "done";
    }
    const taking = this.#taking(job.state);
    if ("said" in taking) return "stale";
    store.patchJob(job.id, { wish }, clock.now());
    const notes: Notes = { finish: true, origin: taking.origin, ...also };
    return (await this.#change({ ...job, wish }, notes, by)) === "started" ? "done" : "stale";
  }

  /**
   * Words by themselves in another language: no request is made of them. They hold to the
   * glossary, and to the page they are for. `spent` is told what the model used. Undefined:
   * the model gave nothing of use. Throws the ClaudeError of a model that cannot be asked.
   */
  async translateWords(
    text: string,
    to: string,
    { outlet, spent }: { outlet?: OutletRow | undefined; spent(usage: StepUsage[]): void },
  ): Promise<{ text: string; doubts: string[] } | undefined> {
    const of = { outletId: outlet?.id ?? null, outletVersion: outlet?.version ?? null };
    const { profile, rules } = identityOf(of, this.#deps);
    return this.#translation.alone(text, {
      to,
      about: { ...rules("posts"), banned: profile.banned },
      ask: async (request) => {
        try {
          const { output, usage } = await request();
          spent(usage);
          this.#answered(usage);
          return output;
        } catch (error) {
          if (error instanceof ClaudeError) {
            spent(error.usage);
            this.askFailed(error);
          }
          throw error;
        }
      },
    });
  }

  /**
   * What people corrected in the translation of an approved request may settle a name or a term
   * for good: the admins are asked about each. The same corrections are gone through once.
   */
  async #learn(job: JobRow): Promise<void> {
    const { store, clock, log } = this.#deps;
    const draft = keptDraftSchema.safeParse(job.draft).data;
    const input = draft === undefined ? undefined : this.#translation.corrections(draft);
    if (input === undefined) return;
    const hash = createHash("sha256").update(JSON.stringify(input)).digest("hex").slice(0, 16);
    const before = store.events(job.id).filter((event) => event.note === LEARNED);
    if (before.some((event) => (event.data as { hash?: string } | null)?.hash === hash)) return;
    try {
      const terms = await this.#translation.learned(job.id, input);
      const data = { hash, terms: terms.length };
      store.noteJob(job.id, { actor: "bot", now: clock.now(), note: LEARNED, data });
      for (const term of terms) {
        const from = { language: input.to, byId: job.ownerId, jobId: job.id };
        await proposeTerm(this.#deps, { ...term, ...from });
      }
    } catch (error) {
      // The request goes on without it, and the next approval looks again.
      log.warn("nothing could be learned from the corrections of a request", { jobId: job.id, error });
    }
  }

  /** Every line in a file, where the card had no room for all: once for the lines as they are. */
  async #linesFile(job: JobRow, draft: Draft, card: Pick<Card, "left"> | undefined): Promise<void> {
    const { store, clock, api, log } = this.#deps;
    if ((card?.left ?? 0) === 0 || draft.subtitles === undefined) return;
    const text = linesAsFile(numberedLines(draft.subtitles, this.#look(job)));
    const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
    const sent = store.events(job.id).filter((event) => event.note === LINES_SENT);
    if (sent.some((event) => (event.data as { hash?: string } | null)?.hash === hash)) return;
    try {
      const messageId = await sendTextFile(api, job, {
        name: `relspot-${job.id}-lines.txt`,
        text,
        caption: M.linesFile(job.id),
      });
      store.linkMessage(job.chatId, messageId, job.id, "status", job.specRev);
      store.noteJob(job.id, { actor: "bot", now: clock.now(), note: LINES_SENT, data: { hash } });
    } catch (error) {
      log.warn("the lines of a request could not be sent as a file", { jobId: job.id, error });
    }
  }

  /**
   * Finds out which outlet a new request is for: by what was chosen for it, by its words, by
   * the place it was asked for in, or because there is one only. Undefined: nobody can tell, and the editor is asked.
   */
  async #whichOutlet(job: JobRow): Promise<JobRow | undefined> {
    const { store, clock, claude, log } = this.#deps;
    if (job.outletId !== null) return job;
    const outlets = store.outlets();
    const asked = this.#outletsAsked(job);
    const ids =
      asked.length > 0 || outlets.length < 2
        ? asked.length > 0
          ? asked
          : outlets.map(({ id }) => id)
        : await whichOutlets(job.editorText, {
            outlets,
            home: isGroup(job.chatId) ? store.outletOf(job)?.id : undefined,
            ask: (input) => this.#ask(job.id, () => claude.outletsMeant(input)),
            log,
          });
    const [first, ...alsoFor] = ids;
    const outlet = outlets.find(({ id }) => id === first);
    // Without any outlet at all there is nothing to choose: the work is done as the settings say.
    if (outlet === undefined) return outlets.length === 0 ? job : undefined;
    const patch = {
      outletId: outlet.id,
      outletVersion: outlet.version,
      ...(alsoFor.length === 0 ? {} : { pending: { ...notesOf(job), alsoFor } }),
    };
    store.patchJob(job.id, patch, clock.now());
    return { ...job, ...patch };
  }

  /**
   * Shows the templates to choose from: in place of the proposal, or in a message of its
   * own below a preview.
   */
  async showTemplates(jobId: number): Promise<boolean> {
    const job = this.#deps.store.getJob(jobId);
    if (job?.state !== "proposed" && job?.state !== "preview_ready") return false;
    // The stories of a montage come before its template.
    if (job.kind === "montage" && job.state === "proposed") return false;
    await this.#show(
      jobId,
      templateMenu(
        jobId,
        this.#manifests().filter((manifest) => this.#suits(job, manifest)),
      ),
    );
    return true;
  }

  /** Takes the templates away again: the proposal returns, or the menu below a preview goes. */
  async showProposal(jobId: number): Promise<boolean> {
    const { store, clock, api, log } = this.#deps;
    const job = store.getJob(jobId);
    if (job?.state === "proposed") {
      const card = this.#proposal(job);
      if (card === undefined) return false;
      await this.#show(jobId, card);
      return true;
    }
    // Below a preview the card is nothing but the menu.
    if (job?.state !== "preview_ready" || job.receiptMessageId === null) return false;
    await api
      .deleteMessage(job.chatId, job.receiptMessageId)
      .catch((error: unknown) => log.warn("the template menu could not be removed", { jobId, error }));
    store.patchJob(jobId, { receiptMessageId: null }, clock.now());
    return true;
  }

  /** What a template has to take to carry the request: its files, or the one video made of them. */
  #kinds(job: Pick<JobRow, "id" | "kind">): MediaItem["kind"][] {
    return job.kind === "montage" ? ["video"] : this.#deps.store.listMedia(job.id).map((item) => item.kind);
  }

  /** Whether the template can carry the request: what `misfit` finds nothing against. */
  #suits(job: Pick<JobRow, "id" | "kind" | "wish">, manifest: TemplateManifest): boolean {
    return misfit(manifest, this.#kinds(job), subtitled(job)) === undefined;
  }

  /** The editor chose the template: Claude fills that one. The video of a montage is put into it as it is. */
  async chooseTemplate(jobId: number, templateId: string, by: number): Promise<boolean> {
    const { store, clock } = this.#deps;
    const job = store.getJob(jobId);
    const chosen = this.#manifests().find((manifest) => manifest.id === templateId);
    if (job === undefined || chosen === undefined || !this.#suits(job, chosen)) return false;
    if (job.kind === "montage") {
      if (job.state !== "preview_ready") return false;
      const notes: Notes = {
        instruction: `Put this same video into the template "${templateId}" (${chosen.name}): write that template's fields from the material, and change nothing else. Every scene, its length, the order and the sound stay as they are.`,
        origin: "preview",
        pinnedTemplateId: templateId,
      };
      return (await this.#change(job, notes, by)) === "started";
    }
    const moved = store.moveJob(
      jobId,
      ["proposed", "preview_ready"],
      "understanding",
      { actor: `user:${by}`, now: clock.now(), note: ANOTHER_TEMPLATE, data: { templateId } },
      // A design the editor has left is not what a later failure goes back to.
      { pending: { pinnedTemplateId: templateId }, designBefore: null },
    );
    if (!moved) return false;
    await this.#movedOn(jobId);
    // A preview of the template that was left can no longer be approved.
    await this.#disarmPreviews(jobId);
    await this.#show(jobId, { text: M.receiptWorking(jobId) });
    this.#deps.track(this.begin(jobId));
    return true;
  }

  /**
   * One of a montage's stories was chosen, from their card or from the preview of another:
   * the video is made from it and previewed.
   */
  async chooseStory(jobId: number, no: number, by: number): Promise<boolean> {
    const { store, clock } = this.#deps;
    const job = store.getJob(jobId);
    if (job?.kind !== "montage" || (job.state !== "proposed" && job.state !== "preview_ready")) return false;
    const seen = job.state === "preview_ready";
    if (seen) this.#montage.setAside(job);
    const draft = this.#montage.stories(jobId)[no - 1];
    // A template the story was told in may have been deleted since.
    if (draft === undefined || this.#design(job, draft) === undefined) return false;
    const { alsoIn } = notesOf(job);
    if (alsoIn !== undefined || this.#isUnfinished(job, draft)) {
      const notes: Notes = {
        story: no,
        origin: seen ? "preview" : "proposal",
        ...(alsoIn === undefined ? {} : { alsoIn }),
      };
      return (await this.#change(job, notes, by)) === "started";
    }
    const moved = store.moveJob(
      jobId,
      job.state,
      "preview_queued",
      { actor: `user:${by}`, now: clock.now(), note: "story chosen", data: { story: no } },
      { draft, specRev: job.specRev + 1, pending: null, designBefore: null },
    );
    if (!moved) return false;
    this.#montage.chose(jobId, no);
    await this.#movedOn(jobId);
    if (seen) await this.#disarmPreviews(jobId);
    await this.#enqueued(jobId, "preview");
    return true;
  }

  /** [قصة أخرى]: a montage goes from its preview back to the stories it was offered. */
  async otherStory(jobId: number, by: number): Promise<boolean> {
    const { store, clock } = this.#deps;
    const job = store.getJob(jobId);
    if (job?.kind !== "montage" || this.#montage.stories(jobId).length < 2) return false;
    const moved = store.moveJob(
      jobId,
      "preview_ready",
      "proposed",
      { actor: `user:${by}`, now: clock.now(), note: "back to the stories" },
      { draft: null, pending: null },
    );
    if (!moved) return false;
    this.#montage.setAside(job);
    await this.#movedOn(jobId);
    await this.#disarmPreviews(jobId);
    const card = this.#proposal(job);
    if (card !== undefined) await this.#show(jobId, card);
    return true;
  }

  /**
   * [كل مقطع وحده]: what was sent for a montage becomes a request with a video for each
   * clip, and is understood as one. What was under way for the montage is given up.
   */
  async separate(jobId: number, by: number): Promise<boolean> {
    const { store, clock, track } = this.#deps;
    const job = store.getJob(jobId);
    if (job === undefined || !SEPARABLE.includes(job.state) || !canBeApart(store, job)) return false;
    this.#readings.get(jobId)?.abort();
    track(
      this.exclusive(jobId, async () => {
        const now = store.getJob(jobId);
        if (now?.kind !== "montage" || !SEPARABLE.includes(now.state)) return;
        const pinned = this.#pinned(now);
        const patch = {
          kind: "post" as const,
          draft: null,
          pending: orNone({
            ...waiting(notesOf(now)),
            ...(pinned === undefined ? {} : { pinnedTemplateId: pinned }),
          }),
        };
        const event = { actor: `user:${by}`, now: clock.now(), note: "a video for each clip" };
        if (now.state === "understanding") store.patchJob(jobId, patch, clock.now());
        else if (!store.moveJob(jobId, now.state, "understanding", event, patch)) return;
        store.clearAwaiting(jobId);
        await this.#show(jobId, { text: M.receiptWorking(jobId) }).catch((error: unknown) =>
          this.#deps.log.warn("a card could not be updated", { jobId, error }),
        );
        await this.#understand(jobId);
      }),
    );
    return true;
  }

  /** [تنفيذ]: the proposal is accepted, and its preview takes a place in the queue. */
  async go(jobId: number, by: number): Promise<boolean> {
    const { store, clock } = this.#deps;
    if (this.#unchosen(store.getJob(jobId))) return false;
    if (!store.moveJob(jobId, "proposed", "preview_queued", { actor: `user:${by}`, now: clock.now() })) {
      return false;
    }
    await this.#movedOn(jobId);
    await this.#enqueued(jobId, "preview");
    return true;
  }

  /**
   * [اعتماد]: the preview of this revision is approved, and the finals take a place in the
   * queue. "stale" when a newer preview has arrived since; "not_ready" when the job is not
   * at a preview.
   */
  async approve(jobId: number, rev: number, by: number): Promise<"queued" | "stale" | "not_ready"> {
    const { store, clock, api, log } = this.#deps;
    const job = store.getJob(jobId);
    if (job === undefined) return "not_ready";
    if (rev !== job.specRev) return "stale";
    // The run reports in a message of its own, below the preview.
    const moved = store.moveJob(
      jobId,
      "preview_ready",
      "final_queued",
      { actor: `user:${by}`, now: clock.now(), data: { specRev: rev } },
      { pending: null, receiptMessageId: null, statusMessageId: null },
    );
    if (!moved) return "not_ready";
    store.clearAwaiting(jobId);
    // A template menu left open below the preview goes, and the preview has done its part.
    if (job.receiptMessageId !== null) {
      await api
        .deleteMessage(job.chatId, job.receiptMessageId)
        .catch((error: unknown) => log.warn("the template menu could not be removed", { jobId, error }));
    }
    await this.#disarmPreviews(jobId);
    // The texts are written while the files render.
    this.#writeTexts(job);
    this.#deps.track(this.#learn(job));
    await this.#enqueued(jobId, "final");
    return "queued";
  }

  /** Whether the bot still works where this job's messages go: a group may have let it go since. */
  #served(job: JobRow): boolean {
    return !isGroup(job.chatId) || this.#deps.store.groupOf(job) !== undefined;
  }

  /** A finished job can be opened again while it has a design and its media, here or in the archive. */
  reopenable(job: JobRow): boolean {
    return (
      REOPENABLE.includes(job.state) &&
      this.#served(job) &&
      this.#design(job) !== undefined &&
      (job.mediaDeletedAt === null || this.#fetchable(job))
    );
  }

  /** The job's media is gone from the disk, and the archive has its inputs. */
  #fetchable(job: JobRow): boolean {
    return this.#deps.archive !== undefined && job.mediaDeletedAt !== null && job.archivedAt !== null;
  }

  /**
   * [إعادة فتح]: a finished job gets a new round. Its last design is previewed again, and
   * can be edited and approved like any preview; what the earlier rounds delivered stays
   * on record. A job whose media is no longer on the disk gets its inputs back from the
   * archive first, when it is in it: "fetching", and a message in the chat says how that ends.
   */
  async reopen(
    jobId: number,
    by: number,
  ): Promise<"queued" | "fetching" | "media_gone" | "template_gone" | "not_finished"> {
    const { store, track } = this.#deps;
    const job = store.getJob(jobId);
    if (job === undefined || !REOPENABLE.includes(job.state) || !this.#served(job)) return "not_finished";
    if (this.#design(job) === undefined) {
      // A design made in a template that was deleted since has nothing to be drawn with.
      const templateId = keptDraftSchema.safeParse(job.draft).data?.templateId;
      const known = this.#manifests(job).some((manifest) => manifest.id === templateId);
      return typeof templateId === "string" && !known ? "template_gone" : "not_finished";
    }
    if (job.mediaDeletedAt !== null) {
      if (!this.#fetchable(job)) return "media_gone";
      // A second press while the files are on their way starts nothing more.
      if (!this.#fetching.has(jobId)) {
        this.#fetching.add(jobId);
        track(this.#fetch(job, by).finally(() => this.#fetching.delete(jobId)));
      }
      return "fetching";
    }
    if (!this.#newRound(job, by)) return "not_finished";
    await this.#enqueued(jobId, "preview");
    return "queued";
  }

  /** Gives a finished job its next round, waiting for a preview. False when it is no longer where it was. */
  #newRound(job: JobRow, by: number): boolean {
    const { store, clock } = this.#deps;
    const round = job.round + 1;
    return store.moveJob(
      job.id,
      job.state,
      "preview_queued",
      { actor: `user:${by}`, now: clock.now(), note: "reopened", data: { round } },
      // The new round reports in messages of its own.
      { round, failure: null, pending: null, receiptMessageId: null, statusMessageId: null },
    );
  }

  /**
   * Brings a job's inputs back from the archive, then opens it again. One message tells
   * the editor that it is under way and then how it ended. The inputs are gathered beside
   * their place and take it only when all of them are there.
   */
  async #fetch(job: JobRow, by: number): Promise<void> {
    const { store, clock, api, archive, admit, config, log } = this.#deps;
    if (archive === undefined) return;
    let noticeId: number | undefined;
    /** Says it in the one message; `again` puts [إعادة فتح] under it. */
    const say = async (text: string, again = false): Promise<void> => {
      const extra = again ? { reply_markup: new InlineKeyboard().text(B.reopen, `j:${job.id}:reopen`) } : {};
      try {
        if (noticeId !== undefined) {
          try {
            await api.editMessageText(job.chatId, noticeId, text, extra);
            return;
          } catch (error) {
            if (unchanged(error)) return;
            if (!gone(error)) throw error;
          }
        }
        noticeId = (await this.#tell(job, text, extra)).message_id;
      } catch (error) {
        log.warn("an editor could not be told about the fetching of their job's files", {
          jobId: job.id,
          error,
        });
      }
    };

    await say(M.fetching(job.id));
    const dir = jobDir(config.dataDir, job.id);
    const gathered = path.join(dir, FETCH_FOLDER);
    try {
      const prefix = archiveKeys.inputs(job.id);
      const listed = await archive.list(prefix);
      if (listed.length === 0) throw new ArchiveError(`the archive holds no input of job ${job.id}`);
      const inputBytes = listed.reduce((sum, entry) => sum + entry.bytes, 0);
      if (admit !== undefined && (await admit(inputBytes)) !== "ok") {
        log.info("a job's files were not fetched: the disk has no room for them", {
          jobId: job.id,
          inputBytes,
        });
        await say(M.fetchNoRoom(job.id), true);
        return;
      }
      await rm(gathered, { recursive: true, force: true });
      for (const { key } of listed) {
        const dest = path.resolve(gathered, key.slice(prefix.length));
        if (!dest.startsWith(`${gathered}${path.sep}`)) {
          throw new ArchiveError(`the archive names a file outside the job's folder: "${key}"`);
        }
        await archive.get(key, dest);
      }
      await rm(path.join(dir, "input"), { recursive: true, force: true });
      await rename(gathered, path.join(dir, "input"));
      await rm(path.join(dir, "work"), { recursive: true, force: true });
      const bytes = await folderBytes(dir);
      // Back on record and into its new round in one step: a sweep in between would take
      // the files of a job that finished long ago.
      const current = store.getJob(job.id);
      const opened =
        current !== undefined &&
        current.mediaDeletedAt !== null &&
        store.restoreMedia(job.id, bytes, clock.now()) &&
        this.#newRound(current, by);
      if (!opened) throw new Error("the job was no longer waiting for its files");
    } catch (error) {
      // What was gathered so far is not kept: the job's media is gone until all of it is back.
      await rm(path.join(dir, "work"), { recursive: true, force: true }).catch(() => undefined);
      log.error("a job's files could not be fetched from the archive", { jobId: job.id, error });
      await say(M.fetchFailed(job.id), true);
      return;
    }
    await say(M.fetched(job.id));
    await this.#enqueued(job.id, "preview");
  }

  /**
   * Puts in the archive what was delivered and is not yet in it, the longest delivered
   * first. An archive that does not answer is not asked again for each job in turn: the
   * rest waits for the next round.
   */
  async archivePending(): Promise<void> {
    const { store, archive } = this.#deps;
    if (archive === undefined) return;
    for (const job of store.unarchived()) {
      if (this.#stopped || !(await this.#archive(job.id))) return;
    }
  }

  /**
   * Puts a delivery in the archive: the job's inputs and the finals of its round. One run
   * at a time for a job. Never rejects; false when the archive did not take it.
   */
  #archive(jobId: number): Promise<boolean> {
    const running = this.#archiving.get(jobId);
    if (running !== undefined) return running;
    const run = this.#archiveNow(jobId).finally(() => this.#archiving.delete(jobId));
    this.#archiving.set(jobId, run);
    return run;
  }

  async #archiveNow(jobId: number): Promise<boolean> {
    const { store, clock, archive, config, log } = this.#deps;
    const job = store.getJob(jobId);
    if (archive === undefined || job?.state !== "delivered") return true;
    if (job.archivedAt !== null || job.mediaDeletedAt !== null) return true;
    const dir = jobDir(config.dataDir, jobId);
    try {
      const files: { key: string; file: string }[] = [];
      const inputs = await readdir(path.join(dir, "input"), { recursive: true, withFileTypes: true });
      for (const entry of inputs) {
        if (!entry.isFile()) continue;
        const file = path.join(entry.parentPath, entry.name);
        const name = path.relative(path.join(dir, "input"), file).split(path.sep).join("/");
        files.push({ key: archiveKeys.inputs(jobId) + name, file });
      }
      const listed = await readFile(path.join(dir, "output", "final", "result.json"), "utf8");
      const { outputs } = JSON.parse(listed) as JobResult;
      // A delivery always has both: a folder without them is not what was delivered.
      if (files.length === 0 || outputs.length === 0) throw new Error("the job's files are not all there");
      for (const output of outputs) {
        const ext = path.extname(output.file).slice(1) || "jpg";
        const name = finalFileName(jobId, output.pieceId, output.size, ext);
        files.push({ key: archiveKeys.finals(jobId, job.round) + name, file: path.join(dir, output.file) });
      }
      // What an earlier round or an earlier try already put there is not sent again.
      const there = new Map((await archive.list(`jobs/${jobId}/`)).map((entry) => [entry.key, entry.bytes]));
      let sent = 0;
      for (const { key, file } of files) {
        if (there.get(key) === (await stat(file)).size) continue;
        await archive.put(key, file);
        sent += 1;
      }
      // Not marked when the job was opened again meanwhile: its next delivery is archived in its turn.
      if (store.markArchived(jobId, job.round, clock.now())) {
        log.info("a job was archived", { jobId, round: job.round, files: files.length, sent });
      }
      return true;
    } catch (error) {
      log.warn("a job could not be archived: it is tried again with the next sweep", { jobId, error });
      // Only the archive's own refusal ends a round: a job whose files are not right does not hold the others back.
      return !(error instanceof ArchiveError);
    }
  }

  /**
   * Writes the platform texts of a delivered job again and sends those that are missing.
   * `noticeId` is the message that said they failed. False when there is nothing to do.
   */
  async retryTexts(jobId: number, noticeId?: number): Promise<boolean> {
    const { store, api, log, track } = this.#deps;
    const job = store.getJob(jobId);
    if (job?.state !== "delivered" || this.#rewriting.has(jobId)) return false;
    const sent = new Set(store.deliveredKeys(jobId, job.round));
    if (this.#identity(job).networks.every((platform) => sent.has(`text:${platform.id}`))) return false;
    this.#rewriting.add(jobId);
    if (noticeId !== undefined) {
      await api
        .editMessageText(job.chatId, noticeId, M.textsWorking(jobId))
        .catch((error: unknown) => log.warn("a notice could not be updated", { jobId, error }));
    }
    track(
      this.exclusive(jobId, async () => {
        try {
          this.#writeTexts(job);
          await this.#deliverTexts(job, noticeId);
        } catch (error) {
          log.error("the platform texts could not be sent", { jobId, error });
          await this.#textsNotice(job, noticeId).catch(() => undefined);
        } finally {
          this.#rewriting.delete(jobId);
          this.#texts.delete(jobId);
        }
      }),
    );
    return true;
  }

  /**
   * A button moved the job on: what the chat was asked about it is asked no longer. A
   * question left open would take the chat's next message, meant for a request of its own.
   */
  async #movedOn(jobId: number): Promise<void> {
    this.#deps.store.clearAwaiting(jobId);
    await this.#closeStyleAsk(jobId, "taken back");
  }

  /**
   * [تعديل]: asks for the change in words. The chat's next text is taken as the instruction;
   * in a group, the next text of the person who pressed.
   */
  async askEdit(jobId: number, by?: number): Promise<boolean> {
    const job = this.#deps.store.getJob(jobId);
    if (job === undefined || !EDITABLE.includes(job.state)) return false;
    const asked = by ?? job.ownerId;
    this.#await(job, asked, "edit");
    await this.#askPerson(job, asked, M.typeEdit(jobId));
    return true;
  }

  /**
   * Asks for the new style: in words, by a picture, or both. The question waits as long as
   * a picture waits for its text, and can be taken back: what the chat sends while it is
   * open is taken as its answer, and must not be taken so for ever. In a group it is the
   * person who pressed who is asked.
   */
  async askStyle(jobId: number, by?: number): Promise<boolean> {
    const { store, clock, config } = this.#deps;
    const job = store.getJob(jobId);
    if (job === undefined || !EDITABLE.includes(job.state) || this.#unchosen(job)) return false;
    // Asked again: the earlier question goes, and the wait starts over.
    await this.#closeStyleAsk(jobId, "taken back");
    const asked = by ?? job.ownerId;
    this.#await(job, asked, "style");
    const question = styleQuestion(jobId);
    const messageId = await this.#askPerson(
      job,
      asked,
      question.text,
      question.buttons === undefined ? {} : { reply_markup: question.buttons },
    );
    const cancel = clock.after(config.pendingTextMs, () =>
      this.#deps.track(this.#closeStyleAsk(jobId, "over", messageId)),
    );
    this.#styleAsks.set(jobId, { messageId, cancel });
    return true;
  }

  /** [تراجع] under the question for a new style: the question is taken back. */
  async unaskStyle(jobId: number, messageId: number | undefined): Promise<boolean> {
    const { store, api, log } = this.#deps;
    const job = store.getJob(jobId);
    if (job === undefined || !store.isAwaited(jobId, "style")) return false;
    // A question asked by an earlier run of the bot is known only by the press on it.
    if (!this.#styleAsks.has(jobId) && messageId !== undefined) {
      store.clearAwaiting(jobId, "style");
      await api
        .deleteMessage(job.chatId, messageId)
        .catch((error: unknown) => log.warn("a question could not be removed", { jobId, error }));
      return true;
    }
    await this.#closeStyleAsk(jobId, "taken back");
    return true;
  }

  /**
   * The question for a new style is over. Answered, it stays in the chat without its
   * button. Taken back, or left behind by a button that moved the job on, it goes. Waited
   * out, it says so. `only` names the question whose time ran out: a later one is left alone.
   */
  async #closeStyleAsk(jobId: number, how: "answered" | "taken back" | "over", only?: number): Promise<void> {
    const { store, api, log } = this.#deps;
    const ask = this.#styleAsks.get(jobId);
    const job = store.getJob(jobId);
    if (only === undefined || ask?.messageId === only) store.clearAwaiting(jobId, "style");
    if (ask === undefined || job === undefined || (only !== undefined && ask.messageId !== only)) return;
    ask.cancel();
    this.#styleAsks.delete(jobId);
    const warn = (error: unknown): void => log.warn("a question could not be closed", { jobId, error });
    if (how === "answered") {
      await api.editMessageReplyMarkup(job.chatId, ask.messageId, {}).catch(warn);
    } else if (how === "over") {
      await api.editMessageText(job.chatId, ask.messageId, M.styleAskOver(jobId)).catch(warn);
    } else {
      await api.deleteMessage(job.chatId, ask.messageId).catch(warn);
    }
  }

  /**
   * [إيقاف التصميم]: the design in the making is given up, and the job goes back to where
   * the design was asked for. Nothing of the job is lost, as a cancellation would lose it.
   */
  async stopDesign(jobId: number, by: number): Promise<boolean> {
    const { store, log } = this.#deps;
    const job = store.getJob(jobId);
    if (job?.state !== "designing") return false;
    log.info("a design was stopped", { jobId, by });
    const running = this.#designs.get(jobId);
    if (running !== undefined) {
      // The design's own run ends it: it is told why it was called off.
      this.#halted.add(jobId);
      running.abort();
      return true;
    }
    // No run holds the design (it is about to begin, or has just ended): the job is put back here.
    const stopped: DesignEnding = { kind: "note", text: M.designStopped(jobId) };
    this.#deps.track(this.exclusive(jobId, () => this.#concludeDesign(jobId, notesOf(job), stopped)));
    return true;
  }

  /**
   * The files of the job's own template, when its draft is made in it and the team has not
   * saved it as it is.
   */
  #unsavedStyle(job: JobRow): StoredFile[] | undefined {
    const { store } = this.#deps;
    if (keptDraftSchema.safeParse(job.draft).data?.templateId !== OWN_TEMPLATE_ID) return undefined;
    const own = store.ownTemplate(job.id);
    if (own === undefined) return undefined;
    const files = JSON.stringify(own);
    const saved = store
      .teamTemplates()
      .some((template) => template.jobId === job.id && JSON.stringify(template.files) === files);
    return saved ? undefined : own;
  }

  /** Asks for the name. False unless the job was delivered with its own template and that is not saved yet. */
  async askTemplateName(jobId: number, by?: number): Promise<boolean> {
    const job = this.#deps.store.getJob(jobId);
    if (job?.state !== "delivered" || this.#unsavedStyle(job) === undefined) return false;
    const asked = by ?? job.ownerId;
    this.#await(job, asked, "name");
    await this.#askPerson(job, asked, M.typeTemplateName(jobId));
    return true;
  }

  /**
   * Saves the delivered job's own template as a template of the team, under this name.
   * "gone": the job has no style waiting to be saved. "failed": the renderer could not
   * load it; nothing of it is kept, and the editor was told.
   */
  async nameTemplate(
    jobId: number,
    name: string,
    by: number,
  ): Promise<"saved" | "empty" | "long" | "taken" | "gone" | "failed"> {
    const { store, api, renderer, config, clock, log } = this.#deps;
    const job = store.getJob(jobId);
    const own = job?.state === "delivered" ? this.#unsavedStyle(job) : undefined;
    if (job === undefined || own === undefined) return "gone";
    const taken = [
      ...renderer.templates().map((template) => template.manifest.name),
      ...store.teamTemplates().map((template) => template.name),
    ];
    const check = checkTemplateName(name, taken);
    if (check !== "ok") return check;
    const clean = cleanTemplateName(name);

    // The first id of the job's that is free: a job can save one style after another.
    let id = `team-${jobId}`;
    const row = { name: clean, files: own, jobId, savedBy: by, savedAt: clock.now() };
    for (let n = 2; !store.saveTeamTemplate({ id, ...row }); n++) {
      if (n > 99) return "gone";
      id = `team-${jobId}-${n}`;
    }
    const waited = (): void => store.clearAwaiting(jobId);
    try {
      await layOutTeamTemplate(config.dataDir, { id, name: clean, files: own });
      const problems = await renderer.reload();
      if (!renderer.templates().some((template) => template.manifest.id === id)) {
        throw new Error(
          `the renderer does not list "${id}": ${problems.map((problem) => problem.message).join("; ") || "no reason given"}`,
        );
      }
    } catch (error) {
      // Nothing of it stays: neither a row without a folder nor a folder no menu shows.
      log.error("a style could not be saved as a template", { jobId, id, error });
      store.deleteTeamTemplate(id);
      await rm(path.join(teamTemplatesDir(config.dataDir), id), { recursive: true, force: true }).catch(
        (failure: unknown) => log.warn("a template's folder could not be removed", { id, error: failure }),
      );
      await renderer
        .reload()
        .catch((failure: unknown) => log.warn("the templates could not be read again", { error: failure }));
      waited();
      await this.#tell(job, M.templateSaveFailed(jobId));
      return "failed";
    }
    waited();
    log.info("a style was saved as a template of the team", { jobId, id, name: clean, by });
    // The button did its work.
    if (job.statusMessageId !== null) {
      await api
        .editMessageReplyMarkup(job.chatId, job.statusMessageId)
        .catch((error: unknown) => log.warn("a used button could not be removed", { jobId, error }));
    }
    const told = await this.#tell(job, M.templateSaved(clean));
    store.linkMessage(job.chatId, told.message_id, jobId, "status", job.specRev);
    return "saved";
  }

  /** A text sent for this job: the answer to its question, or a change to make. */
  async say(jobId: number, text: string, by: number): Promise<Said> {
    if (await this.answer(jobId, text, by)) return "answered";
    return this.requestEdit(jobId, text, by);
  }

  /** Applies a change the editor asked for in words, wherever the job can still take one. */
  async requestEdit(jobId: number, words: string, by: number): Promise<Said> {
    const { store } = this.#deps;
    const job = store.getJob(jobId);
    if (job === undefined) return "none";
    const taking = this.#taking(job.state);
    if ("said" in taking) return taking.said;
    const notes: Notes = { instruction: words.trim(), origin: taking.origin };
    if (this.#unchosen(job)) {
      // The stories are told anew in the style they were told in.
      Object.assign(notes, waiting(notesOf(job)));
    }
    return this.#change(job, notes, by);
  }

  /** Begins a change of the job's design. */
  async #change(job: JobRow, notes: Notes, by: number): Promise<"started" | "busy"> {
    const { store, clock } = this.#deps;
    const jobId = job.id;
    const { origin, story } = notes;
    const event = {
      actor: `user:${by}`,
      now: clock.now(),
      ...(story === undefined
        ? { note: "edit", data: { origin } }
        : { note: "story chosen", data: { story } }),
    };
    // Someone else moved the job in this very moment: an edit, most likely.
    if (!store.moveJob(jobId, job.state, "editing", event, { pending: notes })) return "busy";
    // A preview of the draft as it was is of no use any more.
    this.#queue.abort(jobId);
    this.#saidToWait.delete(jobId);
    this.#heard(job, by);
    try {
      const text = story === undefined ? M.editWorking(jobId) : M.storyWorking(jobId, story);
      await this.#show(jobId, { text });
    } finally {
      this.#deps.track(this.exclusive(jobId, () => this.#edit(jobId)));
    }
    return "started";
  }

  /** A montage that has no video yet: its stories wait for the choice. */
  #unchosen(job: JobRow | undefined): boolean {
    return job?.kind === "montage" && keptDraftSchema.safeParse(job.draft).data?.cut === undefined;
  }

  /** Where a change finds the job, or why the job cannot take one now. */
  #taking(state: JobState): { origin: Origin } | { said: Said } {
    switch (state) {
      case "proposed":
        return { origin: "proposal" };
      case "preview_ready":
        return { origin: "preview" };
      case "preview_queued":
      case "previewing":
        return { origin: "render" };
      case "editing":
        return { said: "busy" };
      case "designing":
        return { said: "designing" };
      case "collecting":
      case "understanding":
      case "asking":
        return { said: "working" };
      case "final_queued":
      case "rendering_final":
      case "delivering":
        return { said: "late" };
      default:
        return { said: "finished" };
    }
  }

  /**
   * A look of its own for the job, asked for in words, by a reference picture (a file of the
   * job's input folder), or both. Taken wherever a change in words is, and answered like one.
   */
  async requestStyle(jobId: number, asked: { words: string; reference?: string }, by: number): Promise<Said> {
    const { store, clock } = this.#deps;
    const job = store.getJob(jobId);
    if (job === undefined) return "none";
    const taking = this.#taking(job.state);
    if ("said" in taking) return taking.said;
    if (this.#unchosen(job)) return "unchosen";
    const { origin } = taking;
    const words = asked.words.trim();
    // Neither a word nor a picture: there is nothing to design from.
    if (words === "" && asked.reference === undefined) return "none";
    const design: DesignAsk = {
      kind: "style",
      brief: words === "" ? STYLE_OF_REFERENCE : words,
      ...(asked.reference === undefined ? {} : { reference: asked.reference }),
    };
    const event = { actor: `user:${by}`, now: clock.now(), note: "new style", data: { origin } };
    if (!store.moveJob(jobId, job.state, "designing", event, { pending: { design, origin } })) return "busy";
    // A preview of the design as it was is of no use any more.
    this.#queue.abort(jobId);
    this.#saidToWait.delete(jobId);
    this.#heard(job, by);
    await this.#closeStyleAsk(jobId, "answered");
    const working = M.designWorking(jobId);
    try {
      // The editor sees that the picture was taken for this request, and began none.
      await this.#show(
        jobId,
        designingCard(jobId, asked.reference === undefined ? working : `${working}\n${M.styleFromPicture}`),
      );
    } finally {
      this.#deps.track(this.exclusive(jobId, () => this.#designing(jobId)));
    }
    return "started";
  }

  /**
   * A new style after a picture the editor sent, with the words that came with it. The
   * picture is kept among the job's inputs and is no medium of it. "unreadable": it could
   * not be fetched or read, and nothing changed.
   */
  async requestStyleFrom(
    jobId: number,
    sent: { fileId: string; mime: string | null; fileName: string | null },
    words: string,
    by: number,
  ): Promise<Said | "unreadable"> {
    const { store, files, config, log } = this.#deps;
    const job = store.getJob(jobId);
    if (job === undefined) return "none";
    const taking = this.#taking(job.state);
    if ("said" in taking) return taking.said;
    if (this.#unchosen(job)) return "unchosen";
    const input = path.join(jobDir(config.dataDir, jobId), "input");
    const name = inputName(REFERENCE_ID, sent.mime, sent.fileName);
    // Fetched beside the one in use: a picture that cannot be read replaces nothing.
    const incoming = `incoming-${name}`;
    try {
      await mkdir(input, { recursive: true });
      await files.fetch(sent.fileId, path.join(input, incoming));
      if ((await this.#shownReference(job, incoming)) === undefined)
        throw new Error("not a readable picture");
      for (const old of await readdir(input)) {
        if (old.startsWith(`${REFERENCE_ID}.`)) await rm(path.join(input, old), { force: true });
      }
      await rename(path.join(input, incoming), path.join(input, name));
    } catch (error) {
      log.warn("a reference picture could not be taken", { jobId, error });
      await rm(path.join(input, incoming), { force: true }).catch(() => undefined);
      return "unreadable";
    }
    return this.requestStyle(jobId, { words, reference: name }, by);
  }

  /** False when the job was already finished. Work in hand notices and lets go. */
  async cancel(jobId: number, by: number): Promise<boolean> {
    const { store, clock } = this.#deps;
    const job = store.getJob(jobId);
    if (job === undefined) return false;
    if (!store.moveJob(jobId, CANCELLABLE, "cancelled", { actor: `user:${by}`, now: clock.now() })) {
      return false;
    }
    this.#letGo(jobId);
    await this.#disarmPreviews(jobId);
    await this.#show(jobId, { text: `${this.#lead(job, by)}${M.cancelled(jobId)}` });
    return true;
  }

  /** Ends whatever still works on a job that was called off, or waits for it. */
  #letGo(jobId: number): void {
    this.#queue.abort(jobId);
    this.#designs.get(jobId)?.abort();
    this.#readings.get(jobId)?.abort();
    this.#saidToWait.delete(jobId);
    this.#texts.delete(jobId);
    this.#deps.store.clearAwaiting(jobId);
  }

  /**
   * The bot was put out of this group, or a link there was taken back: what is unfinished where
   * no link holds any more is called off. Gives the numbers of those requests; whoever can
   * still be told is told by the caller.
   */
  unserved(chatId: number): number[] {
    const { store, clock } = this.#deps;
    const event = { actor: "bot", now: clock.now(), note: "the bot no longer serves this place" };
    return store
      .listJobs({ chatId, states: CANCELLABLE })
      .filter((job) => store.groupOf(job) === undefined)
      .filter((job) => store.moveJob(job.id, CANCELLABLE, "cancelled", event))
      .map((job) => {
        this.#letGo(job.id);
        this.#forgetStyleAsk(job.id);
        return job.id;
      });
  }

  /** Lets go of the question for a style without touching its message, which is out of reach. */
  #forgetStyleAsk(jobId: number): void {
    this.#styleAsks.get(jobId)?.cancel();
    this.#styleAsks.delete(jobId);
  }

  /**
   * The group has a new number. Its links, waits, requests and memory go there at once; then
   * what waits for people is shown there again, since nothing written under the old number
   * can be pressed or answered. A second call for the same move finds nothing left to do.
   */
  async movedChat(from: number, to: number): Promise<void> {
    const { store, log } = this.#deps;
    const open = store.moveChat(from, to);
    // The number of a question's message means another message in the new chat.
    for (const jobId of open) this.#forgetStyleAsk(jobId);
    if (open.length > 0) log.info("the requests of a group went to its new number", { from, to, jobs: open });
    await Promise.all(
      open.map((jobId) =>
        this.exclusive(jobId, async () => {
          const job = store.getJob(jobId);
          // What is being worked on shows itself there when it is done.
          if (job !== undefined && WAITS_FOR_PEOPLE.includes(job.state)) await this.#resume(job, "failure");
        }).catch((error: unknown) =>
          log.error("a request could not be shown under its group's new number", { jobId, to, error }),
        ),
      ),
    );
    // A preview is made anew: its files are not kept once they were sent.
    this.#queue.wake();
  }

  /** A failed job that `retry` starts again: it failed at a stage that can be done again, and has its files. */
  #retryable(job: JobRow): boolean {
    return (
      job.state === "failed" &&
      job.failure !== null &&
      job.mediaDeletedAt === null &&
      RETRIED.includes(job.failure.stage)
    );
  }

  /** Starts a failed job again at the piece of work that failed. "media_gone": its files were deleted since. */
  async retry(jobId: number, by: number): Promise<boolean | "media_gone"> {
    const { store, clock } = this.#deps;
    const job = store.getJob(jobId);
    if (job?.state !== "failed" || job.failure === null) return false;
    if (job.mediaDeletedAt !== null) return "media_gone";
    const event = { actor: `user:${by}`, now: clock.now(), note: `retry: ${job.failure.stage}` };
    const lead = this.#lead(job, by);
    switch (job.failure.stage) {
      case "download":
      case "understanding":
        if (!store.moveJob(jobId, "failed", "understanding", event, { failure: null })) return false;
        await this.#show(jobId, this.#workingCard(job, lead));
        this.#deps.track(this.begin(jobId));
        return true;
      case "preview":
        if (!store.moveJob(jobId, "failed", "preview_queued", event, { failure: null })) return false;
        await this.#enqueued(jobId, "preview", lead);
        return true;
      case "final":
        if (!store.moveJob(jobId, "failed", "final_queued", event, { failure: null })) return false;
        await this.#enqueued(jobId, "final", lead);
        return true;
      case "delivery":
        // What already arrived is not sent again.
        if (!store.moveJob(jobId, "failed", "delivering", event, { failure: null })) return false;
        await this.#show(jobId, { text: `${lead}${M.delivering(jobId)}` });
        this.#deps.track(this.exclusive(jobId, () => this.#deliver(jobId)));
        return true;
      default:
        return false;
    }
  }

  // ----- after a restart, and before a stop

  /**
   * Takes up every unfinished job where the last process left it. Work that was cut off
   * starts again at the beginning of its stage; a job that waits for its editor gets the
   * message it waits under when that never arrived. Called once, before the bot listens.
   * Requests still gathering their pictures and their text are the intake's to take up.
   */
  async recover(): Promise<void> {
    const { store, log } = this.#deps;
    const resumed: number[] = [];
    // The oldest first: it has waited the longest.
    for (const job of store.listJobs({ states: UNFINISHED }).reverse()) {
      try {
        if (await this.#resume(job)) resumed.push(job.id);
      } catch (error) {
        log.error("a job could not be resumed", { jobId: job.id, state: job.state, error });
      }
    }
    if (resumed.length > 0) log.info("jobs were resumed", { jobs: resumed });
    this.#queue.wake();
  }

  /**
   * No render is started any more. What runs goes on to its end, except a design in the
   * making and the reading of a montage; what was left unfinished waits for the next start.
   */
  stop(): void {
    this.#stopped = true;
    this.#queue.stop();
    // A design takes minutes: it is given up, and made again from its start by the next run.
    for (const design of this.#designs.values()) design.abort();
    // So does the reading of a montage, and it goes on from what is kept of it.
    for (const reading of this.#readings.values()) reading.abort();
    for (const entry of this.#left.values()) entry.cancel?.();
    this.#left.clear();
  }

  /** In a stage of the bot's own work, with nothing working on it. */
  #abandoned(job: JobRow): boolean {
    return (
      WORKING.includes(job.state) && !this.#chains.has(job.id) && !this.#queue.running().includes(job.id)
    );
  }

  /**
   * Called whenever work on a job has ended. Work ends in such a stage only when Telegram
   * took neither its result nor the news of its failure; the job is then looked at again
   * later, so that it does not wait for a restart.
   */
  #lookAfter(jobId: number): void {
    if (this.#stopped) return;
    const { store, clock, log, track } = this.#deps;
    try {
      const job = store.getJob(jobId);
      const entry = this.#left.get(jobId);
      if (job === undefined || !(WORKING.includes(job.state) || QUEUED.includes(job.state))) {
        // It got somewhere: to its editor, or to its end.
        entry?.cancel?.();
        this.#left.delete(jobId);
        return;
      }
      if (!this.#abandoned(job) || entry?.cancel !== undefined || entry?.givenUp === true) return;
      if (entry !== undefined && entry.worked >= TAKE_UP_WORK_LIMIT) {
        entry.givenUp = true;
        log.error("a job is left as it is until the next start: its work keeps ending unfinished", {
          jobId,
          state: job.state,
          worked: entry.worked,
        });
        return;
      }
      const tries = (entry?.tries ?? 0) + 1;
      const waitMs = Math.min(TAKE_UP_FIRST_MS * 2 ** (tries - 1), TAKE_UP_LONGEST_MS);
      log.warn("a job was left unfinished: it is looked at again later", {
        jobId,
        state: job.state,
        attempt: tries,
        waitMs,
      });
      const next: Left = { tries, worked: entry?.worked ?? 0, cancel: undefined, givenUp: false };
      next.cancel = clock.after(waitMs, () => {
        next.cancel = undefined;
        track(this.#takeUp(jobId));
      });
      this.#left.set(jobId, next);
    } catch (error) {
      log.error("an unfinished job could not be looked after", { jobId, error });
    }
  }

  /** Starts an unfinished job's work again, once its editor can be reached. */
  async #takeUp(jobId: number): Promise<void> {
    const { store, api, log } = this.#deps;
    if (this.#stopped) return;
    const job = store.getJob(jobId);
    if (job !== undefined && this.#abandoned(job)) {
      try {
        // Asked first: work whose result nobody can be shown would end where it ended before.
        await api.sendChatAction(
          job.chatId,
          "typing",
          job.threadId === 0 ? {} : { message_thread_id: job.threadId },
        );
        const now = store.getJob(jobId);
        if (!this.#stopped && now !== undefined && this.#abandoned(now)) {
          log.info("an unfinished job is taken up again", { jobId, state: now.state });
          const entry = this.#left.get(jobId);
          if (entry !== undefined) entry.worked += 1;
          await this.#resume(now, "failure");
          this.#queue.wake();
        }
      } catch (error) {
        log.warn("an unfinished job could not be taken up", { jobId, error });
      }
    }
    this.#lookAfter(jobId);
  }

  /**
   * True when the job had work in hand that starts again now. After a restart its editor
   * is told that the bot is back; after a failure in a running bot there is nothing to tell.
   */
  async #resume(job: JobRow, after: "restart" | "failure" = "restart"): Promise<boolean> {
    const { store, clock, track } = this.#deps;
    const restart = after === "restart";
    const again = {
      actor: "bot",
      now: clock.now(),
      note: restart ? "resumed after a restart" : "taken up again after a failure",
    };
    // Back into the queue at the place it had.
    const requeue = (to: "preview_queued" | "final_queued"): boolean =>
      store.moveJob(job.id, job.state, to, again, { queuedAt: job.queuedAt ?? clock.now() });
    switch (job.state) {
      case "understanding":
        if (restart) await this.#sayResumed(job);
        track(this.begin(job.id));
        return true;
      case "editing":
        if (restart) await this.#sayResumed(job);
        track(this.exclusive(job.id, () => this.#edit(job.id)));
        return true;
      case "designing":
        if (restart) await this.#sayResumed(job);
        track(this.exclusive(job.id, () => this.#designing(job.id)));
        return true;
      case "previewing":
      case "rendering_final":
        if (!requeue(job.state === "previewing" ? "preview_queued" : "final_queued")) return false;
        this.#waitsAgain(job);
        if (restart) await this.#sayResumed(job);
        return true;
      case "delivering":
        // What already arrived is not sent again.
        if (restart) await this.#sayResumed(job);
        track(this.exclusive(job.id, () => this.#deliver(job.id)));
        return true;
      case "preview_queued":
      case "final_queued":
        this.#waitsAgain(job);
        return false;
      case "asking": {
        const { question, askedOutlet } = notesOf(job);
        if (job.receiptMessageId !== null) return false;
        if (askedOutlet === true) await this.#show(job.id, this.#whichCard(job));
        else if (question !== undefined) {
          await this.#show(job.id, questionCard(job.id, question, isGroup(job.chatId)));
        }
        return false;
      }
      case "proposed": {
        const card = job.receiptMessageId === null ? this.#proposal(job) : undefined;
        if (card !== undefined) await this.#show(job.id, card);
        return false;
      }
      case "preview_ready":
        // A preview that never arrived is rendered again.
        if (store.messagesOf(job.id, "preview").some((message) => message.rev === job.specRev)) return false;
        if (!requeue("preview_queued")) return false;
        this.#waitsAgain(job);
        if (restart) await this.#sayResumed(job);
        return true;
      default:
        return false;
    }
  }

  /** The job is in the queue of a new process: its card is brought up to date when its turn comes. */
  #waitsAgain(job: JobRow): void {
    this.#saidToWait.add(job.id);
    // The texts are written while the finals wait and render, as after an approval.
    if (job.state === "final_queued" || job.state === "rendering_final") this.#writeTexts(job);
  }

  /** Tells the editor that the bot is back and their job goes on. The work does not wait for it. */
  async #sayResumed(job: JobRow): Promise<void> {
    const { store, log } = this.#deps;
    try {
      const sent = await this.#tell(job, M.resumed(job.id));
      store.linkMessage(job.chatId, sent.message_id, job.id, "status", job.specRev);
    } catch (error) {
      log.warn("an editor could not be told that their job goes on", { jobId: job.id, error });
    }
  }

  // ----- understanding

  async #understand(jobId: number): Promise<void> {
    let job = this.#deps.store.getJob(jobId);
    if (job?.state !== "understanding") return;
    if (job.kind === "montage") {
      const told = await this.#tellStories(job);
      if (told !== DROPPED) await this.#conclude(jobId, told);
      return;
    }
    let stage: Stage = "download";
    let outcome: Outcome;
    try {
      // Whom it is for comes first: nothing is fetched or paid for before that is known.
      const known = await this.#whichOutlet(job);
      if (known === undefined) outcome = { kind: "which" };
      else {
        job = await this.#wishes(known);
        if (subtitled(job)) {
          const made = await this.#subtitle(job);
          if (made === DROPPED) return;
          outcome = made;
        } else {
          job = await this.#spread(job);
          this.#pinGroupStyle(job);
          const media = await this.#download(job);
          const briefs = await this.#inspect(job, media);
          stage = "understanding";
          outcome = await this.#written(job, media.items, briefs);
          if (outcome.kind === "proposal") {
            await this.#spreadLanguages(job, outcome.draft);
            const before = keptDraftSchema.safeParse(job.draft).data;
            const draft = await this.#translated(job, outcome, this.#target(job), { before });
            if (draft !== outcome.draft) outcome = { kind: "proposal", ...this.#rebuilt(job, draft) };
          }
        }
      }
    } catch (error) {
      outcome = this.#failed(job, stage, error);
    }
    await this.#conclude(jobId, outcome);
  }

  /**
   * Work on a montage that takes minutes and can be given up at any moment: by a
   * cancellation, by a choice that makes it pointless, or by the bot's stop. DROPPED then:
   * whoever gave it up says what becomes of the job.
   */
  async #reading<T>(jobId: number, work: (signal: AbortSignal) => Promise<T>): Promise<T | typeof DROPPED> {
    if (this.#stopped) return DROPPED;
    const abort = new AbortController();
    this.#readings.set(jobId, abort);
    try {
      const done = await work(abort.signal);
      return abort.signal.aborted ? DROPPED : done;
    } catch (error) {
      if (abort.signal.aborted) return DROPPED;
      throw error;
    } finally {
      if (this.#readings.get(jobId) === abort) this.#readings.delete(jobId);
    }
  }

  /** The job's card while it is read: it says how far that is, and has the button that ends it. */
  #progress(job: JobRow, signal: AbortSignal): StatusMessage {
    const { store, clock, api, log } = this.#deps;
    const { buttons } = this.#workingCard(job);
    const status = new StatusMessage(
      api,
      store,
      clock,
      { ...job, statusMessageId: store.getJob(job.id)?.receiptMessageId ?? null },
      {
        onlyEdit: true,
        ...(buttons === undefined ? {} : { buttons }),
        onError: (error) => log.warn("the status could not be updated", { jobId: job.id, error }),
      },
    );
    // Whoever gives the work up writes on the card: nothing late may cover that.
    signal.addEventListener("abort", () => void status.stop(), { once: true });
    return status;
  }

  /** Reads what came for a montage and has its stories told, and shows on its card how far that is. */
  #tellStories(job: JobRow): Promise<Outcome | typeof DROPPED> {
    return this.#reading(job.id, async (signal) => {
      const status = this.#progress(job, signal);
      let stage: Stage = "download";
      const onStep = (at: MontageStep): void => {
        stage = at.step === "fetching" ? "download" : "understanding";
        void status.set(M.montageStep(job.id, at));
      };
      try {
        const known = await this.#whichOutlet(job);
        if (known === undefined) return { kind: "which" };
        job = await this.#wishes(known);
        this.#pinGroupStyle(job);
        const footage = await this.#montage.read(job, { signal, onStep });
        // The others need not read what was read here.
        job = await this.#spread(job);
        const toLines = (at: SubtitleStep): void => void status.set(M.subtitleStep(job.id, at));
        const { base } = notesOf(job);
        if (base?.cut !== undefined && this.#design(job, base) !== undefined) {
          // Its story was told and chosen already, for a montage like it or before this was tried again.
          await this.#spreadLanguages(job, base);
          const made = await this.#finished(job, base, { signal, onStep: toLines });
          return { kind: "proposal", ...made };
        }
        job = await this.#speechless(job, footage);
        onStep({ step: "telling" });
        const exchange = this.#exchange(job.id);
        const aside = this.#aside(job.id);
        const told = await this.#montage.tell(job, footage, {
          ...(aside === undefined ? {} : { aside }),
          ...this.#storyRules(job, this.#pinned(job)),
          ...(exchange === undefined ? {} : { exchange }),
          signal,
        });
        const [only] = told.kind === "stories" ? told.stories : [];
        if (told.kind !== "stories" || told.stories.length > 1 || only === undefined) return told;
        const remarks = this.#alone(job, only);
        this.#note(job.id, { base: only });
        await this.#spreadLanguages(job, only);
        const made = await this.#finished(job, only, { signal, onStep: toLines });
        return { kind: "proposal", ...made, remarks: [...remarks, ...made.remarks] };
      } catch (error) {
        if (signal.aborted) throw error;
        return this.#failed(job, stage, error);
      } finally {
        await status.stop();
      }
    });
  }

  /** What the stories of a montage are told by, beside its material. */
  #storyRules(
    job: JobRow,
    chosen: string | undefined,
  ): Pick<
    Parameters<MontageStage["tell"]>[2],
    "templates" | "pinnedTemplateId" | "translatedTo" | "subtitled"
  > {
    const pinned = chosen ?? this.#required(job);
    const translatedTo = this.#translatedTo(job);
    return {
      templates: this.#offered(job, this.#videoTemplates(job, false), ["video"], pinned),
      ...(pinned === undefined ? {} : { pinnedTemplateId: pinned }),
      ...(translatedTo === undefined ? {} : { translatedTo }),
      subtitled: subtitled(job),
    };
  }

  /** A montage for which subtitles are wanted and in which nobody speaks goes on without, and its chat is told. */
  async #speechless(job: JobRow, { log, unheard }: Footage): Promise<JobRow> {
    if (!subtitled(job) || unheard.length > 0 || log.files.some(({ said = [] }) => said.length > 0)) {
      return job;
    }
    const pinned = this.#manifests().find(({ id }) => id === this.#pinned(job));
    if (pinned?.subtitles?.only === true) return job;
    await this.#tell(job, M.noSpeechInMaterial(job.id));
    return this.#wished(job, { subtitles: false, bare: false });
  }

  /**
   * A story that is alone is not asked about: its video is what people are shown. What its
   * card would have said of the material goes with that.
   */
  #alone(job: JobRow, story: Draft): string[] {
    this.#montage.offer(job.id, [story]);
    this.#montage.chose(job.id, 1);
    return this.#montage.offerOf(job)?.remarks ?? [];
  }

  /** The language of the lines under a video. Undefined: it has none, or nobody speaks in it. */
  #linesIn(job: JobRow, { cut, templateId }: Draft): string | undefined {
    const manifest = this.#manifests(job).find(({ id }) => id === templateId);
    if (cut === undefined || !subtitled(job) || manifest?.subtitles === undefined) return undefined;
    const spoken = this.#translation.spokenInMost(cut, this.#montage.footage(job.id)?.log.files ?? []);
    return spoken === undefined ? undefined : (this.#target(job) ?? languageOf(job.editorText) ?? spoken);
  }

  /** Whether the video of this story still lacks its language, or the lines under it. */
  #isUnfinished(job: JobRow, draft: Draft): boolean {
    const to = this.#target(job);
    const own = draft.translation?.from ?? draft.language;
    const lines = this.#linesIn(job, draft);
    const [there] = draft.subtitles ?? [];
    return (
      !sameLanguage(draft.language, to ?? own) ||
      (lines !== undefined &&
        (there === undefined || !(sameLanguage(there.language, lines) || sameLanguage(there.from, lines))))
    );
  }

  /**
   * The video of a montage as people see it: its texts in the language it is for, and what is
   * said in it under it. Stories are told in the words of the editor, and only the one that is
   * shown is translated. `before` is the video as it stood: what it has of this stays.
   */
  async #finished(
    job: JobRow,
    draft: Draft,
    opts: { before?: Draft; signal: AbortSignal; onStep(at: SubtitleStep): void },
  ): Promise<Designed & { remarks: string[] }> {
    const { before, signal, onStep } = opts;
    const written = asWritten(draft);
    const { manifest } = this.#rebuilt(job, written);
    const to = this.#linesIn(job, written);
    const wordless = unitsOf(written, manifest).length === 0;
    const stood = before ?? (draft.translation === undefined ? undefined : draft);
    const files = this.#montage.footage(job.id)?.log.files ?? [];
    const [texts, lines] = await Promise.all([
      this.#translated(
        job,
        { draft: written, manifest },
        wordless ? (to ?? this.#target(job)) : this.#target(job),
        { before: stood, signal },
      ),
      to === undefined || written.cut === undefined
        ? undefined
        : this.#translation.cutLines(job, written.cut, files, {
            to,
            look: this.#look(job),
            about: this.#about(job),
            before: (before ?? draft).subtitles?.[0],
            signal,
            onStep,
          }),
    ]);
    const made = this.#rebuilt(job, lines === undefined ? texts : { ...texts, subtitles: [lines] });
    const unheard =
      subtitled(job) && draft.cut !== undefined ? this.#montage.unheardIn(job, draft.cut, before?.cut) : [];
    const silent = subtitled(job) && lines === undefined && unheard.length === 0;
    return {
      ...made,
      remarks: [
        ...(unheard.length === 0 ? [] : [M.unheardInVideo(unheard)]),
        // Of a video that was changed it is said once: when the last of its lines went.
        ...(silent && (before === undefined || before.subtitles !== undefined) ? [M.noSpeechInVideo] : []),
      ],
    };
  }

  /** The same while a change is made: the card of the request says how far that is. */
  async #finishing(
    job: JobRow,
    draft: Draft,
    opts: { before?: Draft; signal: AbortSignal },
  ): Promise<Designed & { remarks: string[] }> {
    const status = this.#progress(job, opts.signal);
    try {
      return await this.#finished(job, draft, {
        ...opts,
        onStep: (at) => void status.set(M.subtitleStep(job.id, at)),
      });
    } finally {
      await status.stop();
    }
  }

  /** What the job is made by: its outlet, in the version it has, over the settings. */
  #identity(job: Pick<JobRow, "outletId" | "outletVersion">): Identity {
    return identityOf(job, this.#deps);
  }

  /** The templates a request is first put into: those of its outlet. One that was chosen for it goes before them. */
  #offered(
    job: JobRow,
    all: TemplateManifest[],
    kinds: MediaItem["kind"][],
    pinned: string | undefined,
  ): TemplateManifest[] {
    const offered = forSubtitles(all, subtitled(job));
    return pinned === undefined ? this.#identity(job).templates(offered, kinds, subtitled(job)) : offered;
  }

  /** The templates the video of a montage can be put into: its own too, when it has one, or the team's alone. */
  #videoTemplates(job: JobRow, withOwn = true): TemplateManifest[] {
    return this.#manifests(withOwn ? job : undefined).filter(
      (manifest) => misfit(manifest, ["video"], subtitled(job)) === undefined,
    );
  }

  /** The template a request has to be made in: the one that was chosen for it, or its group's. */
  #pinned(job: JobRow): string | undefined {
    const { pinnedTemplateId } = notesOf(job);
    if (pinnedTemplateId !== undefined || !isGroup(job.chatId)) return pinnedTemplateId;
    const style = this.#deps.store.groupOf(job)?.templateId;
    const manifest = this.#manifests().find((candidate) => candidate.id === style);
    return manifest !== undefined && this.#suits(job, manifest) ? manifest.id : undefined;
  }

  /**
   * A request of a group begins in the style the group is linked to. A style that does not
   * take what was sent, or that is gone, ends it with a word about that: nothing is made in a
   * style nobody chose. The style is read when the work starts, and again when it is retried.
   */
  #pinGroupStyle(job: JobRow): void {
    const { store, clock } = this.#deps;
    if (!isGroup(job.chatId) || job.specRev > 0) return;
    const notes = notesOf(job);
    // Chosen for this request already, by its words or by a button.
    if (notes.pinnedTemplateId !== undefined) return;
    const templateId = store.groupOf(job)?.templateId ?? null;
    if (templateId === null) return;
    const style = this.#manifests().find((manifest) => manifest.id === templateId);
    if (style === undefined) {
      throw new Stop(
        "style_gone",
        `the group's style "${templateId}" does not exist`,
        M.groupStyleGone(job.id),
        true,
        "understanding",
      );
    }
    const wrong = misfit(style, this.#kinds(job), subtitled(job));
    if (wrong !== undefined) {
      throw new Stop(
        "style_misfit",
        `the group's style "${templateId}": ${wrong}`,
        M.groupStyleMisfit(job.id, style.name, wrong),
        false,
        "understanding",
      );
    }
    const pending = { ...notes, pinnedTemplateId: templateId };
    store.patchJob(job.id, { pending }, clock.now());
    job.pending = pending;
  }

  /** Brings the job's files into its input folder. What is already there is not fetched again. */
  async #download(job: JobRow): Promise<{ rows: JobMediaRow[]; items: MediaItem[] }> {
    const { store, files, config } = this.#deps;
    const dir = jobDir(config.dataDir, job.id);
    const rows = store.listMedia(job.id);
    const items = await Promise.all(
      rows.map(async (row): Promise<MediaItem> => {
        const file = row.file ?? inputName(row.mediaId, row.mime, row.fileName);
        const dest = path.join(dir, "input", file);
        if (row.file === null || !existsSync(dest)) {
          const { bytes } = await files.fetch(row.fileId, dest);
          store.setMediaFile(job.id, row.mediaId, { file, bytes });
        }
        return { id: row.mediaId, kind: row.kind, file };
      }),
    );
    return { rows, items };
  }

  /** Has the renderer read every file. Gives what Claude is told of each picture and clip. */
  async #inspect(job: JobRow, media: { rows: JobMediaRow[]; items: MediaItem[] }): Promise<MediaBrief[]> {
    const { store, renderer, config } = this.#deps;
    // A request of text alone has nothing to be read.
    if (media.items.length === 0) return [];
    const dir = jobDir(config.dataDir, job.id);
    const seen = await renderer.inspect(dir, media.items);
    const briefs: MediaBrief[] = [];
    for (const [index, item] of media.items.entries()) {
      const found = seen.find((inspection) => inspection.id === item.id);
      if (found === undefined) throw new Error(`the renderer said nothing about media "${item.id}"`);
      if (!found.ok) {
        const { code } = found;
        // Another file is needed for these; for the others another try may do.
        if (code === "corrupt" || code === "unsupported" || code === "too_large") {
          throw new Stop(
            code,
            found.message,
            M.mediaProblem(code, index + 1, item.kind === "image" ? "image" : "video"),
            false,
          );
        }
        throw new Stop(code, found.message, M.failed.download(job.id), true);
      }
      store.setMediaFile(job.id, item.id, { file: item.file, width: found.width, height: found.height });
      const snapshot = await readFile(path.join(dir, found.snapshot));
      briefs.push({
        id: item.id,
        kind: found.kind,
        width: found.width,
        height: found.height,
        sentAsFile: media.rows[index]?.sentAsFile ?? false,
        snapshot: { mediaType: "image/jpeg", base64: snapshot.toString("base64") },
        ...(found.kind === "video" ? { durationSec: found.durationSec, hasAudio: found.hasAudio } : {}),
      });
    }
    return briefs;
  }

  /**
   * Asks Claude for a draft, and once more with what was wrong when the templates refuse it or
   * when it does not keep to the rules of its outlet. What a second draft still has against
   * these is said above the preview: a rule of style stops nobody.
   */
  async #draft(job: JobRow, items: MediaItem[], briefs: MediaBrief[], said?: string): Promise<Outcome> {
    const { claude } = this.#deps;
    const pinnedTemplateId = this.#required(job);
    const { profile, sizes, rules } = this.#identity(job);
    const translatedTo = this.#translatedTo(job);
    const kinds = items.map((item) => item.kind);
    const templates = this.#offered(job, this.#manifests(), kinds, pinnedTemplateId);
    const catalog = new Map(templates.map((manifest) => [manifest.id, manifest]));
    const exchange = this.#exchange(job.id);
    const aside = this.#aside(job.id);
    const input: UnderstandInput = {
      editorText: job.editorText,
      media: briefs,
      templates,
      defaultSizes: sizes,
      ...rules("design"),
      ...(said === undefined ? {} : { said }),
      ...(translatedTo === undefined ? {} : { translatedTo }),
      ...(pinnedTemplateId === undefined ? {} : { pinnedTemplateId }),
      ...(exchange === undefined ? {} : { exchange }),
      ...(aside === undefined ? {} : { aside }),
    };

    let problems: string[] | undefined;
    let asksAgain = false;
    /** A draft that can be made, though not by every rule of its outlet. */
    let usable: Outcome | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const answer = await this.#ask(job.id, () =>
        claude.understand(problems === undefined ? input : { ...input, problems }),
      );
      const manifest = answer.templateId === null ? undefined : catalog.get(answer.templateId);
      const draft = manifest === undefined ? answer : completeDraft(answer, manifest);
      if (usable !== undefined && draft.outcome === "question") return usable;
      asksAgain = draft.outcome === "question";
      // One question is allowed. A second one is refused like any other bad draft.
      if (draft.outcome === "question" && draft.question !== null && exchange === undefined) {
        return { kind: "question", question: draft.question };
      }
      if (pinnedTemplateId !== undefined && draft.templateId !== pinnedTemplateId) {
        // Chosen by a person, or by the group's link: what a text asks for does not change it.
        problems = [
          `the template must be "${pinnedTemplateId}", which was chosen, not "${draft.templateId}"`,
        ];
        continue;
      }
      const bare = job.wish?.bare === true && draft.sizes.length === 0 && manifest !== undefined;
      const shaped = bare ? { ...draft, sizes: this.#ownShape(job, briefs, manifest) } : draft;
      const built = buildJobSpec(shaped, items, catalog, this.#building(job));
      if (built.ok && manifest !== undefined) {
        const proposal: Outcome = { kind: "proposal", draft: shaped, spec: built.spec, manifest };
        const { correct } = draftProblems(profile, draft, manifest);
        if (translatedTo !== undefined) {
          correct.push(...translatedAlready(draft, manifest, job.editorText, translatedTo));
        }
        if (correct.length === 0 || usable !== undefined) return proposal;
        usable = proposal;
        problems = correct;
        continue;
      }
      problems = built.ok ? [`there is no template "${draft.templateId}"`] : built.problems;
    }
    if (usable !== undefined) return usable;
    throw new Stop(
      asksAgain ? "second_question" : "bad_draft",
      (problems ?? []).join("; "),
      M.failed.understanding(job.id),
      true,
    );
  }

  /** Asks for something of a request outside the engine's own work, and keeps what it used. */
  asked<T>(jobId: number, request: () => Promise<StepResult<T>>): Promise<T> {
    return this.#ask(jobId, request);
  }

  /** One request to Claude. What it used is recorded whether it worked or not. */
  async #ask<T>(jobId: number, request: () => Promise<StepResult<T>>): Promise<T> {
    const { store, clock } = this.#deps;
    try {
      const { output, usage } = await request();
      for (const entry of usage) store.addUsage(jobId, entry, clock.now());
      this.#answered(usage);
      return output;
    } catch (error) {
      if (error instanceof ClaudeError) {
        for (const entry of error.usage) store.addUsage(jobId, entry, clock.now());
        this.askFailed(error);
      }
      throw error;
    }
  }

  /** Whoever answered is in order again: of its key and its credit, the admins may be told anew. */
  #answered(usage: StepUsage[]): void {
    const { aiName, aiNames } = this.#deps.config;
    for (const { provider } of usage.slice(-1)) {
      const name = provider === undefined ? aiName : aiNames[provider];
      this.#told.delete(`auth ${name}`);
      this.#told.delete(`credit ${name}`);
    }
  }

  /**
   * Once, however many requests run into it; of a key or a credit again only after it has
   * worked in between, and that a provider cannot be reached at most every few hours.
   */
  #tellOfProvider(code: ClaudeErrorCode, by?: string, instead?: string): void {
    const { api, config, log, track, clock } = this.#deps;
    const name = by ?? config.aiName;
    const told = this.#told.get(`${code} ${name}`);
    if (told !== undefined && (code !== "unavailable" || clock.now() - told < TELL_AGAIN_MS)) return;
    this.#told.set(`${code} ${name}`, clock.now());
    for (const adminId of config.adminIds) {
      track(
        api
          .sendMessage(adminId, M.adminProvider(code, name, instead))
          .catch((error: unknown) =>
            log.warn("an admin could not be told of a provider that is out of order", { adminId, error }),
          ),
      );
    }
  }

  /** The question the job was asked and the answer it got, if it was asked one. */
  #exchange(jobId: number): { question: string; answer: string } | undefined {
    const answered = this.#deps.store
      .events(jobId)
      .filter((event) => event.from === "asking" && event.to === "understanding")
      .at(-1);
    const data = (answered?.data ?? {}) as Record<string, unknown>;
    return typeof data.question === "string" && typeof data.answer === "string"
      ? { question: data.question, answer: data.answer }
      : undefined;
  }

  /** What the editor wrote beside the name when they were asked which outlet it is for. */
  #aside(jobId: number): string | undefined {
    const said = this.#deps.store
      .events(jobId)
      .filter((event) => event.from === "asking" && event.to === "understanding")
      .map((event) => ((event.data ?? {}) as Record<string, unknown>).said)
      .findLast((words) => typeof words === "string");
    return typeof said === "string" ? said : undefined;
  }

  // ----- endings

  /** Turns whatever was thrown into what the editor is told and what the job records. */
  #failed(job: JobRow, stage: Stage, error: unknown): Outcome {
    const detail = error instanceof Error ? error.message : String(error);
    const usual = stage === "download" ? M.failed.download(job.id) : M.failed.understanding(job.id);
    let code = "internal";
    let text = usual;
    let retry = true;
    if (error instanceof Stop) {
      ({ code, text, retry } = error);
      stage = error.stage ?? stage;
    } else if (error instanceof DriveError) {
      code = error.code;
      text = M.failed.drive(job.id);
    } else if (error instanceof DownloadError) {
      code = error.code;
      if (error.code === "too_big") {
        text = M.tooBig(job.id);
        retry = false;
      }
    } else if (error instanceof ClaudeError) {
      code = error.code;
      if (error.code === "refused") {
        const by = error.by ?? this.#deps.config.aiName;
        text = (job.kind === "montage" ? M.montageRefused : M.claudeRefused)(job.id, by);
        retry = false;
      } else if (error.code !== "bad_output") {
        text = M.claudeUnavailable(job.id, error.by ?? this.#deps.config.aiName);
      }
    }
    this.#deps.log.error("a job failed", { jobId: job.id, stage, code, error });
    return { kind: "failed", failure: { stage, code, detail }, text, retry };
  }

  /**
   * Shows how the work ended, then moves the job. Showing comes first: if Telegram cannot be
   * told, the job stays where it was and the work is done again: later in this run, or after a restart.
   */
  async #conclude(jobId: number, outcome: Outcome): Promise<void> {
    const { store, clock, config } = this.#deps;
    const job = store.getJob(jobId);
    // Cancelled while the work ran: its card already says so.
    if (job?.state !== "understanding") return;
    let moved: boolean;
    switch (outcome.kind) {
      case "proposal": {
        const specRev = job.specRev + 1;
        const { remarks = [] } = outcome;
        await writeJobSpec(jobDir(config.dataDir, jobId), outcome.spec);
        await this.#measure(jobId);
        if (isGroup(job.chatId) || job.kind === "montage") {
          // The group chose the style beforehand, and somebody the story of a montage, or there
          // was one only: what comes of it is shown, and not asked about.
          moved = store.moveJob(
            jobId,
            "understanding",
            "preview_queued",
            { actor: "bot", now: clock.now(), data: { templateId: outcome.manifest.id, specRev } },
            {
              draft: outcome.draft,
              specRev,
              pending: remarks.length === 0 ? null : { remarks },
              failure: null,
            },
          );
          if (moved) await this.#enqueued(jobId, "preview");
          break;
        }
        const card = this.#proposalCard(job, outcome);
        await this.#show(jobId, remarks.length === 0 ? card : withNote(remarks.join("\n"), card), specRev);
        moved = store.moveJob(
          jobId,
          "understanding",
          "proposed",
          { actor: "bot", now: clock.now(), data: { templateId: outcome.manifest.id, specRev } },
          { draft: outcome.draft, specRev, pending: null, failure: null },
        );
        if (moved) await this.#linesFile(job, outcome.draft, card);
        break;
      }
      case "stories":
        await this.#measure(jobId);
        moved = await this.#offer(job, outcome.stories);
        break;
      case "which": {
        await this.#show(jobId, this.#whichCard(job));
        moved = store.moveJob(
          jobId,
          "understanding",
          "asking",
          { actor: "bot", now: clock.now(), note: "which outlet" },
          { pending: { ...notesOf(job), askedOutlet: true } },
        );
        if (moved) this.#await(job, job.ownerId, "answer");
        break;
      }
      case "question": {
        await this.#show(jobId, questionCard(jobId, outcome.question, isGroup(job.chatId)));
        moved = store.moveJob(
          jobId,
          "understanding",
          "asking",
          { actor: "bot", now: clock.now() },
          { pending: { ...notesOf(job), question: outcome.question } },
        );
        if (moved) this.#await(job, job.ownerId, "answer");
        break;
      }
      case "failed":
        await this.#fail(jobId, "understanding", outcome);
        return;
    }
    // The job went elsewhere while its card was being drawn: the card must say where it is.
    if (!moved) await this.#redraw(jobId);
  }

  /**
   * Puts a montage's stories before the chat to choose from, with its numbered shots above
   * them. False when the job went elsewhere meanwhile.
   */
  async #offer(job: JobRow, stories: Draft[]): Promise<boolean> {
    const { store, clock } = this.#deps;
    /** Nothing is awaited between this look at the job and its move. */
    const here = (): boolean => store.getJob(job.id)?.state === job.state;
    if (!here()) return false;
    this.#montage.offer(job.id, stories);
    const event = { actor: "bot", now: clock.now(), data: { stories: stories.length } };
    await this.#showShots(job);
    if (!here()) return false;
    const card = this.#proposal(job);
    if (card === undefined) throw new Error("the stories of a montage are gone");
    await this.#show(job.id, card);
    const pinned = this.#pinned(job);
    const pending = orNone({
      ...waiting(notesOf(store.getJob(job.id) ?? job)),
      ...(pinned === undefined ? {} : { pinnedTemplateId: pinned }),
    });
    return (
      here() && store.moveJob(job.id, job.state, "proposed", event, { draft: null, pending, failure: null })
    );
  }

  /**
   * Sends the pictures of a montage's numbered shots, once. The job's card then goes into a
   * new message, below them. Without the pictures the stories are still worth choosing from.
   */
  async #showShots(job: JobRow): Promise<void> {
    const { store, clock, api, config, log } = this.#deps;
    try {
      const files = await this.#montage.sheets(job);
      if (files.length === 0) return;
      const ids = await sendSheets(api, job, files, jobDir(config.dataDir, job.id));
      const now = store.getJob(job.id);
      if (now?.state !== job.state) {
        await this.#retract(job, ids);
        return;
      }
      this.#montage.sheetsShown(job.id);
      for (const id of ids) store.linkMessage(job.chatId, id, job.id, "status", job.specRev);
      if (now.receiptMessageId === null) return;
      store.patchJob(job.id, { receiptMessageId: null }, clock.now());
      await api.deleteMessage(job.chatId, now.receiptMessageId);
    } catch (error) {
      log.warn("the shots of a montage could not be shown", { jobId: job.id, error });
    }
  }

  /** Tells the editor what went wrong, then records it on the job. */
  async #fail(jobId: number, from: JobState, failed: Failed): Promise<void> {
    const { store, clock } = this.#deps;
    await this.#show(jobId, failureCard(jobId, failed.text, failed.retry));
    const moved = store.moveJob(
      jobId,
      from,
      "failed",
      { actor: "bot", now: clock.now(), note: failed.failure.code, data: failed.failure },
      { failure: failed.failure },
    );
    if (!moved) await this.#redraw(jobId);
  }

  async #redraw(jobId: number): Promise<void> {
    if (this.#deps.store.getJob(jobId)?.state === "cancelled") {
      await this.#show(jobId, { text: M.cancelled(jobId) });
    }
  }

  // ----- the preview

  /**
   * A render was asked for: the card says where the job stands, and the queue is told.
   * `lead` is said before it, when someone other than the owner asked.
   */
  async #enqueued(jobId: number, quality: Quality, lead = ""): Promise<void> {
    const { store, clock, config } = this.#deps;
    const say =
      quality === "preview"
        ? { queued: M.previewQueued, working: M.previewWorking }
        : { queued: M.finalQueued, working: M.finalWorking };
    try {
      const waits = this.#queue.running().length >= config.queueSlots;
      if (waits) this.#saidToWait.add(jobId);
      const text = waits ? say.queued(jobId, store.queuedAhead(jobId)) : say.working(jobId);
      await this.#show(jobId, renderingCard(jobId, `${lead}${text}`));
      // While its finals are made and sent, the job's card is its status message.
      if (quality === "final") {
        store.patchJob(
          jobId,
          { statusMessageId: store.getJob(jobId)?.receiptMessageId ?? null },
          clock.now(),
        );
      }
    } finally {
      this.#queue.wake();
    }
  }

  /** The queue's turn for this job has come. */
  async #render(job: JobRow, quality: Quality, signal: AbortSignal): Promise<void> {
    if (quality === "preview") await this.#preview(job, signal);
    else await this.#final(job, signal);
  }

  async #preview(job: JobRow, signal: AbortSignal): Promise<void> {
    const { renderer, config, log } = this.#deps;
    if (job.state !== "previewing") return;
    const rev = job.specRev;
    const failed = (code: string, detail: string): Failed => ({
      kind: "failed",
      failure: { stage: "preview", code, detail },
      text: M.failed.preview(job.id),
      retry: true,
    });
    if (this.#saidToWait.delete(job.id)) {
      await this.#show(job.id, renderingCard(job.id, M.previewWorking(job.id))).catch((error: unknown) =>
        log.warn("a card could not be updated", { jobId: job.id, error }),
      );
    }

    const meanwhile = this.#whileRendering(job, signal);
    let result: JobResult;
    let stills: number[];
    try {
      await this.#ready(job);
      result = await this.#timed(job, "preview", () =>
        renderer.render(jobDir(config.dataDir, job.id), "preview", {
          signal,
          maxFileBytes: this.#sendable().bytes,
          onProgress: meanwhile.onProgress,
        }),
      );
      stills = await meanwhile.end();
    } catch (error) {
      await meanwhile.end();
      // Called off by an edit or a cancellation, which have already said so.
      if (error instanceof JobCancelledError || signal.aborted) return;
      log.error("a job failed", { jobId: job.id, stage: "preview", code: "internal", error });
      const current = this.#current(job.id, rev);
      if (current === undefined) return;
      if (await this.#undoDesign(current)) return;
      await this.#fail(
        job.id,
        "previewing",
        failed("internal", error instanceof Error ? error.message : String(error)),
      );
      return;
    }
    // An edit or a cancellation came while the render ran: what it made shows the draft as it was.
    const fresh = this.#current(job.id, rev);
    if (fresh === undefined || signal.aborted) return;
    try {
      if (result.ok) await this.#deliverPreview(fresh, result, stills, signal);
      else await this.#previewFailed(fresh, result.failures);
    } catch (error) {
      // Telegram did not take it. If it takes the news of that, the editor can try again;
      // if not, the job stays where it is and is taken up again later.
      log.error("a preview could not be shown", { jobId: job.id, error });
      if (this.#current(job.id, rev) === undefined) return;
      await this.#fail(
        job.id,
        "previewing",
        failed("telegram", error instanceof Error ? error.message : String(error)),
      );
    }
  }

  /** Runs a render and leaves one line in the log: how long it took, and what each clip did. */
  async #timed(job: JobRow, quality: Quality, render: () => Promise<JobResult>): Promise<JobResult> {
    const { clock, log } = this.#deps;
    const started = clock.now();
    const result = await render();
    log.info("a render ended", {
      jobId: job.id,
      quality,
      ok: result.ok,
      seconds: Math.round((clock.now() - started) / 100) / 10,
      clips: result.outputs
        .filter((output) => output.kind === "video")
        .map(({ size, durationSec, took }) => ({ size, durationSec, ...took })),
    });
    return result;
  }

  /**
   * What the chat sees while the preview of a clip is made: the stills as soon as they are
   * written, for the design can be judged by them and changed, and on the job's card how far
   * the clip has come. `end` waits for what is on its way and gives the stills' messages:
   * none when they did not arrive, and then they go with the rest of the preview.
   */
  #whileRendering(
    job: JobRow,
    signal: AbortSignal,
  ): { onProgress: (progress: RenderProgress) => void; end: () => Promise<number[]> } {
    const { store, clock, api, config, log } = this.#deps;
    const { buttons } = renderingCard(job.id, "");
    const status = new StatusMessage(
      api,
      store,
      clock,
      { ...job, statusMessageId: store.getJob(job.id)?.receiptMessageId ?? null },
      {
        onlyEdit: true,
        ...(buttons === undefined ? {} : { buttons }),
        onError: (error) => log.warn("the status could not be updated", { jobId: job.id, error }),
      },
    );
    // Whoever called the render off writes on the card: nothing late may cover that.
    signal.addEventListener("abort", () => void status.stop(), { once: true });
    // Asked of the store each time. A second try, or a new process, renders this revision again,
    // and its stills are not sent twice; a group that got a new number has none of them.
    const shown = (): number[] =>
      store
        .messagesOf(job.id, "still")
        .filter((message) => message.rev === job.specRev)
        .map((message) => message.messageId);
    let sending: Promise<void> | undefined;
    // Pictures alone are done in a moment; a clip is worth telling of.
    let clip: { part: number; clip?: number; clips?: number } | undefined;
    const tell = (): void => {
      if (clip === undefined || signal.aborted) return;
      const { part, ...which } = clip;
      void status.set(M.previewProgress(job.id, part, { shown: shown().length > 0, ...which }));
    };
    let pictures = 0;
    const send = async (stills: JobOutput[]): Promise<void> => {
      try {
        const ids = await sendStills(api, job, stills, { dir: jobDir(config.dataDir, job.id) });
        if (signal.aborted || this.#current(job.id, job.specRev) === undefined) {
          await this.#retract(job, ids);
          return;
        }
        for (const id of ids) store.linkMessage(job.chatId, id, job.id, "still", job.specRev);
        tell();
      } catch (error) {
        log.warn("the stills could not be sent ahead of the clip", { jobId: job.id, error });
      }
    };
    return {
      onProgress: ({ done, total, part, stills }) => {
        if (signal.aborted) return;
        if (stills !== undefined) {
          pictures = stills.length;
          // It may be a while before the clip is begun: those of other requests come before it.
          const clips = total - pictures;
          clip = { part: 0, ...(clips > 1 ? { clip: 1, clips } : {}) };
          if (shown().length === 0) sending ??= send(stills);
          else tell();
        }
        if (part === undefined || pictures === 0) return;
        const clips = total - pictures;
        clip = { part, ...(clips > 1 ? { clip: Math.min(done - pictures + 1, clips), clips } : {}) };
        tell();
      },
      end: async () => {
        await status.stop();
        await sending;
        return shown();
      },
    };
  }

  /** What Telegram lets this bot send in one file, less a megabyte for what travels with it. */
  #sendable(): { bytes: number; limitMb: number } {
    const { uploadBytes } = transferLimits(this.#deps.config.telegram.apiRoot);
    return { bytes: uploadBytes - MB, limitMb: Math.floor(uploadBytes / MB) };
  }

  /**
   * A clip of the job could not be brought under that size at a quality worth sending: no
   * second try changes that, a shorter clip does.
   */
  #tooLong(job: JobRow, failures: RenderFailure[]): Failed | undefined {
    const clips = new Set(
      job.kind === "montage"
        ? [CUT_ID]
        : this.#deps.store
            .listMedia(job.id)
            .filter((media) => media.kind === "video")
            .map((media) => media.mediaId),
    );
    const refused = failures.filter((failure) => {
      const details = failure.details as { mediaId?: unknown; code?: unknown } | undefined;
      return (
        failure.code === "media_error" &&
        details?.code === "too_large" &&
        typeof details.mediaId === "string" &&
        clips.has(details.mediaId)
      );
    });
    const found = refused[0];
    if (found === undefined) return undefined;
    // The clip must fit every size that was asked for: the size that takes the least decides.
    const lengths = refused
      .map((failure) => (failure.details as { maxSec?: unknown }).maxSec)
      .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    const { limitMb } = this.#sendable();
    const maxSec = lengths.length > 0 ? Math.min(...lengths) : undefined;
    return {
      kind: "failed",
      failure: { stage: "preview", code: "too_large", detail: found.message },
      text: job.kind === "montage" ? M.cutTooLong(limitMb, maxSec) : M.clipTooLong(job.id, limitMb, maxSec),
      retry: false,
    };
  }

  /** The job, if it is still being previewed at this revision. */
  #current(jobId: number, rev: number): JobRow | undefined {
    const job = this.#deps.store.getJob(jobId);
    return job?.state === "previewing" && job.specRev === rev ? job : undefined;
  }

  /** `stills` are the messages of its pictures that were sent while its clip was made. */
  async #deliverPreview(
    job: JobRow,
    result: JobResult,
    stills: number[],
    signal: AbortSignal,
  ): Promise<void> {
    const { store, clock, api, config, log } = this.#deps;
    const sent = store.listMedia(job.id);
    // Over nothing but a template's own ground nobody has a better file to send.
    const lowRes =
      sent.length === 0 || !result.outputs.some((output) => output.lowResolution)
        ? "none"
        : sent.some((media) => !media.sentAsFile)
          ? "photo"
          : "file";
    const { shortening, designNote, remarks = [] } = notesOf(job);
    const said = [
      ...(designNote === undefined ? [] : [M.designNote(designNote)]),
      ...remarks,
      ...(shortening?.words === true ? [M.shortened] : []),
      ...this.#outletNotices(job, result).map(M.outletNotice),
      ...this.#trialOnly(job),
    ];
    const { shownName, several } = this.#identity(job);
    const ids = await sendPreview(api, job, result, {
      dir: jobDir(config.dataDir, job.id),
      outlet: shownName,
      several,
      lowRes,
      shown: stills.length > 0,
      stories: job.kind === "montage" && this.#montage.stories(job.id).length > 1,
      look: this.#lookShown(job, keptDraftSchema.safeParse(job.draft).data),
      ...(said.length === 0 ? {} : { note: said.join("\n") }),
    });
    // Nothing is awaited between this look at the job and its move: it cannot leave in between.
    const moved =
      !signal.aborted &&
      this.#current(job.id, job.specRev) !== undefined &&
      store.moveJob(
        job.id,
        "previewing",
        "preview_ready",
        { actor: "bot", now: clock.now(), data: { specRev: job.specRev } },
        // A design that has been previewed stands: what was before it is let go.
        { pending: null, designBefore: null },
      );
    if (!moved) {
      // An edit or a cancellation came while the pictures were on their way. They show the
      // draft as it was, and the job is no longer theirs to move: they are taken back.
      await this.#retract(job, ids);
      await this.#redraw(job.id);
      return;
    }
    for (const id of [...stills, ...ids]) {
      store.linkMessage(job.chatId, id, job.id, "preview", job.specRev);
    }
    await this.#measure(job.id);
    await this.#disarmPreviews(job.id, job.specRev);
    // The card has said its last. It stays as the record of what this preview shows.
    if (job.receiptMessageId !== null) {
      const record = this.#designCard(job, "summary");
      if (record !== undefined) {
        await this.#show(job.id, record).catch((error: unknown) =>
          log.warn("a card could not be updated", { jobId: job.id, error }),
        );
        const draft = keptDraftSchema.safeParse(job.draft).data;
        if (draft !== undefined) await this.#linesFile(job, draft, record);
      }
      store.patchJob(job.id, { receiptMessageId: null }, clock.now());
    }
  }

  /** What a preview has against what its outlet holds to, for whoever judges it. */
  #outletNotices(job: JobRow, result: JobResult): OutletNotice[] {
    const { profile } = this.#identity(job);
    const design = this.#design(job);
    const sec = Math.max(0, ...result.outputs.map((output) => output.durationSec ?? 0));
    const { maxVideoSec: max } = profile;
    return [
      ...(design === undefined ? [] : draftProblems(profile, design.draft, design.manifest).notices),
      // A second is shown as a whole one: a video is not called longer for a part of it.
      ...(max !== null && sec >= max + 1 ? [{ code: "length" as const, sec, max }] : []),
    ];
  }

  /** The render gave no preview: shorten the text, send the job back to its proposal, or fail it. */
  async #previewFailed(job: JobRow, failures: RenderFailure[]): Promise<void> {
    const { store, clock, config, log } = this.#deps;
    const { manifest, draft } = this.#design(job) ?? {};
    /** The place of a scene among the others, counted from one, when the field is a scene's text. */
    const sceneOf = (field: string | undefined): number =>
      field?.startsWith(SCENE_FIELD) === true
        ? (draft?.cut?.scenes ?? []).findIndex(({ id }) => id === field.slice(SCENE_FIELD.length)) + 1
        : 0;
    const clips = subtitled(job) ? (draft?.subtitles ?? []) : [];
    const media = store.listMedia(job.id);
    const placeOf = (pieceId: string | undefined): number => Number(pieceId?.slice(1)) - 1;
    /** What stands in the piece: the video of a montage, or the file in this place. */
    const shownIn = (pieceId: string | undefined): string | undefined =>
      draft?.cut?.id ?? media[placeOf(pieceId)]?.mediaId;
    /** The number of the line among those the cards show, when the field is a line under a clip. */
    const lineAt = (pieceId: string | undefined, field: string | undefined): number | undefined =>
      field?.startsWith(CUE_FIELD) === true
        ? lineOfCue(clips, this.#look(job), shownIn(pieceId), field.slice(CUE_FIELD.length))
        : undefined;
    /** The translated texts that stand there. */
    const unitsAt = (pieceId: string, field: string): string[] => {
      const place = placeOf(pieceId);
      const units = field.startsWith(SCENE_FIELD)
        ? [`${field}:text`, `${field}:detail`]
        : [place === 0 ? `field:${field}` : `slide:${shownIn(pieceId)}:${field}`];
      return units.filter((unit) => draft?.translation?.source[unit] !== undefined);
    };
    const label = (field: string | undefined, pieceId?: string): string => {
      const scene = sceneOf(field);
      if (scene > 0) return M.sceneText(scene);
      const line = lineAt(pieceId, field);
      if (line !== undefined) return M.lineText(line);
      if (field === LINES_FIELD && clips.length > 0) return M.subtitlesText;
      return manifest?.fields.find((def) => def.key === field)?.label ?? "النص";
    };
    log.warn("a preview could not be rendered", { jobId: job.id, failures });

    const tooLong = this.#tooLong(job, failures);
    if (tooLong !== undefined) {
      // A shorter story can be asked for; a clip that was sent can only be sent again.
      if (job.kind === "montage") await this.#backToProposal(job.id, "previewing", tooLong.text);
      else await this.#fail(job.id, "previewing", tooLong);
      return;
    }
    const glyphs = failures.find((failure) => failure.code === "missing_glyphs");
    const hard = failures.find((failure) => failure.code !== "overflow" && failure.code !== "missing_glyphs");
    const tight = tightBoxes(failures.filter((failure) => failure.code === "overflow"));
    const worst = tight?.reduce((a, b) => ((b.ratio ?? 0) > (a.ratio ?? 0) ? b : a));

    if (hard !== undefined || (glyphs === undefined && worst === undefined)) {
      if (await this.#undoDesign(job)) return;
      const failure = hard ?? failures[0];
      await this.#fail(job.id, "previewing", {
        kind: "failed",
        failure: { stage: "preview", code: failure?.code ?? "internal", detail: failure?.message ?? "" },
        text: M.failed.preview(job.id),
        retry: true,
      });
      return;
    }
    const { shortening: earlier, designNote, remarks } = notesOf(job);
    if (glyphs !== undefined) {
      // No shorter text draws a character the fonts lack: the editor has to change the words.
      const [issue] = (Array.isArray(glyphs.details) ? glyphs.details : []) as {
        field?: string;
        characters?: string[];
      }[];
      const note = M.missingGlyphs(label(issue?.field, glyphs.pieceId), issue?.characters ?? []);
      await this.#backToProposal(job.id, "previewing", note, earlier?.original);
      return;
    }
    if (worst === undefined || tight === undefined) return;

    const round = (earlier?.round ?? 0) + 1;
    const original = earlier?.original ?? keptDraftSchema.safeParse(job.draft).data;
    const tightest = {
      label: earlier?.label ?? label(worst.field, worst.pieceId),
      size: earlier?.size ?? worst.size ?? "",
    };
    if (round > config.fitAttempts || original === undefined) {
      await this.#backToProposal(
        job.id,
        "previewing",
        M.overflow(tightest.label, tightest.size),
        earlier?.original,
      );
      return;
    }
    // A line is divided and a translated text is translated more briefly: the rest the model shortens.
    const small: Small[] = [];
    const rest: Tight[] = [];
    for (const box of tight) {
      const line = lineAt(box.pieceId, box.field);
      const units = unitsAt(box.pieceId, box.field);
      if (line !== undefined) small.push({ line });
      else if (units.length > 0) small.push(...units.map((id) => ({ id, ratio: box.ratio })));
      else rest.push(box);
    }
    const words = earlier?.words === true || rest.length > 0 || small.some((one) => "id" in one);
    const several = new Set(tight.map((box) => box.pieceId)).size > 1;
    const lines = rest.map((box) => {
      const scene = sceneOf(box.field);
      const where = [
        scene > 0 ? `the text of scene ${scene}` : `field "${box.field}" (${label(box.field)})`,
        ...(several ? [`piece ${box.pieceId}`] : []),
        ...(box.size === undefined ? [] : [`size ${box.size}`]),
      ].join(", ");
      const much =
        box.ratio === undefined ? "" : `: the text needs ${box.ratio.toFixed(2)} times the room it has`;
      return `- ${where}${much}`;
    });
    const notes: Notes = {
      ...(rest.length === 0
        ? {}
        : {
            instruction: [
              "This text does not fit its place in the design. Shorten it until it fits, keeping its meaning and its language, and change nothing else:",
              ...lines,
            ].join("\n"),
          }),
      origin: "shorten",
      ...(small.length === 0 ? {} : { small }),
      shortening: { round, original, ...tightest, ...(words ? { words } : {}) },
      ...(designNote === undefined ? {} : { designNote }),
      ...(remarks === undefined ? {} : { remarks }),
    };
    // The edit runs as work of its own: the render slot is free for others meanwhile.
    const moved = store.moveJob(
      job.id,
      "previewing",
      "editing",
      { actor: "bot", now: clock.now(), note: "shorten", data: { round } },
      { pending: notes },
    );
    if (moved) this.#deps.track(this.exclusive(job.id, () => this.#edit(job.id)));
  }

  /**
   * The job returns to its proposal, with a line above it that says why. With `restore`,
   * the draft goes back to that one.
   */
  async #backToProposal(jobId: number, from: JobState, note: string, restore?: Draft): Promise<void> {
    const { store, clock, config } = this.#deps;
    const job = store.getJob(jobId);
    if (job?.state !== from) return;
    const changes = restore !== undefined && !isDeepStrictEqual(restore, job.draft);
    const design = this.#design(job, changes ? restore : undefined);
    if (design === undefined) {
      await this.#fail(jobId, from, {
        kind: "failed",
        failure: {
          stage: "preview",
          code: "bad_draft",
          detail: "the stored draft no longer fits the templates",
        },
        text: note,
        retry: false,
      });
      return;
    }
    if (changes) await writeJobSpec(jobDir(config.dataDir, jobId), design.spec);
    const stories = job.kind === "montage" ? this.#proposal(job) : undefined;
    const card = stories ?? this.#proposalCard(job, design);
    await this.#show(jobId, withNote(note, card));
    const moved = store.moveJob(
      jobId,
      from,
      "proposed",
      { actor: "bot", now: clock.now(), note: "back to the proposal" },
      { pending: null, ...(changes ? { draft: design.draft, specRev: job.specRev + 1 } : {}) },
    );
    if (!moved) await this.#redraw(jobId);
  }

  /**
   * Takes the buttons off the job's previews older than this revision (off all of them
   * when none is given): only the newest preview can be acted on.
   */
  async #disarmPreviews(jobId: number, beforeRev = Number.POSITIVE_INFINITY): Promise<void> {
    const { store } = this.#deps;
    const job = store.getJob(jobId);
    const older = store.messagesOf(jobId, "preview").filter((message) => message.rev < beforeRev);
    if (job === undefined || older.length === 0) return;
    // Earlier ones lost their buttons when their successor arrived. A preview's buttons are under its last message.
    const newest = Math.max(...older.map((message) => message.rev));
    const carrier = Math.max(...older.filter((m) => m.rev === newest).map((m) => m.messageId));
    await this.#disarm(job, carrier);
  }

  /** Takes back a preview that should not have arrived. If it stays, it stays without its buttons. */
  async #retract(job: JobRow, ids: number[]): Promise<void> {
    const { api, log } = this.#deps;
    try {
      await api.deleteMessages(job.chatId, ids);
    } catch (error) {
      log.warn("a preview that came too late could not be taken back", { jobId: job.id, error });
      await this.#disarm(job, ids.at(-1));
    }
  }

  async #disarm(job: JobRow, messageId: number | undefined): Promise<void> {
    if (messageId === undefined) return;
    await this.#deps.api.editMessageReplyMarkup(job.chatId, messageId).catch((error: unknown) => {
      if (!unchanged(error)) {
        this.#deps.log.warn("a preview's buttons could not be removed", { jobId: job.id, error });
      }
    });
  }

  // ----- edits

  async #edit(jobId: number): Promise<void> {
    const { store, log } = this.#deps;
    const job = store.getJob(jobId);
    if (job?.state !== "editing") return;
    const notes = notesOf(job);
    let revision: Revision;
    try {
      if (job.kind === "montage") {
        const changed = await this.#reading(jobId, (signal) => this.#reviseCut(job, notes, signal));
        if (changed === DROPPED) return;
        revision = changed;
      } else revision = await this.#revise(job, notes, (asked, shown) => this.#edited(job, asked, shown));
    } catch (error) {
      // An edit that cannot be made leaves the design as it was: the job does not fail over it.
      const code = error instanceof ClaudeError || error instanceof Stop ? error.code : "internal";
      const by = (error instanceof ClaudeError ? error.by : undefined) ?? this.#deps.config.aiName;
      log.error("an edit failed", { jobId, origin: notes.origin, code, error });
      const text =
        error instanceof Stop
          ? error.text
          : code === "refused"
            ? M.editRefused(jobId, by)
            : code === "unavailable" || code === "auth" || code === "credit"
              ? M.claudeUnavailable(jobId, by)
              : M.failed.edit(jobId);
      revision = { kind: "note", text };
    }
    await this.#concludeEdit(jobId, notes, revision);
  }

  /**
   * A change to a design in words. What they ask of the lines under its clips is done to these,
   * and what the last render found too small is seen to by the program; `edit` does the rest.
   */
  async #revise(
    job: JobRow,
    notes: Notes,
    edit: (notes: Notes, shown: Draft) => Promise<Revision>,
  ): Promise<Revision> {
    const shown = keptDraftSchema.parse(job.draft);
    let instruction = notes.instruction ?? "";
    let current = shown;
    if (notes.small !== undefined) {
      const fitted = await this.#fitted(job, shown, notes.small);
      if (fitted === undefined) return { kind: "note", text: M.failed.edit(job.id) };
      current = fitted;
    } else if (
      // The program's own words, for a text that is too long or for another template, are not about lines.
      notes.origin !== "shorten" &&
      notes.pinnedTemplateId === undefined &&
      subtitled(job) &&
      (shown.subtitles?.length ?? 0) > 0
    ) {
      const corrected = await this.#translation.correct(job, shown.subtitles ?? [], {
        look: this.#look(job),
        instruction,
        about: this.#about(job),
      });
      if (corrected.kind === "question") {
        return { kind: "note", text: M.editQuestion(job.id, corrected.question) };
      }
      if (corrected.kind === "lines") {
        current = { ...shown, subtitles: corrected.clips };
        instruction = corrected.rest;
      }
    }
    const changed = !isDeepStrictEqual(current, shown);
    if (instruction === "") {
      return changed
        ? { kind: "draft", ...this.#rebuilt(job, current) }
        : { kind: "note", text: M.editNoChange(job.id) };
    }
    const revision = await edit({ ...notes, instruction }, current);
    if (!changed) return revision;
    // What was done to the lines stands, whatever became of the rest.
    if (revision.kind === "note") {
      return { kind: "draft", ...this.#rebuilt(job, current), remarks: [revision.text] };
    }
    return revision.kind === "designer" ? { ...revision, words: instruction, draft: current } : revision;
  }

  /** The draft with what a render found too small in less room. Undefined: nothing more can be done for it. */
  async #fitted(job: JobRow, draft: Draft, small: readonly Small[]): Promise<Draft | undefined> {
    const lines = new Set(small.flatMap((one) => ("line" in one ? [one.line] : [])));
    const texts = small.filter((one) => "id" in one);
    let fitted = draft;
    if (lines.size > 0) {
      const subtitles = dividedLines(draft.subtitles ?? [], this.#look(job), lines);
      if (subtitles === undefined) return undefined;
      fitted = { ...fitted, subtitles };
    }
    if (texts.length === 0) return fitted;
    const { manifest } = this.#rebuilt(job, draft);
    return this.#translation.shorter(job, fitted, manifest, texts, this.#about(job));
  }

  /**
   * Asks Claude to apply the change, and once more with what was wrong when the templates
   * refuse the result. A translated draft is changed in the words it was written in, and only
   * what changed is translated again.
   */
  async #edited(job: JobRow, notes: Notes, shown: Draft): Promise<Revision> {
    const { claude, log } = this.#deps;
    const { profile, rules } = this.#identity(job);
    const { translation, subtitles } = shown;
    const written = asWritten(shown);
    const wordless = [...written.fields, ...written.slideFields].length === 0;
    // Without a text of its own it has the language of its lines: a text would be in the editor's.
    const current = wordless
      ? { ...written, language: languageOf(job.editorText) ?? written.language }
      : written;
    const media = await this.#download(job);
    const briefs = await this.#inspect(job, media);
    // The job's own template is one of those its text can be put into.
    const templates = forSubtitles(this.#manifests(job), subtitled(job));
    const catalog = new Map(templates.map((manifest) => [manifest.id, manifest]));
    const input: EditInput = {
      editorText: job.editorText,
      instruction: notes.instruction ?? "",
      current,
      media: briefs,
      templates,
      ...rules("design"),
      ...(translation === undefined
        ? {}
        : {
            translated: {
              language: translation.to,
              fields: shown.fields,
              slideFields: shown.slideFields,
            },
          }),
      ...(subtitled(job) && (subtitles?.length ?? 0) > 0 ? { subtitled: true } : {}),
      // Only a preview the editor has seen says anything about what they mean.
      previews: notes.origin === "preview" ? await this.#previewPictures(job) : [],
    };
    /** What a draft has against the rules of its outlet that it can be written anew without. */
    const lacks = (draft: Draft): string[] => {
      const manifest = catalog.get(draft.templateId ?? "");
      return manifest === undefined ? [] : draftProblems(profile, draft, manifest).correct;
    };
    // What the design had against them before the change is not asked of the change.
    const before = new Set(lacks(current));
    /** The edited draft as the design shows it. */
    const done = async (draft: Draft, manifest: TemplateManifest): Promise<Revision> => {
      const to = translation?.to ?? this.#target(job);
      const texts = await this.#translated(job, { draft, manifest }, to, { before: shown });
      const whole = subtitles === undefined ? texts : { ...texts, subtitles };
      return { kind: "draft", ...this.#rebuilt(job, whole) };
    };

    let problems: string[] | undefined;
    let usable: { draft: Draft; manifest: TemplateManifest } | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const outcome = await this.#ask(job.id, () =>
        claude.edit(problems === undefined ? input : { ...input, problems }),
      );
      if (usable !== undefined && outcome.outcome !== "proposal") break;
      if (outcome.outcome === "needs_designer") {
        // Text that does not fit is made shorter, never designed around.
        if (notes.origin === "shorten") return { kind: "note", text: M.failed.edit(job.id) };
        return { kind: "designer", brief: outcome.brief };
      }
      if (outcome.outcome === "question" && outcome.question !== null) {
        return { kind: "note", text: M.editQuestion(job.id, outcome.question) };
      }
      const built = buildJobSpec(outcome, media.items, catalog, this.#building(job));
      const manifest = outcome.templateId === null ? undefined : catalog.get(outcome.templateId);
      if (built.ok && manifest !== undefined) {
        if (isDeepStrictEqual(outcome, current)) return { kind: "note", text: M.editNoChange(job.id) };
        const brought = lacks(outcome).filter((problem) => !before.has(problem));
        if (brought.length === 0 || usable !== undefined) return done(outcome, manifest);
        usable = { draft: outcome, manifest };
        problems = brought;
        continue;
      }
      problems = built.ok ? [`there is no template "${outcome.templateId}"`] : built.problems;
    }
    if (usable !== undefined) return done(usable.draft, usable.manifest);
    log.warn("an edited draft was refused twice", { jobId: job.id, problems });
    return { kind: "note", text: M.failed.edit(job.id) };
  }

  /**
   * What words do to a montage: they change its video, choose one of its stories, or have
   * the stories told anew while none is chosen.
   */
  async #reviseCut(job: JobRow, notes: Notes, signal: AbortSignal): Promise<Revision> {
    const { instruction = "", origin, pinnedTemplateId, finish } = notes;
    const unchosen = this.#unchosen(job);
    const stories = this.#montage.stories(job.id);
    const own = this.#isOwn(job, notes) || finish === true;
    const no = notes.story ?? (own ? undefined : storyChosen(instruction, stories.length, !unchosen));
    if (no !== undefined) {
      if (origin === "preview") this.#montage.setAside(job);
      const story = this.#montage.stories(job.id)[no - 1];
      if (story !== undefined && this.#design(job, story) !== undefined) {
        return { kind: "draft", ...(await this.#fromStory(job, story, no, signal)) };
      }
      // A template the story was told in may have been deleted since.
      if (notes.story !== undefined) return { kind: "note", text: M.failed.edit(job.id) };
    }
    if (unchosen) {
      const footage = await this.#montage.read(job, { signal });
      const told = await this.#montage.tell(job, footage, {
        ...this.#storyRules(job, pinnedTemplateId),
        words: instruction,
        signal,
      });
      if (told.kind !== "stories") return { kind: "note", text: M.editQuestion(job.id, told.question) };
      const [only] = told.stories;
      if (told.stories.length > 1 || only === undefined) return told;
      const remarks = this.#alone(job, only);
      const made = await this.#fromStory(job, only, 1, signal);
      return { kind: "draft", ...made, remarks: [...remarks, ...made.remarks] };
    }
    if (finish === true) {
      const shown = keptDraftSchema.parse(job.draft);
      await this.#spreadLanguages(job, shown);
      return { kind: "draft", ...(await this.#finishing(job, shown, { signal })) };
    }
    return this.#revise(job, notes, (asked, shown) => this.#recut(job, asked, shown, signal));
  }

  /** Whether the program asks for a change of a video itself: a shorter text, or another template. */
  #isOwn(job: JobRow, { origin, pinnedTemplateId }: Notes): boolean {
    return !this.#unchosen(job) && (origin === "shorten" || pinnedTemplateId !== undefined);
  }

  /** The video of a story that was chosen, in the language it is for, and a request for each other one. */
  async #fromStory(
    job: JobRow,
    story: Draft,
    no: number,
    signal: AbortSignal,
  ): Promise<Designed & { remarks: string[] }> {
    const before = this.#montage.footage(job.id)?.chosen;
    this.#montage.chose(job.id, no);
    try {
      await this.#spreadLanguages(job, story);
      return await this.#finishing(job, story, { signal });
    } catch (error) {
      // The video that is there is still made from the story it was made from.
      if (before !== undefined) this.#montage.chose(job.id, before);
      throw error;
    }
  }

  /** A change of a video in words: of its scenes, its texts and its sound. What is new of it is translated. */
  async #recut(job: JobRow, notes: Notes, shown: Draft, signal: AbortSignal): Promise<Revision> {
    const { instruction = "", origin, pinnedTemplateId } = notes;
    const own = this.#isOwn(job, notes);
    const changed = await this.#montage.recut(job, {
      draft: shown,
      templates: this.#videoTemplates(job),
      ...(pinnedTemplateId === undefined ? {} : { pinnedTemplateId }),
      subtitled: (shown.subtitles?.length ?? 0) > 0,
      instruction,
      own,
      // Only a preview the editor has seen says anything about what they mean.
      previews: origin === "preview" ? await this.#previewPictures(job) : [],
      signal,
    });
    const failed: Revision = { kind: "note", text: M.failed.edit(job.id) };
    switch (changed.kind) {
      case "unchanged":
        return { kind: "note", text: M.editNoChange(job.id) };
      case "question":
        return own ? failed : { kind: "note", text: M.editQuestion(job.id, changed.question) };
      case "designer":
        return own ? failed : changed;
      case "refused":
        if (own || changed.why === undefined) return failed;
        return {
          kind: "note",
          text: M.recutRefused(job.id, {
            why: changed.why,
            shots: changed.shots,
            maxSec: this.#identity(job).maxSec ?? 0,
          }),
        };
      case "draft": {
        if (this.#design(job, changed.draft) === undefined) return failed;
        const made = await this.#finishing(job, changed.draft, { before: shown, signal });
        const note = changed.note.trim();
        const remarks = [
          ...(own || note === "" ? [] : [M.designNote(note)]),
          ...(changed.partly ? [M.recutPartly] : []),
          ...(changed.missed === undefined
            ? []
            : [M.otherLength(changed.missed.sec, changed.missed.askedSec)]),
          ...made.remarks,
        ];
        return { kind: "draft", ...made, remarks };
      }
    }
  }

  /** The pictures of the preview the editor last saw, as Claude is shown them. */
  async #previewPictures(job: JobRow): Promise<Picture[]> {
    const dir = jobDir(this.#deps.config.dataDir, job.id);
    try {
      const listed = await readFile(path.join(dir, "output", "preview", "result.json"), "utf8");
      const files = (JSON.parse(listed) as JobResult).outputs
        .map((output) => output.file)
        .filter((file) => /\.jpe?g$/i.test(file));
      return await Promise.all(
        files.slice(0, PREVIEWS_SHOWN).map(async (file): Promise<Picture> => {
          const bytes = await readFile(path.join(dir, file));
          return { mediaType: "image/jpeg", base64: bytes.toString("base64") };
        }),
      );
    } catch (error) {
      this.#deps.log.warn("the preview could not be read for an edit", { jobId: job.id, error });
      return [];
    }
  }

  async #concludeEdit(jobId: number, notes: Notes, revision: Revision): Promise<void> {
    const { store, clock, config } = this.#deps;
    const job = store.getJob(jobId);
    // Cancelled while the edit ran: its card already says so.
    if (job?.state !== "editing") return;
    const origin = notes.origin ?? "preview";
    const event = {
      actor: "bot",
      now: clock.now(),
      note: revision.kind === "draft" ? "edited" : "unchanged",
    };

    if (revision.kind === "designer") {
      // The designer is asked in the editor's own words; how the edit read them is on record.
      const words = revision.words ?? notes.instruction;
      const design: DesignAsk = { kind: "change", brief: words?.trim() || revision.brief };
      // What the words changed already is drawn, whether a design comes of the rest or not.
      const changed = revision.draft === undefined ? {} : { draft: revision.draft, specRev: job.specRev + 1 };
      const from = revision.draft !== undefined && origin === "preview" ? "render" : origin;
      const moved = store.moveJob(
        jobId,
        "editing",
        "designing",
        { actor: "bot", now: clock.now(), note: "needs the designer", data: { brief: revision.brief } },
        { ...changed, pending: { design, origin: from } },
      );
      if (!moved) {
        await this.#redraw(jobId);
        return;
      }
      try {
        await this.#show(jobId, designingCard(jobId, M.designWorking(jobId)));
      } finally {
        this.#deps.track(this.exclusive(jobId, () => this.#designing(jobId)));
      }
      return;
    }

    if (revision.kind === "stories") {
      if (!(await this.#offer(job, revision.stories))) await this.#redraw(jobId);
      return;
    }

    if (revision.kind === "draft") {
      const patch = { draft: revision.draft, specRev: job.specRev + 1 };
      await writeJobSpec(jobDir(config.dataDir, jobId), revision.spec);
      // A montage is changed in the video itself, and that is what is shown.
      if (origin === "proposal" && !isGroup(job.chatId) && job.kind !== "montage") {
        const card = this.#proposalCard(job, revision);
        const note = revision.remarks?.join("\n");
        await this.#show(jobId, note === undefined ? card : withNote(note, card));
        const moved = store.moveJob(jobId, "editing", "proposed", event, { ...patch, pending: null });
        if (moved) await this.#linesFile(job, revision.draft, card);
        else await this.#redraw(jobId);
        return;
      }
      // While text is being shortened, the next render says whether this round was enough.
      const remarks = [...(notes.remarks ?? []), ...(revision.remarks ?? [])];
      const carried: Notes = {
        ...(notes.shortening === undefined ? {} : { shortening: notes.shortening }),
        ...(notes.designNote === undefined ? {} : { designNote: notes.designNote }),
        ...(remarks.length === 0 ? {} : { remarks }),
      };
      const pending = Object.keys(carried).length === 0 ? null : carried;
      if (store.moveJob(jobId, "editing", "preview_queued", event, { ...patch, pending })) {
        await this.#enqueued(jobId, "preview");
      }
      return;
    }

    // Nothing changed: the editor is told why, and the job returns to where the edit found it.
    switch (origin) {
      case "proposal": {
        const card = this.#proposal(job);
        await this.#show(jobId, card === undefined ? { text: revision.text } : withNote(revision.text, card));
        // What is wanted of the story that is yet to be chosen still is.
        const pending = this.#unchosen(job) ? orNone(waiting(notesOf(job))) : null;
        if (!store.moveJob(jobId, "editing", "proposed", event, { pending })) await this.#redraw(jobId);
        return;
      }
      case "preview":
      case "render": {
        // The note stays in the chat; what the job says next goes below it.
        await this.#show(jobId, { text: revision.text });
        store.patchJob(jobId, { receiptMessageId: null }, clock.now());
        const to = origin === "preview" ? "preview_ready" : "preview_queued";
        const moved = store.moveJob(jobId, "editing", to, event, { pending: null });
        if (moved && to === "preview_queued") await this.#enqueued(jobId, "preview");
        return;
      }
      case "shorten": {
        const { shortening } = notes;
        const note = shortening === undefined ? revision.text : M.overflow(shortening.label, shortening.size);
        await this.#backToProposal(jobId, "editing", note, shortening?.original);
        return;
      }
    }
  }

  // ----- designing

  /** What every designer request carries. Read once; read again when that failed. */
  #designerBasics(): Promise<DesignerBasics> {
    this.#basics ??= loadDesignerBasics(this.#deps.renderer).catch((error: unknown) => {
      this.#basics = undefined;
      throw error;
    });
    return this.#basics;
  }

  /**
   * Makes the design the job asks for: a template of its own. The designer writes it, the
   * program checks it and draws it in every size, and the designer is shown what came of it
   * until the design holds or the rounds are used up. A design that cannot be made leaves
   * the job as it was: the editor is told why, and the job returns to where it was asked.
   */
  async #designing(jobId: number): Promise<void> {
    const { store, config, log } = this.#deps;
    const job = store.getJob(jobId);
    if (job?.state !== "designing" || this.#stopped) return;
    const notes = notesOf(job);
    const abort = new AbortController();
    this.#designs.set(jobId, abort);
    let ending: DesignEnding;
    try {
      ending = await this.#designRounds(job, notes, abort.signal);
    } catch (error) {
      // Stopped by the editor, the job goes back to where the design was asked for. Called off
      // by a cancellation or the bot's own stop, it is left as it is.
      if (abort.signal.aborted) {
        ending = this.#halted.has(jobId)
          ? { kind: "note", text: M.designStopped(jobId) }
          : { kind: "dropped" };
      } else {
        // A design that cannot be made leaves the job as it was: the job does not fail over it.
        const code = error instanceof ClaudeError ? error.code : "internal";
        const by = (error instanceof ClaudeError ? error.by : undefined) ?? config.aiName;
        log.error("a design failed", { jobId, origin: notes.origin, code, error });
        const text =
          code === "refused"
            ? M.editRefused(jobId, by)
            : code === "unavailable" || code === "auth" || code === "credit"
              ? M.claudeUnavailable(jobId, by)
              : M.designFailed(jobId, notes.design?.kind ?? "change");
        ending = { kind: "note", text };
      }
    } finally {
      if (this.#designs.get(jobId) === abort) this.#designs.delete(jobId);
      this.#halted.delete(jobId);
    }
    await this.#concludeDesign(jobId, notes, ending);
  }

  /** The rounds of one design: asked, checked, drawn, and shown to the designer again. */
  async #designRounds(job: JobRow, notes: Notes, signal: AbortSignal): Promise<DesignEnding> {
    const { store, claude, config, log } = this.#deps;
    // What an attempt the last run was cut off in left in the job's folder goes first.
    await this.#ready(job);
    const ask = notes.design;
    const current = keptDraftSchema.safeParse(job.draft).data;
    if (ask === undefined || current === undefined) {
      return { kind: "note", text: M.designFailed(job.id, ask?.kind ?? "change") };
    }

    const basics = await this.#designerBasics();
    const media = current.cut === undefined ? await this.#download(job) : await this.#cutMedia(job);
    const briefs =
      current.cut === undefined
        ? await this.#inspect(job, media)
        : await this.#cutBrief(job, current.cut, media);
    const base = await this.#designBase(job, current, basics);
    const reference =
      ask.reference === undefined ? undefined : await this.#referencePicture(job, ask.reference);
    // A picture that cannot be shown, and no word beside it: there is nothing to design from.
    if (ask.reference !== undefined && reference === undefined && ask.brief === STYLE_OF_REFERENCE) {
      return { kind: "note", text: M.designFailed(job.id, ask.kind) };
    }
    const identity = this.#identity(job);
    const asked = current.sizes.length > 0 ? current.sizes : identity.sizes;
    // The sizes the request is made in now are those the design has to hold in.
    const sizes = this.#design(job)?.spec.pieces[0]?.sizes ?? asked;
    const input: DesignInput = {
      brief: ask.brief,
      ...(reference === undefined ? {} : { reference }),
      editorText: job.editorText,
      media: briefs,
      current,
      sizes,
      contract: basics.contract,
      baseCss: basics.baseCss,
      brand: await brandOfJob(jobDir(config.dataDir, job.id), basics),
      ...identity.rules("design"),
      ...(this.#lookShown(job, current) === undefined ? {} : { subtitled: true }),
      ...(current.translation === undefined ? {} : { language: current.language }),
      // A template shown in place of an unreadable one is not the design the editor has seen.
      base: { role: ask.kind === "change" && base.present ? "current" : "example", files: base.files },
    };
    const about = { current, items: media.items, sizes, carried: ask.kind === "change" ? base.carried : [] };

    let review: DesignInput["review"];
    /** The last design that can be previewed. */
    let kept: Attempt | undefined;
    /** The check of the design last written found nothing. */
    let clean = false;
    let rounds = config.design.rounds;
    for (let round = 0; round <= rounds; round++) {
      if (round > 0 && store.getJob(job.id)?.state === "designing") {
        await this.#show(job.id, designingCard(job.id, M.designRound(job.id, round, rounds))).catch(
          (error: unknown) => log.warn("a card could not be updated", { jobId: job.id, error }),
        );
      }
      const outcome = await this.#ask(job.id, () =>
        claude.design(review === undefined ? input : { ...input, review }, signal),
      );
      if (signal.aborted) throw new JobCancelledError();
      if (outcome.outcome === "cannot") {
        // Said of a design that is already written, it changes nothing about that design.
        if (review === undefined) return { kind: "note", text: M.designCannot(job.id, outcome.reason) };
        break;
      }
      if (outcome.outcome === "keep") {
        // There is nothing to keep before a design was written, and what the program refused is not kept.
        if (review === undefined || clean) break;
        continue;
      }
      // A change is made in what the designer was last shown. An example is no template of the request.
      const start = review?.files ?? (input.base.role === "current" ? input.base.files : undefined);
      const made = written(start, outcome.files, outcome.changes ?? []);
      if (!made.ok) {
        log.info("parts of a design found no place", { jobId: job.id, round, problems: made.problems });
        // Asking for the file whole takes none of the rounds the design itself may need, once.
        if (rounds === config.design.rounds) rounds += 1;
        review = {
          files: start ?? outcome.files,
          fields: review?.fields ?? current.fields,
          problems: made.problems,
          pictures: [],
        };
        clean = false;
        continue;
      }
      const fields =
        outcome.fields.length === 0 && start !== undefined
          ? (review?.fields ?? current.fields)
          : outcome.fields;
      const tried = await this.#tryDesign(job, about, { ...outcome, files: made.files, fields }, signal);
      // How many rounds a design takes, and over what, is how a model is judged for this step.
      log.info("a design was checked", {
        jobId: job.id,
        round,
        problems: tried.problems,
        usable: tried.attempt !== undefined,
        parts: outcome.changes?.length ?? 0,
      });
      if (tried.attempt !== undefined) kept = tried.attempt;
      clean = tried.problems.length === 0;
      review = {
        files: made.files,
        fields,
        problems: tried.problems,
        pictures: tried.pictures,
      };
    }
    if (kept === undefined) {
      log.warn("no design that can be previewed came of the rounds", {
        jobId: job.id,
        problems: review?.problems,
      });
      return { kind: "note", text: M.designFailed(job.id, ask.kind) };
    }
    return { kind: "design", ...kept };
  }

  /** The files of a montage, each in its place in the job's folder. */
  async #cutMedia(job: JobRow): Promise<{ rows: JobMediaRow[]; items: MediaItem[] }> {
    const { items } = await this.#montage.fetch(job);
    return { rows: this.#deps.store.listMedia(job.id), items };
  }

  /** The video of a montage as the designer is told of it: one clip, which looks like its first scene. */
  async #cutBrief(
    job: JobRow,
    cut: NonNullable<Draft["cut"]>,
    media: { rows: JobMediaRow[]; items: MediaItem[] },
  ): Promise<MediaBrief[]> {
    const first = cut.scenes[0]?.mediaId;
    const briefs = await this.#inspect(job, {
      rows: media.rows.filter((row) => row.mediaId === first),
      items: media.items.filter((item) => item.id === first),
    });
    return briefs.map((brief) => ({
      ...brief,
      id: cut.id,
      kind: "video",
      durationSec: cutSec(cut),
      hasAudio: true,
    }));
  }

  /**
   * Checks one design as the designer wrote it, and draws it in every size with the
   * request's text and pictures. Gives what the designer is told of it, the pictures that
   * were drawn, and the design itself when it can be previewed: when nothing is wrong with
   * it but text that does not fit its box, which the preview's own rounds make shorter.
   * The design lies in the job's folder only while it is drawn.
   */
  async #tryDesign(
    job: JobRow,
    about: { current: Draft; items: MediaItem[]; sizes: SizeId[]; carried: StoredFile[] },
    written: { files: DesignFile[]; fields: Draft["fields"]; note: string },
    signal: AbortSignal,
  ): Promise<{ attempt?: Attempt; problems: string[]; pictures: Picture[] }> {
    const { renderer, config, log } = this.#deps;
    const checked = checkDesign(
      written.files,
      designFields(written.files, written.fields),
      config.design,
      about.carried,
    );
    if (!checked.ok) return { problems: checked.problems, pictures: [] };
    const { manifest } = checked;
    const problems: string[] = [];
    const lacking = about.sizes.filter((size) => !manifest.sizes.includes(size));
    if (lacking.length > 0) {
      problems.push(
        `template.json: "sizes" lacks ${lacking.join(", ")}. The request is made in ${about.sizes.join(", ")}, and the design must hold in each of them`,
      );
    }
    const sceneTexts = about.current.cut?.scenes.filter((scene) => scene.text !== undefined).length ?? 0;
    if (sceneTexts > 0 && manifest.sceneTexts === undefined) {
      problems.push(
        `template.json: "sceneTexts" is missing. ${sceneTexts} scenes of the video carry a text of their own, and the design has to draw them as the contract says`,
      );
    }
    if (this.#lookShown(job, about.current) !== undefined && manifest.subtitles === undefined) {
      problems.push(
        'template.json: "subtitles" is missing. What is said in the clip stands under it, and the design has to keep the place for it as the contract says',
      );
    }
    // A way of fitting a picture that the design's slot does not offer is left to the design.
    const placements = about.current.placements.map((placement) => {
      const item = about.items.find((candidate) => candidate.id === placement.mediaId);
      const slot = item === undefined ? undefined : manifest.media.find((s) => takes(s, item.kind));
      const offered = placement.fit == null || slot === undefined || slot.fits.includes(placement.fit);
      return offered ? placement : { ...placement, fit: null };
    });
    // The later slides of an album are drawn with the picture and the brand alone.
    const draft = this.#translation.carried(
      about.current,
      {
        ...about.current,
        templateId: OWN_TEMPLATE_ID,
        fields: written.fields,
        slideFields: [],
        placements,
      },
      manifest,
    );
    const catalog = new Map(this.#manifests().map((entry) => [entry.id, entry]));
    catalog.set(OWN_TEMPLATE_ID, manifest);
    const built = buildJobSpec(draft, about.items, catalog, this.#building(job));
    if (!built.ok) {
      problems.push(...built.problems.map((problem) => `the request does not fit the design: ${problem}`));
    }
    if (problems.length > 0 || !built.ok) return { problems, pictures: [] };

    const dir = jobDir(config.dataDir, job.id);
    let result: JobResult;
    let pictures: Picture[];
    try {
      await writeTemplateFolder(path.join(dir, OWN_TEMPLATE_ID), checked.files);
      await writeJobSpec(dir, built.spec);
      result = await renderer.render(dir, "check", { signal });
      pictures = await this.#checkPictures(dir, result);
    } finally {
      // Whatever ends this try, the folder holds again what the database has.
      await this.#restoreDesign(job);
      await rm(path.join(dir, "output", "check"), { recursive: true, force: true }).catch((error: unknown) =>
        log.warn("a check's pictures could not be removed", { jobId: job.id, error }),
      );
    }
    if (signal.aborted) throw new JobCancelledError();
    if (result.failures.length > 0) {
      log.info("a design's check found problems", { jobId: job.id, failures: result.failures });
    }
    const usable = result.failures.length === 0 || tightBoxes(result.failures) !== undefined;
    return {
      ...(usable
        ? { attempt: { draft, spec: built.spec, manifest, files: checked.files, note: written.note } }
        : {}),
      problems: checkProblems(result.failures, built.spec.pieces.length > 1),
      pictures,
    };
  }

  /** The pictures a check drew, as the designer is shown them. */
  async #checkPictures(dir: string, result: JobResult): Promise<Picture[]> {
    const files = result.outputs.map((output) => output.file).filter((file) => /\.jpe?g$/i.test(file));
    return Promise.all(
      files.slice(0, PREVIEWS_SHOWN).map(async (file): Promise<Picture> => {
        const bytes = await readFile(path.join(dir, file));
        return { mediaType: "image/jpeg", base64: bytes.toString("base64") };
      }),
    );
  }

  /**
   * The template a design starts from: the job's own, or the one its draft names. The text
   * files are what the designer reads; the others are kept beside a change to them. Where
   * neither can be read, a built-in template shows the form.
   */
  async #designBase(
    job: JobRow,
    current: Draft,
    basics: DesignerBasics,
  ): Promise<{ files: DesignFile[]; carried: StoredFile[]; present: boolean }> {
    const { store, renderer, log } = this.#deps;
    let files: StoredFile[] | undefined;
    if (current.templateId === OWN_TEMPLATE_ID) files = store.ownTemplate(job.id);
    else {
      const info = renderer.templates().find((entry) => entry.manifest.id === current.templateId);
      // A film is drawn by a script of its own, which no template but a built-in one may have.
      if (info !== undefined && info.manifest.film === undefined) {
        files = await readTemplateFolder(info.dir).catch((error: unknown) => {
          log.warn("a template's folder could not be read for the designer", {
            jobId: job.id,
            templateId: current.templateId,
            error,
          });
          return undefined;
        });
      }
    }
    const text = files === undefined ? [] : textFiles(files);
    if (files === undefined || !text.some((file) => file.name === "template.json")) {
      return { files: basics.example, carried: [], present: false };
    }
    const read = new Set(text.map((file) => file.name));
    return { files: text, carried: files.filter((file) => !read.has(file.name)), present: true };
  }

  /** The editor's reference picture, as the designer is shown it. Nothing when it cannot be shown. */
  async #referencePicture(job: JobRow, name: string): Promise<Picture | undefined> {
    const picture = await this.#shownReference(job, name).catch((error: unknown) => {
      this.#deps.log.warn("a reference picture could not be read", { jobId: job.id, name, error });
      return undefined;
    });
    if (picture === undefined)
      this.#deps.log.warn("a reference picture cannot be shown", { jobId: job.id, name });
    return picture;
  }

  /**
   * Has the renderer read a picture of the job's input folder like any input, and gives the
   * small copy it made: whatever kind of picture came, the model sees a JPEG of a size it
   * takes. Nothing when the renderer cannot read it.
   */
  async #shownReference(job: JobRow, name: string): Promise<Picture | undefined> {
    const { renderer, config } = this.#deps;
    if (path.basename(name) !== name) return undefined;
    const dir = jobDir(config.dataDir, job.id);
    const [seen] = await renderer.inspect(dir, [{ id: REFERENCE_ID, kind: "image", file: name }]);
    if (seen === undefined || !seen.ok) return undefined;
    const copy = await readFile(path.join(dir, seen.snapshot));
    return { mediaType: "image/jpeg", base64: copy.toString("base64") };
  }

  /**
   * Stores the design and sends the job to its preview; or tells the editor why there is
   * none, and returns the job to where the design was asked for.
   */
  async #concludeDesign(jobId: number, notes: Notes, ending: DesignEnding): Promise<void> {
    const { store, clock, config } = this.#deps;
    const job = store.getJob(jobId);
    // Cancelled while the design was made: its card already says so. Given up for a stop:
    // the job stays as it is, and the next run makes the design from its start.
    if (job?.state !== "designing" || ending.kind === "dropped") return;
    const origin = notes.origin ?? "preview";

    if (ending.kind === "design") {
      const dir = jobDir(config.dataDir, jobId);
      await writeTemplateFolder(path.join(dir, OWN_TEMPLATE_ID), ending.files);
      await writeJobSpec(dir, ending.spec);
      const note = ending.note.trim();
      const moved = store.moveJob(
        jobId,
        "designing",
        "preview_queued",
        { actor: "bot", now: clock.now(), note: "designed", data: { kind: notes.design?.kind ?? "change" } },
        {
          draft: ending.draft,
          specRev: job.specRev + 1,
          ownTemplate: ending.files,
          // Until this design has been previewed once, the job can go back to what it had. A
          // design made on top of one that was never previewed goes back to what was before both.
          designBefore: store.designBefore(jobId) ?? {
            draft: job.draft,
            files: store.ownTemplate(jobId) ?? null,
            origin,
            kind: notes.design?.kind ?? "change",
          },
          pending: note === "" ? null : { designNote: note },
        },
      );
      if (!moved) {
        // Cancelled in this very moment: the folder goes back to what the database has.
        await this.#restoreDesign(job);
        await this.#redraw(jobId);
        return;
      }
      await this.#enqueued(jobId, "preview");
      return;
    }

    // No design: the editor is told why, and the job returns to where it was asked for one.
    const event = { actor: "bot", now: clock.now(), note: "not designed" };
    if (origin === "proposal") {
      const card = this.#proposal(job);
      await this.#show(jobId, card === undefined ? { text: ending.text } : withNote(ending.text, card));
      if (!store.moveJob(jobId, "designing", "proposed", event, { pending: null })) await this.#redraw(jobId);
      return;
    }
    // The note stays in the chat; what the job says next goes below it.
    await this.#show(jobId, { text: ending.text });
    store.patchJob(jobId, { receiptMessageId: null }, clock.now());
    const to = origin === "render" ? "preview_queued" : "preview_ready";
    const moved = store.moveJob(jobId, "designing", to, event, { pending: null });
    if (moved && to === "preview_queued") await this.#enqueued(jobId, "preview");
  }

  /**
   * Lays the job's design out as the database has it: its own template, or none, and the
   * description of the job.
   */
  async #restoreDesign(job: JobRow): Promise<void> {
    const { store, config } = this.#deps;
    const dir = jobDir(config.dataDir, job.id);
    const stored = store.ownTemplate(job.id);
    if (stored === undefined) await removeTemplateFolder(path.join(dir, OWN_TEMPLATE_ID));
    else await writeTemplateFolder(path.join(dir, OWN_TEMPLATE_ID), stored);
    const design = this.#design(job);
    if (design === undefined) return;
    await layOutSignature(dir, design.spec, store);
    await writeJobSpec(dir, design.spec);
  }

  /**
   * Before a render: the job's folder holds its design as the database has it. A folder
   * that came back from the archive or from a backup has neither the job's own template
   * nor its description; a template the database does not know is not drawn.
   */
  async #ready(job: JobRow): Promise<void> {
    const { store, config } = this.#deps;
    // Its outlet's look as well, as it was when the request began.
    await layOutBrand(jobDir(config.dataDir, job.id), this.#identity(job).outlet, (sha) =>
      store.outletFile(sha),
    );
    await this.#restoreDesign(job);
  }

  /**
   * The preview of a design that was never previewed could not be drawn: the design is given
   * up, and the job is what it was before it, where the design was asked for. The check draws
   * a design's pictures, not all that a preview draws (a clip's moving preview is drawn here
   * for the first time), so a design can pass its check and still fail here. False when the
   * job's design has been previewed, or it has none: then the failure is the job's.
   */
  async #undoDesign(job: JobRow): Promise<boolean> {
    const { store, clock, log } = this.#deps;
    const before = store.designBefore(job.id);
    const draft = before === undefined ? undefined : keptDraftSchema.safeParse(before.draft).data;
    if (before === undefined || draft === undefined) return false;
    log.warn("a design could not be previewed and was given up", { jobId: job.id });
    const text = M.designFailed(job.id, before.kind === "style" ? "style" : "change");
    const to = before.origin === "proposal" ? "proposed" : "preview_queued";
    const moved = store.moveJob(
      job.id,
      "previewing",
      to,
      { actor: "bot", now: clock.now(), note: "design given up" },
      { draft, specRev: job.specRev + 1, ownTemplate: before.files, designBefore: null, pending: null },
    );
    // An edit or a cancellation came in this very moment: the job is theirs.
    if (!moved) return true;
    const fresh = store.getJob(job.id);
    if (fresh === undefined) return true;
    await this.#restoreDesign(fresh);
    const warn = (error: unknown): void => log.warn("a card could not be updated", { jobId: job.id, error });
    if (to === "proposed") {
      const card = this.#proposal(fresh);
      await this.#show(job.id, card === undefined ? { text } : withNote(text, card)).catch(warn);
      return true;
    }
    // The note stays in the chat; the preview of the earlier design goes below it.
    await this.#show(job.id, { text }).catch(warn);
    store.patchJob(job.id, { receiptMessageId: null }, clock.now());
    await this.#enqueued(job.id, "preview");
    return true;
  }

  // ----- the finals

  async #final(job: JobRow, signal: AbortSignal): Promise<void> {
    const { store, clock, api, renderer, config, log } = this.#deps;
    if (job.state !== "rendering_final") return;
    const failed = (code: string, detail: string): Failed => ({
      kind: "failed",
      failure: { stage: "final", code, detail },
      text: M.failed.final(job.id),
      retry: true,
    });
    const quiet = (error: unknown): void =>
      log.warn("the status could not be updated", { jobId: job.id, error });
    const working = renderingCard(job.id, M.finalWorking(job.id));
    if (this.#saidToWait.delete(job.id)) await this.#show(job.id, working).catch(quiet);
    // The finals of the round before may still be on their way to the archive: they are not written over meanwhile.
    await this.#archiving.get(job.id);

    const status = new StatusMessage(api, store, clock, store.getJob(job.id) ?? job, {
      onError: quiet,
      ...(working.buttons === undefined ? {} : { buttons: working.buttons }),
    });
    let result: JobResult;
    try {
      await this.#ready(job);
      result = await this.#timed(job, "final", () =>
        renderer.render(jobDir(config.dataDir, job.id), "final", {
          signal,
          maxFileBytes: this.#sendable().bytes,
          onProgress: ({ done, total, part }) => void status.set(M.finalProgress(job.id, done, total, part)),
        }),
      );
    } catch (error) {
      await status.stop();
      // Called off by a cancellation, which has already said so.
      if (error instanceof JobCancelledError || signal.aborted) return;
      log.error("a job failed", { jobId: job.id, stage: "final", code: "internal", error });
      await this.#fail(
        job.id,
        "rendering_final",
        failed("internal", error instanceof Error ? error.message : String(error)),
      );
      return;
    }
    await status.stop();
    if (signal.aborted) return;
    if (!result.ok) {
      log.warn("the finals could not be rendered", { jobId: job.id, failures: result.failures });
      const tooLong = this.#tooLong(job, result.failures);
      if (tooLong !== undefined) {
        if (job.kind === "montage") {
          // Its posts are written anew when the next preview is approved.
          await this.#backToProposal(job.id, "rendering_final", tooLong.text);
          return;
        }
        await this.#fail(job.id, "rendering_final", {
          ...tooLong,
          failure: { ...tooLong.failure, stage: "final" },
        });
        return;
      }
      const [first] = result.failures;
      await this.#fail(job.id, "rendering_final", failed(first?.code ?? "internal", first?.message ?? ""));
      return;
    }
    await this.#show(job.id, { text: M.delivering(job.id) }).catch(quiet);
    const moved = store.moveJob(job.id, "rendering_final", "delivering", {
      actor: "bot",
      now: clock.now(),
      data: { files: result.outputs.length },
    });
    if (!moved) {
      await this.#redraw(job.id);
      return;
    }
    // Sending is work of its own: the render slot is free for the next job meanwhile.
    this.#deps.track(this.exclusive(job.id, () => this.#deliver(job.id)));
  }

  /**
   * Sends the files, then the platform texts. Whatever arrives is recorded under its key,
   * so that a second try (a retry, a restart) sends only what is still missing.
   */
  async #deliver(jobId: number): Promise<void> {
    const { store, clock, api, config, log } = this.#deps;
    const job = store.getJob(jobId);
    if (job?.state !== "delivering") return;
    const dir = jobDir(config.dataDir, jobId);
    const outlet = this.#identity(job).shownName;
    let files = 0;
    try {
      const listed = await readFile(path.join(dir, "output", "final", "result.json"), "utf8");
      const { outputs } = JSON.parse(listed) as JobResult;
      files = outputs.length;
      const sent = new Set(store.deliveredKeys(jobId, job.round));
      const pieces = [...new Set(outputs.map((output) => output.pieceId))];
      for (const output of outputs) {
        const key = `file:${output.pieceId}:${output.size}`;
        if (sent.has(key)) continue;
        const slide = pieces.length > 1 ? pieces.indexOf(output.pieceId) + 1 : undefined;
        const messageId = await sendFinal(api, job, output, {
          dir,
          outlet,
          ...(slide === undefined ? {} : { slide }),
        });
        store.markDelivered(jobId, job.round, key, messageId, clock.now());
        store.linkMessage(job.chatId, messageId, jobId, "final", job.specRev);
      }
      await this.#deliverLines(job, sent);
      // Said once for the round, after the files: a clip was held under what Telegram takes.
      if (outputs.some((output) => output.limited === true) && !sent.has(LIMITED_NOTE)) {
        const note = await this.#tell(job, M.fileLimited(this.#sendable().limitMb));
        store.markDelivered(jobId, job.round, LIMITED_NOTE, note.message_id, clock.now());
        store.linkMessage(job.chatId, note.message_id, jobId, "final", job.specRev);
      }
      // Whoever lent the voice agreed to a trial and to nothing else: that is said with the files too.
      for (const warning of sent.has(TRIAL_NOTE) ? [] : this.#trialOnly(job)) {
        const note = await this.#tell(job, warning);
        store.markDelivered(jobId, job.round, TRIAL_NOTE, note.message_id, clock.now());
        store.linkMessage(job.chatId, note.message_id, jobId, "final", job.specRev);
      }
      // The texts never hold the files back: if they could not be written, the editor is told after the files.
      await this.#deliverTexts(job);
    } catch (error) {
      const code = error instanceof GrammyError || error instanceof HttpError ? "telegram" : "internal";
      log.error("a job failed", { jobId, stage: "delivery", code, error });
      await this.#fail(jobId, "delivering", {
        kind: "failed",
        failure: { stage: "delivery", code, detail: error instanceof Error ? error.message : String(error) },
        text: M.failed.delivery(jobId),
        retry: true,
      });
      return;
    }
    // The files are out: they and what they were made from are kept, the working copies are not.
    await removeJobMedia(dir, "work");
    const bytes = await folderBytes(dir);
    // A style of the request's own can be kept for the team from here.
    const card = deliveredCard(jobId, files, this.#unsavedStyle(job) !== undefined, {
      approvedBy: this.#approver(job),
      outlet,
    });
    await this.#show(jobId, card).catch((error: unknown) =>
      log.warn("the status could not be updated", { jobId, error }),
    );
    store.moveJob(
      jobId,
      "delivering",
      "delivered",
      { actor: "bot", now: clock.now(), data: { files, round: job.round } },
      // Whatever the archive has of this job, it does not have this delivery yet.
      { bytes, pending: null, receiptMessageId: null, archivedAt: null },
    );
    this.#texts.delete(jobId);
    // Kept for good outside this machine. It does not hold the editor's next step back.
    if (this.#deps.archive !== undefined) this.#deps.track(this.#archive(jobId));
  }

  /** The lines under each clip as a file of their own, for a network that takes them beside the video. */
  async #deliverLines(job: JobRow, sent: ReadonlySet<string>): Promise<void> {
    const { store, clock, api } = this.#deps;
    const clips = subtitled(job) ? (keptDraftSchema.safeParse(job.draft).data?.subtitles ?? []) : [];
    const media = job.kind === "montage" ? [CUT_ID] : store.listMedia(job.id).map(({ mediaId }) => mediaId);
    for (const { mediaId, language, lines, sec } of clips) {
      const key = `srt:${mediaId}:${language}`;
      const place = media.indexOf(mediaId) + 1;
      if (sent.has(key) || place === 0) continue;
      const messageId = await sendTextFile(api, job, {
        name: `relspot-${job.id}-p${place}.${language}.srt`,
        text: srtOf(cuesOf(inLook(lines, this.#look(job)), sec)),
        caption: M.srtCaption(job.id, language, media.length > 1 ? place : undefined),
      });
      store.markDelivered(job.id, job.round, key, messageId, clock.now());
      store.linkMessage(job.chatId, messageId, job.id, "final", job.specRev);
    }
  }

  /** What is said of a video that is heard in the voice of somebody who did not agree to its being published. */
  #trialOnly(job: JobRow): string[] {
    const { store } = this.#deps;
    if (keptDraftSchema.safeParse(job.draft).data?.cut?.generatedVoice !== true) return [];
    const voices = store
      .listMedia(job.id)
      .flatMap(({ narration }) => (narration === undefined ? [] : [narration]));
    return voices
      .filter(({ voice }) => store.voice(voice)?.agreed !== true)
      .map(({ name }) => M.internalTrial(name));
  }

  /** In a group, where anyone can approve: who approved what is being delivered. */
  #approver(job: JobRow): string | undefined {
    if (!isGroup(job.chatId)) return undefined;
    const approval = this.#deps.store
      .events(job.id)
      .filter((event) => event.from === "preview_ready" && event.to === "final_queued")
      .at(-1);
    const id = Number(/^user:(\d+)$/.exec(approval?.actor ?? "")?.[1]);
    return Number.isNaN(id) ? undefined : memberName(this.#deps.store, id);
  }

  /** Starts writing the job's platform texts. The work never rejects: a failure is texts that are not complete. */
  #writeTexts(job: JobRow): Promise<Texts> {
    const work = this.#composeTexts(job).catch((error: unknown): Texts => {
      this.#deps.log.error("the platform texts could not be written", { jobId: job.id, error });
      return { byPlatform: new Map(), complete: false, banned: [] };
    });
    this.#texts.set(job.id, work);
    this.#deps.track(work);
    return work;
  }

  /**
   * What a request's posts are written from, and the language they go out in where that is not
   * the one they are written in. Those of a montage are written from what its video shows and
   * says, and those of a clip nothing was written for from what is said in it.
   */
  #postsFrom(job: JobRow): { editorText: string; said?: string; from?: string; to?: string } {
    const draft = keptDraftSchema.safeParse(job.draft).data;
    if (job.kind === "montage") {
      const from = languageOf(job.editorText) ?? draft?.translation?.from ?? draft?.language;
      const to = this.#target(job);
      return {
        editorText: this.#montage.words(job),
        ...(from === undefined || to === undefined || sameLanguage(from, to) ? {} : { from, to }),
      };
    }
    const clips = draft?.subtitles ?? [];
    const heard = this.#translation.said(job.id).filter(({ id }) => clips.some((c) => c.mediaId === id));
    const said = this.#translation.words(heard);
    const own = job.wish?.material !== false || said === "";
    const from = own
      ? (languageOf(job.editorText) ?? draft?.translation?.from ?? draft?.language)
      : clips[0]?.from;
    const to = this.#target(job) ?? (own ? undefined : clips[0]?.language);
    return {
      editorText: own ? job.editorText : said,
      ...(own && said !== "" ? { said } : {}),
      ...(from === undefined || to === undefined || sameLanguage(from, to) ? {} : { from, to }),
    };
  }

  /** Asks Claude for the texts, and once more with what was wrong: a platform left out, a text over its limit. */
  async #composeTexts(job: JobRow): Promise<Texts> {
    const { claude, voice } = this.#deps;
    const { profile, networks, rules } = this.#identity(job);
    const { editorText, said, from, to } = this.#postsFrom(job);
    // What the program adds to a post is taken off the room it is written in.
    const rooms = networks.map((network) => ({ ...network, maxChars: roomFor(profile, network) }));
    const platforms =
      to === undefined
        ? rooms
        : rooms.map((room) => ({ ...room, maxChars: Math.floor(room.maxChars * BEFORE_TRANSLATION) }));
    const input: TextsInput = {
      editorText,
      voice,
      platforms,
      ...(said === undefined ? {} : { said }),
      ...(to === undefined ? {} : { translatedTo: to }),
      ...rules("posts"),
    };
    let byPlatform = new Map<string, string>();
    let problems: string[] = [];
    const banned = new Set<string>();
    for (let attempt = 0; attempt < 2; attempt++) {
      const entries = await this.#ask(job.id, () =>
        claude.platformTexts(problems.length === 0 ? input : { ...input, problems }),
      );
      byPlatform = new Map();
      problems = [];
      banned.clear();
      for (const platform of platforms) {
        const text = entries.find((entry) => entry.platform === platform.id)?.text.trim() ?? "";
        if (text === "") {
          problems.push(`there is no text for "${platform.id}"`);
          continue;
        }
        if (to !== undefined) {
          byPlatform.set(platform.id, text);
          const count = platform.count(text);
          if (count > platform.maxChars) {
            problems.push(
              `the text for "${platform.id}" counts ${count} characters there; ${platform.maxChars} at most leave room for its translation`,
            );
          }
          continue;
        }
        const whole = withEnd(profile, text, networks.find(({ id }) => id === platform.id) ?? platform);
        if (whole.length > MESSAGE_LIMIT) {
          const room = MESSAGE_LIMIT - (whole.length - text.length);
          problems.push(
            `the text for "${platform.id}" is ${text.length} characters long; at most ${room} can be delivered`,
          );
          continue;
        }
        // A text over its platform's limit is still delivered, marked as such, if a second try does not mend it.
        byPlatform.set(platform.id, whole);
        const found = textProblems(profile, text);
        for (const word of found.banned) banned.add(word);
        problems.push(...found.correct.map((problem) => `the text for "${platform.id}": ${problem}`));
        const count = platform.count(text);
        if (count > platform.maxChars) {
          problems.push(
            `the text for "${platform.id}" counts ${count} characters there; the limit is ${platform.maxChars}`,
          );
        }
      }
      if (problems.length === 0) break;
    }
    if (from !== undefined && to !== undefined) return this.#translatedTexts(job, byPlatform, from, to);
    return {
      byPlatform,
      complete: networks.every((network) => byPlatform.has(network.id)),
      banned: [...banned],
    };
  }

  /** The posts in the language they go out in, each with what ends its page's posts. */
  async #translatedTexts(
    job: JobRow,
    written: Map<string, string>,
    from: string,
    to: string,
  ): Promise<Texts> {
    const { profile, networks } = this.#identity(job);
    const posts = networks.flatMap((network) => {
      const text = written.get(network.id);
      if (text === undefined) return [];
      const room = roomFor(profile, network);
      // One message of Telegram carries it, with what the program adds.
      const maxChars = Math.min(room, MESSAGE_LIMIT - (network.maxChars - room));
      return [{ id: network.id, name: network.name, text, maxChars }];
    });
    const made =
      posts.length === 0
        ? { texts: new Map<string, string>(), doubts: [] }
        : await this.#translation.posts(job, posts, { from, to, about: this.#about(job, "posts") });
    const byPlatform = new Map<string, string>();
    const banned = new Set<string>();
    for (const network of networks) {
      const text = made.texts.get(network.id)?.trim() ?? "";
      const whole = withEnd(profile, text, network);
      if (text === "" || whole.length > MESSAGE_LIMIT) continue;
      byPlatform.set(network.id, whole);
      for (const word of textProblems(profile, text).banned) banned.add(word);
    }
    return {
      byPlatform,
      complete: networks.every((network) => byPlatform.has(network.id)),
      banned: [...banned],
      written: { language: from, byPlatform: written, doubts: made.doubts },
    };
  }

  /** What the posts that were sent say, for whoever publishes them and does not read their language. */
  async #deliverReading(job: JobRow, { written }: Texts): Promise<void> {
    if (written === undefined) return;
    const { store, clock } = this.#deps;
    const { networks } = this.#identity(job);
    const sent = new Set(store.deliveredKeys(job.id, job.round));
    const unread = networks.filter(
      ({ id }) => sent.has(`text:${id}`) && !sent.has(`reading:${id}`) && written.byPlatform.has(id),
    );
    if (unread.length === 0) return;
    const parts = unread.map(({ id, name }) => `${name}:\n${written.byPlatform.get(id)}`);
    const texts = M.postsRead(written.language, parts, written.doubts);
    let last = 0;
    for (const text of texts) {
      const message = await this.#tell(job, text);
      store.linkMessage(job.chatId, message.message_id, job.id, "final", job.specRev);
      last = message.message_id;
    }
    for (const { id } of unread) store.markDelivered(job.id, job.round, `reading:${id}`, last, clock.now());
  }

  /**
   * Sends each platform's text that has not arrived yet, in the order of the setting. When
   * some are still missing, a notice with [إعادة المحاولة] says so; `noticeId` is that
   * notice when this is such a second try.
   */
  async #deliverTexts(job: JobRow, noticeId?: number): Promise<void> {
    const { store, clock, api, log } = this.#deps;
    const { networks, shownName } = this.#identity(job);
    const sent = new Set(store.deliveredKeys(job.id, job.round));
    const missing = networks.filter((platform) => !sent.has(`text:${platform.id}`));
    // Nothing is asked of Claude when every text has arrived.
    const begun = this.#texts.get(job.id);
    const texts = missing.length === 0 ? await begun : await (begun ?? this.#writeTexts(job));
    for (const platform of missing) {
      const key = `text:${platform.id}`;
      const text = texts?.byPlatform.get(platform.id);
      if (text === undefined) continue;
      const messageId = await sendPost(api, job, platform, text, shownName);
      store.markDelivered(job.id, job.round, key, messageId, clock.now());
      store.linkMessage(job.chatId, messageId, job.id, "final", job.specRev);
      sent.add(key);
    }
    if (texts !== undefined) await this.#deliverReading(job, texts);
    if (texts !== undefined && texts.banned.length > 0 && !sent.has(BANNED_NOTE)) {
      const note = await this.#tell(job, M.postsBanned(job.id, texts.banned));
      store.markDelivered(job.id, job.round, BANNED_NOTE, note.message_id, clock.now());
      store.linkMessage(job.chatId, note.message_id, job.id, "final", job.specRev);
    }
    if (!networks.every((network) => sent.has(`text:${network.id}`))) {
      await this.#textsNotice(job, noticeId);
    } else if (noticeId !== undefined) {
      await api
        .deleteMessage(job.chatId, noticeId)
        .catch((error: unknown) => log.warn("a notice could not be removed", { jobId: job.id, error }));
    }
  }

  /** Says that the texts are not all there, in the notice that said so before when there is one. */
  async #textsNotice(job: JobRow, noticeId?: number): Promise<void> {
    const { store, api } = this.#deps;
    const text = M.textsFailed(job.id);
    const extra = { reply_markup: new InlineKeyboard().text(B.retry, `j:${job.id}:texts`) };
    if (noticeId !== undefined) {
      try {
        await api.editMessageText(job.chatId, noticeId, text, extra);
        return;
      } catch (error) {
        if (unchanged(error)) return;
        if (!gone(error)) throw error;
      }
    }
    const sent = await this.#tell(job, text, extra);
    store.linkMessage(job.chatId, sent.message_id, job.id, "status", job.specRev);
  }

  /** Records how much of the disk the job's folder takes now: the storage budget counts on it. */
  async #measure(jobId: number): Promise<void> {
    const { store, clock, config, log } = this.#deps;
    try {
      const bytes = await folderBytes(jobDir(config.dataDir, jobId));
      store.patchJob(jobId, { bytes }, clock.now());
    } catch (error) {
      log.warn("a job's folder could not be measured", { jobId, error });
    }
  }

  // ----- the card

  /** The team's templates; with a job, its own template too, when it has one. */
  #manifests(job?: Pick<JobRow, "id">): TemplateManifest[] {
    const catalogue = this.#deps.renderer.templates().map((info) => info.manifest);
    const stored = job === undefined ? undefined : this.#deps.store.ownTemplate(job.id);
    const own = stored === undefined ? undefined : storedManifest(stored);
    return own === undefined ? catalogue : [...catalogue, own];
  }

  /** The stored draft (or this one) with the job it describes. Nothing when it no longer fits the templates. */
  #design(job: JobRow, other?: Draft): Designed | undefined {
    const { store } = this.#deps;
    const draft = other ?? keptDraftSchema.safeParse(job.draft).data;
    if (draft === undefined) return undefined;
    const catalog = new Map(this.#manifests(job).map((manifest) => [manifest.id, manifest]));
    const manifest = draft.templateId === null ? undefined : catalog.get(draft.templateId);
    const items = store
      .listMedia(job.id)
      .map((row): MediaItem => ({ id: row.mediaId, kind: row.kind, file: row.file ?? "" }));
    const built = buildJobSpec(draft, items, catalog, this.#building(job));
    return built.ok && manifest !== undefined ? { draft, spec: built.spec, manifest } : undefined;
  }

  /** What a draft of the job is drawn by, beside itself. */
  #building(job: JobRow): Parameters<typeof buildJobSpec>[3] {
    const { sizes } = this.#identity(job);
    return {
      sizes,
      ...(subtitled(job) ? { look: this.#look(job) } : {}),
      signature: (templateId) => signatureOf(this.#deps.store, templateId),
    };
  }

  /** What the lines of a draft are drawn in. Undefined where there are none. */
  #lookShown(job: JobRow, draft: Draft | undefined): SubtitleLook | undefined {
    return subtitled(job) && (draft?.subtitles?.length ?? 0) > 0 ? this.#look(job) : undefined;
  }

  #designCard(job: JobRow, as: "proposal" | "summary"): Card | undefined {
    const design = this.#design(job);
    if (design === undefined) return undefined;
    const { draft, spec, manifest } = design;
    if (as === "proposal") return this.#proposalCard(job, design);
    const look = this.#lookShown(job, draft);
    const about = { outlet: this.#identity(job).shownName, ...(look === undefined ? {} : { look }) };
    return draft.cut === undefined
      ? summaryCard(job.id, draft, spec, manifest, about)
      : cutSummaryCard(job.id, draft, spec, manifest, this.#montage.scenes(job.id, draft), about);
  }

  #proposalCard(job: JobRow, { draft, spec, manifest }: Designed): Card {
    const { shownName, several } = this.#identity(job);
    const look = this.#lookShown(job, draft);
    return proposalCard(job.id, draft, spec, manifest, {
      outlet: shownName,
      several,
      ...(look === undefined ? {} : { look }),
    });
  }

  #whichCard(job: JobRow): Card {
    return whichOutletCard(job.id, this.#deps.store.outlets(), isGroup(job.chatId));
  }

  /** The proposal as the stored draft gives it; of a montage, the stories it offers. */
  #proposal(job: JobRow): Card | undefined {
    if (job.kind !== "montage") return this.#designCard(job, "proposal");
    const offer = this.#montage.offerOf(job);
    if (offer === undefined) return undefined;
    // They are told in the editor's words: what becomes of the one that is chosen is said beside them.
    const to = this.#target(job);
    const [first] = this.#montage.stories(job.id);
    const own = first?.translation?.from ?? first?.language;
    const languages = [
      ...(to === undefined || own === undefined || sameLanguage(own, to) ? [] : [to]),
      ...(notesOf(job).alsoIn ?? []),
    ];
    const become = { languages, subtitles: subtitled(job) };
    const remarks =
      languages.length === 0 && !become.subtitles
        ? offer.remarks
        : [...offer.remarks, M.storiesBecome(become)];
    return storiesCard({ ...offer, remarks }, canBeApart(this.#deps.store, job), this.#identity(job).several);
  }

  /** Says that the job is being worked on. What is listened to takes long enough to be given up by a button. */
  #workingCard(job: JobRow, lead = ""): Card {
    const text = `${lead}${M.receiptWorking(job.id, this.#identity(job).shownName)}`;
    if (job.kind !== "montage" && !subtitled(job)) return { text };
    const apart =
      job.kind === "montage" && SEPARABLE.includes(job.state) && canBeApart(this.#deps.store, job);
    return readingCard(job.id, text, apart);
  }

  /** A fresh message that says the job is being worked on. It becomes the job's card. */
  async #announce(jobId: number): Promise<void> {
    const { store, clock, log } = this.#deps;
    const job = store.getJob(jobId);
    if (job === undefined) return;
    if (job.receiptMessageId !== null) {
      // The card a montage was gathered under is its card from here on.
      await this.#show(jobId, this.#workingCard(job)).catch((error: unknown) =>
        log.warn("a card could not be updated", { jobId, error }),
      );
      return;
    }
    try {
      const { text, buttons } = this.#workingCard(job);
      const sent = await this.#tell(job, text, buttons === undefined ? {} : { reply_markup: buttons });
      store.patchJob(jobId, { receiptMessageId: sent.message_id }, clock.now());
      store.linkMessage(job.chatId, sent.message_id, jobId, "receipt", job.specRev);
    } catch (error) {
      // The work goes on: its result arrives as a message of its own.
      log.warn("a receipt could not be sent", { jobId, error });
    }
  }

  /** Puts the card into the job's message; into a new message when that one is gone. */
  async #show(jobId: number, card: Card, rev?: number): Promise<void> {
    const { store, clock, api } = this.#deps;
    const job = store.getJob(jobId);
    if (job === undefined) return;
    const extra = card.buttons === undefined ? {} : { reply_markup: card.buttons };
    if (job.receiptMessageId !== null) {
      try {
        await api.editMessageText(job.chatId, job.receiptMessageId, card.text, extra);
        return;
      } catch (error) {
        if (unchanged(error)) return;
        if (!gone(error)) throw error;
      }
    }
    const sent = await this.#tell(job, card.text, extra);
    // A status message that had to be made anew is still the status message.
    const wasStatus = job.receiptMessageId !== null && job.receiptMessageId === job.statusMessageId;
    store.patchJob(
      jobId,
      { receiptMessageId: sent.message_id, ...(wasStatus ? { statusMessageId: sent.message_id } : {}) },
      clock.now(),
    );
    store.linkMessage(job.chatId, sent.message_id, jobId, "receipt", rev ?? job.specRev);
  }
}
