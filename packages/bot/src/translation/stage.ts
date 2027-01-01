import { type Cut, cutSec, type MediaItem, type SubtitleLook, type TemplateManifest } from "@relspot/core";
import { aiRoutes } from "../ai/routes.ts";
import { presetOf } from "../ai/service.ts";
import type { AppDeps } from "../app.ts";
import type { StepResult } from "../claude/client.ts";
import type { Draft } from "../claude/schemas.ts";
import { jobDir } from "../job-files.ts";
import { M, type SubtitleStep } from "../messages.ts";
import { type Ears, hearAll } from "../montage/listen.ts";
import { buildLog, type LogFile } from "../montage/log.ts";
import type { Footage } from "../montage/stage.ts";
import { Stop } from "../stop.ts";
import type { JobRow, TermRow } from "../store/store.ts";
import { lineProblems, problemInWords, writtenIn } from "./checks.ts";
import { type Line, MISSING, numbered, type Spoken, spokenOf } from "./cues.ts";
import { linesInCut, spokenInCut } from "./cut.ts";
import { unfitTerm } from "./glossary.ts";
import { changedLines, isInWords, type LineChange, linesSaid, numberedLines } from "./lines.ts";
import type { LearnInput, WishMaterial } from "./prompts.ts";
import type { ClipLines, KeptTranslation } from "./schemas.ts";
import { termsIn, termUsed } from "./terms.ts";
import { Translator, type Unsettled } from "./translator.ts";
import { textsOf, type Unit, unitsOf, withUnits } from "./units.ts";
import { type Asked, wishIn } from "./wish.ts";

export type TranslationDeps = Pick<
  AppDeps,
  "store" | "renderer" | "claude" | "config" | "clock" | "log" | "transcriber"
> & {
  /** One request to the model: what it used is recorded, and what the admins have to see to they are told. */
  ask<T>(jobId: number, request: () => Promise<StepResult<T>>): Promise<T>;
};

/** One request to the model, in whatever way what it used is recorded. */
type Asks = <T>(request: () => Promise<StepResult<T>>) => Promise<T>;

interface Run {
  signal?: AbortSignal | undefined;
  onStep?(at: SubtitleStep): void;
}

/** What the lines under a clip are made for. */
interface LinesRun extends Run {
  /** The language they are to be in. */
  to: string;
  look: SubtitleLook;
  about: About;
}

/** What a translation goes by, beside the texts themselves. */
export interface About {
  /** What the editor wrote. */
  context?: string;
  /** What its page holds to, in words. */
  outlet?: string;
  /** Words its page never uses. */
  banned: readonly string[];
}

/** What words did to the lines under the clips. */
export type Corrected =
  | {
      kind: "lines";
      clips: ClipLines[];
      /** What else was asked for. Empty: nothing. */
      rest: string;
    }
  | { kind: "question"; question: string }
  /** They are not about the lines. */
  | { kind: "none" };

/** A text box a render found too small: the unit in it, and how many times the room it needs. */
export interface TightUnit {
  id: string;
  ratio: number | undefined;
}

/** What a person is told of lines that never came. */
function missing(lines: readonly Line[]): string[] {
  const gaps = lines.filter(({ text }) => text === MISSING).length;
  return gaps === 0 ? [] : [M.linesMissing(gaps)];
}

/** A little less than what fits by the letter: letters are not all as wide. */
const ROOM = 0.95;

/** The language of a text by its letters alone, where these say it. */
export const languageOf = (text: string): string | undefined =>
  /\p{Script=Arabic}/u.test(text)
    ? "ar"
    : /\p{Script=Hebrew}/u.test(text)
      ? "he"
      : /\p{Script=Cyrillic}/u.test(text)
        ? "ru"
        : undefined;

const primary = (tag: string): string => tag.split("-")[0]?.toLowerCase() ?? "";
/** Whether two tags name one language, whatever country stands behind them. */
export const sameLanguage = (a: string, b: string): boolean => primary(a) === primary(b);

/**
 * What a request needs to be in another language, and to have what is said in its clips under
 * them: from what its words ask for to the lines and texts themselves.
 */
export class TranslationStage {
  readonly #deps: TranslationDeps;

  constructor(deps: TranslationDeps) {
    this.#deps = deps;
  }

