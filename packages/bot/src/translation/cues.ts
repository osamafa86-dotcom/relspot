import { type Cue, countGraphemes, type SubtitleLook } from "@relspot/core";
import type { Said } from "../montage/log.ts";
import { oneSpelling } from "../outlets/names.ts";
import { LINE_MAX } from "./prompts.ts";
import type { RawSpan, RawSpeech } from "./schemas.ts";

/** Where in a file something is said, for what is cut from files. */
export interface Origin {
  mediaId: string;
  fromSec: number;
  toSec: number;
}

interface SpokenWord {
  /** Its number through the whole clip, from 1. */
  no: number;
  text: string;
  fromSec: number;
  toSec: number;
  of?: Origin;
}

/** A sentence as it is said, with the time of each of its words. */
export interface Spoken {
  no: number;
  speaker: string;
  fromSec: number;
  toSec: number;
  /** Which of the stretches of a cut it is heard in. */
  stretch?: number;
  words: SpokenWord[];
}

/** One line under a clip, as it is kept: the time of its words, what was said then, and the line. */
export interface Line {
  fromSec: number;
  toSec: number;
  source: string;
  text: string;
  key?: string | undefined;
  speaker?: string | undefined;
  /** Where its words are in the file they come from, where a cut may yet move them. */
  of?: Origin | undefined;
}

const round = (value: number): number => Math.round(value * 1000) / 1000;
const wordsOf = (text: string): string[] => text.split(/\s+/).filter((word) => word !== "");

/** Sentences with their words counted through, from 1. */
export function numbered(sentences: readonly Omit<Spoken, "no">[]): Spoken[] {
  let no = 0;
  return sentences.map((sentence, index) => ({
    ...sentence,
    no: index + 1,
    words: sentence.words.map((word) => {
      no += 1;
      return { ...word, no };
    }),
  }));
}

/** What was heard, with its words numbered and timed. Times nobody measured are shared out by letters. */
export function spokenOf(said: readonly Said[]): Spoken[] {
  let no = 0;
  return [...said]
    .sort((a, b) => a.fromSec - b.fromSec)
    .flatMap(({ speaker, fromSec, toSec, text, words }) => {
      const plain = wordsOf(text);
      const letters = plain.reduce((sum, word) => sum + word.length, 0);
      let at = fromSec;
      const timed: [string, number, number][] =
        words !== undefined && words.length > 0
          ? words
          : plain.map((word) => {
              const from = at;
              at += ((toSec - fromSec) * word.length) / letters;
              return [word, round(from), round(at)];
            });
      if (timed.length === 0) return [];
      return [
        {
          speaker,
          fromSec,
          toSec,
          words: timed.map(([word, from, to]) => {
            no += 1;
            return { no, text: word, fromSec: from, toSec: to };
          }),
        },
      ];
    })
    .map((sentence, index) => ({ no: index + 1, ...sentence }));
}

// ----- the lines of a translator

/** Faster than this nobody reads along. */
const TOO_FAST = 27;
const named = (from: number, to: number): string =>
  from === to ? `word ${from} has` : `words ${from} to ${to} have`;

/** Whether these are the last words of a text, beginning where a word begins. */
function endsWith(text: string, key: string): boolean {
  const before = text.charAt(text.length - key.length - 1);
  return key !== "" && text.endsWith(key) && !/[\p{L}\p{N}\p{M}]/u.test(before);
}

