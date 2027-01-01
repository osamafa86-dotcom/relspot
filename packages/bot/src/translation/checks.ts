import { countGraphemes } from "@relspot/core";
import { bannedIn } from "../outlets/checks.ts";
import { oneSpelling } from "../outlets/names.ts";
import type { TermRow } from "../store/store.ts";
import { termsIn, termUsed } from "./terms.ts";
import type { Unit } from "./units.ts";

/** What a translation has against what can be counted in it. */
export type TextProblem =
  | { code: "empty" }
  | { code: "figure"; figure: string }
  | { code: "term"; source: string; target: string }
  | { code: "script"; word: string }
  /** Lines in the language that is spoken are the words themselves. */
  | { code: "not_said" }
  | { code: "banned"; words: string[] }
  | { code: "long"; chars: number; max: number };

/** A problem in words a model can act on. */
export function problemInWords(problem: TextProblem): string {
  switch (problem.code) {
    case "empty":
      return "it is missing";
    case "figure":
      return `the figure ${problem.figure} of the original is not in it; write it in figures`;
    case "term":
      return `"${problem.source}" has to be "${problem.target}" (with the endings the sentence needs), which is the team's glossary`;
    case "script":
      return `"${problem.word}" was left in the script of the original`;
    case "not_said":
      return "it is not what is said there; write the words themselves, in their order";
    case "banned":
      return `it uses words this page never uses: ${problem.words.map((word) => `"${word}"`).join(", ")}. Say the same without them`;
    case "long":
      return `it is ${problem.chars} characters long and may be ${problem.max} at most`;
  }
}

// ----- figures

const ascii = (text: string): string =>
  text
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x6f0));

