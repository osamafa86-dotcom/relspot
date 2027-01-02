import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type Cut, cutSec, type MediaItem, type SizeId, type TemplateManifest } from "@relspot/core";
import type { SheetCell } from "@relspot/renderer";
import { aiRoutes } from "../ai/routes.ts";
import { presetOf } from "../ai/service.ts";
import type { AppDeps } from "../app.ts";
import { ClaudeError, type StepResult } from "../claude/client.ts";
import type { Picture } from "../claude/prompts.ts";
import { type Draft, keptDraftSchema } from "../claude/schemas.ts";
import { MOST_BYTES, textOfDocument } from "../documents.ts";
import { DriveError, type DriveFile } from "../drive.ts";
import { inputName, jobDir } from "../job-files.ts";
import { M, type MontageStep, type StoriesShown } from "../messages.ts";
import { draftProblems } from "../outlets/checks.ts";
import { identityOf } from "../outlets/identity.ts";
import type { OutletProfile } from "../outlets/profile.ts";
import { Stop } from "../stop.ts";
import { CUT_BYTES_PER_SECOND } from "../storage.ts";
import type { DocumentRow, JobMediaRow, JobRow } from "../store/store.ts";
import { DownloadError, type TelegramFiles } from "../telegram-files.ts";
import { heardFiles } from "../translation/cut.ts";
import { asWritten, translatedAlready } from "../translation/units.ts";
import { hearAll } from "./listen.ts";
import { addLooks, buildLog, describeLog, type LogShot, markRepeats, type ShotLog, saidIn } from "./log.ts";
import type { RawStory } from "./schemas.ts";
import { type CutFault, describeCut, type MadeCut, scenesOf, toCut } from "./story.ts";

/** What is kept of a montage's material once it was read, and how far the reading came. */
export interface Footage {
  log: ShotLog;
  /** "scouted": measured. "heard": what is said is written out. "seen": its shots were looked at. */
  read: "scouted" | "heard" | "seen";
  /** Files with speech nobody wrote out. */
  unheard: string[];
  /** Documents that hold no words, and those of which only the beginning was taken. */
  documents: { unread: string[]; cut: string[] };
  /** What was asked for in words since: a figure or a name in it may stand in the video. */
  asked: string[];
  /** The chat has the pictures of the numbered shots. */
  shown: boolean;
  /** The story the video was last made from, counted from one. */
  chosen?: number | undefined;
}

export type Told = { kind: "question"; question: string } | { kind: "stories"; stories: Draft[] };

export type Recut =
  | {
      kind: "draft";
      draft: Draft;
      note: string;
      partly: boolean;
      /** It did not come out as long as was asked for. */
      missed?: { askedSec: number; sec: number };
    }
  | { kind: "question"; question: string }
  | { kind: "designer"; brief: string }
  | { kind: "unchanged" }
  /** `why`: what of it the editor can do something about. `shots`: how many there are to name. */
  | { kind: "refused"; problems: string[]; why?: CutFault; shots: number };

export type StageDeps = Pick<
  AppDeps,
  "store" | "renderer" | "claude" | "config" | "clock" | "log" | "drive" | "transcriber"
> & {
  files: TelegramFiles;
  /** `workBytes`: what is made on the way, beside what comes in. */
  admit?(
    inputBytes: number,
    videoSeconds?: number,
    workBytes?: number,
  ): Promise<"ok" | "disk_guard" | "over_budget">;
  /** One request to the model: what it used is recorded, and what the admins have to see to they are told. */
  ask<T>(jobId: number, request: () => Promise<StepResult<T>>): Promise<T>;
};

/** Whether a file that did not come never will: it is left out, and the others make the montage. */
const isLost = (error: unknown): error is DriveError | DownloadError =>
  error instanceof DriveError
    ? error.code === "not_shared" || error.code === "locked"
    : error instanceof DownloadError && (error.code === "too_big" || error.code === "gone");

/** Files brought in at once, and requests about the shots that run at once. */
const FETCHES = 3;
const LOOKS = 3;
/** Pictures of shots in one request: four sheets of twelve. */
const PICTURES = 48;
/** Pictures of shots the chat is shown: an album of ten sheets. */
const SHOWN_SHOTS = 120;
/** What is taken of all the documents together, in characters: some fifty pages. */
const NOTES_MAX = 100_000;
/** The stories one answer may offer. */
const STORIES = 3;

type Room = "ok" | "disk_guard" | "over_budget";

/** How long the video of a draft is, in seconds. */
const lasts = ({ cut }: Draft): number => (cut === undefined ? 0 : cutSec(cut));

/** Does the same with each, so many at once. After a failure nothing more is begun, and it is thrown once the others are done. */
async function inTurn<T>(
  items: readonly T[],
  atOnce: number,
  work: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failure: { error: unknown } | undefined;
  await Promise.all(
    Array.from({ length: Math.min(atOnce, items.length) }, async () => {
      while (next < items.length && failure === undefined) {
        const index = next++;
        try {
          await work(items[index] as T, index);
        } catch (error) {
          failure ??= { error };
        }
      }
    }),
  );
  if (failure !== undefined) throw failure.error;
}

