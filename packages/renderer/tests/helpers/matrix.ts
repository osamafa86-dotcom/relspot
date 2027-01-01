import { readFileSync } from "node:fs";
import path from "node:path";
import {
  type Cut,
  type FieldValue,
  type MediaItem,
  type MediaPlacement,
  type Piece,
  parseManifest,
  type SizeId,
  type Subtitles,
  validatePiece,
} from "@relspot/core";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import type { Look } from "../../src/look.ts";
import type { PreparedMedia } from "../../src/media.ts";
import { type OpenedPage, openTemplatePage } from "../../src/page.ts";
import { buildPageData, pageFiles, type RenderDeps } from "../../src/render-image.ts";
import { makeDeps } from "./deps.ts";
import { makeImage } from "./images.ts";
import { repoTemplates } from "./paths.ts";
import { tempDir } from "./temp.ts";

/** Texts that stress a layout in different ways. */
export const TEXT = {
  arShort: "انطلاق أعمال القمة في العاصمة",
  tr: "Şehirde yeni dönem: İstanbul'da ulaşım ağı genişliyor",
  latin: "City council approves the new transport plan",
  /** Emoji, digits, diacritics, Arabic and Latin in one line. */
  mixed: "عاجل 🔴 القمّة الـ33: Summit 2026 يبدأ غدًا بمشاركة 22 دولة",
};

/** Text of exactly `graphemes` characters: words of 2 to 7 copies of `char`, separated by spaces. */
export function fill(char: string, graphemes: number): string {
  const lengths = [5, 3, 7, 2, 6, 4];
  const words: string[] = [];
  let total = 0;
  for (let i = 0; total < graphemes; i++) {
    const word = char.repeat(lengths[i % lengths.length] ?? 4);
    words.push(word);
    total += word.length / char.length + (i > 0 ? 1 : 0);
  }
  const letters = Array.from(words.join(" ")).slice(0, graphemes * (char.length || 1));
  // The cut can leave a space, or a lone letter after one, at the end.
  const last = letters.length - 1;
  if (letters[last] === " ") letters[last] = char;
  else if (letters[last - 1] === " ") letters[last - 1] = char;
  return letters.join("");
}

const SHAPES = {
  landscape: [3000, 2000],
  portrait: [2000, 3000],
  square: [2400, 2400],
  tiny: [200, 200],
} as const;
export type Shape = keyof typeof SHAPES;

export interface FitCase {
  name: string;
  fields: Record<string, FieldValue>;
  /** The shape of the picture to put in each slot. */
  media?: Record<string, Shape>;
  /** The language of the text; the brand's language when left out. */
  lang?: string;
  fit?: MediaPlacement["fit"];
  /** The piece carries its picture and the brand, and no text. */
  identityOnly?: boolean;
  /** Every picture is of this one colour, in place of the test picture. Over a clip: the colour of each moment of it. */
  paint?: string | string[];
  /** What is said in the clip. */
  subtitles?: Subtitles;
}

export interface TemplateHarness {
  deps(): RenderDeps;
  /**
   * Opens the template with the case's content. The caller closes the page. With a `clip`,
   * every slot holds a clip of that length and the page is the layer drawn over it: of the
   * cut, when one is given, and as the still of its preview when that is asked for.
   */
  open(
    c: Omit<FitCase, "name">,
    size: SizeId,
    clip?: { duration: number; cut?: Cut; still?: boolean },
  ): Promise<OpenedPage>;
}

