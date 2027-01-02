import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  type FieldValue,
  motionForm,
  type Piece,
  playedSec,
  SIZES,
  type SizeId,
  sceneTextTimes,
} from "@relspot/core";
import type { Browser } from "playwright";
import sharp from "sharp";
import type { Brand } from "./brand.ts";
import type { BrowserPool } from "./browser.ts";
import type { RendererConfig } from "./config.ts";
import { describeGlyphIssues, type GlyphIssue } from "./glyphs.ts";
import type { Look } from "./look.ts";
import type { MadeClips } from "./made-clips.ts";
import type { PreparedMedia, PreparedVideo } from "./media.ts";
import {
  type OpenedPage,
  type OverflowIssue,
  openTemplatePage,
  type PageData,
  type PageMedia,
  type RenderMode,
  TemplatePageError,
} from "./page.ts";
import type { LoadedTemplate } from "./templates.ts";
import type { Turns } from "./turns.ts";

export interface RenderDeps {
  pool: BrowserPool;
  catalog: Map<string, LoadedTemplate>;
  /** The brand the pages are drawn in: the built-in one, or the job's own over it. */
  brand: Brand;
  /** The folder the job's own brand lies in, when it has one. */
  ownBrandDir?: string;
  config: RendererConfig;
  /** Clips take turns: each uses the whole machine. */
  clipTurns: Turns;
  /** The clips written so far: an approved preview is the final of its size. */
  madeClips: MadeClips;
}

export interface RenderImageRequest {
  piece: Piece;
  size: SizeId;
  /** The prepared media the piece refers to. */
  media: PreparedMedia[];
  outFile: string;
  /** The output is this multiple of the size's base dimensions. */
  scale: number;
  /**
   * The scale the picture will be published at, when this render is a smaller preview
   * of it. Low resolution is judged against it. Left out, it is `scale`.
   */
  deliveredScale?: number;
  format: "jpeg" | "png";
  jpegQuality: number;
  /** Takes the next free place in the browser pool ahead of renders that are not urgent. */
  urgent?: boolean;
  /** Called once the render has its place, before any work. What it throws ends the render. */
  beforeStart?: () => void;
}

export interface RenderImageResult {
  outFile: string;
  width: number;
  height: number;
  /**
   * True when a picture has fewer pixels than its place in the published picture.
   * The output exists; the editor is warned.
   */
  lowResolution: boolean;
}

/** Text did not fit its place. Nothing was written. */
export class OverflowError extends Error {
  issues: OverflowIssue[];
  constructor(issues: OverflowIssue[]) {
    super(`text does not fit: ${issues.map((i) => `${i.field} (${i.kind})`).join(", ")}`);
    this.name = "OverflowError";
    this.issues = issues;
  }
}

/** The brand's fonts lack characters of the text, so a font of the machine drew them. Nothing was written. */
export class MissingGlyphsError extends Error {
  issues: GlyphIssue[];
  constructor(issues: GlyphIssue[]) {
    super(`the brand's fonts cannot draw every character: ${describeGlyphIssues(issues)}`);
    this.name = "MissingGlyphsError";
    this.issues = issues;
  }
}

/** The template tried to load something from outside. Nothing was written. */
export class BlockedRequestError extends Error {
  urls: string[];
  constructor(templateId: string, urls: string[]) {
    super(`template "${templateId}" tried to load from outside: ${urls.join(", ")}`);
    this.name = "BlockedRequestError";
    this.urls = urls;
  }
}

export class UnknownTemplateError extends Error {
  constructor(templateId: string) {
    super(`there is no template "${templateId}"`);
    this.name = "UnknownTemplateError";
  }
}

/** Throws for a page that must not be published: it reached outside, lacks a file or a glyph, or its text does not fit. */
export function assertSound(templateId: string, opened: OpenedPage): void {
  if (opened.blocked.length > 0) throw new BlockedRequestError(templateId, opened.blocked);
  if (opened.missing.length > 0) {
    throw new TemplatePageError(
      `template "${templateId}" asks for files it does not have: ${opened.missing.join(", ")}`,
    );
  }
  if (opened.missingGlyphs.length > 0) throw new MissingGlyphsError(opened.missingGlyphs);
  if (opened.report.overflow.length > 0) throw new OverflowError(opened.report.overflow);
}

/** The name the page finds a clip's look under. No media has it: an id has no tilde. */
const LOOK_ID = "~look";

/** The files a page is served under `/media/`: its pictures, and the look of the clip it lies over. */
export function pageFiles(media: readonly PreparedMedia[], look?: Look): Record<string, string> {
  // The page draws around a clip, never the clip.
  const pictures = media.filter((item) => item.kind === "image").map((item) => [item.id, item.file]);
  return { ...Object.fromEntries(pictures), ...(look === undefined ? {} : { [LOOK_ID]: look.file }) };
}