/** A figure with what separates its thousands or its fraction: 1,500 and 1.500 and 1 500 and 12,5. */
const FIGURE = /\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?!\d)|\d+(?:[.,٫٬'’]\d+)*/g;
/** A day, a month and a year. The month may become a word. */
const DATE = /(?<!\d)(\d{1,4})[./-](\d{1,2})[./-](\d{1,4})(?!\d)/g;
const DAY_AND_MONTH = /(?<![\d/])(\d{1,2})\/(\d{1,2})(?![\d/])/g;
/** A word after a figure that stands for its zeros. */
const ZEROS =
  /^[ \u00a0\u202f]*(?:[أا]لف|آلاف|مليون|ملايين|مليار|بليون|bin|milyon|milyar|thousand|million|billion|[kKmM]\b)/u;
/** The hours of the other half of the day. */
const LATE = /مساء|ليل|ظهر|عصر|مغرب|\bp\.?m\b|ak[sş]am|gece|[oö][gğ]leden sonra/iu;

const bare = (digits: string): string => digits.replace(/\D/g, "").replace(/^0+(?=\d)/, "");
const withoutZeros = (digits: string): string => digits.replace(/0+$/, "");

interface Figure {
  /** As it stands in the text. */
  shown: string;
  digits: string;
  /** What it falls into when what separates it is not read as part of it: 8 and 30 of 8.30. */
  parts: string[];
  /** A word for thousands or millions comes after it. */
  scaled: boolean;
}

function figuresIn(text: string): Figure[] {
  return [...text.matchAll(FIGURE)].map(([shown], i, all) => {
    const at = all[i]?.index ?? 0;
    return {
      shown,
      digits: bare(shown),
      parts: shown.split(/\D+/).map(bare),
      scaled: ZEROS.test(text.slice(at + shown.length)),
    };
  });
}

/** The figures of a text a translation of it has to have, by themselves. */
function wantedFigures(text: string): Figure[] {
  return figuresIn(text.replace(DATE, "$1 … $3").replace(DAY_AND_MONTH, "$1 …"));
}

function missingFigures(source: string, text: string): string[] {
  const original = ascii(source);
  const there = figuresIn(ascii(text));
  const has = new Set(there.flatMap(({ digits, parts }) => [digits, ...parts]));
  const late = LATE.test(source);
  const stands = (digits: string): boolean =>
    has.has(digits) || (late && Number(digits) <= 12 && has.has(String(Number(digits) + 12)));
  const missing = wantedFigures(original).filter(
    ({ digits, parts, scaled }) =>
      !stands(digits) &&
      !(parts.length > 1 && parts.every(stands)) &&
      !there.some((other) => (scaled || other.scaled) && withoutZeros(other.digits) === withoutZeros(digits)),
  );
  return [...new Set(missing.map(({ shown }) => shown))];
}

// ----- scripts

/** The scripts whose letters cannot stay in a text of another: names in Latin letters stay as they are. */
const SCRIPTS: Record<string, RegExp> = {
  Arab: /[\p{Script=Arabic}\p{M}]*\p{Script=Arabic}[\p{Script=Arabic}\p{M}]*/u,
  Cyrl: /\p{Script=Cyrillic}+/u,
  Hebr: /\p{Script=Hebrew}+/u,
  Grek: /\p{Script=Greek}+/u,
};
const scriptOf = (language: string): string | undefined => new Intl.Locale(language).maximize().script;
const LETTERS: Record<string, RegExp> = {
  Arab: /^\p{Script=Arabic}$/u,
  Latn: /^\p{Script=Latin}$/u,
  Cyrl: /^\p{Script=Cyrillic}$/u,
  Hebr: /^\p{Script=Hebrew}$/u,
  Grek: /^\p{Script=Greek}$/u,
};

/** Whether every letter of a text is one this language writes with. Undefined: its letters are not known here. */
export function writtenIn(text: string, language: string): boolean | undefined {
  const own = LETTERS[scriptOf(language) ?? ""];
  if (own === undefined) return undefined;
  return (text.match(/\p{L}/gu) ?? []).every((letter) => own.test(letter) || letter === "ـ");
}

function leftIn(text: string, from: string | undefined, to: string): string | undefined {
  const script = from === undefined ? undefined : scriptOf(from);
  if (script === undefined || script === scriptOf(to)) return undefined;
  return SCRIPTS[script]?.exec(text.replace(/[\u060c\u061b\u061f\u0640\u0660-\u066c]/g, ""))?.[0];
}

// ----- lines under a clip

/** Of the words of a line in the language that is spoken, so many were said. */
const SAID = 0.7;

function isSaid(source: string, text: string): boolean {
  const [said, written] = [source, text].map((one) => oneSpelling(one).split(" "));
  const share = (of: string[] = [], among: string[] = []): number =>
    of.filter((word) => among.includes(word)).length / Math.max(1, of.length);
  return share(written, said) >= SAID && share(said, written) >= SAID;
}

/**
 * What lines under a clip have against what is said while they stand, by the place of each. A
 * figure or a term may stand a line earlier or later than it is said: languages order a
 * sentence differently.
 */
export function lineProblems(
  lines: readonly { source: string; text: string }[],
  rules: Omit<TextRules, "banned">,
): TextProblem[][] {
  const all = { ...rules, banned: [] };
  const same = rules.from === rules.to;
  return lines.map(({ source, text }, i) => {
    // Without a letter or a figure it stands for a line that never came.
    if (!/[\p{L}\p{N}]/u.test(text)) return [{ code: "empty" }];
    const near = lines.slice(Math.max(0, i - 1), i + 2).map((line) => line.text);
    const own = textProblems({ text: source }, text, all).filter(({ code }) => code === "script");
    const around = textProblems({ text: source }, near.join(" "), all).filter(
      ({ code }) => code === "figure" || code === "term",
    );
    const strays = same && source !== "" && !isSaid(source, text);
    return [...own, ...around, ...(strays ? [{ code: "not_said" as const }] : [])];
  });
}

export interface TextRules {
  /** Undefined: nobody can tell. */
  from: string | undefined;
  to: string;
  terms: readonly Pick<TermRow, "id" | "source" | "target">[];
  banned: readonly string[];
}

/** What a translated text has against its original, as far as that can be counted. */
export function textProblems(
  { text: source, maxChars }: Pick<Unit, "text" | "maxChars">,
  text: string,
  { from, to, terms, banned }: TextRules,
): TextProblem[] {
  if (text.trim() === "") return [{ code: "empty" }];
  const left = leftIn(text, from, to);
  const words = bannedIn(text, banned);
  const chars = countGraphemes(text.trim());
  return [
    ...missingFigures(source, text).map((figure): TextProblem => ({ code: "figure", figure })),
    ...termsIn(source, terms)
      .filter(({ target }) => !termUsed(text, target))
      .map((term): TextProblem => ({ code: "term", source: term.source, target: term.target })),
    ...(left === undefined ? [] : [{ code: "script" as const, word: left }]),
    ...(words.length === 0 ? [] : [{ code: "banned" as const, words }]),
    ...(maxChars === undefined || chars <= maxChars ? [] : [{ code: "long" as const, chars, max: maxChars }]),
  ];
}