/** Sets up what a test file needs to open one of the repository's templates. */
export function templateHarness(templateId: string): TemplateHarness {
  let deps: RenderDeps;
  let dir: string;
  const pictures = new Map<Shape, PreparedMedia>();

  beforeAll(async () => {
    deps = await makeDeps({ concurrency: 4, extraRoots: [repoTemplates] });
    dir = await tempDir();
  });

  async function picture(shape: Shape, paint?: string): Promise<PreparedMedia> {
    if (paint !== undefined) {
      const [width, height] = SHAPES[shape];
      const file = path.join(dir, `${shape}-${paint.replace(/\W/g, "")}.png`);
      await sharp({ create: { width, height, channels: 3, background: paint } }).toFile(file);
      return { id: shape, kind: "image", file, width, height };
    }
    let made = pictures.get(shape);
    if (!made) {
      const [width, height] = SHAPES[shape];
      const file = path.join(dir, `${shape}.jpg`);
      await makeImage(file, width, height);
      made = { id: shape, kind: "image", file, width, height };
      pictures.set(shape, made);
    }
    return made;
  }

  /** A clip of the shape: the page never opens it, the footage is laid under the page afterwards. */
  const footage = (shape: Shape, durationSec: number, cut?: Cut): PreparedMedia => {
    const [width, height] = SHAPES[shape];
    return {
      id: shape,
      kind: "video",
      file: path.join(dir, `${shape}.mp4`),
      width,
      height,
      durationSec,
      fps: { num: 30, den: 1 },
      hasAudio: false,
      hdr: false,
      matrix: "bt709",
      ...(cut === undefined ? {} : { from: { cut, sources: new Map() } }),
    };
  };

  /** The moments of a clip side by side, each of one colour. */
  async function look(paints: string[]): Promise<Look> {
    const file = path.join(dir, `look-${paints.join("-").replace(/[^\w-]/g, "")}.png`);
    const moment = (background: string) => ({
      create: { width: 90, height: 160, channels: 3 as const, background },
    });
    await sharp({ create: { width: 90 * paints.length, height: 160, channels: 3, background: "black" } })
      .composite(paints.map((paint, i) => ({ input: moment(paint), left: 90 * i, top: 0 })))
      .toFile(file);
    return { file, frames: paints.length };
  }

  return {
    deps: () => deps,
    async open(c, size, clip) {
      const template = deps.catalog.get(templateId);
      if (!template) throw new Error(`there is no template "${templateId}"`);
      const media: PreparedMedia[] = [];
      const placed: Piece["media"] = {};
      for (const [slot, shape] of Object.entries(c.media ?? {})) {
        const paint = typeof c.paint === "string" ? c.paint : undefined;
        const item = clip ? footage(shape, clip.duration, clip.cut) : await picture(shape, paint);
        if (!media.includes(item)) media.push(item);
        placed[slot] = [{ mediaId: item.id, ...(c.fit ? { fit: c.fit } : {}) }];
      }
      const piece: Piece = {
        id: "case",
        templateId,
        ...(c.lang ? { lang: c.lang } : {}),
        ...(c.identityOnly ? { identityOnly: true } : {}),
        fields: c.fields,
        ...(c.subtitles === undefined ? {} : { subtitles: c.subtitles }),
        media: placed,
        sizes: [size],
      };
      const items: MediaItem[] = media.map((m) => ({ id: m.id, kind: m.kind, file: path.basename(m.file) }));
      expect(validatePiece(piece, template.manifest, items)).toEqual([]);
      const seen = clip && c.paint !== undefined ? await look([c.paint].flat()) : undefined;
      const how = clip
        ? {
            mode: "overlay" as const,
            ...(clip.still === true ? {} : { clipSec: clip.duration }),
            ...(seen === undefined ? {} : { look: seen }),
          }
        : {};
      return deps.pool.run((browser) =>
        openTemplatePage(browser, {
          template,
          brand: deps.brand,
          brandDir: deps.config.brandDir,
          sharedDir: deps.config.sharedDir,
          data: buildPageData(template, deps.brand, piece, size, media, how),
          mediaFiles: pageFiles(media, seen),
          scale: 1,
          timeoutMs: deps.config.pageTimeoutMs,
        }),
      );
    },
  };
}

/**
 * Registers one test for every case at every size the template lists. Each
 * checks that the content is valid for the template, that all text fits, that
 * the page loaded only its own files, that the brand's fonts drew every character,
 * and that no text element was left empty.
 */
export function expectTemplateFits(templateId: string, cases: FitCase[]): void {
  const file = path.join(repoTemplates, templateId, "template.json");
  const manifest = parseManifest(JSON.parse(readFileSync(file, "utf8")));
  describe(`template "${templateId}" holds its content`, () => {
    const harness = templateHarness(templateId);
    for (const c of cases) {
      for (const size of manifest.sizes) {
        it(`${c.name} at ${size}`, async () => {
          const opened = await harness.open(c, size);
          try {
            expect(opened.report.overflow).toEqual([]);
            expect(opened.blocked).toEqual([]);
            expect(opened.missing).toEqual([]);
            expect(opened.missingGlyphs).toEqual([]);
            const empty = await opened.page
              .locator("[data-field]")
              .evaluateAll((els) =>
                els
                  .filter((el) => (el.textContent ?? "").trim() === "")
                  .map((el) => el.getAttribute("data-field")),
              );
            expect(empty).toEqual([]);
          } finally {
            await opened.close();
          }
        });
      }
    }
  });
}