/** What the files of a job are called before people: by their own names, or by their kind and place. */
export function fileNames(
  rows: readonly Pick<JobMediaRow, "mediaId" | "kind" | "fileName">[],
): Map<string, string> {
  const places = { image: 0, video: 0, audio: 0 };
  return new Map(
    rows.map((row) => {
      places[row.kind] += 1;
      return [row.mediaId, row.fileName ?? M.unnamedFile(row.kind, places[row.kind])];
    }),
  );
}

const DIGITS = /[٠-٩۰-۹]/g;
const NUMBER_WORDS: [RegExp, number][] = [
  [/^(?:ال)?(?:أولى|اولى|أول|اول|أولي|first|one|واحدة|واحد)$/i, 1],
  [/^(?:ال)?(?:ثانية|ثاني|second|two|اثنين|ثنتين|تانية|تاني)$/i, 2],
  [/^(?:ال)?(?:ثالثة|ثالث|third|three|ثلاثة|تالتة|تالت)$/i, 3],
];

/**
 * The story words choose when they do nothing but choose one: "2", "القصة الثانية". With
 * `named` the word "story" has to be there, for where a bare number may mean anything.
 */
export function storyChosen(words: string, stories: number, named = false): number | undefined {
  const plain = words
    .replace(DIGITS, (digit) => String(digit.charCodeAt(0) % 16))
    .replace(/[ًٌٍَُِّْـ.،,!؟?«»"']/g, "")
    .trim();
  const [, story, which] = /^(?:(?:ال)?(قصة|story)\s+)?(?:رقم\s+)?(\S+)$/i.exec(plain) ?? [];
  if (which === undefined || (named && story === undefined)) return undefined;
  const no = /^\d$/.test(which)
    ? Number(which)
    : /^(?:ال)?(?:أخيرة|اخيرة|last)$/i.test(which)
      ? stories
      : NUMBER_WORDS.find(([form]) => form.test(which))?.[1];
  return no !== undefined && no >= 1 && no <= stories ? no : undefined;
}

/** What a story has against the rules of its outlet that it can be told anew without. */
const lacks = (
  profile: OutletProfile,
  draft: Draft,
  catalog: ReadonlyMap<string, TemplateManifest>,
): string[] => {
  const manifest = catalog.get(draft.templateId ?? "");
  return manifest === undefined ? [] : draftProblems(profile, draft, manifest).correct;
};

/** The stories that were offered, as the model is told what an answer answers. */
const offered = (stories: readonly Draft[]): string =>
  [
    "Which of these stories do you want?",
    ...stories.map(({ story, cut }, index) => {
      const shots = (story?.scenes ?? []).map((scene) => scene.shot).join(", ");
      const seconds = cut === undefined ? "" : `${Math.round(cutSec(cut))} s, `;
      return `${index + 1}. ${story?.title ?? ""} (${seconds}shots ${shots}): ${story?.summary ?? ""}`;
    }),
  ].join("\n");

/**
 * The material of a montage, from its files to the stories that are told of it. It is read
 * once: every step is kept as it is done, and whoever calls again goes on from there.
 */
export class MontageStage {
  #deps: StageDeps;

  constructor(deps: StageDeps) {
    this.#deps = deps;
  }

  /** What is known of the job's material. Undefined before it was read. */
  footage(jobId: number): Footage | undefined {
    return this.#deps.store.footage(jobId)?.log as Footage | undefined;
  }

  /** The stories it was offered, each as the draft it would be made from. */
  stories(jobId: number): Draft[] {
    const kept = this.#deps.store.footage(jobId)?.stories;
    return (Array.isArray(kept) ? kept : []).flatMap((one) => keptDraftSchema.safeParse(one).data ?? []);
  }

  /** Keeps the stories that are offered from here on. Nothing is made from any of them yet. */
  offer(jobId: number, stories: Draft[]): void {
    this.#deps.store.setFootage(jobId, { stories }, this.#deps.clock.now());
    const kept = this.footage(jobId);
    if (kept?.chosen !== undefined) this.#keep(jobId, { ...kept, chosen: undefined });
  }

  /**
   * Gives another job with the same files what is known of this one's: its log, its stories and
   * which of them was chosen. `give` hands a file over, and says whether it was there. Nothing
   * is given of material that is not read to the end.
   */
  async share(from: number, to: number, give: (name: string) => Promise<boolean>): Promise<void> {
    const { store, clock } = this.#deps;
    const kept = this.footage(from);
    if (kept?.read !== "seen") return;
    // The pictures the chat is shown of the shots; without them it is spared them.
    let shown = kept.shown;
    for (const shot of kept.log.shots) {
      const [frame] = shot.frames;
      if (!shown && frame !== undefined && !(await give(frame.file))) shown = true;
    }
    store.setFootage(to, { log: { ...kept, shown }, stories: this.stories(from) }, clock.now());
  }

  /** The video is made from this story. */
  chose(jobId: number, no: number): void {
    const kept = this.footage(jobId);
    if (kept !== undefined) this.#keep(jobId, { ...kept, chosen: no });
  }

  /**
   * Another story is about to take the place of the video as it is: the story it was made
   * from is offered from here on as it was changed since, so that going back loses nothing.
   */
  setAside(job: JobRow): void {
    const draft = keptDraftSchema.safeParse(job.draft).data;
    const no = this.footage(job.id)?.chosen;
    const stories = this.stories(job.id);
    if (draft?.cut === undefined || no === undefined || stories[no - 1] === undefined) return;
    this.#deps.store.setFootage(job.id, { stories: stories.with(no - 1, draft) }, this.#deps.clock.now());
  }

  #keep(jobId: number, kept: Footage): Footage {
    this.#deps.store.setFootage(jobId, { log: kept }, this.#deps.clock.now());
    return kept;
  }

  // ----- the files

  /** Brings every file of the job into its input folder. Those that will not be handed out are left out. */
  async fetch(
    job: JobRow,
    opts: { signal?: AbortSignal; onStep?(at: MontageStep): void } = {},
  ): Promise<{ items: MediaItem[]; lost: Map<string, string> }> {
    const { store, config, log } = this.#deps;
    const input = path.join(jobDir(config.dataDir, job.id), "input");
    const rows = store.listMedia(job.id);
    const here = (row: JobMediaRow): boolean => row.file !== null && existsSync(path.join(input, row.file));
    const wanted = rows.filter((row) => !here(row));
    const lost = new Map<string, string>();
    let done = rows.length - wanted.length;
    const tell = (): void => opts.onStep?.({ step: "fetching", done, total: rows.length });
    if (wanted.length > 0) tell();
    await inTurn(wanted, FETCHES, async (row) => {
      opts.signal?.throwIfAborted();
      // What the disk has room for is asked anew before each file: others take of it meanwhile.
      const room = (await this.#deps.admit?.(row.bytes ?? 0)) ?? "ok";
      if (room !== "ok") throw new Stop("no_room", room, M.noRoom, true, "download");
      const file = inputName(row.mediaId, row.mime, row.fileName);
      try {
        const bytes = await this.#bring(row, path.join(input, file), opts.signal);
        store.setMediaFile(job.id, row.mediaId, { file, bytes });
      } catch (error) {
        opts.signal?.throwIfAborted();
        if (!isLost(error)) throw error;
        log.warn("a file of a montage may not be downloaded", { jobId: job.id, mediaId: row.mediaId, error });
        lost.set(row.mediaId, error.code);
      }
      done += 1;
      tell();
    });
    return {
      items: rows
        .filter((row) => !lost.has(row.mediaId))
        .map((row) => ({
          id: row.mediaId,
          kind: row.kind,
          file: row.file ?? inputName(row.mediaId, row.mime, row.fileName),
        })),
      lost,
    };
  }

  async #bring(
    row: JobMediaRow | DocumentRow,
    dest: string,
    signal: AbortSignal | undefined,
  ): Promise<number> {
    const { files } = this.#deps;
    if (row.source === undefined) return (await files.fetch(row.fileId, dest)).bytes;
    let bytes = row.bytes ?? 0;
    await this.#drive().fetch(this.#driveFile(row), dest, {
      ...(signal === undefined ? {} : { signal }),
      onBytes: (so) => {
        bytes = so;
      },
    });
    return bytes;
  }

  #drive(): NonNullable<StageDeps["drive"]> {
    const { drive } = this.#deps;
    if (drive === undefined) throw new DriveError("setup", "the bot has no key to Google Drive any more");
    return drive;
  }

  #driveFile(row: JobMediaRow | DocumentRow): DriveFile {
    const { source } = row;
    if (source === undefined) throw new Error("not a file of Drive");
    return {
      id: source.drive,
      ...(source.resourceKey === undefined ? {} : { resourceKey: source.resourceKey }),
      name: row.fileName ?? "file",
      kind: "kind" in row ? row.kind : "text",
      mime: row.mime ?? "",
      ...(row.bytes === null ? {} : { bytes: row.bytes }),
      ...(source.md5 === undefined ? {} : { md5: source.md5 }),
    };
  }

  /** The words of the documents that came with the material. None of them ends a request. */
  async #notes(
    job: JobRow,
    signal: AbortSignal | undefined,
  ): Promise<{ text: string } & Footage["documents"]> {
    const { store, config, log } = this.#deps;
    const parts: string[] = [];
    const unread: string[] = [];
    const cut: string[] = [];
    let room = NOTES_MAX;
    for (const row of store.listDocuments(job.id)) {
      signal?.throwIfAborted();
      const name = row.fileName ?? "document";
      // There is no place left for its words, or it is no article: it is not even fetched.
      if (room === 0 || (row.bytes ?? 0) > MOST_BYTES) {
        unread.push(name);
        continue;
      }
      let text: string | undefined;
      try {
        if (row.source === undefined) {
          const file = path.join(jobDir(config.dataDir, job.id), "work", `document-${row.messageId}`);
          try {
            const bytes = await this.#bring(row, file, signal);
            if (bytes <= MOST_BYTES) text = textOfDocument(await readFile(file), name, row.mime ?? "");
          } finally {
            await rm(file, { force: true });
          }
        } else text = await this.#drive().text(this.#driveFile(row), signal);
      } catch (error) {
        signal?.throwIfAborted();
        log.warn("a document of a montage could not be read", { jobId: job.id, error });
      }
      const words = text?.trim() ?? "";
      if (words === "") unread.push(name);
      else {
        if (words.length > room) cut.push(name);
        parts.push(`### ${name}\n\n${words.slice(0, room)}`);
        room = Math.max(0, room - words.length);
      }
    }
    return { text: parts.join("\n\n"), unread, cut };
  }

  // ----- reading

  /**
   * Everything that can be known of the material before a story is told: measured, heard,
   * and looked at. What an earlier call did is not done again.
   */
  async read(
    job: JobRow,
    opts: { signal?: AbortSignal; onStep?(at: MontageStep): void } = {},
  ): Promise<Footage> {
    const { items, lost } = await this.fetch(job, opts);
    let kept = this.footage(job.id);
    // The shots are looked at in pictures that scouting leaves among the temporary files.
    if (kept === undefined || (kept.read !== "seen" && !this.#picturesThere(job.id, kept))) {
      kept = await this.#scout(job, items, lost, kept, opts);
    }
    if (kept.read === "scouted") kept = await this.#hear(job, kept, opts);
    if (kept.read === "heard") kept = await this.#look(job, kept, opts);
    return kept;
  }

  #picturesThere(jobId: number, { log, read }: Footage): boolean {
    const dir = jobDir(this.#deps.config.dataDir, jobId);
    return [
      ...log.shots.flatMap((shot) => shot.frames.map((frame) => frame.file)),
      ...(read === "scouted" ? log.files.flatMap((file) => file.speech.map((part) => part.file)) : []),
    ].every((file) => existsSync(path.join(dir, file)));
  }

  async #scout(
    job: JobRow,
    items: MediaItem[],
    lost: ReadonlyMap<string, string>,
    before: Footage | undefined,
    { signal, onStep }: { signal?: AbortSignal; onStep?(at: MontageStep): void },
  ): Promise<Footage> {
    const { store, renderer, config, log } = this.#deps;
    const { text, unread, cut } = await this.#notes(job, signal);
    onStep?.({ step: "scouting", part: 0 });
    const found = await renderer.scout(jobDir(config.dataDir, job.id), items, {
      maxSec: config.montage.maxFootageSec,
      ...(signal === undefined ? {} : { signal }),
      onProgress: ({ part }) => onStep?.({ step: "scouting", part }),
    });
    const rows = store.listMedia(job.id);
    const names = new Map(
      rows.flatMap((row) => (row.fileName === null ? [] : [[row.mediaId, row.fileName] as const])),
    );
    const narrations = new Map(
      rows.flatMap((row) => (row.narration === undefined ? [] : [[row.mediaId, row.narration] as const])),
    );
    const read = buildLog(found, names, text, narrations);
    read.failed.push(...[...lost].map(([id, code]) => ({ id, code })));
    log.info("the material of a montage was scouted", {
      jobId: job.id,
      files: read.files.length,
      shots: read.shots.length,
      failed: read.failed.map(({ id, code }) => ({ id, code })),
    });
    if (read.shots.length === 0) {
      // Another try can help only where the files themselves are in order.
      const again = read.failed.some(({ code }) => code === "timeout" || code === "missing");
      const detail = read.failed.map(({ id, code }) => `${id}: ${code}`).join("; ") || "there are no shots";
      throw new Stop("nothing_to_show", detail, M.nothingToShow(job.id), again, "download");
    }
    return this.#keep(job.id, {
      log: markRepeats(read),
      read: "scouted",
      unheard: [],
      documents: { unread, cut },
      asked: before?.asked ?? [],
      shown: before?.shown ?? false,
    });
  }

  async #hear(
    job: JobRow,
    kept: Footage,
    { signal, onStep }: { signal?: AbortSignal; onStep?(at: MontageStep): void },
  ): Promise<Footage> {
    const { store, claude, config, transcriber, log, ask } = this.#deps;
    const listens = aiRoutes(config, presetOf(store)).listen !== undefined;
    const heard = await hearAll(kept.log, jobDir(config.dataDir, job.id), {
      ...(transcriber === undefined ? {} : { transcriber }),
      ...(listens
        ? {
            listen: async (input, aborted) => ({
              output: await ask(job.id, () => claude.listen(input, aborted)),
              usage: [],
            }),
          }
        : {}),
      ...(signal === undefined ? {} : { signal }),
      onProgress: (done, total) => onStep?.({ step: "hearing", done, total }),
      onFailure: (error, part) => log.warn("speech could not be written out", { jobId: job.id, part, error }),
    });
    // Shots in which different things are said are no repeats, however alike they look.
    return this.#keep(job.id, {
      ...kept,
      log: markRepeats(heard.log),
      read: "heard",
      unheard: heard.unheard,
    });
  }

  /** Has the shots looked at, some sheets at a time. What is seen of them is kept batch by batch. */
  async #look(
    job: JobRow,
    before: Footage,
    { signal, onStep }: { signal?: AbortSignal; onStep?(at: MontageStep): void },
  ): Promise<Footage> {
    const { renderer, claude, config, log, ask } = this.#deps;
    const dir = jobDir(config.dataDir, job.id);
    let kept = before;
    const batches: LogShot[][] = [];
    let pictures = Number.POSITIVE_INFINITY;
    for (const shot of kept.log.shots) {
      if (shot.seen !== undefined || shot.frames.length === 0) continue;
      if (pictures + shot.frames.length > PICTURES) {
        batches.push([]);
        pictures = 0;
      }
      batches.at(-1)?.push(shot);
      pictures += shot.frames.length;
    }
    let done = 0;
    const tell = (): void => onStep?.({ step: "looking", done, total: batches.length });
    if (batches.length > 0) tell();
    const refusals: ClaudeError[] = [];
    await inTurn(batches, LOOKS, async (shots, index) => {
      signal?.throwIfAborted();
      const cells = shots.flatMap((shot) =>
        shot.frames.map(({ file, width, height }, picture): SheetCell => {
          // The second picture of a shot is the number with a b.
          const label = `${shot.no}${picture === 0 ? "" : String.fromCharCode(97 + picture)}`;
          return { label, file, width, height };
        }),
      );
      const sheets = await renderer.sheets(dir, cells, `look-${index + 1}`);
      const input = {
        sheets: await Promise.all(sheets.map((sheet) => pictureOf(path.join(dir, sheet.file)))),
        shots: describeLog(kept.log, { shots }),
        editorText: job.editorText,
        notes: kept.log.notes,
      };
      try {
        const looks = await ask(job.id, () => claude.footage(input, signal));
        // A request that came back after the reading was called off is of no use to anyone.
        signal?.throwIfAborted();
        kept = this.#keep(job.id, { ...kept, log: addLooks(kept.log, looks) });
      } catch (error) {
        signal?.throwIfAborted();
        // A provider that is out of order is tried again later; one that will not look at
        // these pictures, or makes no sense of them, is asked about the others.
        if (!(error instanceof ClaudeError) || (error.code !== "refused" && error.code !== "bad_output"))
          throw error;
        log.warn("some shots were not looked at", {
          jobId: job.id,
          shots: shots.map((shot) => shot.no),
          error,
        });
        refusals.push(error);
      }
      done += 1;
      tell();
    });
    const [refusal] = refusals;
    if (refusal !== undefined && kept.log.shots.every((shot) => shot.seen === undefined)) throw refusal;
    return this.#keep(job.id, { ...kept, read: "seen" });
  }

  // ----- telling

  /** Everything people wrote for this montage: its text, and what was asked for since. */
  #written(job: JobRow, kept: Footage, more: (string | undefined)[] = []): string {
    return [job.editorText, ...kept.asked, ...more].filter((words) => (words ?? "") !== "").join("\n");
  }

  /**
   * Has the stories told, and once more with what was wrong with them. What holds of the
   * second answer is offered; of the first, when the second is poorer. `words`: what is
   * wanted of them instead of those that were offered.
   */
  async tell(
    job: JobRow,
    kept: Footage,
    opts: {
      templates: TemplateManifest[];
      pinnedTemplateId?: string;
      exchange?: { question: string; answer: string };
      /** What was said beside the name of its outlet. */
      aside?: string;
      words?: string;
      /** The chosen story is translated into this language once it is told. */
      translatedTo?: string;
      /** What is said in the video is written under it. */
      subtitled?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<Told> {
    const { claude, log, ask } = this.#deps;
    const { pinnedTemplateId, translatedTo, signal } = opts;
    const { sizes, maxSec, profile, rules: rulesFor } = identityOf(job, this.#deps);
    const exchange =
      opts.words === undefined
        ? opts.exchange
        : { question: offered(this.stories(job.id)), answer: opts.words };
    const templates = opts.templates.filter(
      ({ id }) => pinnedTemplateId === undefined || id === pinnedTemplateId,
    );
    const limit = { defaultSizes: sizes, ...(maxSec === undefined ? {} : { maxSec }) };
    const catalog = new Map(templates.map((manifest) => [manifest.id, manifest]));
    const rules = {
      catalog,
      ...limit,
      editorText: this.#written(job, kept, [exchange?.answer, opts.aside]),
    };
    /** What a story has against it that it can be told anew without. */
    const against = (draft: Draft): string[] => {
      const manifest = catalog.get(draft.templateId ?? "");
      return [
        ...lacks(profile, draft, catalog),
        ...(manifest === undefined || translatedTo === undefined
          ? []
          : translatedAlready(draft, manifest, rules.editorText, translatedTo)),
      ];
    };
    const input = {
      ...limit,
      ...rulesFor("design"),
      ...(pinnedTemplateId === undefined ? {} : { pinnedTemplateId }),
      material: describeLog(kept.log),
      editorText: this.#written(job, kept),
      notes: kept.log.notes,
      templates,
      ...(exchange === undefined ? {} : { exchange }),
      ...(opts.aside === undefined ? {} : { aside: opts.aside }),
      ...(translatedTo === undefined ? {} : { translatedTo }),
      ...(opts.subtitled === true ? { subtitled: true } : {}),
    };
    let best: Draft[] = [];
    let problems: string[] = [];
    let asksAgain = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const answer = await ask(job.id, () =>
        claude.story(problems.length === 0 ? input : { ...input, problems }, signal),
      );
      signal?.throwIfAborted();
      asksAgain = answer.question !== null && answer.stories.length === 0;
      if (asksAgain) {
        // One question is allowed. A second one is refused.
        if (exchange === undefined && answer.question !== null)
          return { kind: "question", question: answer.question };
        problems = ["no further question is allowed: tell the stories from what is known"];
        continue;
      }
      const { askedSec = 0 } = answer;
      const made = answer.stories
        .slice(0, STORIES)
        .map((story): MadeCut => toCut(story, kept.log, { ...rules, askedSec }));
      problems =
        made.length === 0
          ? ["there is no story in the answer"]
          : made.flatMap((one, index) =>
              [...one.problems, ...(one.ok ? against(one.draft) : [])].map(
                (problem) => `story ${index + 1}: ${problem}`,
              ),
            );
      const whole = made.flatMap((one) => (one.ok ? [one.draft] : []));
      if (whole.length >= best.length) best = whole;
      if (problems.length === 0) break;
      log.info("stories were sent back", { jobId: job.id, attempt, offered: whole.length, problems });
    }
    if (best.length === 0) {
      throw new Stop(
        asksAgain ? "second_question" : "bad_draft",
        problems.join("; "),
        M.failed.understanding(job.id),
        true,
        "understanding",
      );
    }
    // Asked before anything is offered: a story that cannot be made is not one to choose.
    const offers: Draft[] = [];
    let room: Room = "ok";
    for (const draft of best) {
      const verdict = await this.#room(draft, sizes);
      if (verdict === "ok") offers.push(draft);
      else room = verdict;
    }
    if (offers.length === 0) throw new Stop("no_room", room, M.noRoom, true, "understanding");
    if (offers.length < best.length)
      log.warn("a story was not offered", {
        ...{ jobId: job.id, why: "the disk has no room for it" },
        seconds: best.filter((draft) => !offers.includes(draft)).map((draft) => lasts(draft)),
      });
    // What was wanted, or answered, may stand in the video from here on.
    if (exchange !== undefined) this.#keep(job.id, { ...kept, asked: [...kept.asked, exchange.answer] });
    return { kind: "stories", stories: offers };
  }

  /** How many seconds of scenes are made for a video: its own, in every size. */
  #work(draft: Draft, sizes: readonly SizeId[]): number {
    return lasts(draft) * (draft.sizes.length || sizes.length);
  }

  /** Whether the disk has room to put a video together in all its sizes, beside what it holds already. */
  async #room(draft: Draft, sizes: readonly SizeId[], held = 0): Promise<Room> {
    const { admit } = this.#deps;
    const work = Math.max(0, this.#work(draft, sizes) - held);
    return (await admit?.(0, undefined, Math.ceil(work * CUT_BYTES_PER_SECOND))) ?? "ok";
  }

  /**
   * Applies a change in words to the video as it is, and once more with what was wrong. What
   * comes of it is in the words of the editor, whatever language the video is shown in. `own`: the words are the program's and not a person's, so nothing in them is material.
   */
  async recut(
    job: JobRow,
    opts: {
      /** The video as people see it. */
      draft: Draft;
      templates: TemplateManifest[];
      pinnedTemplateId?: string;
      /** What is said in it stands under it. */
      subtitled?: boolean;
      instruction: string;
      own: boolean;
      previews: Picture[];
      signal?: AbortSignal;
    },
  ): Promise<Recut> {
    const { claude, log, ask } = this.#deps;
    const { instruction, previews, pinnedTemplateId, signal } = opts;
    const { sizes, maxSec, profile, rules: rulesFor } = identityOf(job, this.#deps);
    const { draft: shown } = opts;
    const draft = asWritten(shown);
    const { cut, story } = draft;
    if (cut === undefined || story === undefined) throw new Error("the job has no video to change");
    const kept = await this.read(job, signal === undefined ? {} : { signal });
    // A look of its own was given to the video since its story was told: the draft has it, the story does not.
    const current: RawStory = {
      ...story,
      templateId: draft.templateId ?? story.templateId,
      sizes: draft.sizes,
      fields: draft.fields,
    };
    const { translation } = shown;
    const translated = translation && {
      language: translation.to,
      fields: shown.fields,
      scenes: (shown.cut?.scenes ?? []).flatMap(({ text }, index) =>
        text === undefined
          ? []
          : [
              {
                scene: index + 1,
                text: text.text,
                ...(text.detail === undefined ? {} : { detail: text.detail }),
              },
            ],
      ),
    };
    const templates = opts.templates.filter(
      ({ id }) => pinnedTemplateId === undefined || id === pinnedTemplateId,
    );
    const limit = { defaultSizes: sizes, ...(maxSec === undefined ? {} : { maxSec }) };
    const catalog = new Map(templates.map((manifest) => [manifest.id, manifest]));
    // What the video had against its outlet's rules before the change is not asked of the change.
    const before = new Set(lacks(profile, draft, catalog));
    const rules = {
      catalog,
      ...limit,
      editorText: this.#written(job, kept, opts.own ? [] : [instruction]),
    };
    const input = {
      ...limit,
      ...rulesFor("design"),
      ...(pinnedTemplateId === undefined ? {} : { pinnedTemplateId }),
      material: describeLog(kept.log),
      editorText: this.#written(job, kept),
      notes: kept.log.notes,
      templates,
      current,
      timeline: describeCut(cut, kept.log),
      previews,
      ...(translated === undefined ? {} : { translated }),
      ...(opts.subtitled === true ? { subtitled: true } : {}),
      instruction,
    };
    let problems: string[] = [];
    let why: CutFault | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const answer = await ask(job.id, () =>
        claude.recut(problems.length === 0 ? input : { ...input, problems }, signal),
      );
      signal?.throwIfAborted();
      if (answer.outcome === "question") return { kind: "question", question: answer.question };
      if (answer.outcome === "needs_designer") return { kind: "designer", brief: answer.brief };
      const made = toCut(answer.story, kept.log, {
        ...rules,
        askedSec: opts.own ? 0 : (answer.askedSec ?? 0),
      });
      ({ problems, why } = made);
      if (!made.ok) continue;
      // A text may be left out of a scene, and the editor is told. A scene may not: without it
      // the video is not the one that was asked for.
      const complete = made.cut.scenes.length === answer.story.scenes.length;
      if (attempt === 0) {
        problems = [...problems, ...lacks(profile, made.draft, catalog).filter((one) => !before.has(one))];
      }
      if (problems.length > 0 && (attempt === 0 || !complete)) continue;
      const changed = keptDraftSchema.parse(JSON.parse(JSON.stringify(made.draft)));
      const same = (["cut", "fields", "sizes", "templateId"] as const).every((part) =>
        isDeepStrictEqual(changed[part], draft[part]),
      );
      if (same) return { kind: "unchanged" };
      // The scenes of the video as it is lie on the disk already.
      const there = this.#work(draft, sizes);
      if (this.#work(changed, sizes) > there && (await this.#room(changed, sizes, there)) !== "ok")
        return { kind: "refused", problems: ["the disk has no room"], shots: 0, why: "no_room" };
      if (!opts.own) this.#keep(job.id, { ...kept, asked: [...kept.asked, instruction] });
      const { missed } = made;
      return {
        ...{ kind: "draft", draft: changed, note: answer.note },
        partly: problems.length > (missed === undefined ? 0 : 1),
        ...(missed === undefined ? {} : { missed }),
      };
    }
    log.warn("a changed montage was refused twice", { jobId: job.id, problems });
    return {
      ...{ kind: "refused", problems, shots: kept.log.shots.length },
      ...(why === undefined ? {} : { why }),
    };
  }

  // ----- showing

  /** Draws the shots with their numbers, for the chat. None when the chat has them already. */
  async sheets(job: JobRow): Promise<string[]> {
    const { renderer, config } = this.#deps;
    const kept = this.footage(job.id);
    if (kept === undefined || kept.shown) return [];
    // Of very many shots those nothing speaks against are shown, in the order of their numbers.
    const shots = [...kept.log.shots]
      .sort((a, b) => a.flags.length - b.flags.length || a.no - b.no)
      .slice(0, SHOWN_SHOTS)
      .sort((a, b) => a.no - b.no);
    const cells = shots.flatMap(({ no, frames: [frame] }): SheetCell[] =>
      frame === undefined
        ? []
        : [{ label: String(no), file: frame.file, width: frame.width, height: frame.height }],
    );
    const sheets = await renderer.sheets(jobDir(config.dataDir, job.id), cells, "shots");
    return sheets.map((sheet) => sheet.file);
  }

  /** The chat has the sheets. */
  sheetsShown(jobId: number): void {
    const kept = this.footage(jobId);
    if (kept !== undefined) this.#keep(jobId, { ...kept, shown: true });
  }

  /** The stories and the facts they stand on, for the card they are chosen from. */
  offerOf(job: JobRow): StoriesShown | undefined {
    const { store, config } = this.#deps;
    const kept = this.footage(job.id);
    const stories = this.stories(job.id);
    if (kept === undefined || stories.length === 0) return undefined;
    const rows = store.listMedia(job.id);
    const names = fileNames(rows);
    const called = (ids: readonly string[]): string[] => ids.map((id) => names.get(id) ?? id);
    const { files, shots, failed } = kept.log;
    const left = failed.filter(({ code }) => code === "left_out").map(({ id }) => id);
    const broken = failed.filter(({ code }) => code !== "left_out").map(({ id }) => id);
    const { shownName } = identityOf(job, this.#deps);
    const unread = [...called(broken), ...kept.documents.unread];
    const flagged = (flag: LogShot["flags"][number]): number =>
      shots.filter((shot) => shot.flags.includes(flag)).length;
    return {
      jobId: job.id,
      ...(shownName === undefined ? {} : { outlet: shownName }),
      clips: files.filter((file) => file.kind === "video").length,
      pictures: files.filter((file) => file.kind === "image").length,
      sounds: files.filter((file) => file.kind === "audio").length,
      footageSec: files.reduce((sum, file) => sum + (file.kind === "video" ? file.durationSec : 0), 0),
      shots: shots.length,
      weaker: {
        all: shots.filter((shot) => shot.flags.length > 0).length,
        dark: flagged("dark"),
        blurred: flagged("blurred"),
        shaky: flagged("shaky"),
        repeated: flagged("repeated"),
      },
      remarks: [
        ...(unread.length > 0 ? [M.unreadFiles(unread)] : []),
        ...(left.length > 0
          ? [M.leftUnread(Math.round(config.montage.maxFootageSec / 60), called(left))]
          : []),
        ...(kept.documents.cut.length > 0 ? [M.documentsCut(kept.documents.cut)] : []),
        ...(kept.unheard.length > 0 ? [M.unheard(called(kept.unheard))] : []),
      ],
      stories: stories.map(({ story, cut }) => ({
        title: story?.title ?? "",
        summary: story?.summary ?? "",
        seconds: cut === undefined ? 0 : cutSec(cut),
        scenes: cut?.scenes.length ?? 0,
        shots: (story?.scenes ?? []).map((scene) => scene.shot),
      })),
    };
  }

  /**
   * The files that are heard in a video though nobody wrote out what is said in them, by their
   * names. Those that were heard `before` the video was changed are known, and left out.
   */
  unheardIn(job: JobRow, cut: Cut, before?: Cut): string[] {
    const unheard = this.footage(job.id)?.unheard ?? [];
    const heard = heardFiles(cut);
    const known = before === undefined ? new Set<string>() : heardFiles(before);
    const names = fileNames(this.#deps.store.listMedia(job.id));
    return unheard.filter((id) => heard.has(id) && !known.has(id)).map((id) => names.get(id) ?? id);
  }

  /** The shot each scene of the video is from, and what is seen in it. */
  scenes(jobId: number, draft: Draft): { shot: number; seen?: string }[] {
    const kept = this.footage(jobId);
    return kept === undefined || draft.cut === undefined ? [] : scenesOf(draft.cut, kept.log);
  }

  /** What the video says and is about, in the words it was written in: what its posts are made from. */
  words(job: JobRow): string {
    const shown = keptDraftSchema.safeParse(job.draft).data;
    const draft = shown && asWritten(shown);
    const kept = this.footage(job.id);
    const files = new Map((kept?.log.files ?? []).map((file) => [file.id, file]));
    const scenes = draft?.cut?.scenes ?? [];
    const written = scenes.flatMap(({ text }) =>
      text === undefined ? [] : [[text.text, text.detail].filter((part) => part !== undefined).join(" — ")],
    );
    const said = new Set(
      scenes.flatMap(({ mediaId, inSec, outSec, sound, voice }) => {
        const lasts = outSec - inSec;
        const [id, from] = voice === undefined ? [mediaId, inSec] : [voice.mediaId, voice.inSec];
        return voice === undefined && sound === "off"
          ? []
          : saidIn(files.get(id), from, from + lasts).map((line) => line.text);
      }),
    );
    const part = (head: string, lines: string[]): string[] =>
      lines.length === 0 ? [] : [`## ${head}\n\n${lines.join("\n")}`];
    return [
      ...(job.editorText === "" ? [] : [job.editorText]),
      ...part(
        "The story the video tells",
        [draft?.story?.title ?? "", draft?.story?.summary ?? ""].filter(Boolean),
      ),
      ...part(
        "What is written on the video",
        [...(draft?.fields ?? []).map((field) => field.value), ...written].filter(Boolean),
      ),
      ...part("What is said in the video", [...said]),
      ...part("The team's notes", kept === undefined || kept.log.notes === "" ? [] : [kept.log.notes]),
    ].join("\n\n");
  }
}

async function pictureOf(file: string): Promise<Picture> {
  return { mediaType: "image/jpeg", base64: (await readFile(file)).toString("base64") };
}