/** What a translator's lines have against what they have to be, in words they can act on. */
export function spanProblems(
  spans: readonly RawSpan[],
  spoken: readonly Spoken[],
  look: SubtitleLook,
): string[] {
  const words = spoken.flatMap((sentence) => sentence.words.map((word) => ({ ...word, of: sentence })));
  const first = words[0]?.no ?? 1;
  const last = words.at(-1)?.no ?? 0;
  const wordAt = (no: number) => words[no - first];
  const max = LINE_MAX[look];
  const problems: string[] = [];
  let next = first;
  spans.forEach(({ from, to, text: raw, key }, index) => {
    const line = `line ${index + 1}`;
    const text = raw.trim();
    if (from > to) problems.push(`${line} runs from ${from} to ${to}: a line goes forward`);
    else if (from > next) problems.push(`${named(next, from - 1)} no line before ${line}`);
    else if (from < next) problems.push(`word ${from} has a line before ${line} already`);
    if (to > last) problems.push(`${line}: there is no word ${to}, the last one is ${last}`);
    const [a, b] = [wordAt(from), wordAt(to)];
    if (a !== undefined && b !== undefined && a.of.speaker !== b.of.speaker) {
      problems.push(`${line} holds the words of two speakers; give each their own`);
    }
    next = Math.max(next, to + 1);
    if (text === "") {
      problems.push(`${line} has no text`);
      return;
    }
    const chars = countGraphemes(text);
    if (chars > max.text) {
      problems.push(
        `${line} is ${chars} letters long and may be ${max.text} at most; divide it or say it more briefly`,
      );
    } else if (a !== undefined && b !== undefined) {
      // It may stand until the next one begins.
      const until = Math.max(b.toSec, wordAt(to + 1)?.fromSec ?? b.toSec + 1);
      const sec = until - a.fromSec;
      if (chars > 20 && chars / sec > TOO_FAST) {
        problems.push(
          `${line} has ${chars} letters for ${sec.toFixed(1)} s, more than can be read; say it more briefly`,
        );
      }
    }
    if (max.key === undefined) return;
    if (key.trim() === "") problems.push(`${line} has no key: its last one to three words`);
    else if (!endsWith(text, key.trim()))
      problems.push(`${line}: the key "${key}" is not the end of its text`);
    else if (wordsOf(key).length > 3 || countGraphemes(key.trim()) > max.key) {
      problems.push(`${line}: the key "${key}" is more than three words or ${max.key} letters`);
    }
  });
  if (next <= last) problems.push(`${named(next, last)} no line`);
  return problems;
}

/** What stands for words whose line never came. */
export const MISSING = "…";

/**
 * Lines that cover every word once, in order, out of lines that do not: each keeps its text and
 * gets the words it can have. A sentence nobody wrote a line for has one that says so.
 */
export function mendedSpans(spans: readonly RawSpan[], spoken: readonly Spoken[]): RawSpan[] {
  const words = spoken.flatMap(({ words: own, no, speaker }) =>
    own.map((word) => ({ no: word.no, sentence: no, speaker, begins: own[0]?.no ?? 0 })),
  );
  const last = words.at(-1)?.no ?? 0;
  const lines = spans
    .map(({ from, to, ...rest }) => ({ ...rest, from: Math.min(from, to), to: Math.max(from, to) }))
    .filter(({ from, text }) => /[\p{L}\p{N}]/u.test(text) && from <= last)
    .sort((a, b) => a.from - b.from);
  // Two that begin at one word: the second takes the next.
  lines.forEach((line, i) => {
    line.from = Math.max(line.from, (lines[i - 1]?.from ?? 0) + 1);
  });
  const speakerOf = new Map(words.map(({ no, speaker }) => [no, speaker]));
  const mended: RawSpan[] = [];
  let open: { line: (typeof lines)[number] | undefined; sentence: number } | undefined;
  for (const word of words) {
    const begun = lines.findLast(({ from }) => from <= word.no);
    const goesOn =
      begun !== undefined &&
      begun.to >= word.begins &&
      speakerOf.get(begun.from) === word.speaker &&
      // Nobody else spoke since it began.
      words.every(({ no, speaker }) => no < begun.from || no > word.no || speaker === word.speaker);
    const ahead = lines.find(
      ({ from }) =>
        from > word.no && words.some(({ no, sentence }) => no === from && sentence === word.sentence),
    );
    const line = goesOn ? begun : ahead;
    const same =
      open !== undefined && open.line === line && (line !== undefined || open.sentence === word.sentence);
    const current = mended.at(-1);
    if (same && current !== undefined) current.to = word.no;
    else {
      mended.push({
        from: word.no,
        to: word.no,
        text: line?.text.trim() ?? MISSING,
        key: line?.key.trim() ?? "",
      });
    }
    open = { line, sentence: word.sentence };
  }
  return mended;
}

// ----- the lines as they are kept

