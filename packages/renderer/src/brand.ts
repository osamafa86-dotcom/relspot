import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { formatZodIssues } from "@relspot/core";
import sharp from "sharp";
import { z } from "zod";

export interface FontFace {
  /** Path of the font file, relative to the brand folder. */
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
  /** Tried before the fallbacks for characters the family lacks: what a job's own family stands in for. */
  before?: FontFamily;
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
  logo: {
    file: string;
    fileOnDark: string;
    /** How large each is drawn, against the width a template gives the logo. Absent: at that width. */
    scale?: number;
    scaleOnDark?: number;
  };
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

/** The font files a page can load, by their endings, as a stylesheet names them. */
const FONT_FORMATS: Record<string, string> = {
  ".woff2": "woff2",
  ".woff": "woff",
  ".ttf": "truetype",
  ".otf": "opentype",
};
/** The name of a font file a page can load. */
export const FONT_FILE = /\.(woff2|woff|ttf|otf)$/i;
const formatOf = (file: string): string | undefined => FONT_FORMATS[path.extname(file).toLowerCase()];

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

/** A file of a job's own brand: it lies beside the brand.json that names it. */
const ownFile = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,80}$/, {
  message: "must be the name of a file in the brand folder",
});
const ownFont = z.strictObject({
  file: ownFile.refine((f) => FONT_FILE.test(f), "must be a .ttf, .otf, .woff or .woff2 file"),
  weight: weight.optional(),
});
const ownLogo = ownFile.refine((f) => /\.(svg|png)$/i.test(f), "must be an .svg or .png file");

/** The brand.json of a job's own brand. What it leaves out is the built-in brand's. */
const jobBrandSchema = z.strictObject({
  name: brandSchema.shape.name,
  language: brandSchema.shape.language.optional(),
  colors: brandSchema.shape.colors.partial().default({}),
  fonts: z.strictObject({ heading: ownFont.optional(), body: ownFont.optional() }).default({}),
  logo: z.strictObject({ file: ownLogo, fileOnDark: ownLogo.optional() }).optional(),
});
export type JobBrand = z.input<typeof jobBrandSchema>;

function allFamilies(brand: Brand): FontFamily[] {
  const { heading, body, fallbacks } = brand.fonts;
  return [heading, body, heading.before, body.before, ...fallbacks].filter((one) => one !== undefined);
}

async function requirePlainFile(dir: string, relative: string, what: string): Promise<void> {
  const info = await lstat(path.join(dir, relative)).catch(() => undefined);
  if (!info) throw new BrandError(`${what} "${relative}" does not exist in the brand folder`);
  if (!info.isFile())
    throw new BrandError(`${what} "${relative}" must be a plain file, not a link or a folder`);
}

