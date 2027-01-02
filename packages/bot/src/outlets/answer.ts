import path from "node:path";
import type { KitReading } from "../renderer-port.ts";
import { palette } from "./colors.ts";
import { oneSpelling } from "./names.ts";
import {
  BRAND_COLORS,
  type BrandColor,
  NAME_MAX,
  type OutletProfile,
  outletProfileSchema,
} from "./profile.ts";
import type { OutletAnswer, OutletPart } from "./schemas.ts";

export type PictureReading = Extract<KitReading, { ok: true; kind: "picture" }>;
export type FontReading = Extract<KitReading, { ok: true; kind: "font" }>;

/** What an admin is told of the files and the colours of an identity. */
export type KitNotice =
  /** The logo has a ground of its own, which shows wherever it stands. */
  | { code: "logo_solid" }
  | { code: "logo_small"; width: number; height: number }
  /** A copy in white, or in black, was made of a logo of one colour. */
  | { code: "logo_white" }
  | { code: "logo_black" }
  /** It is dark, and cannot be seen on a dark picture. */
  | { code: "logo_dark" }
  | { code: "font_broken"; name: string | null }
  | { code: "font_lacks"; family: string; letters: "arabic" | "latin" | "turkish" }
  | { code: "picture_broken"; name: string | null }
  | { code: "file_lost"; name: string | null }
  | { code: "colors"; names: BrandColor[] }
  | { code: "alias_taken"; names: string[] };

/** What keeps an identity from being added: nobody said its name, another page has it, or there is no logo. */
export type Lack = "name" | "taken" | "logo";

export interface Settled {
  profile: OutletProfile;
  /** The answer as it was put right: what the next change starts from. */
  answer: OutletAnswer;
  /** The profile's files, each with where it lies in the folder they were read from. */
  files: Record<string, string>;
  /** What the typefaces are called, by file. */
  families: Record<string, string>;
  notices: KitNotice[];
  lacks: Lack[];
}

/** The name an identity has while nobody has said one: it is never kept under it. */
export const NAMELESS = "—";

const PARTS_OF: Record<OutletPart, readonly (keyof OutletAnswer)[]> = {
  name: ["name"],
  aliases: ["aliases"],
  language: ["language"],
  logo: ["logo", "logoOnDark"],
  colors: BRAND_COLORS,
  fonts: ["headingFont", "headingWeight", "bodyFont", "bodyWeight"],
  templates: ["templates"],
  sizes: ["sizes"],
  networks: ["networks"],
  headlineMax: ["headlineMax"],
  sourceRequired: ["sourceRequired"],
  banned: ["banned"],
  maxVideoSec: ["maxVideoSec"],
  signature: ["signature"],
  hashtags: ["hashtags"],
  subtitles: ["subtitles"],
  style: ["style"],
  notes: ["notes"],
};

const line = (text: string, max: number): string => text.replace(/\s+/g, " ").trim().slice(0, max).trim();
/** Each once, however it is spelled, and none that is empty. */
function eachOnce(words: readonly string[], max: number, most: number): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const word of words.map((text) => line(text, max))) {
    const key = oneSpelling(word);
    if (key === "" || seen.has(key)) continue;
    seen.add(key);
    kept.push(word);
  }
  return kept.slice(0, most);
}

const ARABIC_LETTERS = /^(ar|fa|ur|ku|ckb|ps|sd|ug)\b/;
const OTHER_LETTERS = /^(he|ru|uk|bg|sr|mk|el|zh|ja|ko|hi|bn|ta|te|th|ka|hy|am)\b/;

/**
 * Makes a profile of what a model answered, and keeps of it what can be held to: files that
 * were sent and can be read, templates there are, colours a text can be read on. What was put
 * right, and what is still lacking, is named.
 */
