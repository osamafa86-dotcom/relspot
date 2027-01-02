import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  FieldDef,
  FieldValue,
  MediaFit,
  MediaKind,
  MotionForm,
  SceneText,
  SizeId,
  Subtitles,
} from "@relspot/core";
import type { Browser, CDPSession, Page } from "playwright";
import { type Brand, brandCss } from "./brand.ts";
import { findMissingGlyphs, type GlyphIssue } from "./glyphs.ts";
import { attachRouter, ORIGIN, UNTRUSTED_PAGE_HEADERS } from "./resources.ts";
import type { LoadedTemplate } from "./templates.ts";

/** "image" draws the whole picture; "overlay" draws only what lies over a video. */
export type RenderMode = "image" | "overlay";

export interface PageMedia {
  id: string;
  kind: MediaKind;
  url: string;
  width: number;
  height: number;
  fit: MediaFit;
  /** Where the subject sits, from 0 to 1 across and down. A cropped picture keeps it in view. */
  focusX: number;
  focusY: number;
  /** A few small moments of a clip, side by side: what the page judges its ground by. */
  look?: { url: string; frames: number };
  /** A clip of nothing: its slot counts as empty, and the page draws its own ground over it. */
  blank?: true;
}

/** Everything a template page is given. The page reads it from `window.RELSPOT`. */
export interface PageData {
  mode: RenderMode;
  /** BCP-47 tag of the text's language. Sets the page's direction and how capitals are formed. */
  lang: string;
  size: { id: SizeId; slug: string; width: number; height: number };
  /**
   * The published picture is this multiple of the size's base dimensions. A picture
   * counts as low resolution when it has fewer pixels than its place in that picture.
   */
  outputScale: number;
  /** The page shows its picture and the brand, and no text: every field counts as absent. */
  identityOnly: boolean;
  fields: Record<string, FieldValue>;
  media: Record<string, PageMedia[]>;
  brand: { name: string; logoUrl: string; logoOnDarkUrl: string };
  /**
   * The length of the clip the page lies over, in seconds. With it the page moves in time
   * and is drawn instant by instant; without it the page is the still design.
   */
  duration?: number | undefined;
  /** Which form of its motion the template plays in a clip of that length. */
  motion?: MotionForm | undefined;
  /** What the scenes of a montage have to say, and when, in seconds of the whole. */
  scenes?: PageScene[] | undefined;
  /** What the clip's people say. A page that does not move shows the cue of `atSec`, or the next one. */
  subtitles?: (Subtitles & { raisedUntilSec?: number; atSec?: number }) | undefined;
  /** A voice in the clip was made by a machine: the page says so for as long as it is seen. */
  generatedVoice?: boolean | undefined;
}

export interface PageScene extends SceneText {
  id: string;
  from: number;
  to: number;
}

/** Where a clip goes in the page, and how it fills its place. */
export interface VideoSlot {
  slot: string;
  mediaId: string;
  /** The slot's box in page pixels. */
  x: number;
  y: number;
  width: number;
  height: number;
  fit: MediaFit;
  focusX: number;
  focusY: number;
  /** The slot's own colour, "#rrggbb": what shows around footage that is shown whole. */
  background: string;
}

export interface OverflowIssue {
  /** The field's key, or "scene:" and a scene's id for the text of a scene, or "cue:" and a cue's. */
  field: string;
  /** "clipped": the text does not fit its box. "outside": the box leaves the picture. */
  kind: "clipped" | "outside";
  /**
   * How many times its box the text needs: 1.5 means half as much again as fits.
   * Present for "clipped" only, so that whoever shortens the text knows by how much.
   */
  ratio?: number;
}

/** A frame of the footage a film is drawn over: where it is, and whether it was blurred as the film asked. */
export interface FilmFootage {
  url: string;
  soft: boolean;
}

export interface PageReport {
  overflow: OverflowIssue[];
  /** Ids of pictures with fewer pixels than their place in the published picture. */
  lowRes: string[];
  /** The stretches in which the page moves, in seconds, merged and in order. */
  timeline: [number, number][];
  videoSlots: VideoSlot[];
  /** Of a page that draws a film: the instant that stands for the whole of it in a picture. */
  restSec?: number;
}

/** The page did not finish in its time: it never said it was ready, or it stopped answering after. */
export class TemplateTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemplateTimeoutError";
  }
}

/** The page reported that it could not finish, for example a picture that would not draw. */
export class TemplatePageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemplatePageError";
  }
}

/** The pictures of a film are JPEGs of this quality: the grain and the encoder hide what it loses. */
const FILM_QUALITY = 97;

