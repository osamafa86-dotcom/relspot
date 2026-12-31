import { SIZES, type SizeId } from "@relspot/core";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenedPage } from "../src/page.ts";
import { expectVideoFits, type FitCase, fill, TEXT, templateHarness } from "./helpers/matrix.ts";

// The owner's reference card, word for word.
const REFERENCE = {
  category: "Filistin",
  headline: "Gözyaşlarıyla",
  highlight: "Son veda",
  description: "Kadınlar, bayrağa sarılı cenazenin başında sevdiklerini son yolculuğuna uğurladı.",
  source: "Kaynak: Sosyal medya",
};
const longest = (upper: string, lower: string) => ({
  category: fill(upper, 24),
  headline: fill(upper, 60),
  highlight: fill(upper, 40),
  description: fill(lower, 200),
  source: fill(lower, 60),
});

expectVideoFits(
  "news",
  [
    { name: "the reference card", fields: REFERENCE, media: { main: "portrait" } },
    { name: "longest Turkish capitals", fields: longest("Ş", "ö"), media: { main: "landscape" } },
    { name: "longest wide letters", fields: longest("M", "m"), media: { main: "landscape" } },
    { name: "longest Arabic", lang: "ar", fields: longest("ع", "ع"), media: { main: "portrait" } },
    {
      name: "Arabic",
      lang: "ar",
      fields: {
        category: "عاجل",
        headline: TEXT.arShort,
        highlight: "قرارات جديدة",
        source: "المصدر: وكالات",
      },
      media: { main: "landscape" },
    },
    { name: "Latin", fields: { category: "World", headline: TEXT.latin }, media: { main: "landscape" } },
    {
      name: "mixed",
      lang: "ar",
      fields: { headline: "القمّة الـ33", highlight: "Summit 2026" },
      media: { main: "portrait" },
    },
    {
      name: "no chip",
      fields: { headline: TEXT.tr, highlight: "Yeni hatlar" },
      media: { main: "landscape" },
    },
    { name: "no highlight", fields: { category: "Gündem", headline: TEXT.tr }, media: { main: "landscape" } },
    { name: "headline only", fields: { headline: "Son dakika" }, media: { main: "portrait" } },
    { name: "the brand only", fields: {}, media: { main: "portrait" }, identityOnly: true },
  ],
  { durations: [1, 4, 8, 20] },
);

const RED = [0xf6, 0x4b, 0x30] as const;

/** One frame of the layer, read by its pixels. */
async function picture(o: OpenedPage, atSec: number) {
  const { png, videoBlur } = await o.frame(atSec);
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number): [number, number, number, number] => {
    const i = (Math.round(y) * info.width + Math.round(x)) * 4;
    return [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0, data[i + 3] ?? 0];
  };
  const isRed = (x: number, y: number): boolean => {
    const [r, g, b, a] = at(x, y);
    return a === 255 && Math.abs(r - RED[0]) < 6 && Math.abs(g - RED[1]) < 6 && Math.abs(b - RED[2]) < 6;
  };
  /** How many white pixels the box holds, opaque ones unless told otherwise, and the columns they span. */
  const white = (x0: number, y0: number, x1: number, y1: number, leastAlpha = 250) => {
    let count = 0;
    let left = Number.POSITIVE_INFINITY;
    let right = Number.NEGATIVE_INFINITY;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const [r, g, b, a] = at(x, y);
        if (a < leastAlpha || r < 245 || g < 245 || b < 245) continue;
        count++;
        left = Math.min(left, x);
        right = Math.max(right, x);
      }
    }
    return { count, left, right };
  };
  return { png, videoBlur, at, isRed, white, width: info.width, height: info.height };
}

