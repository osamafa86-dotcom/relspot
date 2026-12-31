import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { formatZodIssues } from "@relspot/core";
import { z } from "zod";

export interface FontFace {
  /** Path of the .woff2 file, relative to the brand folder. */
  file: string;
  /** One weight (700), or the range a variable font covers ("100 900"). */
  weight: number | string;
  /** The width range a variable font covers, for example "62% 125%". */
  stretch?: string;
  /**
   * The scale the face is drawn at ("109.8%"): it lets a typeface with small letters fill
   * the sizes the templates are written in.
   */
  sizeAdjust?: string;
  /** The height above and below the baseline a line of the face takes, of its drawn size. */
  ascentOverride?: string;
  descentOverride?: string;
  unicodeRange?: string;
}

export interface FontFamily {
  family: string;
  faces: FontFace[];
}

/** A family together with the weight and width the brand sets it in. */
export interface FontRole extends FontFamily {
  weight: number;
  stretch: string;
}

export interface Brand {
  name: string;
  /** BCP-47 tag of the language the brand publishes in. A piece may override it. */
  language: string;
  colors: {
    primary: string;
    onPrimary: string;
    accent: string;
    onAccent: string;
    background: string;
    text: string;
    muted: string;
  };
  fonts: {
    heading: FontRole;
    body: FontRole;
    /** Families tried, in order, for characters the main families lack (other scripts, emoji). */
    fallbacks: FontFamily[];
  };
  /** Logo files, relative to the brand folder: one for light backgrounds, one for dark. */
  logo: { file: string; fileOnDark: string };
}

export class BrandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrandError";
  }
}

// Every string below ends up inside the generated stylesheet, so each is held to a shape
// that cannot close a declaration or a rule.
const color = z.string().regex(/^#[0-9A-Fa-f]{6}$/, "must be a colour written as #RRGGBB");
const family = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/, "must be a plain font family name");
const relativeFile = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/, {
  message: "must be a path inside the brand folder",
});
const percent = /(?:[1-9]\d{0,2})%/;
const stretchRange = z
  .string()
  .regex(new RegExp(`^${percent.source}( ${percent.source})?$`), "must be a width like 100% or 62% 125%");
const share = z.string().regex(/^\d{1,3}(\.\d{1,2})?%$/, "must be a percentage like 109.8%");
const unicodeRange = z
  .string()
  .regex(
    /^U\+[0-9A-Fa-f?]{1,6}(-[0-9A-Fa-f]{1,6})?(,\s*U\+[0-9A-Fa-f?]{1,6}(-[0-9A-Fa-f]{1,6})?)*$/,
    "must be a list of ranges like U+20-7E, U+A0",
  );
const weight = z.number().int().min(1).max(1000);

const faceSchema = z.strictObject({
  file: relativeFile.refine((f) => f.toLowerCase().endsWith(".woff2"), "must be a .woff2 file"),
  weight: z.union([weight, z.string().regex(/^[1-9]\d{0,3} [1-9]\d{0,3}$/, "must be a range like 100 900")]),
  stretch: stretchRange.optional(),
  sizeAdjust: share.optional(),
  ascentOverride: share.optional(),
  descentOverride: share.optional(),
  unicodeRange: unicodeRange.optional(),
});
const familySchema = z.strictObject({ family, faces: z.array(faceSchema).min(1) });
const roleSchema = (defaultWeight: number) =>
  z.strictObject({
    family,
    faces: z.array(faceSchema).min(1),
    weight: weight.default(defaultWeight),
    stretch: z
      .string()
      .regex(new RegExp(`^${percent.source}$`), "must be a width like 62%")
      .default("100%"),
  });
const logoFile = relativeFile.refine((f) => /\.(svg|png)$/i.test(f), "must be an .svg or .png file");

const brandSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  language: z
    .string()
    .regex(/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/, "must be a language tag like tr or ar-SA"),
  colors: z.strictObject({
    primary: color,
    onPrimary: color,
    accent: color,
    onAccent: color,
    background: color,
    text: color,
    muted: color,
  }),
  fonts: z.strictObject({
    heading: roleSchema(700),
    body: roleSchema(400),
    fallbacks: z.array(familySchema).max(8).default([]),
  }),
  logo: z.strictObject({ file: logoFile, fileOnDark: logoFile }),
});

function allFamilies(brand: Brand): FontFamily[] {
  return [brand.fonts.heading, brand.fonts.body, ...brand.fonts.fallbacks];
}

async function requirePlainFile(dir: string, relative: string, what: string): Promise<void> {
  const info = await lstat(path.join(dir, relative)).catch(() => undefined);
  if (!info) throw new BrandError(`${what} "${relative}" does not exist in the brand folder`);
  if (!info.isFile())
    throw new BrandError(`${what} "${relative}" must be a plain file, not a link or a folder`);
}

/** Loads and checks a brand folder. Throws BrandError saying what is wrong. */
export async function loadBrand(dir: string): Promise<Brand> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path.join(dir, "brand.json"), "utf8"));
  } catch (error) {
    throw new BrandError(
      `brand.json could not be read from ${dir}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = brandSchema.safeParse(raw);
  if (!parsed.success) throw new BrandError(`brand.json: ${formatZodIssues(parsed.error).join("; ")}`);
  const brand: Brand = parsed.data as Brand;

  const fontFiles = new Set(allFamilies(brand).flatMap((f) => f.faces.map((face) => face.file)));
  for (const file of fontFiles) await requirePlainFile(dir, file, "font file");
  await requirePlainFile(dir, brand.logo.file, "logo");
  await requirePlainFile(dir, brand.logo.fileOnDark, "logo");
  return brand;
}

const kebab = (name: string) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

/**
 * The stylesheet every template receives: the brand's fonts, and its colours and
 * font stacks as CSS variables. Font files are served under /brand/.
 */
export function brandCss(brand: Brand): string {
  const rules: string[] = [];
  const declared = new Set<string>();
  for (const { family: name, faces } of allFamilies(brand)) {
    for (const face of faces) {
      const key = `${name}|${face.file}`;
      if (declared.has(key)) continue;
      declared.add(key);
      const lines = [
        `font-family: "${name}";`,
        `src: url("/brand/${face.file}") format("woff2");`,
        `font-weight: ${face.weight};`,
        "font-style: normal;",
        "font-display: block;",
      ];
      if (face.stretch) lines.push(`font-stretch: ${face.stretch};`);
      if (face.sizeAdjust) lines.push(`size-adjust: ${face.sizeAdjust};`);
      if (face.ascentOverride) lines.push(`ascent-override: ${face.ascentOverride};`);
      if (face.descentOverride) lines.push(`descent-override: ${face.descentOverride};`);
      if (face.unicodeRange) lines.push(`unicode-range: ${face.unicodeRange};`);
      rules.push(`@font-face {\n  ${lines.join("\n  ")}\n}`);
    }
  }

  const stack = (role: FontRole) =>
    [...new Set([role.family, ...brand.fonts.fallbacks.map((f) => f.family)])]
      .map((f) => `"${f}"`)
      .join(", ");
  const vars = [
    ...Object.entries(brand.colors).map(([name, value]) => `--brand-${kebab(name)}: ${value};`),
    `--font-heading: ${stack(brand.fonts.heading)};`,
    `--font-heading-weight: ${brand.fonts.heading.weight};`,
    `--font-heading-stretch: ${brand.fonts.heading.stretch};`,
    `--font-body: ${stack(brand.fonts.body)};`,
    `--font-body-weight: ${brand.fonts.body.weight};`,
    `--font-body-stretch: ${brand.fonts.body.stretch};`,
  ];
  rules.push(`:root {\n  ${vars.join("\n  ")}\n}`);
  return `${rules.join("\n\n")}\n`;
}
