import type { SubtitleLook } from "@relspot/core";
import { ClaudeError } from "../claude/client.ts";
import type { Logger } from "../log.ts";
import type { TermRow } from "../store/store.ts";
import { lineProblems, problemInWords, type TextProblem, textProblems } from "./checks.ts";
import { inLook, type Line, linesFrom, mendedSpans, partsOf, type Spoken, spanProblems } from "./cues.ts";
import { LINE_MAX, type ReviewInput, type SpeechInput, type TranslateInput } from "./prompts.ts";
import type { RawReview, RawSpan, RawSpeech, RawTranslation } from "./schemas.ts";
import { termsIn } from "./terms.ts";
import type { Unit } from "./units.ts";

/** The texts of one post, and what their translation has to hold to. */
export interface TextsToTranslate {
  /** The language of the original. Undefined: nobody can tell. */
  from: string | undefined;
  to: string;
  units: readonly Unit[];
  /** What the editor wrote, for the translator to know what it is about. */
  context?: string;
  /** What the page the work is for holds to, in words. */
  outlet?: string;
  /** The approved words of the glossary for this language. */
  terms: readonly TermRow[];
  /** Words the page never uses. */
  banned: readonly string[];
  /** Ends the work, when nobody waits for it any more. */
  signal?: AbortSignal;
}

/** Something a check has against a text, that two answers did not put right. */
export interface Unsettled {
  unit: Unit;
  problem: TextProblem;
}

export interface Translated {
  /** By the id of the unit. One that never came is not in it. */
  texts: Map<string, string>;
  /** What a person should check, in the language of the original. */
  doubts: string[];
  problems: Unsettled[];
  /** A second reader compared it with the original. */
  reviewed: boolean;
}

/** What people say in a clip, and what its lines have to hold to. */
export interface SpeechToTranslate {
  /** The language they speak. */
  from: string;
  /** The same language: their own words as lines, translated by nobody. */
  to: string;
  look: SubtitleLook;
  spoken: readonly Spoken[];
  context?: string;
  outlet?: string;
  terms: readonly TermRow[];
  signal?: AbortSignal;
  /** Told after each part of a long clip: so many of so many are done. */
  onProgress?(done: number, total: number): void;
}

/** Something a check has against a line, by its number from 1. */
export interface UnsettledLine {
  no: number;
  problem: TextProblem;
}

export interface TranslatedSpeech {
  lines: Line[];
  doubts: string[];
  problems: UnsettledLine[];
  reviewed: boolean;
}

/** Nothing can be made of a text with one of these: it is missing, or has no room. */
const WITHOUT_USE: readonly TextProblem["code"][] = ["empty", "long"];
/** How often the translator is asked: once more for what is wrong, and again for what has no use. */
const ASKS = 2;
const ASKS_FOR_USE = 3;
/** So much of a clip is translated at once. What is longer goes in parts, one after the other. */
const PART_SEC = 240;
/** So many of the last lines are shown to whoever goes on from them. */
const LAST_LINES = 3;

const once = (list: readonly string[]): string[] => [
  ...new Set(list.map((entry) => entry.trim()).filter((entry) => entry !== "")),
];

/**
 * Translates, checks what can be counted, has it put right, and has someone else read it
 * against the original. A failing translator is the caller's matter; a failing second reader
 * leaves the translation as it is, and that is said.
 */
export class Translator {
  readonly #translate: (input: TranslateInput, signal?: AbortSignal) => Promise<RawTranslation>;
  readonly #speech: (input: SpeechInput, signal?: AbortSignal) => Promise<RawSpeech>;
  readonly #review: (input: ReviewInput, signal?: AbortSignal) => Promise<RawReview>;
  readonly #log: Logger;

  constructor(opts: {
    translate(input: TranslateInput, signal?: AbortSignal): Promise<RawTranslation>;
    speech(input: SpeechInput, signal?: AbortSignal): Promise<RawSpeech>;
    review(input: ReviewInput, signal?: AbortSignal): Promise<RawReview>;
    log: Logger;
  }) {
    this.#translate = opts.translate;
    this.#speech = opts.speech;
    this.#review = opts.review;
    this.#log = opts.log;
  }