/** Builds what the template page is given for one piece at one size. */
export function buildPageData(
  template: LoadedTemplate,
  brand: Brand,
  piece: Piece,
  size: SizeId,
  media: PreparedMedia[],
  opts: {
    mode?: RenderMode;
    outputScale?: number;
    /** The length of the clip the page lies over. The page plays on after it when the template has a tail. */
    clipSec?: number;
    /** What the clip the page lies over looks like. */
    look?: Look;
    /** The moment of the clip a page that does not move lies over. */
    atSec?: number;
  } = {},
): PageData {
  const fields: Record<string, FieldValue> = {};
  for (const field of template.manifest.fields) {
    const own = piece.fields[field.key];
    if (own !== undefined) fields[field.key] = own;
    else if ("default" in field && field.default !== undefined) fields[field.key] = field.default;
  }

  const prepared = new Map(media.map((item) => [item.id, item]));
  const placed: Record<string, PageMedia[]> = {};
  for (const slot of template.manifest.media) {
    const placements = piece.media[slot.slot];
    if (!placements?.length) continue;
    placed[slot.slot] = placements.map((placement) => {
      const item = prepared.get(placement.mediaId);
      if (!item) throw new Error(`media "${placement.mediaId}" was not prepared`);
      return {
        id: item.id,
        kind: item.kind,
        url: `/media/${item.id}`,
        width: item.width,
        height: item.height,
        fit: placement.fit ?? slot.defaultFit,
        focusX: placement.focusX ?? 0.5,
        focusY: placement.focusY ?? 0.5,
        ...(item.kind === "video" && opts.look !== undefined
          ? { look: { url: `/media/${LOOK_ID}`, frames: opts.look.frames } }
          : {}),
        ...(item.kind === "video" && item.from?.cut.blankSec !== undefined ? { blank: true as const } : {}),
      };
    });
  }

  const { motion, sceneTexts, subtitles: rules } = template.manifest;
  const clip = media.find((item): item is PreparedVideo => item.kind === "video");
  const whole = clip?.from?.cut.whole === true;
  const played = clip === undefined ? 0 : playedSec(motion, clip.durationSec, whole);
  // There is room for them only in a clip that plays the whole of the template's motion.
  const times =
    clip?.from === undefined || sceneTexts === undefined || motionForm(motion, played) !== "full"
      ? []
      : sceneTextTimes(clip.from.cut, sceneTexts, played);
  const scenes = times.map(({ sceneId, text, fromSec, toSec }) => ({
    ...{ id: sceneId, from: fromSec, to: toSec },
    ...text,
  }));
  const duration = opts.clipSec === undefined ? undefined : playedSec(motion, opts.clipSec, whole);
  const form = duration === undefined ? undefined : motionForm(motion, duration);
  /** What stands in the subtitles' way leaves it in the whole motion only. */
  const raisedUntilSec =
    rules?.raisedUntilSec === undefined || form === "full" ? rules?.raisedUntilSec : Number.MAX_SAFE_INTEGER;
  return {
    mode: opts.mode ?? "image",
    lang: piece.lang ?? brand.language,
    size: { id: size, ...SIZES[size] },
    outputScale: opts.outputScale ?? 1,
    identityOnly: piece.identityOnly === true,
    fields,
    media: placed,
    brand: {
      name: brand.name,
      logoUrl: `/brand/${brand.logo.file}`,
      logoOnDarkUrl: `/brand/${brand.logo.fileOnDark}`,
    },
    ...(duration === undefined ? {} : { duration, motion: form }),
    ...(scenes.length === 0 ? {} : { scenes }),
    ...(piece.subtitles === undefined
      ? {}
      : {
          subtitles: {
            ...piece.subtitles,
            ...(raisedUntilSec === undefined ? {} : { raisedUntilSec }),
            ...(opts.atSec === undefined ? {} : { atSec: opts.atSec }),
          },
        }),
    // In a picture nothing is heard: only what lies over the clip carries the mark.
    ...(opts.mode === "overlay" && clip?.from?.cut.generatedVoice ? { generatedVoice: true } : {}),
  };
}

/**
 * Draws one piece at one size and writes the picture. Either the whole file is
 * written or, on any failure, nothing is.
 */
export async function renderImage(deps: RenderDeps, req: RenderImageRequest): Promise<RenderImageResult> {
  const found = deps.catalog.get(req.piece.templateId);
  if (!found) throw new UnknownTemplateError(req.piece.templateId);
  const template: LoadedTemplate = found;
  const id = template.manifest.id;
  const data = buildPageData(template, deps.brand, req.piece, req.size, req.media, {
    outputScale: req.deliveredScale ?? req.scale,
  });
  const mediaFiles = pageFiles(req.media);

  return deps.pool.run(
    async (browser) => {
      req.beforeStart?.();
      return draw(browser);
    },
    { urgent: req.urgent === true },
  );

  async function draw(browser: Browser): Promise<RenderImageResult> {
    const opened = await openTemplatePage(browser, {
      template,
      brand: deps.brand,
      brandDir: deps.config.brandDir,
      ownBrandDir: deps.ownBrandDir,
      sharedDir: deps.config.sharedDir,
      data,
      mediaFiles,
      scale: req.scale,
      timeoutMs: deps.config.pageTimeoutMs,
    });
    try {
      assertSound(id, opened);

      const png = await opened.capture();
      const width = data.size.width * req.scale;
      const height = data.size.height * req.scale;

      await mkdir(path.dirname(req.outFile), { recursive: true });
      const partial = `${req.outFile}.partial`;
      try {
        if (req.format === "png") {
          await writeFile(partial, png);
        } else {
          await sharp(png)
            .jpeg({ quality: req.jpegQuality, chromaSubsampling: "4:4:4", mozjpeg: true })
            .toFile(partial);
        }
        await rename(partial, req.outFile);
      } finally {
        await rm(partial, { force: true });
      }
      return { outFile: req.outFile, width, height, lowResolution: opened.report.lowRes.length > 0 };
    } finally {
      await opened.close();
    }
  }
}