describe('template "news" over a clip', () => {
  const harness = templateHarness("news");
  const opened: OpenedPage[] = [];
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((o) => o.close()));
  });
  const open = async (
    duration: number,
    c: Omit<FitCase, "name"> = { fields: REFERENCE },
    size: SizeId = "9:16",
  ) => {
    const page = await harness.open({ media: { main: "portrait" }, ...c }, size, { duration });
    opened.push(page);
    return page;
  };
  /** True when every stretch of the timeline lies in one of the windows, and each window's ends are met. */
  const expectStretches = (timeline: [number, number][], windows: [number, number][]) => {
    for (const [from, to] of timeline) {
      const home = windows.find(([a, b]) => from >= a - 0.05 && to <= b + 0.05);
      expect(home, `the page moves from ${from} to ${to} s`).toBeDefined();
    }
    for (const [a, b] of windows) {
      const inside = timeline.filter(([from, to]) => from >= a - 0.05 && to <= b + 0.05);
      expect(Math.min(...inside.map(([from]) => from)), `the stretch that starts at ${a} s`).toBeCloseTo(
        a,
        1,
      );
      expect(Math.max(...inside.map(([, to]) => to)), `the stretch that ends at ${b} s`).toBeCloseTo(b, 1);
    }
  };

  // A clip of 20 s plays for 23.4 s: the end card comes when the footage is over.
  it("moves only where the reference does: the entrance, the fold into the strip, and the end", async () => {
    const o = await open(20);
    expect(await o.page.locator("html").getAttribute("data-motion")).toBe("full");
    expectStretches(o.timeline, [
      [0, 2.92],
      [6.22, 9.15],
      [19.3, 21.25],
      [21.85, 22.45],
    ]);
  });

  it("starts on the bare footage", async () => {
    const first = await picture(await open(20), 0);
    for (const [x, y] of [
      [150, 320],
      [100, 433],
      [300, 900],
      [300, 1020],
      [540, 1700],
    ] as const) {
      expect(first.at(x, y)[3], `${x},${y}`).toBe(0);
    }
    expect(first.videoBlur).toBe(0);
  });

  it("shows the intro card, then the strip under the logo, then the end card", async () => {
    const o = await open(20);
    const card = await picture(o, 4);
    expect(card.white(72, 851, 700, 925).count, "the headline").toBeGreaterThan(3000);
    expect(card.isRed(80, 1020), "the highlight's box").toBe(true);
    expect(card.white(72, 289, 250, 340).count, "the logo").toBeGreaterThan(300);
    expect(card.isRed(80, 433), "the strip's place").toBe(false);
    expect(card.at(540, 1800)[3], "the darkening under the card").toBeGreaterThan(200);
    expect(card.videoBlur).toBe(0);

    const strip = await picture(o, 10);
    expect(strip.isRed(80, 433), "the strip").toBe(true);
    expect(strip.white(72, 403, 700, 463).count, "the strip's text").toBeGreaterThan(300);
    // The source is a white of 78%.
    expect(strip.white(72, 475, 700, 520, 190).count, "the source under the strip").toBeGreaterThan(20);
    expect(strip.white(72, 851, 700, 925).count, "the headline's place").toBe(0);
    expect(strip.at(300, 900)[3], "the headline's place").toBe(0);
    expect(strip.isRed(80, 1020), "the highlight's place").toBe(false);
    expect(strip.at(540, 1800)[3], "the darkening").toBe(0);
    expect(strip.white(72, 289, 250, 340).count, "the logo").toBeGreaterThan(300);
    expect(strip.videoBlur).toBe(0);

    const end = await picture(o, 22.9);
    expect(end.isRed(540, 955), "the square in the middle").toBe(true);
    expect(end.isRed(80, 433), "the strip's place").toBe(false);
    const logo = end.white(0, 715, 1080, 800);
    expect(logo.count, "the logo in the middle").toBeGreaterThan(1500);
    expect(end.white(72, 289, 250, 340).count, "the corner logo's place").toBe(0);
    const [r, g, b, a] = end.at(4, 4);
    expect(a / 255, "the darkening of the end card").toBeGreaterThanOrEqual(0.85);
    expect(Math.max(r, g, b)).toBeLessThan(40);
    expect(end.videoBlur).toBeGreaterThan(0);
  });

  it("carries the red square from the box to the strip", async () => {
    const o = await open(20);
    // Half way up the margin, between the card and the logo, the square passes.
    const reds: number[] = [];
    for (const at of [7.0, 7.2, 7.35, 7.5, 7.7]) {
      const frame = await picture(o, at);
      let top = -1;
      // It swings a little to the side on its way.
      for (let y = 380; y < 1100 && top < 0; y++) {
        for (let x = 80; x < 150 && top < 0; x += 10) if (frame.isRed(x, y)) top = y;
      }
      reds.push(top);
    }
    // It starts at the box, ends at the strip, and never goes back down.
    expect(reds[0]).toBeGreaterThan(900);
    expect(reds.at(-1)).toBeLessThan(410);
    expect(reds).toEqual([...reds].sort((x, y) => y - x));
  });

  it("folds straight into the end card in a clip too short for the strip", async () => {
    const o = await open(8);
    expect(await o.page.locator("html").getAttribute("data-motion")).toBe("short");
    expectStretches(o.timeline, [
      [0, 2.92],
      [7.17, 9.25],
      [9.85, 10.45],
    ]);
    for (const at of [3, 7.5, 8, 9, 10]) {
      expect((await picture(o, at)).isRed(80, 433), `the strip's place at ${at} s`).toBe(false);
    }
    expect((await picture(o, 3)).white(72, 851, 700, 925).count, "the headline at 3 s").toBeGreaterThan(3000);
    const end = await picture(o, 10.9);
    expect(end.isRed(540, 955)).toBe(true);
    expect(end.white(0, 715, 1080, 800).count).toBeGreaterThan(1500);
    expect(end.videoBlur).toBeGreaterThan(0);
  });

  it("brings the card in, holds it and ends on the end card in the shortest clip too", async () => {
    for (const clip of [1, 4]) {
      const o = await open(clip);
      expect(await o.page.locator("html").getAttribute("data-motion"), `${clip} s`).toBe("short");
      expectStretches(o.timeline, [
        [0, 2.92],
        [3.97, 6.05],
        [6.65, 7.25],
      ]);
      const card = await picture(o, 3.5);
      expect(card.white(72, 851, 700, 925).count, `the headline over ${clip} s`).toBeGreaterThan(3000);
      expect(card.isRed(80, 1020), `the red box over ${clip} s`).toBe(true);
      const end = await picture(o, 7.7);
      expect(end.isRed(540, 955), `the square over ${clip} s`).toBe(true);
      expect(end.white(0, 715, 1080, 800).count, `the logo over ${clip} s`).toBeGreaterThan(1500);
    }
  });

  it("starts the travelling square from the chip when there is no highlight", async () => {
    const o = await open(20, { fields: { category: "Gündem", headline: "Son dakika" } });
    const chip = await o.page.locator(".chip").boundingBox();
    if (!chip) throw new Error("the chip is not on the page");
    const before = await picture(o, 7.1);
    expect(before.isRed(chip.x + 20, chip.y + 20), "the square where the chip was").toBe(true);
    expect(before.isRed(chip.x + chip.width - 6, chip.y + 20), "the rest of the chip").toBe(false);
    expect((await picture(o, 10)).isRed(80, 433)).toBe(true);
  });

  it("starts the travelling square from the mark when there is neither chip nor highlight", async () => {
    const o = await open(20, { fields: { headline: "Son dakika" } });
    // Where the mark rests: before it has come in it has no size.
    const card = await picture(o, 4);
    const mark = await o.page.locator(".mark").boundingBox();
    if (!mark) throw new Error("the mark is not on the page");
    expect([mark.width, mark.height]).toEqual([30, 30]);
    expect(card.isRed(mark.x + 15, mark.y + 15)).toBe(true);
    expect((await picture(o, 7.1)).isRed(mark.x + 15, mark.y + 15)).toBe(true);
    const strip = await picture(o, 10);
    expect(strip.isRed(mark.x + 15, mark.y + 15)).toBe(false);
    expect(strip.isRed(80, 433)).toBe(true);
  });

  it("joins headline and highlight on the strip, and takes a second line when one is not enough", async () => {
    const short = await open(20);
    // biome-ignore lint/performance/useDomNodeTextContent: the test is about the transformed text
    const text = await short.page.locator(".strip").evaluate((e) => (e as HTMLElement).innerText);
    expect(text.replace(/\s+/g, " ").trim()).toBe("GÖZYAŞLARIYLA SON VEDA");
    const one = await short.page.locator(".strip").boundingBox();
    expect([one?.x, one?.y === undefined ? 0 : Math.round(one.y), one?.height]).toEqual([72, 402, 62]);

    const long = await open(20, {
      fields: { headline: fill("İ", 60), highlight: fill("Ğ", 40), source: "Kaynak: AA" },
    });
    const two = await long.page.locator(".strip").boundingBox();
    expect(two?.height ?? 0).toBeGreaterThan(60);
    expect((two?.x ?? 0) + (two?.width ?? 0)).toBeLessThanOrEqual(1080 - 72);
    // The source keeps its place under the strip, whatever the strip's height.
    const source = await long.page.locator(".strip-source").boundingBox();
    expect(source?.y ?? 0).toBeGreaterThan((two?.y ?? 0) + (two?.height ?? 0));
  });

  it("starts from the right for Arabic", async () => {
    const o = await open(20, {
      lang: "ar",
      fields: { category: "عاجل", headline: "عنوان الخبر", highlight: "تفاصيل", source: "وكالات" },
    });
    const strip = await o.page.locator(".strip").boundingBox();
    expect((strip?.x ?? 0) + (strip?.width ?? 0)).toBe(1080 - 72);
    const frame = await picture(o, 10);
    expect(frame.isRed(1080 - 80, 433)).toBe(true);
    expect(frame.isRed(80, 433)).toBe(false);
    // The square opens from the right edge of the box.
    const opening = await picture(o, 1.25);
    const box = await o.page.locator('.highlight [data-field="highlight"]').boundingBox();
    if (!box) throw new Error("the highlight is not on the page");
    expect(opening.isRed(box.x + box.width - 20, box.y + box.height / 2)).toBe(true);
    expect(opening.isRed(box.x + 10, box.y + box.height / 2)).toBe(false);
  });

  it("plays the logo and the end card alone on a slide that carries the brand only", async () => {
    const o = await open(20, { fields: {}, identityOnly: true });
    expectStretches(o.timeline, [
      [0.21, 0.98],
      [19.67, 21.25],
      [21.85, 22.45],
    ]);
    const middle = await picture(o, 10);
    expect(middle.white(72, 289, 250, 340).count).toBeGreaterThan(300);
    expect(middle.isRed(80, 433)).toBe(false);
    expect(middle.at(540, 1800)[3]).toBe(0);
    const end = await picture(o, 22.9);
    expect(end.isRed(540, 955)).toBe(true);
    expect(end.white(0, 715, 1080, 800).count).toBeGreaterThan(1500);
  });

  for (const size of Object.keys(SIZES) as SizeId[]) {
    it(`centres the end card at ${size}`, async () => {
      const o = await open(20, { fields: REFERENCE }, size);
      const end = await picture(o, 22.9);
      const logo = end.white(0, 0, end.width, Math.round(end.height * 0.62));
      expect(logo.count).toBeGreaterThan(1500);
      expect(Math.abs(logo.left + logo.right + 1 - end.width), "the logo's margins").toBeLessThanOrEqual(4);
      // The square sits under the logo, in the middle. Its corners are round: every row counts.
      let left = end.width;
      let right = -1;
      for (let y = Math.round(end.height * 0.4); y < end.height * 0.62; y++) {
        for (let x = 0; x < end.width; x++) {
          if (!end.isRed(x, y)) continue;
          left = Math.min(left, x);
          right = Math.max(right, x);
        }
      }
      expect(right - left + 1).toBe(30);
      expect(Math.abs(left + right + 1 - end.width)).toBeLessThanOrEqual(2);
    });
  }
});
