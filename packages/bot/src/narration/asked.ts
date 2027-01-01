import { withoutMarks, wordsOf } from "./pronounce.ts";

/** A text in which a narration is asked for. */
export interface Asked {
  /** The voice it names, by its place among those given; null: it names none that is known. */
  voice: number | null;
  /** The words that name it, as they stand in the text: «مراسل جنين». */
  called: string;
  /** The text without the words that ask for it. */
  rest: string;
}

const LETTERS: Record<string, string> = { ا: "[اأإآ]", ي: "[يى]", ه: "[هة]" };
const MARKS = "[\\u064b-\\u065f\\u0670\\u0640]*";

/** A name as a pattern that takes it in any spelling, with the article or without it. */
const patternOf = (name: string): string =>
  withoutMarks(name)
    .trim()
    .split(/\s+/)
    .map((word) => {
      const bare = word.length > 4 ? word.replace(/^ال/, "") : word;
      const letters = [...bare].map((letter) => {
        const one = letter.replace(/[أإآ]/, "ا").replace("ى", "ي").replace("ة", "ه");
        return `${LETTERS[one] ?? one.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}${MARKS}`;
      });
      return `(?:ال)?${letters.join("")}`;
    })
    .join("[^\\S\\n]+");

const BEFORE = "(?<![\\p{L}\\p{M}])";
const AFTER = "(?![\\p{L}\\p{M}])";
/** Between two words of one line. */
const GAP = "[^\\S\\n]+";
const IN_THE_VOICE = `و?بصوت${MARKS}${GAP}`;
/** What ends the words that ask: the line, or a mark before what follows. */
const ENDS = "(?=[^\\S\\n]*(?:$|[\\n:.،,؛)\\]–-]))";
/** A voice that is asked for by what its owner does, whoever that is. */
const REPORTER =
  "(?:ال)?(?:مراسلة|مراسل|مذيعة|مذيع|معلقة|معلق|راوي)|(?:مراسلتنا|مراسلنا)(?:[^\\S\\n]+في(?![\\p{L}\\p{M}]))?";
const SOMEBODY = `(?:${REPORTER})(?:${GAP}[\\p{L}\\p{M}]+){0,3}${ENDS}`;
/** The beginning of a line that tells the bot what to do. */
const ORDER =
  /^[^\S\n]*(?:لو سمحت|من فضلك|رجاء|الرجاء)?[^\S\n]*(?:اعمل|اعملي|اعملوا|جهز|جهزي|جهزوا|سو|سوي|ابدأ|اصنع|بدي|بدنا|أريد|اريد|نريد|المطلوب|اقرأ|اقرأه|اقرأها|اقرأوا|اقرؤوا|خلي|خليه|خليها|ركب|مع تعليق|التعليق|تعليق صوتي|النص)(?![\p{L}])/u;
/** What a line that is about the video can begin with, and a line of news as well. */
const ABOUT_A_VIDEO = /^[^\S\n]*(?:فيديو|مونتاج|تقرير|ريل|ريلز)(?![\p{L}])/u;

/**
 * Whether «بصوت …» asks for a voice where it stands, and does not tell who is heard in the
 * footage: "a recording in the voice of our reporter Muhammad" is news. It asks on a line of
 * its own, before a colon, at the end of a text, and in a line that gives an order.
 */
function asks(text: string, match: RegExpExecArray, known: boolean): boolean {
  const before = text.slice(0, match.index);
  const line = before.slice(before.lastIndexOf("\n") + 1);
  if (ORDER.test(withoutMarks(line))) return true;
  const after = text.slice(match.index + match[0].length);
  if (!/^[^\S\n]*(?:$|[\n:.،,؛)\]–-])/.test(after)) return false;
  if (/^[\s([\-–•*]*$/.test(line)) return true;
  return known && (ABOUT_A_VIDEO.test(withoutMarks(line)) || /[.!؟?…([]\s*$/.test(line));
}

/**
 * Finds the request for a narration in what an editor wrote: «بصوت» and the name of a voice.
 * Undefined when nothing of it asks for one. Nobody's voice is used without these words.
 * `wanted`: that one is wanted is known already, and only whose voice is looked for.
 */
export function narrationAsked(text: string, voices: readonly string[], wanted = false): Asked | undefined {
  const find = (who: string, known: boolean): RegExpExecArray | undefined =>
    [...text.matchAll(new RegExp(`${BEFORE}${IN_THE_VOICE}(${who})${AFTER}`, "gu"))].find(
      (match) => wanted || asks(text, match, known),
    );
  const longest = voices
    .map((name, index) => ({ name, index }))
    .sort((a, b) => b.name.length - a.name.length);
  for (const { name, index } of longest) {
    if (name.trim() === "") continue;
    const match = find(patternOf(name), true);
    if (match !== undefined) return { voice: index, called: match[1] as string, rest: cutOut(text, match) };
  }
  const match = find(SOMEBODY, false);
  return match === undefined
    ? undefined
    : { voice: null, called: match[1] as string, rest: cutOut(text, match) };
}

/** The text without a part of it, and without the marks that are left over where it stood. */
function cutOut(text: string, match: RegExpExecArray): string {
  const before = text.slice(0, match.index);
  const after = text.slice(match.index + match[0].length);
  const startsLine = /(^|\n)[^\S\n]*$/.test(before);
  const rest = startsLine
    ? before + after.replace(/^[^\S\n]*[:.،,؛\-–]*[^\S\n]*/, "")
    : before.replace(/[^\S\n]+$/, "") + after;
  return rest
    .replace(/\([^\S\n]*\)|\[[^\S\n]*\]/g, "")
    .replace(/^[^\S\n]*\n/gm, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * The part of a text that is meant to be read aloud, where no model could be asked: all of it,
 * but for a first line that only says what to make of the rest.
 */
export function scriptOf(text: string): string {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const [first = "", ...rest] = lines;
  const colon = /^([^:]{1,80}):\s*(.*)$/.exec(first);
  const told = withoutMarks(colon === null ? first : (colon[1] as string));
  const orders =
    /^(?:لو سمحت|من فضلك)?\s*(?:اعمل|اعملي|اعملوا|جهز|جهزي|جهزوا|سو|سوي|ابدأ|اصنع|بدي|بدنا|أريد|اريد|نريد|المطلوب)(?![\p{L}])/u;
  // «فيديو يوثّق الاقتحام» is a headline: only a word or two before a colon say what to make.
  const names = colon !== null && /^(?:فيديو|مونتاج|تقرير|النص)(?:\s+\S+)?$/u.test(told.trim());
  if (!orders.test(told) && !names) return lines.join("\n");
  const after = colon?.[2] ?? "";
  if (colon === null && rest.length === 0) return lines.join("\n");
  return [after, ...rest].filter((line) => line !== "").join("\n");
}

/**
 * What of a text is not in the part of it that is read aloud: before it and after it.
 * Undefined: that is no part of the text, or words are missing in the middle of it.
 */
export function leftOut(text: string, part: string): string[] | undefined {
  const all = wordsOf(text);
  const own = wordsOf(part);
  const at = all.findIndex((_, from) => own.every(({ plain }, index) => all[from + index]?.plain === plain));
  if (own.length === 0 || at === -1) return undefined;
  const sides = [all.slice(0, at), all.slice(at + own.length)];
  return sides.flatMap((words) => {
    const [first] = words;
    const last = words.at(-1);
    return first === undefined || last === undefined ? [] : [text.slice(first.from, last.to)];
  });
}
