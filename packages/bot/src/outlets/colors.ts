import type { KitColor } from "@relspot/renderer";
import type { BrandColor } from "./profile.ts";

type Rgb = [number, number, number];

/** A colour as the profile writes it, from the ways people and models write one. */
export function hexOf(text: string): string | undefined {
  const written = text.trim();
  const short = /^#?([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(written);
  if (short !== null) {
    return `#${short
      .slice(1)
      .map((digit) => digit + digit)
      .join("")}`.toUpperCase();
  }
  const long = /^#?([0-9a-f]{6})$/i.exec(written);
  if (long !== null) return `#${long[1]}`.toUpperCase();
  const parts = /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})/i.exec(written)?.slice(1).map(Number);
  if (parts === undefined || parts.some((part) => part > 255)) return undefined;
  return inHex(parts as Rgb);
}

const inHex = (rgb: Rgb): string =>
  `#${rgb.map((part) => Math.round(part).toString(16).padStart(2, "0")).join("")}`.toUpperCase();
const rgbOf = (hex: string): Rgb =>
  [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)) as unknown as Rgb;

function lightness(hex: string): number {
  const [r, g, b] = rgbOf(hex).map((value) => {
    const part = value / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** How well one colour reads on another: 1 for not at all, 21 for black on white. */
export function contrast(a: string, b: string): number {
  const [dark, light] = [lightness(a), lightness(b)].sort((x, y) => x - y) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

/** Black or white, whichever reads better on this colour. */
export const readableOn = (ground: string): string =>
  contrast("#FFFFFF", ground) >= contrast("#000000", ground) ? "#FFFFFF" : "#000000";

const mixed = (a: string, b: string, part: number): string => {
  const [from, to] = [rgbOf(a), rgbOf(b)];
  return inHex(from.map((value, i) => value + ((to[i] ?? 0) - value) * part) as Rgb);
};

/** The colour as a ground for white text: the same hue, as dark as it has to be. */
function asGround(hex: string): string {
  for (let part = 0; part < 0.95; part += 0.05) {
    const darker = mixed(hex, "#000000", part);
    if (contrast(darker, "#FFFFFF") >= 11) return darker;
  }
  return "#111111";
}

/** How much of a colour there is in a colour: 0 for a grey. */
function vivid(hex: string): number {
  const rgb = rgbOf(hex);
  const most = Math.max(...rgb);
  return most === 0 ? 0 : (most - Math.min(...rgb)) / most;
}

/** Large letters are read from here on, and small print from a little more. */
const LARGE = 3;
const SMALL = 4.5;

/**
 * A page's colours out of what was given for them. A colour that a text cannot be read in is
 * replaced and named in `changed`. Once anything is given, all seven are set: beside the
 * page's own colours none of the bot's may stand. `completing` false: only what belongs to
 * a given colour is filled in, for the identity the bot came with.
 */
export function palette(
  given: Partial<Record<BrandColor, string>>,
  logo: readonly KitColor[],
  completing = true,
): { colors: Partial<Record<BrandColor, string>>; changed: BrandColor[] } {
  const colors: Partial<Record<BrandColor, string>> = {};
  const changed: BrandColor[] = [];
  for (const [name, text] of Object.entries(given) as [BrandColor, string][]) {
    const hex = hexOf(text);
    if (hex !== undefined) colors[name] = hex;
  }
  if (completing) {
    const own = logo
      .filter(({ hex, share }) => share >= 0.05 && vivid(hex) >= 0.3)
      .sort((a, b) => b.share * vivid(b.hex) - a.share * vivid(a.hex))[0]?.hex;
    const accent = colors.accent ?? colors.primary ?? own;
    if (accent !== undefined) {
      colors.accent = accent;
      colors.primary ??= asGround(accent);
      colors.background ??= "#FFFFFF";
    }
  }
  const reads = (name: BrandColor, ground: string | undefined, least: number, instead: string): void => {
    if (ground === undefined) return;
    const has = colors[name];
    if (has !== undefined && contrast(has, ground) >= least) return;
    if (has !== undefined) changed.push(name);
    colors[name] = instead;
  };
  const { primary, accent, background } = colors;
  if (primary !== undefined) reads("onPrimary", primary, SMALL, readableOn(primary));
  if (accent !== undefined) reads("onAccent", accent, LARGE, readableOn(accent));
  if (background !== undefined) {
    reads("text", background, SMALL, readableOn(background) === "#FFFFFF" ? "#FFFFFF" : "#111111");
    reads("muted", background, LARGE, mixed(colors.text ?? "#111111", background, 0.35));
  }
  return { colors, changed };
}
