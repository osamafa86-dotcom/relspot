import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { MediaItem } from "@relspot/core";
import type { Browser } from "playwright";
import sharp, { type Sharp } from "sharp";
import { FONT_FILE } from "./brand.ts";
import { mapLimited } from "./limited.ts";
import { locate, MediaError, prepareImage } from "./media.ts";
import type { RenderDeps } from "./render-image.ts";
import { attachRouter, ORIGIN } from "./resources.ts";

/** A file someone sent for an identity. `file` is relative to the folder's input. */
export interface KitFile {
  id: string;
  kind: "picture" | "font";
  file: string;
}

export interface KitColor {
  hex: string;
  /** The part of what is not see-through that has it, from 0 to 1. */
  share: number;
}

/** What was found in one of them. Paths are relative to the job folder. */
export type KitReading =
  | {
      id: string;
      ok: true;
      kind: "picture";
      /** As it came. */
      width: number;
      height: number;
      /** It has a see-through background. */
      transparent: boolean;
      /** Whether what is not see-through is all dark, all light, or neither. */
      tone: "dark" | "light" | "mixed";
      /** It is of one colour. */
      plain: boolean;
      /** Its colours, the largest first. */
      colors: KitColor[];
      /** A small copy to look at, on grey where it is see-through. */
      snapshot: string;
      /** The picture as a logo: a PNG, its see-through margins cut. */
      logo: string;
      /** The same shape in white and in black. Only of a see-through picture. */
      white?: string;
      black?: string;
    }
  | {
      id: string;
      ok: true;
      kind: "font";
      /** The name the typeface has in its file. */
      family: string;
      latin: boolean;
      turkish: boolean;
      arabic: boolean;
    }
  | { id: string; ok: false; message: string };

/** The longer edge of a logo: four times what the widest place of a template gives one. */
const LOGO_EDGE = 2400;
const SNAPSHOT_EDGE = 1024;
/** Colours are measured on a copy of this size. */
const MEASURED_EDGE = 320;
/** Below this a pixel is see-through, and from the second on it is the picture's own colour. */
const CLEAR = 32;
const SOLID = 200;
/** Colours closer than this are one: the same ink beside an edge, or after compression. */
const NEAR = 48;
const MOST_COLORS = 6;
const LEAST_SHARE = 0.015;

const hex = (rgb: readonly number[]): string =>
  `#${rgb.map((value) => Math.round(value).toString(16).padStart(2, "0")).join("")}`.toUpperCase();