/** How long into their turn a speaker is named. */
const NAMED_SEC = 6;

/** The lines with the time of their words, and with who speaks over those that begin a turn. */
export function linesFrom(
  spans: readonly RawSpan[],
  spoken: readonly Spoken[],
  speakers: RawSpeech["speakers"],
  language: string,
): Line[] {
  let turn = { speaker: "", fromSec: 0 };
  const words = spoken.flatMap(({ speaker, fromSec, stretch, words: own }) => {
    if (speaker !== turn.speaker) turn = { speaker, fromSec };
    const { fromSec: turnSec } = turn;
    return own.map((word) => ({ ...word, speaker, turnSec, stretch }));
  });
  const comma = /^(?:ar|fa|ur)\b/.test(language) ? "، " : ", ";
  return spans.flatMap(({ from, to, text: raw, key }) => {
    const own = words.filter(({ no }) => no >= from && no <= to);
    const [first, last] = [own[0], own.at(-1)];
    if (first === undefined || last === undefined) return [];
    const text = raw.trim();
    const who = speakers.find(({ speaker }) => speaker === first.speaker);
    const [name, role] = [who?.name.trim() ?? "", who?.role.trim() ?? ""];
    const label = [name, role].filter((part) => part !== "").join(comma);
    const says = oneSpelling(text).includes(oneSpelling(name || role));
    const shown = label !== "" && !says && first.fromSec - first.turnSec < NAMED_SEC;
    const together = own.every(({ stretch }) => stretch === first.stretch);
    return [
      {
        fromSec: first.fromSec,
        toSec: last.toSec,
        source: own.map((word) => word.text).join(" "),
        text,
        ...(key.trim() === "" ? {} : { key: key.trim() }),
        ...(shown ? { speaker: label } : {}),
        ...(together && first.of !== undefined && last.of !== undefined
          ? { of: { ...first.of, toSec: last.of.toSec } }
          : {}),
      },
    ];
  });
}