/** Reads the brand.json of a folder in the shape it has to have. */
async function readBrandFile<T>(dir: string, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path.join(dir, "brand.json"), "utf8"));
  } catch (error) {
    throw new BrandError(
      `brand.json could not be read from ${dir}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new BrandError(`brand.json: ${formatZodIssues(parsed.error).join("; ")}`);
  return parsed.data;
}

/** Loads and checks a brand folder. Throws BrandError saying what is wrong. */
export async function loadBrand(dir: string): Promise<Brand> {
  const brand = (await readBrandFile(dir, brandSchema)) as Brand;

  const fontFiles = new Set(allFamilies(brand).flatMap((f) => f.faces.map((face) => face.file)));
  for (const file of fontFiles) await requirePlainFile(dir, file, "font file");
  await requirePlainFile(dir, brand.logo.file, "logo");
  await requirePlainFile(dir, brand.logo.fileOnDark, "logo");
  return brand;
}

/** The shape of the logo the templates' logo widths are written for: the built-in brand's. */
const LOGO_SHAPE = 2348 / 1194;
/** How much higher than that logo another may stand: below it the templates' text begins. */
const LOGO_HEIGHT = 1.35;
const LOGO_WIDTH = 2.4;

/**
 * How large a logo of this shape is drawn, against the width a template gives its logo. Every
 * shape gets about the same area, so that a square logo does not tower over a wide one, nor a
 * long one shrink to a line.
 */
export function logoScale(width: number, height: number): number {
  const shape = width / height / LOGO_SHAPE;
  return Math.min(Math.sqrt(shape), LOGO_HEIGHT * shape, LOGO_WIDTH);
}

const shareOf = (percent: string | undefined): number =>
  percent === undefined ? 1 : Number.parseFloat(percent) / 100;

/**
 * The line of a family as it is drawn: how high it stands above the baseline and how far it
 * reaches below. A page's own typeface is set on the same line. Most Arabic typefaces ask for
 * lines of one and a half to almost two times their size, and the templates are drawn with
 * lines of about their size: every text would be found not to fit its box.
 */
function lineOf({ faces }: FontFamily): Pick<FontFace, "ascentOverride" | "descentOverride"> {
  const [face] = faces;
  if (face?.ascentOverride === undefined || face.descentOverride === undefined) return {};
  const drawn = (percent: string): string =>
    `${Math.round(shareOf(percent) * shareOf(face.sizeAdjust) * 10_000) / 100}%`;
  return { ascentOverride: drawn(face.ascentOverride), descentOverride: drawn(face.descentOverride) };
}

/** Where the files of a job's own brand are served, below those of the built-in brand. */
const OWN = "own/";

/**
 * Loads the brand in a job's own folder over the built-in one: what it says holds, and the rest
 * is the built-in's. A typeface of its own comes first and the built-in's follow it, for the
 * characters it lacks. Throws BrandError saying what is wrong.
 */
export async function loadJobBrand(dir: string, base: Brand): Promise<Brand> {
  const own = await readBrandFile(dir, jobBrandSchema);
  const role = async (
    font: { file: string; weight?: number | undefined } | undefined,
    family: string,
    instead: FontRole,
  ): Promise<FontRole> => {
    if (font === undefined) return instead;
    await requirePlainFile(dir, font.file, "font file");
    const { weight: usual } = instead;
    // One file stands for every weight: a template's own weights never make the browser thicken it.
    return {
      family,
      faces: [{ file: `${OWN}${font.file}`, weight: "1 1000", ...lineOf(instead) }],
      weight: font.weight ?? usual,
      stretch: "100%",
      before: { family: instead.family, faces: instead.faces },
    };
  };
  const scaleOf = async (file: string): Promise<number> => {
    await requirePlainFile(dir, file, "logo");
    try {
      const { width, height } = await sharp(path.join(dir, file)).metadata();
      return logoScale(width, height);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      throw new BrandError(`logo "${file}" is no picture that can be read: ${why}`);
    }
  };
  const { logo } = own;
  const onDark = logo?.fileOnDark ?? logo?.file;
  const colors = Object.fromEntries(Object.entries(own.colors).filter(([, value]) => value !== undefined));
  return {
    name: own.name,
    language: own.language ?? base.language,
    colors: { ...base.colors, ...colors },
    fonts: {
      heading: await role(own.fonts.heading, "Own Heading", base.fonts.heading),
      body: await role(own.fonts.body, "Own Body", base.fonts.body),
      fallbacks: base.fonts.fallbacks,
    },
    logo:
      logo === undefined || onDark === undefined
        ? base.logo
        : {
            file: `${OWN}${logo.file}`,
            fileOnDark: `${OWN}${onDark}`,
            scale: await scaleOf(logo.file),
            scaleOnDark: await scaleOf(onDark),
          },
  };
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
        `src: url("/brand/${face.file}") format("${formatOf(face.file) ?? "woff2"}");`,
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
    [
      ...new Set([
        role.family,
        ...(role.before === undefined ? [] : [role.before.family]),
        ...brand.fonts.fallbacks.map((f) => f.family),
      ]),
    ]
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
  // On the logos themselves: a template multiplies the width it gives its logo by this.
  const { scale, scaleOnDark } = brand.logo;
  if (scale !== undefined) rules.push(`[data-logo] { --logo-scale: ${scale.toFixed(4)}; }`);
  if (scaleOnDark !== undefined) {
    rules.push(`[data-logo="on-dark"] { --logo-scale: ${scaleOnDark.toFixed(4)}; }`);
  }
  return `${rules.join("\n\n")}\n`;
}