/** How light a colour looks, from 0 to 1. */
function lightness(rgb: readonly number[]): number {
  const [r = 0, g = 0, b = 0] = rgb.map((value) => {
    const part = value / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

interface Measured {
  transparent: boolean;
  tone: "dark" | "light" | "mixed";
  plain: boolean;
  colors: KitColor[];
}

/** The colours of a picture and how much of it each covers. */
async function measure(picture: Sharp): Promise<Measured> {
  const { data, info } = await picture
    .resize({ width: MEASURED_EDGE, height: MEASURED_EDGE, fit: "inside", withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const alphaAt = (x: number, y: number): number => data[(y * info.width + x) * 4 + 3] ?? 255;
  const corners = [
    alphaAt(0, 0),
    alphaAt(info.width - 1, 0),
    alphaAt(0, info.height - 1),
    alphaAt(info.width - 1, info.height - 1),
  ].filter((alpha) => alpha < CLEAR).length;

  // Close colours fall into the same box first, and boxes that are close are then one.
  const boxes = new Map<number, { sum: [number, number, number]; count: number }>();
  let clear = 0;
  let solid = 0;
  let dark = 0;
  let light = 0;
  for (let at = 0; at < data.length; at += 4) {
    const [r = 0, g = 0, b = 0, alpha = 255] = data.subarray(at, at + 4);
    if (alpha < CLEAR) clear++;
    if (alpha < SOLID) continue;
    solid++;
    const bright = lightness([r, g, b]);
    if (bright < 0.18) dark++;
    else if (bright > 0.6) light++;
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const box = boxes.get(key) ?? { sum: [0, 0, 0], count: 0 };
    box.sum[0] += r;
    box.sum[1] += g;
    box.sum[2] += b;
    box.count++;
    boxes.set(key, box);
  }
  const groups: { rgb: number[]; count: number }[] = [];
  for (const { sum, count } of [...boxes.values()].sort((a, b) => b.count - a.count)) {
    const rgb = sum.map((total) => total / count);
    const known = groups.find(
      (group) => Math.hypot(...group.rgb.map((value, i) => value - (rgb[i] ?? 0))) < NEAR,
    );
    // The colour stays that of the largest box: edges do not water it down.
    if (known) known.count += count;
    else groups.push({ rgb, count });
  }
  const colors = groups
    .sort((a, b) => b.count - a.count)
    .map(({ rgb, count }) => ({ hex: hex(rgb), share: Math.round((count / Math.max(1, solid)) * 100) / 100 }))
    .filter(({ share }) => share >= LEAST_SHARE)
    .slice(0, MOST_COLORS);
  const pixels = info.width * info.height;
  return {
    transparent: corners >= 2 || clear / pixels > 0.03,
    tone: dark >= solid * 0.9 ? "dark" : light >= solid * 0.9 ? "light" : "mixed",
    plain: (colors[0]?.share ?? 0) >= 0.92,
    colors,
  };
}

/** A drawing in lines has no pixels of its own: it is drawn as large as a logo can be needed. */
async function drawn(source: string): Promise<Sharp> {
  const { width, height } = await sharp(source).metadata();
  const density = Math.min(4800, Math.max(72, (72 * LOGO_EDGE) / Math.max(width, height, 1)));
  return sharp(source, { density, limitInputPixels: false });
}

async function readPicture(
  deps: Pick<RenderDeps, "config">,
  jobDir: string,
  { id, file }: KitFile,
): Promise<KitReading> {
  const item: MediaItem = { id, kind: "image", file };
  const { config } = deps;
  const source = await locate(item, jobDir);
  const inLines = path.extname(file).toLowerCase() === ".svg";
  const prepared = inLines
    ? undefined
    : await prepareImage(item, jobDir, {
        maxEdge: config.maxInputEdge,
        maxPixels: config.maxInputPixels,
        timeoutMs: config.mediaTimeoutMs,
      });
  const open = async (): Promise<Sharp> =>
    prepared === undefined ? drawn(source) : sharp(prepared.file, { limitInputPixels: false });
  const { width, height } = prepared ?? (await sharp(source).metadata());

  const found = await measure(await open());
  const folder = "work/kit";
  await mkdir(path.join(jobDir, folder), { recursive: true });
  const write = (name: string): { relative: string; absolute: string } => {
    const relative = `${folder}/${id}-${name}`;
    return { relative, absolute: path.join(jobDir, relative) };
  };

  // Only see-through margins are cut: a background that was drawn belongs to the picture.
  let shape = await (await open()).png().toBuffer();
  if (found.transparent) {
    shape = await sharp(shape)
      .trim({ background: { r: 0, g: 0, b: 0, alpha: 0 }, threshold: 10 })
      .png()
      .toBuffer()
      .catch(() => shape);
  }
  const logo = write("logo.png");
  const fitted = sharp(shape)
    .resize({ width: LOGO_EDGE, height: LOGO_EDGE, fit: "inside", withoutEnlargement: true })
    .png();
  const cut = await fitted.toFile(logo.absolute);

  const snapshot = write("look.jpg");
  await sharp(logo.absolute)
    .resize({ width: SNAPSHOT_EDGE, height: SNAPSHOT_EDGE, fit: "inside", withoutEnlargement: true })
    .flatten({ background: found.transparent ? "#808080" : "#ffffff" })
    .jpeg({ quality: 84 })
    .toFile(snapshot.absolute);

  const reading: KitReading = {
    id,
    ok: true,
    kind: "picture",
    width,
    height,
    ...found,
    snapshot: snapshot.relative,
    logo: logo.relative,
  };
  if (!found.transparent) return reading;
  const alpha = await sharp(logo.absolute).extractChannel("alpha").toColourspace("b-w").raw().toBuffer();
  const inOneColor = async (name: string, background: string): Promise<string> => {
    const to = write(name);
    await sharp({ create: { width: cut.width, height: cut.height, channels: 3, background } })
      .joinChannel(alpha, { raw: { width: cut.width, height: cut.height, channels: 1 } })
      .png()
      .toFile(to.absolute);
    return to.relative;
  };
  return {
    ...reading,
    white: await inOneColor("white.png", "#ffffff"),
    black: await inOneColor("black.png", "#000000"),
  };
}

/** What a typeface is asked to draw, to see whether it has the letters of a language. */
const LETTERS = { latin: "Ag", turkish: "ğışİ", arabic: "ابجد" } as const;

async function readFont(
  browser: Browser,
  deps: Pick<RenderDeps, "config">,
  jobDir: string,
  { id, file }: KitFile,
): Promise<KitReading> {
  if (!FONT_FILE.test(file)) {
    return { id, ok: false, message: `"${file}" is no font file: .ttf, .otf, .woff and .woff2 can be read` };
  }
  const source = await locate({ id, kind: "image", file }, jobDir);
  const name = `font${path.extname(file).toLowerCase()}`;
  const html = `<!doctype html><meta charset="utf-8"><body style="font-family:Kit">${Object.entries(LETTERS)
    .map(([key, letters]) => `<p id="${key}">${letters}</p>`)
    .join("")}`;
  const context = await browser.newContext();
  try {
    await attachRouter(context, [
      {
        prefix: "/kit/",
        resolve: (rel) =>
          rel === "index.html"
            ? { body: html, contentType: "text/html; charset=utf-8" }
            : rel === name
              ? { file: source }
              : undefined,
      },
    ]);
    const page = await context.newPage();
    page.setDefaultTimeout(deps.config.pageTimeoutMs);
    await page.goto(`${ORIGIN}/kit/index.html`, { waitUntil: "load" });
    // The browser checks a font file through before it uses it: what it refuses is none.
    const loaded = await page.evaluate(
      `new FontFace("Kit", "url(/kit/${name})").load().then((face) => { document.fonts.add(face); void document.body.offsetHeight; return true; }, () => false)`,
    );
    if (loaded !== true) return { id, ok: false, message: `"${file}" holds no typeface that can be used` };
    const cdp = await context.newCDPSession(page);
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    const { root } = await cdp.send("DOM.getDocument");
    let family = "";
    const has = async (key: keyof typeof LETTERS): Promise<boolean> => {
      const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: `#${key}` });
      const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
      family ||= fonts.find((font) => font.isCustomFont)?.familyName ?? "";
      return fonts.length > 0 && fonts.every((font) => font.isCustomFont);
    };
    const latin = await has("latin");
    const turkish = await has("turkish");
    const arabic = await has("arabic");
    return { id, ok: true, kind: "font", family, latin, turkish, arabic };
  } finally {
    await context.close();
  }
}

/** So many files are read at once. */
const AT_ONCE = 3;

/**
 * Reads the logos, sample pictures and font files someone sent for an identity. In the order
 * given; a file that cannot be read is an answer among the others.
 */
export async function readKit(
  deps: Pick<RenderDeps, "pool" | "config">,
  jobDir: string,
  files: readonly KitFile[],
): Promise<KitReading[]> {
  return mapLimited([...files], AT_ONCE, async (file): Promise<KitReading> => {
    try {
      if (file.kind === "font") {
        return await deps.pool.run((browser) => readFont(browser, deps, jobDir, file), { urgent: true });
      }
      return await readPicture(deps, jobDir, file);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      if (error instanceof MediaError) return { id: file.id, ok: false, message: why };
      return { id: file.id, ok: false, message: `"${file.file}" could not be read: ${why}` };
    }
  });
}