/** The end of a text that is set apart where nobody chose one: its last words, up to a comma. */
function endOf(text: string, max: number): string {
  const words = wordsOf(text);
  if (words.length <= 3 && countGraphemes(text) <= max) return text;
  let end = words.at(-1) ?? text;
  for (const word of words.slice(0, -1).reverse().slice(0, 2)) {
    if (/[,،;؛:.!?؟…]["»”)]?$/.test(word) || countGraphemes(`${word} ${end}`) > max) break;
    end = `${word} ${end}`;
  }
  return end;
}

/** A text in pieces that fit: each time in two, near the middle and at a comma if one is near it. */
function pieces(text: string, max: number): string[] {
  const words = wordsOf(text);
  if (countGraphemes(text) <= max || words.length < 2) return [words.join(" ")];
  const costs = words.slice(0, -1).map((word, i) => {
    const before = words.slice(0, i + 1).join(" ").length;
    const atPause = /[,،;؛:.!?؟…]["»”)]?$/.test(word);
    return Math.abs(before - text.length / 2) - (atPause ? text.length / 5 : 0);
  });
  const at = costs.indexOf(Math.min(...costs)) + 1;
  return [words.slice(0, at), words.slice(at)].flatMap((half) => pieces(half.join(" "), max));
}

/** A stretch of time in these texts' shares of it. */
function shares<T extends { fromSec: number; toSec: number }>(time: T, texts: readonly string[]): T[] {
  const letters = texts.reduce((sum, text) => sum + text.length, 0);
  let at = time.fromSec;
  return texts.map((text, index) => {
    const fromSec = at;
    at =
      index === texts.length - 1
        ? time.toSec
        : round(at + ((time.toSec - time.fromSec) * text.length) / letters);
    return { ...time, fromSec, toSec: at };
  });
}

/** A line in these parts of its text, each in its share of the time. What is said stays with the first. */
function parted<T extends Line>({ key, ...line }: T, texts: readonly string[], look: SubtitleLook): Line[] {
  const max = LINE_MAX[look];
  const times = shares(line, texts);
  const origins = line.of === undefined ? [] : shares(line.of, texts);
  return texts.map((text, index): Line => {
    const of = origins[index];
    const fits = key !== undefined && endsWith(text, key) && countGraphemes(key) <= (max.key ?? 0);
    return {
      ...line,
      ...times[index],
      ...(of === undefined ? {} : { of }),
      source: index === 0 ? line.source : "",
      text,
      ...(max.key === undefined ? {} : { key: fits ? key : endOf(text, max.key) }),
    };
  });
}

/**
 * Lines as a look shows them: with an end set apart where it has one, and divided where they
 * are longer than it takes, each part in its share of the time. The words stay as they are.
 */
export const inLook = (lines: readonly Line[], look: SubtitleLook): Line[] =>
  lines.flatMap((line) => parted(line, pieces(line.text, LINE_MAX[look].text), look));

/** A line in two, for a place that has no room for it whole. Undefined: it is one word. */
export function halved(line: Line, look: SubtitleLook): Line[] | undefined {
  const texts = pieces(line.text, countGraphemes(line.text) - 1);
  return texts.length < 2 ? undefined : parted(line, texts, look);
}

/** The place of a cue's line among the lines it was made of, by the cue's id. */
export function placeOfCue(lines: readonly Line[], id: string): number | undefined {
  const order = lines.map((line, place) => ({ line, place })).sort((a, b) => a.line.fromSec - b.line.fromSec);
  return order[Number(id.replace(/^c/, "")) - 1]?.place;
}

// ----- the cues as they are drawn

const LEAST_SEC = 1.2;
/** What a reader takes in a second. */
const LETTERS_A_SEC = 17;
/** A shorter pause between two of them is a flicker. */
const FLICKER_SEC = 0.25;
/** Of two people who speak at once, each has this at least. */
const APART_SEC = 0.5;

/** The cues of a clip that ends at `endSec`: each there long enough to be read, one at a time. */
export function cuesOf(lines: readonly Line[], endSec: number): Cue[] {
  let free = 0;
  const begun = [...lines]
    .sort((a, b) => a.fromSec - b.fromSec)
    .map((line) => {
      const fromSec = Math.max(line.fromSec, free);
      free = fromSec + APART_SEC;
      return { ...line, fromSec };
    })
    .filter(({ fromSec }) => fromSec < endSec);
  return begun.map(({ fromSec, toSec, text, key, speaker }, index) => {
    const next = Math.min(begun[index + 1]?.fromSec ?? endSec, endSec);
    const read = fromSec + Math.max(LEAST_SEC, countGraphemes(text) / LETTERS_A_SEC);
    const until = Math.min(Math.max(toSec, read), next);
    const flickers = index < begun.length - 1 && next - until < FLICKER_SEC;
    return {
      id: `c${index + 1}`,
      fromSec: round(fromSec),
      toSec: round(flickers ? next : until),
      text,
      ...(key === undefined ? {} : { key }),
      ...(speaker === undefined ? {} : { speaker }),
    };
  });
}

// ----- a long clip

/** What another speaker counts for beside a silence, in seconds of it. */
const ANOTHER_SPEAKER = 0.5;
/** A part is at least so much of the longest it may be, unless the clip ends. */
const LEAST_PART = 0.6;

/** What is said, in parts of at most `maxSec` that each end where somebody pauses, or another begins. */
export function partsOf(spoken: readonly Spoken[], maxSec: number): Spoken[][] {
  const parts: Spoken[][] = [];
  let rest = [...spoken];
  while (rest.length > 0) {
    const startSec = rest[0]?.fromSec ?? 0;
    const over = rest.findIndex(({ toSec }, i) => i > 0 && toSec - startSec > maxSec);
    if (over < 0) return [...parts, rest];
    let best = { end: over, rest: -1 };
    for (let end = over; end > 0; end--) {
      const [a, b] = [rest[end - 1], rest[end]];
      if (a === undefined || b === undefined) continue;
      if (end < over && a.toSec - startSec < maxSec * LEAST_PART) break;
      const pause = b.fromSec - a.toSec + (a.speaker === b.speaker ? 0 : ANOTHER_SPEAKER);
      if (pause > best.rest) best = { end, rest: pause };
    }
    parts.push(rest.slice(0, best.end));
    rest = rest.slice(best.end);
  }
  return parts;
}
