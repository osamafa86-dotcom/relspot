import { SIZE_IDS, SUBTITLE_LOOKS } from "@relspot/core";
import { z } from "zod";
import { PLATFORMS } from "../platforms.ts";

/** The colours a page's designs take from its brand. */
export const BRAND_COLORS = [
  "primary",
  "onPrimary",
  "accent",
  "onAccent",
  "background",
  "text",
  "muted",
] as const;
export type BrandColor = (typeof BRAND_COLORS)[number];

const line = (max: number) => z.string().trim().min(1).max(max);
const color = z.string().regex(/^#[0-9A-Fa-f]{6}$/, "must be a colour like #0A7A4B");
const fileName = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,60}$/, "must be the name of one of its files");
const font = z.strictObject({ file: fileName, weight: z.int().min(1).max(1000) });

/** The longest name of an outlet: it stands on buttons and at the head of every card. */
export const NAME_MAX = 40;

/**
 * What is known of a page the team publishes on, its "outlet": how it looks, what it holds to
 * and how it writes. Every part may be left out, and what is left out is as the bot does it
 * for everyone: an empty list and null both say "not set".
 */
export const outletProfileSchema = z.strictObject({
  name: line(NAME_MAX),
  /** Other names people call it by. */
  aliases: z.array(line(NAME_MAX)).max(12).default([]),
  /** The language everything of it is written in, whatever the editor's text is in. */
  language: z
    .string()
    .regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, 'must be a language like "ar"')
    .nullable()
    .default(null),
  colors: z
    .strictObject(
      Object.fromEntries(BRAND_COLORS.map((name) => [name, color.optional()])) as Record<
        BrandColor,
        z.ZodOptional<typeof color>
      >,
    )
    .default({}),
  fonts: z
    .strictObject({ heading: font.nullable().default(null), body: font.nullable().default(null) })
    .default({ heading: null, body: null }),
  logo: z.strictObject({ file: fileName, fileOnDark: fileName }).nullable().default(null),
  /** The templates it works in. None: any. */
  templates: z.array(z.string().min(1).max(80)).max(40).default([]),
  sizes: z.array(z.enum(SIZE_IDS)).max(SIZE_IDS.length).default([]),
  networks: z
    .array(z.enum(Object.keys(PLATFORMS) as [string, ...string[]]))
    .max(Object.keys(PLATFORMS).length)
    .default([]),
  /** The longest headline, in characters. */
  headlineMax: z.int().min(10).max(400).nullable().default(null),
  sourceRequired: z.boolean().default(false),
  banned: z.array(line(60)).max(100).default([]),
  /** The longest video, in seconds: only for a page that wants one. */
  maxVideoSec: z.number().min(1).max(86_400).nullable().default(null),
  /** What else it holds to, in words. */
  notes: z.string().trim().max(3000).default(""),
  /** How it writes, in words. */
  style: z.string().trim().max(3000).default(""),
  /** In every text of it, as they are written here. */
  hashtags: z
    .array(z.string().regex(/^#[\p{L}\p{M}\p{N}_]{1,60}$/u, "must be one hashtag"))
    .max(10)
    .default([]),
  signature: z.string().trim().max(300).default(""),
  /** How what is said in its clips is written under them. */
  subtitleLook: z.enum(SUBTITLE_LOOKS).nullable().default(null),
});

type Parsed = z.output<typeof outletProfileSchema>;
export type OutletProfile = Omit<Parsed, "colors"> & { colors: Partial<Record<BrandColor, string>> };

/** An outlet nothing is set for but its name: all of it is as the bot does for everyone. */
export const plainProfile = (name: string): OutletProfile =>
  outletProfileSchema.parse({ name }) as OutletProfile;

/** The files a profile names: its logos and its typefaces, each once. */
export function filesOf({ logo, fonts }: OutletProfile): string[] {
  const named = [logo?.file, logo?.fileOnDark, fonts.heading?.file, fonts.body?.file];
  return [...new Set(named.filter((file) => file !== undefined))];
}