export function settleAnswer(
  raw: OutletAnswer,
  given: {
    readings: readonly KitReading[];
    /** The files as they were sent: under which name they lie in the input, and what their sender called them. */
    sent: readonly { id: string; file: string; name: string | null }[];
    /** The ids of the templates there are. */
    templates: readonly string[];
    /** The other outlets: no two go by one name. */
    others: readonly Named[];
    /** It is the identity the bot came with, which has a logo and colours of its own. */
    builtin: boolean;
    /** The identity before this change. */
    present?: OutletAnswer;
  },
): Settled {
  const { readings, sent, others, builtin, present } = given;
  const notices: KitNotice[] = [];
  const called = (id: string): string | null => sent.find((file) => file.id === id)?.name ?? null;
  for (const reading of readings) {
    if (reading.ok) continue;
    const isFont = /\.(ttf|otf|woff2?)$/i.test(sent.find((file) => file.id === reading.id)?.file ?? "");
    notices.push({ code: isFont ? "font_broken" : "picture_broken", name: called(reading.id) });
  }
  const pictures = new Map(
    readings.flatMap((one) => (one.ok && one.kind === "picture" ? [[one.id, one] as const] : [])),
  );
  const fonts = new Map(
    readings.flatMap((one) => (one.ok && one.kind === "font" ? [[one.id, one] as const] : [])),
  );
  const files: Record<string, string> = {};
  const families: Record<string, string> = {};

  // ----- the logo: a change that says nothing of it keeps it
  const logo = pictures.get(raw.logo) ?? pictures.get(present?.logo ?? "");
  const onDark = pictures.get(raw.logo === "" ? (present?.logoOnDark ?? "") : raw.logoOnDark);
  const logoFiles = logo === undefined ? null : layOutLogo(logo, onDark, files, notices);

  // ----- the typefaces
  const language = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(raw.language.trim()) ? raw.language.trim() : "";
  const weightOf = (weight: number): number => Math.min(1000, Math.max(1, Math.round(weight)));
  const fontOf = (id: string, weight: number, usual: number): { file: string; weight: number } | null => {
    const font = fonts.get(id);
    const source = sent.find((file) => file.id === id)?.file;
    if (font === undefined || source === undefined) return null;
    const file = `font-${id}${path.extname(source).toLowerCase()}`;
    files[file] = `input/${source}`;
    families[file] = font.family || (called(id) ?? "");
    return { file, weight: weight > 0 ? weightOf(weight) : usual };
  };
  const heading = fontOf(raw.headingFont, raw.headingWeight, 700);
  const body = fontOf(raw.bodyFont, raw.bodyWeight, 400);
  for (const id of new Set([heading && raw.headingFont, body && raw.bodyFont])) {
    const font = fonts.get(id ?? "");
    if (font === undefined) continue;
    const letters = ARABIC_LETTERS.test(language)
      ? "arabic"
      : language.startsWith("tr")
        ? "turkish"
        : language === "" || OTHER_LETTERS.test(language)
          ? undefined
          : "latin";
    if (letters !== undefined && !font[letters])
      notices.push({ code: "font_lacks", family: font.family, letters });
  }

  // ----- the colours
  const named = Object.fromEntries(
    BRAND_COLORS.map((name) => [name, raw[name]]).filter(([, text]) => text?.trim() !== ""),
  ) as Partial<Record<BrandColor, string>>;
  const { colors, changed } = palette(named, logo?.colors ?? [], !builtin);
  if (changed.length > 0) notices.push({ code: "colors", names: changed });

  // ----- the names
  const name = line(raw.name, NAME_MAX);
  const taken = takenBy(others);
  const aliases = eachOnce(raw.aliases, NAME_MAX, 12).filter(
    (alias) => oneSpelling(alias) !== oneSpelling(name),
  );
  const alsoTheirs = aliases.filter((alias) => taken.has(oneSpelling(alias)));
  if (alsoTheirs.length > 0) notices.push({ code: "alias_taken", names: alsoTheirs });

  const profile = outletProfileSchema.parse({
    name: oneSpelling(name) === "" ? NAMELESS : name,
    aliases: aliases.filter((alias) => !alsoTheirs.includes(alias)),
    language: language === "" ? null : language,
    colors,
    fonts: { heading, body },
    logo: logoFiles,
    templates: [...new Set(raw.templates)].filter((id) => given.templates.includes(id)),
    sizes: [...new Set(raw.sizes)],
    networks: [...new Set(raw.networks)],
    headlineMax: raw.headlineMax > 0 ? Math.min(400, Math.max(10, Math.round(raw.headlineMax))) : null,
    sourceRequired: raw.sourceRequired,
    banned: eachOnce(raw.banned, 60, 100),
    maxVideoSec: raw.maxVideoSec > 0 ? Math.min(86_400, Math.max(1, raw.maxVideoSec)) : null,
    notes: raw.notes.trim().slice(0, 3000).trim(),
    style: raw.style.trim().slice(0, 3000).trim(),
    hashtags: eachOnce(
      raw.hashtags.map(
        (tag) =>
          `#${tag
            .trim()
            .replace(/^#+/, "")
            .replace(/[^\p{L}\p{M}\p{N}_]+/gu, "_")
            .slice(0, 60)}`,
      ),
      61,
      10,
    ),
    signature: raw.signature.trim().slice(0, 300).trim(),
    subtitleLook: raw.subtitles || null,
  }) as OutletProfile;

  const lacks = lacksOf(profile, others, builtin);
  const answer: OutletAnswer = {
    ...answerOf(profile, (file) =>
      file.startsWith("font-")
        ? (/^font-(.+)\.\w+$/.exec(file)?.[1] ?? "")
        : file === "logo.png"
          ? (logo?.id ?? "")
          : (onDark?.id ?? ""),
    ),
    remarks: raw.remarks
      .map((remark) => line(remark, 300))
      .filter((remark) => remark !== "")
      .slice(0, 3),
  };
  const same = (part: OutletPart): boolean =>
    present !== undefined &&
    PARTS_OF[part].every((key) => JSON.stringify(present[key]) === JSON.stringify(answer[key]));
  // What was settled before and is as it was stays the admin's own.
  answer.said = [...new Set([...raw.said, ...(present?.said ?? []).filter(same)])];
  return { profile, answer, files, families, notices, lacks };
}

