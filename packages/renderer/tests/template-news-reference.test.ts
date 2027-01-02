import { readFileSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OpenedPage } from "../src/page.ts";
import { templateHarness } from "./helpers/matrix.ts";

/**
 * The owner's reference clip, measured frame by frame (docs/reference/video-template-reference.md):
 * where each moving part stood, in pixels of 1080x1920. The template has to draw the same
 * texts in the same places at the same frames.
 */
const reference = JSON.parse(
  readFileSync(path.join(import.meta.dirname, "fixtures", "news-reference-tracks.json"), "utf8"),
) as { frames: number; fps: number; tracks: Record<string, [frame: number, ...values: number[]][]> };

const REFERENCE = {
  category: "Filistin",
  headline: "Gözyaşlarıyla",
  highlight: "Son veda",
  description: "Kadınlar, bayrağa sarılı cenazenin başında sevdiklerini son yolculuğuna uğurladı.",
  source: "Kaynak: Sosyal medya",
};

type Box = [x0: number, y0: number, x1: number, y1: number];
interface Frame {
  red(within: Box): Box | undefined;
  white(within: Box, least?: number): Box | undefined;
}

/** Reads a frame the way the reference was read: the box of what is red, or white, inside a window. */
async function read(png: Buffer): Promise<Frame> {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const box = ([x0, y0, x1, y1]: Box, least: number, is: (at: number) => boolean): Box | undefined => {
    const rows = new Array<number>(y1 - y0).fill(0);
    const columns = new Array<number>(x1 - x0).fill(0);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        if (!is((y * info.width + x) * 4)) continue;
        rows[y - y0] = (rows[y - y0] ?? 0) + 1;
        columns[x - x0] = (columns[x - x0] ?? 0) + 1;
      }
    }
    const [top, bottom] = [rows.findIndex((n) => n >= least), rows.findLastIndex((n) => n >= least)];
    const [left, right] = [columns.findIndex((n) => n >= least), columns.findLastIndex((n) => n >= least)];
    return top < 0 || left < 0 ? undefined : [x0 + left, y0 + top, x0 + right + 1, y0 + bottom + 1];
  };
  const near = (value: number | undefined, wanted: number, by: number) =>
    Math.abs((value ?? 0) - wanted) < by;
  return {
    red: (within) =>
      box(
        within,
        4,
        (i) =>
          (data[i + 3] ?? 0) > 200 &&
          near(data[i], 246, 22) &&
          near(data[i + 1], 75, 24) &&
          near(data[i + 2], 48, 30),
      ),
    white: (within, least = 6) =>
      box(
        within,
        least,
        (i) => (data[i + 3] ?? 0) > 200 && Math.min(data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0) > 205,
      ),
  };
}

const CARD: Box = [60, 380, 640, 1100];
/** How each track is read from a frame of the template. */
const readers: Record<string, (f: Frame) => (number | undefined)[]> = {
  chipRight: (f) => [f.red([60, 745, 400, 825])?.[2]],
  headlineTop: (f) => [f.white([66, 820, 720, 952])?.[1]],
  headlineBottom: (f) => [f.white([66, 815, 720, 952])?.[3]],
  box: (f) => f.red([60, 935, 600, 1100]) ?? [],
  highlightTop: (f) => [f.white([60, 955, 600, 1086])?.[1]],
  highlightBottom: (f) => [f.white([60, 955, 600, 1086])?.[3]],
  square: (f) => f.red(CARD) ?? [],
  strip: (f) => f.red([60, 380, 640, 600]) ?? [],
  stripTextTop: (f) => [f.white([72, 400, 640, 466])?.[1]],
  stripTextBottom: (f) => [f.white([72, 400, 640, 466])?.[3]],
  endSquare: (f) => f.red([56, 380, 760, 1000]) ?? [],
  endLogo: (f) => {
    const top = f.red([56, 380, 760, 1000])?.[1] ?? 940;
    return f.white([56, Math.max(0, top - 260), 760, top - 2], 2)?.slice(0, 3) ?? [];
  },
};

/** How far a part may be from its place in the reference, in pixels: on average, and at one frame. */
const ON_AVERAGE = 1.5;
const AT_ONE_FRAME = 6;