/**
 * Registers one test for every case at every size the template lists: laid over a clip of
 * each length, the page holds all its text in every form of its motion, loads only its own
 * files, and draws every character with the brand's fonts.
 */
export function expectVideoFits(templateId: string, cases: FitCase[], opts: { durations: number[] }): void {
  const file = path.join(repoTemplates, templateId, "template.json");
  const manifest = parseManifest(JSON.parse(readFileSync(file, "utf8")));
  describe(`template "${templateId}" holds its content over a clip`, () => {
    const harness = templateHarness(templateId);
    for (const c of cases) {
      for (const size of manifest.sizes) {
        it(`${c.name} at ${size}`, async () => {
          for (const duration of opts.durations) {
            const opened = await harness.open(c, size, { duration });
            try {
              const told = `over ${duration} s`;
              expect(opened.report.overflow, told).toEqual([]);
              expect(opened.blocked, told).toEqual([]);
              expect(opened.missing, told).toEqual([]);
              expect(opened.missingGlyphs, told).toEqual([]);
              // The first frame can be drawn: the page's motion is sound.
              expect((await opened.frame(0)).png.length, told).toBeGreaterThan(0);
            } finally {
              await opened.close();
            }
          }
        });
      }
    }
  });
}

/**
 * Registers one test for every size the template lists: a piece that carries the brand only
 * draws its picture and the logo, shows no text at all, and leaves no empty box behind.
 * `check` adds what is particular to the template.
 */
export function expectIdentityOnly(
  templateId: string,
  slot: string,
  check: (opened: OpenedPage, size: SizeId) => Promise<void>,
): void {
  const file = path.join(repoTemplates, templateId, "template.json");
  const manifest = parseManifest(JSON.parse(readFileSync(file, "utf8")));
  describe(`template "${templateId}" as a slide that carries the brand only`, () => {
    const harness = templateHarness(templateId);
    for (const size of manifest.sizes) {
      it(`at ${size}`, async () => {
        const opened = await harness.open(
          { fields: {}, media: { [slot]: "landscape" }, identityOnly: true },
          size,
        );
        try {
          expect(opened.report.overflow).toEqual([]);
          expect(opened.blocked).toEqual([]);
          expect(opened.missing).toEqual([]);
          expect(opened.missingGlyphs).toEqual([]);
          expect(await opened.page.locator("html").getAttribute("data-identity-only")).toBe("");

          // No text is drawn: nothing written in the template either.
          // biome-ignore lint/performance/useDomNodeTextContent: only what is drawn counts
          expect(await opened.page.evaluate(() => document.body.innerText.trim())).toBe("");
          const textBoxes = await opened.page
            .locator("[data-field]")
            .evaluateAll((els) => els.filter((el) => el.getClientRects().length > 0).length);
          expect(textBoxes).toBe(0);

          // The logo and the picture are both drawn, inside the frame.
          const frame = opened.page.viewportSize() ?? { width: 0, height: 0 };
          const logo = await opened.page.locator("img[data-logo]").first().boundingBox();
          expect(logo, "the logo is drawn").not.toBeNull();
          if (logo) {
            expect(logo.width).toBeGreaterThan(40);
            expect(logo.x).toBeGreaterThanOrEqual(0);
            expect(logo.y).toBeGreaterThanOrEqual(0);
            expect(logo.x + logo.width).toBeLessThanOrEqual(frame.width);
            expect(logo.y + logo.height).toBeLessThanOrEqual(frame.height);
          }
          const picture = opened.page.locator(`[data-slot="${slot}"] img`).last();
          expect(await picture.isVisible()).toBe(true);
          expect(await picture.evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);

          await check(opened, size);
        } finally {
          await opened.close();
        }
      });
    }
  });
}