export interface OpenedPage {
  page: Page;
  report: PageReport;
  /** Requests the page made that were refused. */
  blocked: string[];
  /** Files the page asked for that do not exist. */
  missing: string[];
  /** Text that a font of the machine drew, because the brand's fonts lack its characters. */
  missingGlyphs: GlyphIssue[];
  /** The stretches in which the page moves, in seconds. Empty for a page that does not move. */
  timeline: [number, number][];
  /** Where each clip goes. */
  videoSlots: VideoSlot[];
  /** Takes the page's picture as PNG, within what is left of the page's time. */
  capture(): Promise<Buffer>;
  /**
   * The page as it is at this instant, as a PNG with a see-through background, and the blur
   * it asks of the footage under it, in page pixels. The same instant gives the same
   * picture. Each call has the page's time anew.
   */
  frame(atSec: number): Promise<{ png: Buffer; videoBlur: number }>;
  /**
   * The whole picture of a page that draws a film, at this instant, as a JPEG: with the frame
   * of the footage at this address of the page's own, or with none.
   */
  film(atSec: number, footage?: FilmFootage): Promise<Buffer>;
  /** How much the film blurs its footage at each of these instants, in page pixels: 0 where it does not say. */
  filmBlur(atSec: readonly number[]): Promise<number[]>;
  /** How far anything of the film goes in each of these spans, in page pixels. Undefined where it does not say. */
  filmMoves(spans: readonly (readonly [number, number])[]): Promise<(number | undefined)[]>;
  close(): Promise<void>;
}

/**
 * Opens a template in a page of its own, filled with the given data, and returns
 * once the page says it is ready to be captured. The caller closes it.
 *
 * `timeoutMs` is the time the page has for everything asked of it: loading, reporting
 * and having its picture taken. A page that uses it up fails with TemplateTimeoutError.
 */