  async texts(job: TextsToTranslate): Promise<Translated> {
    const { from, to, units, context, outlet, banned, signal } = job;
    if (units.length === 0) return { texts: new Map(), doubts: [], problems: [], reviewed: true };
    const terms = termsIn(units.map(({ text }) => text).join("\n"), job.terms);
    const given = {
      from,
      to,
      terms,
      ...(context === undefined ? {} : { context }),
      ...(outlet === undefined ? {} : { outlet }),
    };
    const against = (unit: Unit, text: string): TextProblem[] =>
      textProblems(unit, text, { from, to, terms, banned });

    const texts = new Map<string, string>();
    const wrong = new Map<Unit, TextProblem[]>(units.map((unit) => [unit, [{ code: "empty" }]]));
    const doubts: string[] = [];
    const useless = (): boolean =>
      [...wrong.values()].some((list) => list.some(({ code }) => WITHOUT_USE.includes(code)));
    for (let asked = 0; asked < ASKS || (asked < ASKS_FOR_USE && useless()); asked++) {
      if (wrong.size === 0) break;
      const answer = await this.#translate(
        {
          ...given,
          units,
          ...(asked === 0
            ? {}
            : {
                before: {
                  texts: [...texts].map(([id, text]) => ({ id, text })),
                  problems: [...wrong].flatMap(([{ id }, problems]) =>
                    problems.map((problem) => `"${id}": ${problemInWords(problem)}`),
                  ),
                },
              }),
        },
        signal,
      );
      signal?.throwIfAborted();
      doubts.push(...answer.doubts);
      // What had nothing against it stays as it was.
      for (const [unit, problems] of [...wrong]) {
        const text = answer.texts.find(({ id }) => id === unit.id)?.text.trim() ?? "";
        if (text === "") continue;
        const now = against(unit, text);
        if (texts.has(unit.id) && now.length > problems.length) continue;
        texts.set(unit.id, text);
        if (now.length === 0) wrong.delete(unit);
        else wrong.set(unit, now);
      }
    }

