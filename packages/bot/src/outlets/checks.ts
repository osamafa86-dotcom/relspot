import type { TemplateManifest } from "@relspot/core";
import type { Draft } from "../claude/schemas.ts";
import type { Platform } from "../platforms.ts";
import { outletsNamedIn } from "./names.ts";
import type { OutletProfile } from "./profile.ts";

/** What a design has against what its outlet holds to, for the people who judge the preview. */
export type OutletNotice =
  | { code: "banned"; words: string[] }
  | { code: "long"; chars: number; max: number }
  | { code: "source" }
  | { code: "length"; sec: number; max: number }
  | { code: "translated"; language: string };

const ARABIC = /^[\u0600-\u06ff]/;

/** The banned words a text has, as whole words: however they are spelled, and with what Arabic writes onto them. */
export function bannedIn(text: string, banned: readonly string[]): string[] {
  const found = outletsNamedIn(
    text,
    banned.map((name, id) => ({
      id,
      name,
      aliases: ARABIC.test(name) && !name.startsWith("ال") ? [`ال${name}`] : [],
    })),
  );
  return found.sort((a, b) => a - b).map((id) => banned[id] as string);
}

const bannedProblem = (words: string[]): string =>
  `it uses words this outlet never uses: ${words.map((word) => `"${word}"`).join(", ")}. Say the same without them`;

/** The fields a template's headline is read from: its own, and the one that goes on from it. */
export function headlineFields(manifest: TemplateManifest): string[] {
  const texts = manifest.fields.filter((def) => def.type === "text");
  const main = texts.find((def) => /headline|title/i.test(def.key));
  return texts
    .filter((def) => main !== undefined && (def === main || def.splitFrom === main.key))
    .map((def) => def.key);
}

/** A design's headline as its reader takes it in. */
function headlineOf(draft: Draft, manifest: TemplateManifest): string {
  return headlineFields(manifest)
    .map((key) => draft.fields.find((entry) => entry.key === key)?.value.trim() ?? "")
    .filter((value) => value !== "")
    .join(" ");
}

/**
 * What a draft has against what its outlet holds to. `correct`: what the model can put right,
 * in its words. `notices`: the same and what it cannot, for whoever judges the preview.
 */
export function draftProblems(
  profile: OutletProfile,
  draft: Draft,
  manifest: TemplateManifest,
): { correct: string[]; notices: OutletNotice[] } {
  const correct: string[] = [];
  const notices: OutletNotice[] = [];
  const written = [
    ...draft.fields,
    ...draft.slideFields.flatMap((slide) => slide.fields),
    ...(draft.cut?.scenes ?? []).flatMap(({ text }) =>
      text === undefined ? [] : [{ value: text.text }, { value: text.detail ?? "" }],
    ),
  ].map((entry) => entry.value);
  // Each text by itself: a word is not made of the end of one and the beginning of the next.
  const words = [...new Set(written.flatMap((text) => bannedIn(text, profile.banned)))];
  if (words.length > 0) {
    correct.push(bannedProblem(words));
    notices.push({ code: "banned", words });
  }
  const { headlineMax, language } = profile;
  const chars = [...headlineOf(draft, manifest)].length;
  if (headlineMax !== null && chars > headlineMax) {
    correct.push(
      `the headline is ${chars} characters long together with the field that continues it; this outlet's may be ${headlineMax} at most. Shorten it and keep its meaning`,
    );
    notices.push({ code: "long", chars, max: headlineMax });
  }
  if (profile.sourceRequired) {
    const place = manifest.fields.some((def) => def.key === "source");
    const named = draft.fields.some((entry) => entry.key === "source" && entry.value.trim() !== "");
    if (place && !named) {
      correct.push(
        'this outlet names the source of every story and the field "source" is empty. When the editor\'s text names the source, write it there; when it names none, return the draft as it was',
      );
    }
    if (!named) notices.push({ code: "source" });
  }
  const from = draft.language.split("-")[0]?.toLowerCase();
  // The stories of a montage are still written in the page's language at once.
  const told =
    draft.cut !== undefined && language !== null && from !== language.split("-")[0]?.toLowerCase()
      ? language
      : undefined;
  const to =
    draft.translation?.to ?? draft.subtitles?.find((clip) => clip.from !== clip.language)?.language ?? told;
  if (to !== undefined) notices.push({ code: "translated", language: to });
  return { correct, notices };
}

/** What a post has against what its outlet holds to. */
export function textProblems(profile: OutletProfile, text: string): { correct: string[]; banned: string[] } {
  const banned = bannedIn(text, profile.banned);
  return { correct: banned.length > 0 ? [bannedProblem(banned)] : [], banned };
}

/**
 * What ends the outlet's posts on this network: its signature, and its hashtags in a line of
 * their own. Where the two would take more than half of what a post may hold, the hashtags
 * alone; where these would too, nothing.
 */
function endOf({ signature, hashtags }: OutletProfile, network: Platform): string[] {
  const tags = hashtags.join(" ");
  const ends = [[signature, tags], [tags], []].map((lines) => lines.filter((line) => line !== ""));
  return ends.find((lines) => network.count(lines.join("\n")) <= network.maxChars / 2) ?? [];
}

/** How long a text may be there before what the program adds to it. */
export function roomFor(profile: OutletProfile, network: Platform): number {
  const end = endOf(profile, network);
  return end.length === 0 ? network.maxChars : network.maxChars - network.count(`\n\n${end.join("\n")}`);
}

const holds = (text: string, hashtag: string): boolean =>
  new RegExp(`${hashtag}(?![\\p{L}\\p{M}\\p{N}_])`, "iu").test(text);

/** A post as it goes out: the text, then the outlet's signature and those of its hashtags the text has not. */
export function withEnd(profile: OutletProfile, text: string, network: Platform): string {
  const end = endOf(profile, network);
  const { signature } = profile;
  let body = text.trim();
  // Written though it was not to be.
  if (end.includes(signature) && body.endsWith(signature)) body = body.slice(0, -signature.length).trimEnd();
  const tags = profile.hashtags.filter((hashtag) => !holds(body, hashtag)).join(" ");
  const lines = end.map((line) => (line === signature ? line : tags)).filter((line) => line !== "");
  return lines.length === 0 ? body : `${body}\n\n${lines.join("\n")}`;
}