export async function openTemplatePage(
  browser: Browser,
  opts: {
    template: LoadedTemplate;
    brand: Brand;
    brandDir: string;
    /** The folder of the job's own brand, when it has one: its files are found beside the built-in's. */
    ownBrandDir?: string | undefined;
    sharedDir: string;
    data: PageData;
    /** Media id to the absolute path of its prepared file. */
    mediaFiles: Record<string, string>;
    /** Where the footage's frames lie, for a template that draws its videos whole. */
    footageDir?: string;
    scale: number;
    timeoutMs: number;
  },
): Promise<OpenedPage> {
  const { template, data, mediaFiles } = opts;
  const context = await browser.newContext({
    viewport: { width: data.size.width, height: data.size.height },
    // The browser draws at whole device pixels or more; a smaller picture is asked for per frame.
    deviceScaleFactor: Math.max(1, opts.scale),
    serviceWorkers: "block",
    colorScheme: "light",
  });
  try {
    const css = brandCss(opts.brand);
    const router = await attachRouter(context, [
      // A template a designer wrote, or the team saved, runs the shared runtime and nothing else.
      {
        prefix: "/template/",
        dir: template.dir,
        ...(template.builtin ? {} : { headers: UNTRUSTED_PAGE_HEADERS }),
      },
      { prefix: "/shared/", dir: opts.sharedDir },
      ...(opts.ownBrandDir === undefined ? [] : [{ prefix: "/brand/own/", dir: opts.ownBrandDir }]),
      {
        prefix: "/brand/",
        dir: opts.brandDir,
        resolve: (p) =>
          p === "brand.css" ? { body: css, contentType: "text/css; charset=utf-8" } : undefined,
      },
      ...(opts.footageDir === undefined ? [] : [{ prefix: "/footage/", dir: opts.footageDir }]),
      {
        prefix: "/media/",
        resolve: (id) => {
          const file = Object.hasOwn(mediaFiles, id) ? mediaFiles[id] : undefined;
          return file ? { file } : undefined;
        },
      },
    ]);

    const fieldTypes: Record<string, FieldDef["type"]> = {};
    for (const field of template.manifest.fields) fieldTypes[field.key] = field.type;
    await context.addInitScript(
      (value) => {
        (window as unknown as { RELSPOT: unknown }).RELSPOT = value;
      },
      { ...data, fieldTypes },
    );
    if (data.subtitles !== undefined) {
      // Put in by the renderer, so that a page which may run the runtime alone can have them too.
      const content = await readFile(path.join(opts.sharedDir, "subtitles.js"), "utf8");
      await context.addInitScript({ content });
    }

    const page = await context.newPage();
    const scriptErrors: string[] = [];
    page.on("pageerror", (error) => scriptErrors.push(error.message));

    const id = template.manifest.id;
    const deadline = Date.now() + opts.timeoutMs;
    /** Waits for something asked of the page, but never past the page's deadline. */
    const within = async <T>(work: Promise<T>, until = deadline): Promise<T> => {
      let timer: NodeJS.Timeout | undefined;
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => {
            const clues = [
              ...scriptErrors.map((message) => `script error: ${message}`),
              ...router.missing.map((file) => `missing file: ${file}`),
            ];
            reject(
              new TemplateTimeoutError(
                `template "${id}" did not finish within ${opts.timeoutMs} ms${clues.length ? ` (${clues.join("; ")})` : ""}`,
              ),
            );
          },
          Math.max(1, until - Date.now()),
        );
      });
      // What was asked of a page that ran out of time fails later, when the page is closed.
      work.catch(() => {});
      try {
        return await Promise.race([work, expired]);
      } finally {
        clearTimeout(timer);
      }
    };

    // The deadline above is the only clock: Playwright's own time limits are off.
    await within(page.goto(`${ORIGIN}/template/index.html`, { timeout: 0 }));
    await within(
      page.waitForFunction(
        "window.RELSPOT_READY === true || typeof window.RELSPOT_ERROR === 'string'",
        undefined,
        { timeout: 0 },
      ),
    );
    const failure = await within(page.evaluate("window.RELSPOT_ERROR"));
    if (typeof failure === "string") throw new TemplatePageError(`template "${id}": ${failure}`);
    const report = (await within(page.evaluate("window.RELSPOT_REPORT()"))) as PageReport;
    const missingGlyphs = await within(findMissingGlyphs(page));

    let session: CDPSession | undefined;
    // This capture takes page pixels whatever the device's scale is: the size is asked for here.
    const sized =
      opts.scale === 1
        ? {}
        : { clip: { x: 0, y: 0, width: data.size.width, height: data.size.height, scale: opts.scale } };
    const filmAt = async (atSec: number, footage?: FilmFootage): Promise<Buffer> => {
      session ??= await context.newCDPSession(page);
      if (!Number.isFinite(atSec)) throw new Error(`${atSec} is not an instant`);
      await page.evaluate(`window.RELSPOT_SEEK(${atSec}, ${JSON.stringify(footage ?? null)})`);
      const how = { format: "jpeg" as const, quality: FILM_QUALITY, optimizeForSpeed: true };
      const shot = await session.send("Page.captureScreenshot", { ...how, ...sized });
      return Buffer.from(shot.data, "base64");
    };
    const asked = async (what: string, of: readonly unknown[]): Promise<(number | undefined)[]> => {
      const call = page.evaluate(`window.RELSPOT_${what}(${JSON.stringify(of)})`);
      const said = (await within(call, Date.now() + opts.timeoutMs)) as unknown[];
      return said.map((value) => (typeof value === "number" && value >= 0 ? value : undefined));
    };
    const drawAt = async (atSec: number): Promise<{ png: Buffer; videoBlur: number }> => {
      if (session === undefined) {
        session = await context.newCDPSession(page);
        await session.send("Emulation.setDefaultBackgroundColorOverride", {
          color: { r: 0, g: 0, b: 0, a: 0 },
        });
      }
      if (!Number.isFinite(atSec)) throw new Error(`${atSec} is not an instant`);
      const state = (await page.evaluate(`window.RELSPOT_SEEK(${atSec})`)) as { videoBlur: number };
      const shot = await session.send("Page.captureScreenshot", {
        format: "png",
        optimizeForSpeed: true,
        ...sized,
      });
      return { png: Buffer.from(shot.data, "base64"), videoBlur: state.videoBlur };
    };
    return {
      page,
      report,
      timeline: report.timeline ?? [],
      videoSlots: report.videoSlots ?? [],
      frame: (atSec) => within(drawAt(atSec), Date.now() + opts.timeoutMs),
      film: (atSec, footage) => within(filmAt(atSec, footage), Date.now() + opts.timeoutMs),
      filmBlur: async (atSec) => (await asked("BLUR", atSec)).map((value) => value ?? 0),
      filmMoves: (spans) => asked("MOVES", spans),
      blocked: router.blocked,
      missing: router.missing,
      missingGlyphs,
      capture: () =>
        within(page.screenshot({ type: "png", animations: "disabled", caret: "hide", timeout: 0 })),
      close: () => context.close(),
    };
  } catch (error) {
    await context.close();
    throw error;
  }
}