  #translator(jobId: number): Translator {
    return this.#translatorBy((request) => this.#deps.ask(jobId, request));
  }

  #translatorBy(ask: Asks): Translator {
    const { claude, log } = this.#deps;
    return new Translator({
      translate: (input, signal) => ask(() => claude.translate(input, signal)),
      speech: (input, signal) => ask(() => claude.translateSpeech(input, signal)),
      review: (input, signal) => ask(() => claude.review(input, signal)),
      log,
    });
  }

  /** The approved words of the glossary for this language. */
  #terms(language: string): TermRow[] {
    return this.#deps.store
      .terms({ status: "approved" })
      .filter((term) => sameLanguage(term.language, language));
  }

  /** What the words of a request ask of language and subtitles. Undefined: nothing. */
  wish(job: JobRow, words: string): Promise<Asked | undefined> {
    const { store, claude, log, ask } = this.#deps;
    const kinds = new Set(store.listMedia(job.id).map(({ kind }) => kind));
    const media: WishMaterial = kinds.has("video")
      ? kinds.has("image")
        ? "both"
        : "clips"
      : kinds.has("image")
        ? "pictures"
        : "none";
    return wishIn(words, { media, ask: (input) => ask(job.id, () => claude.wish(input)), log });
  }

  // ----- what is said

  /** What was heard in the job's clips already. Undefined: nobody listened to the end. */
  #heard(jobId: number, clips: readonly MediaItem[]): LogFile[] | undefined {
    const kept = this.#deps.store.footage(jobId)?.log as Footage | undefined;
    if (kept === undefined || kept.read === "scouted" || kept.unheard.length > 0) return undefined;
    const files = clips.map(({ id }) => kept.log.files.find((file) => file.id === id));
    return files.every((file) => file !== undefined) ? files : undefined;
  }

  /**
   * Writes out what is said in the job's clips, once: whoever calls again is given what was
   * heard. Nothing is made of a clip that was heard in parts: its lines would have a gap.
   */
  async hear(job: JobRow, items: readonly MediaItem[], { signal, onStep }: Run = {}): Promise<LogFile[]> {
    const { store, renderer, claude, config, clock, transcriber, log, ask } = this.#deps;
    const clips = items.filter(({ kind }) => kind === "video");
    const before = this.#heard(job.id, clips);
    if (before !== undefined) return before;
    const listens = aiRoutes(config, presetOf(store)).listen !== undefined;
    if (transcriber === undefined && !listens) {
      throw new Stop(
        "no_ears",
        "nothing here writes out what is said",
        M.noEars(job.id),
        false,
        "understanding",
      );
    }
    onStep?.({ step: "hearing", done: 0, total: 1 });
    const dir = jobDir(config.dataDir, job.id);
    const found = await renderer.scout(dir, [...clips], {
      soundOnly: true,
      ...(signal === undefined ? {} : { signal }),
    });
    const scouted = buildLog(found);
    const ears: Ears = {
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
    };
    const { log: written, unheard } = await hearAll(scouted, dir, ears);
    const lost = [...unheard, ...scouted.failed.map(({ id, code }) => `${id}: ${code}`)];
    if (lost.length > 0) {
      throw new Stop("unheard", lost.join("; "), M.clipUnheard(job.id), true, "understanding");
    }
    // As the log of a montage that is heard and not looked at: it is one place for both.
    const kept: Footage = {
      log: written,
      read: "heard",
      unheard: [],
      documents: { unread: [], cut: [] },
      asked: [],
      shown: true,
    };
    store.setFootage(job.id, { log: kept }, clock.now());
    log.info("the words of a request's clips were written out", {
      jobId: job.id,
      clips: written.files.map(({ id, said = [], language }) => ({ id, lines: said.length, language })),
    });
    return written.files;
  }

  /** What was heard in a request's clips, as far as it was. */
  said(jobId: number): LogFile[] {
    const kept = this.#deps.store.footage(jobId)?.log as Footage | undefined;
    return kept?.log.files.filter(({ said = [] }) => said.length > 0) ?? [];
  }

  /** Gives a request with the same files what was heard in them, if only as a montage that became this. */
  share(from: number, to: number): void {
    const { store, clock } = this.#deps;
    const kept = store.footage(from)?.log as Footage | undefined;
    if (kept !== undefined && kept.read !== "scouted") store.setFootage(to, { log: kept }, clock.now());
  }

  /** What is said in the clips, for whoever writes the texts on them. */
  words(clips: readonly LogFile[]): string {
    return clips
      .filter(({ said = [] }) => said.length > 0)
      .map(({ id, said = [] }) =>
        [
          ...(clips.length > 1 ? [`${id}:`] : []),
          ...said.map(({ speaker, text }) => `${speaker}: ${text}`),
        ].join("\n"),
      )
      .join("\n\n");
  }

  /** The language that is spoken in a clip. */
  spokenLanguage({ said = [], language }: LogFile): string {
    return language ?? languageOf(said.map(({ text }) => text).join(" ")) ?? "en";
  }

  /** The lines under each of the clips in which somebody speaks. */
  async lines(job: JobRow, clips: readonly LogFile[], run: LinesRun): Promise<ClipLines[]> {
    const { to } = run;
    const made = await this.#lines(
      job,
      clips.map((clip) => ({ from: this.spokenLanguage(clip), spoken: spokenOf(clip.said ?? []) })),
      run,
    );
    return clips.map((clip, index): ClipLines => {
      const from = this.spokenLanguage(clip);
      const { lines = [], doubts = [], reviewed = true } = made[index] ?? {};
      return {
        mediaId: clip.id,
        from,
        language: sameLanguage(from, to) ? from : to,
        sec: clip.durationSec,
        lines,
        doubts: [...missing(lines), ...doubts],
        reviewed,
      };
    });
  }

  /** The language most of what is heard in a montage is spoken in. Undefined: nobody speaks in it. */
  spokenInMost(cut: Cut, files: readonly LogFile[]): string | undefined {
    const count = new Map<string, number>();
    for (const { words } of spokenInCut(cut, files)) {
      const file = files.find(({ id }) => id === words[0]?.of?.mediaId);
      const language = file === undefined ? "en" : this.spokenLanguage(file);
      count.set(language, (count.get(language) ?? 0) + words.length);
    }
    return [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
  }

  /**
   * The lines under a finished montage, at its own times. `before` are those it had before it
   * was cut anew: whatever is still heard of them stays as it is, and only the rest is asked
   * for. Undefined: nobody speaks in it.
   */
  async cutLines(
    job: JobRow,
    cut: Cut,
    files: readonly LogFile[],
    { before: was, ...run }: LinesRun & { before?: ClipLines | undefined },
  ): Promise<ClipLines | undefined> {
    const { to } = run;
    const before = was !== undefined && sameLanguage(was.language, to) ? was : undefined;
    const { kept, rest } = linesInCut(cut, files, before);
    if (kept.length + rest.length === 0) return undefined;
    const spokenIn = new Map(files.map((file) => [file.id, this.spokenLanguage(file)]));
    const languages = new Map<string, Spoken[]>();
    for (const sentence of rest) {
      const from = spokenIn.get(sentence.words[0]?.of?.mediaId ?? "") ?? "en";
      languages.set(from, [...(languages.get(from) ?? []), sentence]);
    }
    const made = await this.#lines(
      job,
      [...languages].map(([from, spoken]) => ({ from, spoken: numbered(spoken) })),
      run,
    );
    const lines = [...kept, ...made.flatMap((part) => part.lines)].sort((a, b) => a.fromSec - b.fromSec);
    const from = this.spokenInMost(cut, files) ?? "en";
    const stale = missing(before?.lines ?? []);
    return {
      mediaId: cut.id,
      from,
      language: sameLanguage(from, to) ? from : to,
      sec: cutSec(cut),
      lines,
      ...(before?.dropped === undefined ? {} : { dropped: before.dropped }),
      doubts: [
        ...new Set([
          ...missing(lines),
          ...(kept.length === 0 ? [] : (before?.doubts ?? []).filter((doubt) => !stale.includes(doubt))),
          ...made.flatMap(({ doubts }) => doubts),
        ]),
      ],
      reviewed: (kept.length === 0 || (before?.reviewed ?? true)) && made.every(({ reviewed }) => reviewed),
    };
  }

  /** What is said, as lines: each of these by itself, all at the same time. */
  #lines(
    job: JobRow,
    all: readonly { from: string; spoken: readonly Spoken[] }[],
    { to, look, about, signal, onStep }: LinesRun,
  ): Promise<{ lines: Line[]; doubts: string[]; reviewed: boolean }[]> {
    const translator = this.#translator(job.id);
    const parts = all.map(() => ({ done: 0, total: 1 }));
    const tell = (): void => {
      const sum = (of: "done" | "total"): number => parts.reduce((total, part) => total + part[of], 0);
      if (parts.length > 0) onStep?.({ step: "translating", done: sum("done"), total: sum("total") });
    };
    tell();
    return Promise.all(
      all.map(async ({ from, spoken }, index) => {
        const { lines, doubts, problems, reviewed } = await translator.speech({
          from,
          to: sameLanguage(from, to) ? from : to,
          look,
          spoken,
          terms: this.#terms(to),
          ...(about.context === undefined ? {} : { context: about.context }),
          ...(about.outlet === undefined ? {} : { outlet: about.outlet }),
          ...(signal === undefined ? {} : { signal }),
          onProgress: (done, total) => {
            parts[index] = { done, total };
            tell();
          },
        });
        return {
          lines,
          doubts: [
            ...doubts,
            ...problems.flatMap(({ no, problem }) =>
              problem.code === "empty" ? [] : [M.translationDoubt(lines[no - 1]?.source ?? "", problem)],
            ),
          ],
          reviewed,
        };
      }),
    );
  }

  // ----- the texts of a draft

  /**
   * A draft with its texts in this language. `before` is the same request's draft as it stood:
   * what it has for the same words stays, as people may have corrected it, and a text that is
   * in the language already is taken as it is.
   */
  async texts(
    job: JobRow,
    draft: Draft,
    manifest: TemplateManifest,
    opts: { to: string; about: About; before?: Draft | undefined; signal?: AbortSignal | undefined },
  ): Promise<Draft> {
    const { to, about, before, signal } = opts;
    const kept =
      before?.translation !== undefined && sameLanguage(before.translation.to, to) ? before : undefined;
    const old = kept?.translation;
    const from = old?.from ?? draft.language;
    const stood = kept === undefined ? new Map<string, string>() : this.#textsOf(kept);
    const source: Record<string, string> = {};
    const first: Record<string, string> = {};
    const texts = new Map<string, string>();
    const units = unitsOf(draft, manifest);
    const anew = new Set<Unit>();
    /** What these very words became, wherever they stood. */
    const known = new Map<string, { text: string; first: string | undefined }>();
    for (const [id, text] of stood) {
      const was = old?.source[id];
      if (was !== undefined) known.set(was.trim(), { text, first: old?.first[id] });
    }
    for (const unit of units) {
      const { id, text, maxChars } = unit;
      const [was, now] = [old?.source[id], stood.get(id)];
      if (now !== undefined && was !== undefined && (text === was || text === now)) {
        source[id] = was;
        texts.set(id, now);
        first[id] = old?.first[id] ?? now;
        continue;
      }
      // The same words from another place: a scene has another number once the video is cut anew.
      const same = known.get(text.trim());
      if (same !== undefined && (maxChars === undefined || [...same.text].length <= maxChars)) {
        source[id] = text;
        texts.set(id, same.text);
        if (same.first !== undefined) first[id] = same.first;
      } else if (before !== undefined && this.#inTarget(text, { from, to, was, now })) {
        // Written by the editor themselves, or an edit of the translation's own words.
        source[id] = was ?? text;
        texts.set(id, text);
        if (old?.first[id] !== undefined) first[id] = old.first[id];
      } else {
        source[id] = text;
        anew.add(unit);
      }
    }
    // Two fields that are read as one sentence are one translation.
    for (const unit of units) {
      const partner = units.find(({ id }) => id === unit.continues);
      if (partner === undefined) continue;
      const own = (one: Unit): boolean => anew.has(one) || texts.get(one.id) !== one.text;
      if ((anew.has(unit) || anew.has(partner)) && own(unit) && own(partner)) {
        anew.add(unit);
        anew.add(partner);
      }
    }
    const wanted = units
      .filter((unit) => anew.has(unit))
      .map((unit) => ({ ...unit, text: source[unit.id] ?? unit.text }));
    const made = await this.#translate(job, wanted, { from, to, about, signal });
    for (const [id, text] of made.texts) {
      texts.set(id, text);
      first[id] = text;
    }
    const translation: KeptTranslation = {
      from,
      to,
      source,
      first,
      doubts: [...new Set([...(wanted.length < units.length ? (old?.doubts ?? []) : []), ...made.doubts])],
      reviewed: made.reviewed && (wanted.length === units.length || (old?.reviewed ?? true)),
    };
    return { ...withUnits(draft, texts), language: to, translation };
  }

  /** The texts of a translated draft by their units, as they stand. */
  #textsOf(draft: Draft): Map<string, string> {
    const texts = textsOf(draft);
    return new Map(
      Object.keys(draft.translation?.source ?? {}).flatMap((id) => {
        const text = texts.get(id);
        return text === undefined ? [] : [[id, text] as const];
      }),
    );
  }

  /** Whether an edited text is in the language of the translation, and not in the original's. */
  #inTarget(
    text: string,
    { from, to, was, now }: { from: string; to: string; was: string | undefined; now: string | undefined },
  ): boolean {
    const [asSource, asTarget] = [writtenIn(text, from), writtenIn(text, to)];
    if (asSource !== asTarget) return asTarget === true;
    // One alphabet for both: it is nearer to the one whose words it shares.
    const words = (of: string): Set<string> => new Set(of.toLowerCase().split(/\s+/).filter(Boolean));
    const mine = words(text);
    const shared = (other: string | undefined): number =>
      other === undefined ? 0 : [...words(other)].filter((word) => mine.has(word)).length;
    return shared(now) > shared(was);
  }

  async #translate(
    job: JobRow,
    units: readonly Unit[],
    { from, to, about, signal }: { from: string; to: string; about: About; signal?: AbortSignal | undefined },
  ): Promise<{ texts: Map<string, string>; doubts: string[]; reviewed: boolean }> {
    if (units.length === 0) return { texts: new Map(), doubts: [], reviewed: true };
    const made = await this.#translator(job.id).texts({
      from,
      to,
      units,
      terms: this.#terms(to),
      banned: about.banned,
      ...(about.context === undefined ? {} : { context: about.context }),
      ...(about.outlet === undefined ? {} : { outlet: about.outlet }),
      ...(signal === undefined ? {} : { signal }),
    });
    const useless = made.problems.filter(({ problem: { code } }) => code === "empty" || code === "long");
    if (useless.length > 0) {
      const detail = useless.map(({ unit, problem }) => `${unit.id}: ${problemInWords(problem)}`).join("; ");
      throw new Stop("bad_translation", detail, M.badTranslation(job.id), true, "understanding");
    }
    return {
      texts: made.texts,
      doubts: [...made.doubts, ...this.#inWords(made.problems)],
      reviewed: made.reviewed,
    };
  }

  #inWords(problems: readonly Unsettled[]): string[] {
    return problems.map(({ unit, problem }) => M.translationDoubt(unit.text, problem));
  }

  /** The same draft with these of its texts said more briefly, from the original again. */
  async shorter(
    job: JobRow,
    draft: Draft,
    manifest: TemplateManifest,
    tight: readonly TightUnit[],
    about: About,
  ): Promise<Draft | undefined> {
    const { translation } = draft;
    if (translation === undefined) return undefined;
    const units = unitsOf(draft, manifest);
    const room = new Map<string, number>();
    for (const { id, ratio } of tight) {
      const unit = units.find((one) => one.id === id);
      if (unit === undefined) return undefined;
      const max = Math.floor(([...unit.text].length / Math.max(1.05, ratio ?? 1.15)) * ROOM);
      room.set(id, Math.max(1, Math.min(max, room.get(id) ?? max)));
    }
    const together = (unit: Unit): boolean =>
      room.has(unit.id) ||
      (unit.continues !== undefined && room.has(unit.continues)) ||
      units.some((other) => other.continues === unit.id && room.has(other.id));
    const wanted = units.filter(together).map((unit): Unit => {
      const max = room.get(unit.id) ?? unit.maxChars;
      return {
        ...unit,
        text: translation.source[unit.id] ?? unit.text,
        ...(max === undefined ? {} : { maxChars: max }),
      };
    });
    const { from, to } = translation;
    const made = await this.#translate(job, wanted, { from, to, about });
    return {
      ...withUnits(draft, made.texts),
      translation: {
        ...translation,
        first: { ...translation.first, ...Object.fromEntries(made.texts) },
        doubts: [...new Set([...translation.doubts, ...made.doubts])],
        reviewed: translation.reviewed && made.reviewed,
      },
    };
  }

  /**
   * What a draft's texts were translated from, for the same texts in another template: a
   * design of its own may call its fields by other names.
   */
  carried(before: Draft, after: Draft, manifest: TemplateManifest): Draft {
    const { translation } = before;
    if (translation === undefined) return after;
    const stood = [...this.#textsOf(before)];
    const source: Record<string, string> = {};
    const first: Record<string, string> = {};
    for (const { id, text } of unitsOf(after, manifest)) {
      const was = translation.source[id] !== undefined ? id : stood.find(([, now]) => now === text)?.[0];
      if (was === undefined) continue;
      source[id] = translation.source[was] ?? text;
      const written = translation.first[was];
      if (written !== undefined) first[id] = written;
    }
    return { ...after, language: before.language, translation: { ...translation, source, first } };
  }

  // ----- what people say about the lines

  /**
   * Does to the lines what words ask for. Lines that are written out by their numbers are taken
   * as they are, and nobody is asked; of other words the model says which lines they mean.
   */
  async correct(
    job: JobRow,
    clips: ClipLines[],
    { look, instruction, about }: { look: SubtitleLook; instruction: string; about: About },
  ): Promise<Corrected> {
    const { claude, ask, log } = this.#deps;
    const shown = numberedLines(clips, look);
    const lineAt = new Map(shown.map((line) => [line.no, line]));
    const clipOf = (no: number): ClipLines | undefined => clips[(lineAt.get(no)?.clip ?? 0) - 1];
    const [one] = clips;
    if (one === undefined) return { kind: "none" };
    const written = linesSaid(instruction);
    const plain = written?.every(({ no, text }) => {
      const line = lineAt.get(no);
      return line !== undefined && isInWords(text, clipOf(no)?.language ?? one.language, line);
    });
    if (written !== undefined && plain === true) {
      return { kind: "lines", clips: changedLines(clips, look, written), rest: "" };
    }

    const from = one.from;
    const to = one.language;
    const terms = this.#terms(to);
    const input = {
      from,
      to,
      terms,
      look,
      instruction,
      lines: shown.map(({ no, source, text, key }) => ({
        no,
        source,
        text,
        ...(key === undefined ? {} : { key }),
      })),
      ...(about.context === undefined ? {} : { context: about.context }),
      ...(about.outlet === undefined ? {} : { outlet: about.outlet }),
    };
    const usable = (lines: readonly LineChange[]): LineChange[] =>
      lines.filter(({ no, text }) => lineAt.has(no) && text.trim() !== (lineAt.get(no)?.text ?? ""));
    /** What the changes bring in that was not there. */
    const against = (changes: readonly LineChange[]): string[] => {
      const wanted = new Map(changes.map(({ no, text }) => [no, text]));
      const now = lineProblems(
        shown.map(({ no, source, text }) => ({ source, text: wanted.get(no) ?? text })),
        { from, to, terms },
      );
      const was = lineProblems(shown, { from, to, terms });
      return shown.flatMap(({ no }, index) => {
        if (!wanted.has(no)) return [];
        const before = (was[index] ?? []).map(problemInWords);
        return (now[index] ?? [])
          .filter(({ code }) => code !== "not_said")
          .map(problemInWords)
          .filter((problem) => !before.includes(problem))
          .map((problem) => `line ${no}: ${problem}`);
      });
    };
    let answer = await ask(job.id, () => claude.lines(input));
    let changes = usable(answer.lines);
    const problems = against(changes);
    if (problems.length > 0) {
      const second = await ask(job.id, () =>
        claude.lines({ ...input, before: { lines: answer.lines, problems } }),
      );
      const again = usable(second.lines);
      if (against(again).length <= problems.length && again.length > 0) [answer, changes] = [second, again];
    }
    const question = answer.question.trim();
    const rest = answer.rest.trim();
    log.info("words about a clip's lines were read", {
      jobId: job.id,
      changed: changes.map(({ no }) => no),
      rest: rest !== "",
      asks: question !== "",
    });
    if (changes.length === 0) {
      if (question !== "") return { kind: "question", question };
      // What changes nothing is for whoever edits the rest, in the words it came in.
      return rest === "" ? { kind: "lines", clips, rest: "" } : { kind: "none" };
    }
    return { kind: "lines", clips: changedLines(clips, look, changes), rest };
  }

  // ----- words without a request

  /**
   * A text by itself in this language, compared with its original and held to the glossary.
   * Undefined: it could not be had.
   */
  async alone(
    text: string,
    { to, about, ask }: { to: string; about: About; ask: Asks },
  ): Promise<{ text: string; doubts: string[] } | undefined> {
    const made = await this.#translatorBy(ask).texts({
      from: languageOf(text),
      to,
      units: [{ id: "text", what: "a text of its own, as it stands", text }],
      terms: this.#terms(to),
      banned: about.banned,
      ...(about.outlet === undefined ? {} : { outlet: about.outlet }),
    });
    const written = made.texts.get("text") ?? "";
    if (written.trim() === "") return undefined;
    return {
      text: written,
      doubts: [
        ...made.doubts,
        ...this.#inWords(made.problems),
        ...(made.reviewed ? [] : [M.textNotReviewed]),
      ],
    };
  }

  // ----- what corrections teach

  /** What people wrote in place of the translator's words, in a draft as it stands. */
  corrections(draft: Draft): LearnInput | undefined {
    const { translation, subtitles = [] } = draft;
    const clips = subtitles.filter(({ from, language }) => !sameLanguage(from, language));
    const [clip] = clips;
    const to = translation?.to ?? clip?.language;
    if (to === undefined) return undefined;
    const stood = translation === undefined ? new Map<string, string>() : this.#textsOf(draft);
    const corrections = [
      ...[...stood].map(([id, now]) => ({
        source: translation?.source[id] ?? "",
        was: translation?.first[id] ?? now,
        now,
      })),
      ...clips.flatMap(({ lines }) =>
        lines.map(({ source, text, was = text }) => ({ source, was, now: text })),
      ),
    ].filter(({ source, was, now }) => was !== now && now.trim() !== "" && source.trim() !== "");
    const from = translation?.from ?? clip?.from;
    return corrections.length === 0
      ? undefined
      : { ...(from === undefined ? {} : { from }), to, corrections };
  }

  /** The names and terms these corrections settle: only what stands in one, on both of its sides. */
  async learned(jobId: number, input: LearnInput): Promise<{ source: string; target: string }[]> {
    const { claude, ask } = this.#deps;
    const { terms } = await ask(jobId, () => claude.learn(input));
    return terms
      .map(({ source, target }) => ({ source: source.trim(), target: target.trim() }))
      .filter(
        (term) =>
          term.source !== "" &&
          term.target !== "" &&
          unfitTerm(term, input.to) === undefined &&
          input.corrections.some(
            ({ source, was, now }) =>
              termsIn(source, [{ id: 1, source: term.source }]).length > 0 &&
              termUsed(now, term.target) &&
              !termUsed(was, term.target),
          ),
      );
  }

  // ----- the posts

  /** Posts in this language, each within what its network takes. Those that could not be had are left out. */
  async posts(
    job: JobRow,
    posts: readonly { id: string; name: string; text: string; maxChars: number }[],
    { from, to, about }: { from: string; to: string; about: About },
  ): Promise<{ texts: Map<string, string>; doubts: string[] }> {
    const made = await this.#translator(job.id).texts({
      from,
      to,
      units: posts.map(({ id, name, text, maxChars }) => ({
        id,
        what: `the post for ${name}`,
        text,
        maxChars,
      })),
      terms: this.#terms(to),
      banned: about.banned,
      ...(about.context === undefined ? {} : { context: about.context }),
      ...(about.outlet === undefined ? {} : { outlet: about.outlet }),
    });
    return { texts: made.texts, doubts: [...made.doubts, ...this.#inWords(made.problems)] };
  }
}
