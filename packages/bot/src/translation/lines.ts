import type { SubtitleLook } from "@relspot/core";
import { oneSpelling } from "../outlets/names.ts";
import { writtenIn } from "./checks.ts";
import { halved, inLook, type Line, placeOfCue } from "./cues.ts";
import type { ClipLines, KeptLine } from "./schemas.ts";

export type { ClipLines, KeptLine };

/** A line with the number people call it by: through every clip of a request, from 1. */
export interface NumberedLine {
  no: number;
  /** The place of its clip among the clips, from 1. */
  clip: number;
  atSec: number;
  /** What is said while it stands. Empty for the second part of a line that was divided. */
  source: string;
  text: string;
  key?: string;
  speaker?: string;
}

/** What is to stand in a line. Nothing: the line goes. */
export interface LineChange {
  no: number;
  text: string;
  key?: string;
}

/** The lines as they stand in this look, one after the other. */
export function numberedLines(clips: readonly ClipLines[], look: SubtitleLook): NumberedLine[] {
  return clips
    .flatMap(({ lines }, index) =>
      inLook(lines, look).map(({ fromSec, source, text, key, speaker }) => ({
        clip: index + 1,
        atSec: fromSec,
        source,
        text,
        ...(key === undefined ? {} : { key }),
        ...(speaker === undefined ? {} : { speaker }),
      })),
    )
    .map((line, index) => ({ no: index + 1, ...line }));
}

/**
 * The lines with these changes, by the numbers they have in this look. A line nobody changed
 * stays as it is kept, so that the other look still has it whole.
 */
export function changedLines(
  clips: readonly ClipLines[],
  look: SubtitleLook,
  changes: readonly LineChange[],
): ClipLines[] {
  const wanted = new Map(changes.map((change) => [change.no, change]));
  let no = 0;
  return clips.map((clip): ClipLines => {
    const dropped = [...(clip.dropped ?? [])];
    const lines = clip.lines.flatMap((line): KeptLine[] => {
      const parts = inLook([line], look).map((part) => {
        no += 1;
        return { part, change: wanted.get(no) };
      });
      if (parts.every(({ change }) => change === undefined)) return [line];
      return parts.flatMap(({ part, change }): KeptLine[] => {
        const kept: KeptLine = { ...part, ...(line.was === undefined ? {} : { was: line.was }) };
        if (change === undefined) return [kept];
        const text = change.text.replace(/\s+/g, " ").trim();
        if (text === "") {
          if (part.of !== undefined) dropped.push(part.of);
          return [];
        }
        if (text === part.text) return [kept];
        const { key: _, ...rest } = kept;
        const key = change.key?.trim() ?? "";
        return [
          {
            ...rest,
            text,
            ...(key === "" || !text.endsWith(key) ? {} : { key }),
            was: line.was ?? part.text,
          },
        ];
      });
    });
    return { ...clip, lines, ...(dropped.length === 0 ? {} : { dropped }) };
  });
}

/** The number of the line a cue of this clip shows. Undefined: there is no such cue. */
export function lineOfCue(
  clips: readonly ClipLines[],
  look: SubtitleLook,
  mediaId: string | undefined,
  cueId: string,
): number | undefined {
  let before = 0;
  for (const clip of clips) {
    const shown = inLook(clip.lines, look);
    if (clip.mediaId === mediaId) {
      const place = placeOfCue(shown, cueId);
      return place === undefined ? undefined : before + place + 1;
    }
    before += shown.length;
  }
  return undefined;
}

/** The lines with each of these in two. Undefined: one of them is a single word. */
export function dividedLines(
  clips: readonly ClipLines[],
  look: SubtitleLook,
  nos: ReadonlySet<number>,
): ClipLines[] | undefined {
  let no = 0;
  let whole = false;
  const divided = clips.map((clip) => ({
    ...clip,
    lines: clip.lines.flatMap((line): KeptLine[] => {
      const parts = inLook([line], look).map((part) => {
        no += 1;
        return { part, tight: nos.has(no) };
      });
      if (parts.every(({ tight }) => !tight)) return [line];
      const was = line.was === undefined ? {} : { was: line.was };
      return parts.flatMap(({ part, tight }): KeptLine[] => {
        const halves = tight ? halved(part, look) : [part];
        if (halves === undefined) whole = true;
        return (halves ?? []).map((half) => ({ ...half, ...was }));
      });
    }),
  }));
  return whole ? undefined : divided;
}

const digits = (text: string): string =>
  text.replace(/[٠-٩۰-۹]/g, (digit) => String(digit.charCodeAt(0) % 16));
/** «السطر 3: …», «سطر رقم 3 …», "line 3: …". */
const CALLED = /^(?:(?:ال)?سطر|line|sat[ıi]r)\s*(?:رقم\s*)?#?(\d+)\s*[:：.)،,\-–—]*\s*(\S.*)$/iu;
/** "3. …" as the card has it. Two figures with a colon between them are a size. */
const BARE = /^(\d+)\s*[:：.)\-–—]\s*(?=[\p{L}"'«“(])(\S.*)$/u;

/** What each numbered line is to be, where the words name lines and say nothing else. */
export function linesSaid(words: string): { no: number; text: string }[] | undefined {
  const said = words
    .replace(/([:：])\s*\n\s*/g, "$1 ")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => {
      // Only the number is rewritten: the figures of a line stay as they were written.
      const head = /^\D*[\d٠-٩۰-۹]+/u.exec(line)?.[0] ?? "";
      const plain = digits(head) + line.slice(head.length);
      const [, no, text] = CALLED.exec(plain) ?? BARE.exec(plain) ?? [];
      return no === undefined || text === undefined ? undefined : { no: Number(no), text: text.trim() };
    });
  const found = said.filter((one) => one !== undefined);
  return found.length === 0 || found.length < said.length ? undefined : found;
}

const wordsOf = (text: string): string[] => oneSpelling(text).split(" ").filter(Boolean);
/** Of a line's words, so many are in what stands for it. */
const ALIKE = 0.5;

/** Whether words are to stand in a line as they are, and do not speak about it. */
export function isInWords(text: string, language: string, line: Pick<Line, "source" | "text">): boolean {
  const own = writtenIn(text, language);
  if (own === false) return false;
  // The speaker's own language, or one of the same letters: what is like the line stands for it.
  if (own === true && writtenIn(line.source, language) === false) return true;
  const [said, there] = [wordsOf(text), wordsOf(line.text)];
  const alike = said.filter((word) => there.includes(word)).length;
  return alike / Math.max(1, Math.min(said.length, there.length)) >= ALIKE;
}

/** A moment as a player shows it: 1:04. */
const at = (sec: number): string => {
  const whole = Math.max(0, Math.floor(sec));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};

/** Every line with what is said while it stands, for where a message is too short for them. */
export const linesAsFile = (lines: readonly NumberedLine[]): string =>
  `${lines
    .map(({ no, atSec, source, text, speaker }) =>
      [`${no}. ${at(atSec)}${speaker === undefined ? "" : ` · ${speaker}`}`, source, text]
        .filter((part) => part !== "")
        .join("\n"),
    )
    .join("\n\n")}\n`;