    const reviewed = await this.#second(
      {
        ...given,
        units: units.flatMap((unit) => {
          const translation = texts.get(unit.id);
          return translation === undefined ? [] : [{ ...unit, translation }];
        }),
      },
      signal,
    );
    for (const { id, text: raw } of reviewed?.texts ?? []) {
      const unit = units.find((one) => one.id === id);
      const text = raw.trim();
      if (unit === undefined || !texts.has(id)) continue;
      const before = (wrong.get(unit) ?? []).map(({ code }) => code);
      const now = against(unit, text);
      if (now.some(({ code }) => !before.includes(code))) {
        this.#log.warn("a correction of the second reader broke a check and was left", {
          unit: id,
          problems: now.map(({ code }) => code),
        });
        continue;
      }
      texts.set(id, text);
      if (now.length === 0) wrong.delete(unit);
      else wrong.set(unit, now);
    }
    doubts.push(...(reviewed?.doubts ?? []));
    return {
      texts,
      doubts: once(doubts),
      problems: [...wrong].flatMap(([unit, problems]) => problems.map((problem) => ({ unit, problem }))),
      reviewed: reviewed !== undefined,
    };
  }

  /**
   * What people say in a clip, as lines under it. A long clip goes part by part: each knows the
   * names the parts before it settled, and is read over while the next one is translated.
   */
  async speech(job: SpeechToTranslate): Promise<TranslatedSpeech> {
    const { from, to, spoken, signal } = job;
    const parts = partsOf(spoken, PART_SEC);
    const names: string[] = [];
    const doubts: string[] = [];
    const speakers = new Map<string, RawSpeech["speakers"][number]>();
    const read: Promise<{ lines: Line[]; doubts: string[]; reviewed: boolean }>[] = [];
    let last: string[] = [];
    let done = 0;
    for (const part of parts) {
      const answer = await this.#part(job, part, names, last);
      names.push(...answer.names);
      doubts.push(...answer.doubts);
      for (const one of answer.speakers) speakers.set(one.speaker, speakers.get(one.speaker) ?? one);
      last = answer.cues.slice(-LAST_LINES).map(({ text }) => text);
      const lines = linesFrom(mendedSpans(answer.cues, part), part, [...speakers.values()], to);
      const reading = this.#readOver(job, lines).then((found) => {
        done += 1;
        job.onProgress?.(done, parts.length);
        return found;
      });
      // It is waited for below, and a failure before that is no one's loose end.
      reading.catch(() => {});
      read.push(reading);
    }
    const all = await Promise.all(read);
    signal?.throwIfAborted();
    const lines = all.flatMap((part) => part.lines);
    return {
      lines,
      doubts: once([...doubts, ...all.flatMap((part) => part.doubts)]),
      problems: lineProblems(lines, { from, to, terms: job.terms }).flatMap((problems, index) =>
        problems.map((problem) => ({ no: index + 1, problem })),
      ),
      reviewed: all.every(({ reviewed }) => reviewed),
    };
  }

  /** A part of a clip, translated, and once more where something is wrong with it. */
  async #part(
    { from, to, look, context, outlet, terms: all, signal }: SpeechToTranslate,
    spoken: readonly Spoken[],
    names: readonly string[],
    last: readonly string[],
  ): Promise<RawSpeech> {
    const said = spoken.flatMap(({ words }) => words);
    const textOf = (a: number, b: number): string =>
      said
        .filter(({ no }) => no >= a && no <= b)
        .map(({ text }) => text)
        .join(" ");
    const terms = termsIn(said.map(({ text }) => text).join(" "), all);
    const against = (cues: readonly RawSpan[]): string[] => [
      ...spanProblems(cues, spoken, look),
      ...lineProblems(
        cues.map((cue) => ({ source: textOf(cue.from, cue.to), text: cue.text })),
        { from, to, terms },
      ).flatMap((problems, index) =>
        problems
          .filter(({ code }) => code !== "empty")
          .map((problem) => `line ${index + 1}: ${problemInWords(problem)}`),
      ),
    ];
    const input: SpeechInput = {
      from,
      to,
      look,
      terms,
      spoken: spoken.map(({ speaker, fromSec, toSec, words }) => ({ speaker, sec: toSec - fromSec, words })),
      ...(context === undefined ? {} : { context }),
      ...(outlet === undefined ? {} : { outlet }),
      ...(last.length === 0 ? {} : { earlier: { names: once(names), last } }),
    };
    const first = await this.#speech(input, signal);
    signal?.throwIfAborted();
    const problems = against(first.cues);
    if (problems.length === 0) return first;
    const second = await this.#speech({ ...input, before: { cues: first.cues, problems } }, signal);
    signal?.throwIfAborted();
    const left = against(second.cues);
    if (left.length > 0) {
      this.#log.warn("lines of a clip stayed wrong", { first: problems.length, second: left.length });
    }
    return left.length <= problems.length ? second : first;
  }

  /** Lines as a second reader leaves them, in the look they are for. */
  async #readOver(
    { from, to, look, context, outlet, terms: all, signal }: SpeechToTranslate,
    made: readonly Line[],
  ): Promise<{ lines: Line[]; doubts: string[]; reviewed: boolean }> {
    // Their own words are compared with what was said by the program.
    if (from === to) return { lines: inLook(made, look), doubts: [], reviewed: true };
    const terms = termsIn(made.map(({ source }) => source).join(" "), all);
    const idOf = (index: number): string => `l${index + 1}`;
    const max = LINE_MAX[look];
    const reviewed = await this.#second(
      {
        from,
        to,
        terms,
        speech: true,
        units: made.map(({ source, text, key }, index) => ({
          id: idOf(index),
          what: "line",
          text: source,
          translation: text,
          maxChars: max.text,
          ...(key === undefined ? {} : { key }),
        })),
        ...(context === undefined ? {} : { context }),
        ...(outlet === undefined ? {} : { outlet }),
      },
      signal,
    );
    const lines = [...made];
    for (const { id, text: raw, key } of reviewed?.texts ?? []) {
      const index = made.findIndex((_, at) => idOf(at) === id);
      const [line, text] = [lines[index], raw.trim()];
      if (line === undefined || text === "") continue;
      const corrected = { ...line, text, ...(key.trim() === "" ? {} : { key: key.trim() }) };
      const count = (of: readonly Line[]): number => lineProblems(of, { from, to, terms }).flat().length;
      if (count(lines.with(index, corrected)) > count(lines)) {
        this.#log.warn("a correction of the second reader broke a check and was left", { line: id });
        continue;
      }
      lines[index] = corrected;
    }
    return {
      lines: inLook(lines, look),
      doubts: reviewed?.doubts ?? [],
      reviewed: reviewed !== undefined,
    };
  }

  /** What the second reader says. Undefined when they could not be asked. */
  async #second(input: ReviewInput, signal: AbortSignal | undefined): Promise<RawReview | undefined> {
    if (input.units.length === 0) return { texts: [], doubts: [] };
    try {
      return await this.#review(input, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof ClaudeError)) throw error;
      this.#log.warn("nobody read a translation against its original", { error });
      return undefined;
    }
  }
}
