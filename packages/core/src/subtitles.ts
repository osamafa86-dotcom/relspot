import { z } from "zod";

/**
 * How subtitles look. `line`: one or two lines that are written out behind a bar in the
 * brand's colour. `headline`: a small line, and what matters most under it in capitals.
 */
export const SUBTITLE_LOOKS = ["line", "headline"] as const;
export type SubtitleLook = (typeof SUBTITLE_LOOKS)[number];

/** One text at the foot of a clip, and when it stands there, in seconds of the clip. */
export interface Cue {
  id: string;
  fromSec: number;
  toSec: number;
  text: string;
  /** The last words of the text, which matter most. Only the look `headline` sets them apart. */
  key?: string | undefined;
  /** Who speaks, as it stands above the text. */
  speaker?: string | undefined;
}

/** What a clip's people say, in the order it is said. */
export interface Subtitles {
  look: SubtitleLook;
  cues: Cue[];
}

/** What a template that shows subtitles says of them. */
export interface SubtitleRules {
  /** Until this second something of the template's own stands where they go, and they stand above it. */
  raisedUntilSec?: number | undefined;
  /** It is made for clips with subtitles: it is not offered for anything else. */
  only?: true | undefined;
}

const words = z.string().trim().min(1, "must hold a word");
const cueSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "must be a short lowercase id like c12"),
  fromSec: z.number().min(0),
  toSec: z.number().min(0),
  text: words,
  key: words.optional(),
  speaker: words.optional(),
});

/** One cue at a time, in the order of their times. Checked by `subtitleIssues` too. */
export const subtitlesSchema = z.strictObject({
  look: z.enum(SUBTITLE_LOOKS),
  cues: z.array(cueSchema).min(1),
});

/** Two times this close are one: they come from sums of fractions. */
const SAME_SEC = 1e-6;

/** What a cue's text is made of: what leads to its key, and the key. Without a key, the text is the key. */
export function cueParts({ text, key }: Pick<Cue, "text" | "key">): { lead: string; key: string } {
  const whole = text.trim();
  if (key === undefined) return { lead: "", key: whole };
  return { lead: whole.slice(0, whole.length - key.length).trim(), key };
}

/** What is wrong with subtitles whose shape is right. */
export function subtitleIssues({ cues }: Subtitles): string[] {
  const issues: string[] = [];
  const seen = new Set<string>();
  let endSec = 0;
  cues.forEach((cue, index) => {
    const at = `cues.${index}`;
    if (seen.has(cue.id)) issues.push(`${at}.id: duplicate id "${cue.id}"`);
    seen.add(cue.id);
    if (cue.toSec <= cue.fromSec) issues.push(`${at}.toSec: a cue ends after it begins`);
    else if (cue.fromSec < endSec - SAME_SEC) {
      issues.push(`${at}.fromSec: begins at ${cue.fromSec}, before the one before it ends at ${endSec}`);
    }
    if (cue.key !== undefined) {
      const text = cue.text.trim();
      const before = text.charAt(text.length - cue.key.length - 1);
      if (!text.endsWith(cue.key)) issues.push(`${at}.key: "${cue.key}" is not the end of its text`);
      else if (/[\p{L}\p{N}\p{M}]/u.test(before)) {
        issues.push(`${at}.key: "${cue.key}" begins inside a word`);
      }
    }
    endSec = Math.max(endSec, cue.toSec);
  });
  return issues;
}

/** A moment as an SRT file writes it: 00:01:02,500. */
function srtTime(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  const part = (value: number, size: number): string => String(value).padStart(size, "0");
  const clock = [ms / 3_600_000, (ms / 60_000) % 60, (ms / 1000) % 60].map((v) => part(Math.floor(v), 2));
  return `${clock.join(":")},${part(ms % 1000, 3)}`;
}

/** The cues as an SRT file, which every player and every network takes. */
export const srtOf = (cues: readonly Pick<Cue, "fromSec" | "toSec" | "text">[]): string =>
  cues
    .map(
      ({ fromSec, toSec, text }, index) =>
        `${index + 1}\n${srtTime(fromSec)} --> ${srtTime(toSec)}\n${text.trim().replace(/\n\s*\n/g, "\n")}\n`,
    )
    .join("\n");
