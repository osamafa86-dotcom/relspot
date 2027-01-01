import { ClaudeError } from "../claude/client.ts";
import type { Logger } from "../log.ts";
import type { TermRow } from "../store/store.ts";
import { problemInWords, type TextProblem, textProblems } from "./checks.ts";
import type { ReviewInput, TranslateInput } from "./prompts.ts";
import type { RawReview, RawTranslation } from "./schemas.ts";
import { termsIn } from "./terms.ts";
import type { Unit } from "./units.ts";

/** The texts of one post, and what their translation has to hold to. */
export interface TextsToTranslate {
  /** The language of the original. */
  from: string;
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

/** Nothing can be made of a text with one of these: it is missing, or has no room. */
const WITHOUT_USE: readonly TextProblem["code"][] = ["empty", "long"];
/** How often the translator is asked: once more for what is wrong, and again for what has no use. */
const ASKS = 2;
const ASKS_FOR_USE = 3;

/**
 * Translates, checks what can be counted, has it put right, and has someone else read it
 * against the original. A failing translator is the caller's matter; a failing second reader
 * leaves the translation as it is, and that is said.
 */
export class Translator {
  readonly #translate: (input: TranslateInput, signal?: AbortSignal) => Promise<RawTranslation>;
  readonly #review: (input: ReviewInput, signal?: AbortSignal) => Promise<RawReview>;
  readonly #log: Logger;

  constructor(opts: {
    translate(input: TranslateInput, signal?: AbortSignal): Promise<RawTranslation>;
    review(input: ReviewInput, signal?: AbortSignal): Promise<RawReview>;
    log: Logger;
  }) {
    this.#translate = opts.translate;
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
      doubts: [...new Set(doubts.map((doubt) => doubt.trim()).filter((doubt) => doubt !== ""))],
      problems: [...wrong].flatMap(([unit, problems]) => problems.map((problem) => ({ unit, problem }))),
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