describe("the news template beside the owner's reference, frame by frame", () => {
  const harness = templateHarness("news");
  const frames = new Map<number, Promise<Frame>>();
  let o: OpenedPage;
  let strip: OpenedPage;
  const strips = new Map<number, Promise<Frame>>();
  let turn: Promise<unknown> = Promise.resolve();
  beforeAll(async () => {
    // Opened for a clip whose video is as long as the reference.
    const tail = harness.deps().catalog.get("news")?.manifest.motion?.tailSec ?? 0;
    const duration = reference.frames / reference.fps - tail;
    o = await harness.open({ fields: REFERENCE, media: { main: "portrait" } }, "9:16", { duration });
    // In the reference the strip held the whole title. The owner has since asked for one word
    // there; how the strip moves is still the reference's, and is measured on the reference's text.
    const title = `${REFERENCE.headline} ${REFERENCE.highlight}`;
    strip = await harness.open(
      { fields: { ...REFERENCE, category: title }, media: { main: "portrait" } },
      "9:16",
      { duration },
    );
  });
  afterAll(() => Promise.all([o?.close(), strip?.close()]));
  const frame = (n: number, page: "card" | "strip" = "card"): Promise<Frame> => {
    const known = page === "strip" ? strips : frames;
    let made = known.get(n);
    if (!made) {
      made = turn.then(async () => read((await (page === "strip" ? strip : o).frame(n / reference.fps)).png));
      turn = made.catch(() => {});
      known.set(n, made);
    }
    return made;
  };

  it("sets every text at the size it has in the reference", async () => {
    // brand.json draws the typeface at 109.8 % of the size asked for (brand/fonts/SOURCES.md).
    const drawn = (selector: string) =>
      o.page
        .locator(selector)
        .first()
        .evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize) * 1.098);
    expect(await drawn(".headline")).toBeCloseTo(112, 0);
    expect(await drawn(".highlight")).toBeCloseTo(112, 0);
    expect(await drawn(".chip")).toBeCloseTo(30, 0);
    expect(await drawn(".description")).toBeCloseTo(36, 0);
    expect(await drawn(".source")).toBeCloseTo(30, 0);
    expect(await drawn(".strip")).toBeCloseTo(44, 0);
  });

  it("covers the footage at the end as much as the reference does", async () => {
    // In the reference black footage ends at about 6 and white at about 46 of 255, blurred by
    // 13 px, at the top of the picture as much as below: the shade behind the logo is gone.
    const { png, videoBlur } = await o.frame(840 / reference.fps);
    expect(videoBlur).toBeCloseTo(13, 1);
    const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    for (const y of [4, 200, 1500, 1900]) {
      const [r = 0, g = 0, b = 0, a = 0] = data.subarray((y * info.width + 1000) * 4);
      const clear = 1 - a / 255;
      for (const level of [r, g, b]) {
        const [black, white] = [level * (a / 255), level * (a / 255) + 255 * clear];
        expect(black, `black footage at y ${y}`).toBeGreaterThan(4);
        expect(black, `black footage at y ${y}`).toBeLessThan(8);
        expect(white, `white footage at y ${y}`).toBeGreaterThan(43);
        expect(white, `white footage at y ${y}`).toBeLessThan(49);
      }
    }
  });

  it("lets the footage run on under the cover, and stand still 2.6 s before the end", () => {
    expect(harness.deps().catalog.get("news")?.manifest.motion?.tailSec).toBe(2.6);
  });

  it("lets the square of the end card beat once", async () => {
    // The side of the square in the reference: at rest, twice on the way up, at its largest, and back.
    const sides: [frame: number, side: number][] = [
      [820, 30],
      [827, 32],
      [830, 33.9],
      [833, 34.8],
      [839, 32.7],
      [845, 30],
    ];
    for (const [n, side] of sides) {
      const [x0, y0, x1, y1] = (await frame(n)).red([500, 915, 580, 995]) ?? [0, 0, 0, 0];
      expect((x1 - x0 + y1 - y0) / 2, `frame ${n}`).toBeGreaterThan(side - 1.6);
      expect((x1 - x0 + y1 - y0) / 2, `frame ${n}`).toBeLessThan(side + 1.6);
    }
  });

  for (const [name, track] of Object.entries(reference.tracks)) {
    it(`${name}: ${track.length} frames`, async () => {
      const off: { frame: number; by: number; wanted: number[]; drawn: (number | undefined)[] }[] = [];
      for (const [n, ...wanted] of track) {
        const drawn = readers[name]?.(await frame(n, name.startsWith("strip") ? "strip" : "card")) ?? [];
        const by = Math.max(
          ...wanted.map((value, i) => Math.abs(value - (drawn[i] ?? Number.POSITIVE_INFINITY))),
        );
        off.push({ frame: n, by, wanted, drawn });
      }
      const worst = off.reduce((a, b) => (b.by > a.by ? b : a));
      const mean = off.reduce((sum, { by }) => sum + by, 0) / off.length;
      if (process.env.RELSPOT_TRACKS) console.log(name, mean.toFixed(2), JSON.stringify(off));
      expect(worst.by, `worst at ${JSON.stringify(worst)}`).toBeLessThanOrEqual(AT_ONE_FRAME);
      expect(mean, "on average").toBeLessThanOrEqual(ON_AVERAGE);
    }, 120_000);
  }
});