type Named = { name: string; aliases: readonly string[] };
const takenBy = (others: readonly Named[]): Set<string> =>
  new Set(others.flatMap((other) => [other.name, ...other.aliases].map(oneSpelling)));

/** What keeps this identity from being a page beside the others. */
export function lacksOf(profile: OutletProfile, others: readonly Named[], builtin: boolean): Lack[] {
  return [
    ...(profile.name === NAMELESS ? (["name"] as const) : []),
    ...(takenBy(others).has(oneSpelling(profile.name)) ? (["taken"] as const) : []),
    ...(profile.logo === null && !builtin ? (["logo"] as const) : []),
  ];
}

/** Lays the two forms of a logo out: for light grounds and for dark ones. */
function layOutLogo(
  logo: PictureReading,
  onDark: PictureReading | undefined,
  files: Record<string, string>,
  notices: KitNotice[],
): { file: string; fileOnDark: string } {
  const [light, dark] = ["logo.png", "logo-on-dark.png"];
  files[light] = logo.logo;
  if (!logo.transparent) notices.push({ code: "logo_solid" });
  if (Math.max(logo.width, logo.height) < 400) {
    notices.push({ code: "logo_small", width: logo.width, height: logo.height });
  }
  const second = (file: string): { file: string; fileOnDark: string } => {
    files[dark] = file;
    return { file: light, fileOnDark: dark };
  };
  if (onDark !== undefined && onDark.id !== logo.id) return second(onDark.logo);
  const { tone, plain, transparent, white, black } = logo;
  if (transparent && plain && tone === "dark" && white !== undefined) {
    notices.push({ code: "logo_white" });
    return second(white);
  }
  if (transparent && plain && tone === "light" && black !== undefined) {
    notices.push({ code: "logo_black" });
    files[light] = black;
    return second(logo.logo);
  }
  if (transparent && tone === "dark") notices.push({ code: "logo_dark" });
  return { file: light, fileOnDark: light };
}

/** A profile as a model would have answered it, its files named by these ids. Nothing of it counts as said. */
export function answerOf(profile: OutletProfile, idOf: (file: string) => string): OutletAnswer {
  const { colors, fonts, logo } = profile;
  const colorOf = (name: BrandColor): string => colors[name] ?? "";
  return {
    name: profile.name === NAMELESS ? "" : profile.name,
    aliases: profile.aliases,
    language: profile.language ?? "",
    primary: colorOf("primary"),
    onPrimary: colorOf("onPrimary"),
    accent: colorOf("accent"),
    onAccent: colorOf("onAccent"),
    background: colorOf("background"),
    text: colorOf("text"),
    muted: colorOf("muted"),
    headingFont: fonts.heading === null ? "" : idOf(fonts.heading.file),
    headingWeight: fonts.heading?.weight ?? 0,
    bodyFont: fonts.body === null ? "" : idOf(fonts.body.file),
    bodyWeight: fonts.body?.weight ?? 0,
    logo: logo === null ? "" : idOf(logo.file),
    logoOnDark: logo === null || logo.fileOnDark === logo.file ? "" : idOf(logo.fileOnDark),
    templates: profile.templates,
    sizes: profile.sizes,
    networks: profile.networks as OutletAnswer["networks"],
    headlineMax: profile.headlineMax ?? 0,
    sourceRequired: profile.sourceRequired,
    banned: profile.banned,
    maxVideoSec: profile.maxVideoSec ?? 0,
    notes: profile.notes,
    style: profile.style,
    hashtags: profile.hashtags,
    signature: profile.signature,
    subtitles: profile.subtitleLook ?? "",
    said: [],
    remarks: [],
  };
}
