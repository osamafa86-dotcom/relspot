import {
  SIZE_IDS,
  SIZES,
  type SizeId,
  SUBTITLE_LOOKS,
  type SubtitleLook,
  type Subtitles,
} from "@relspot/core";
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

  // A clip of 20 s plays for 22.6 s: the footage ends under the end card.
  it("moves only where the reference does: the entrance, the fold into the strip, and the end", async () => {
    const o = await open(20);
    expect(await o.page.locator("html").getAttribute("data-motion")).toBe("full");
    expectStretches(o.timeline, [
      [0, 2.92],
      [6.22, 8.6],
      [18.5, 20.45],
      [21.05, 21.65],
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
    expect(strip.white(0, 475, 700, 1900, 190).count, "nothing more under it").toBe(0);
    for (const [name, frame] of [
      ["with the card", card],
      ["with the strip", strip],
    ] as const) {
      expect(frame.white(960, 560, 1080, 583).count, `the camera of the source, ${name}`).toBeGreaterThan(60);
      expect(frame.white(960, 598, 1080, 900).count, `the source, ${name}`).toBeGreaterThan(300);
    }
    expect(strip.white(72, 851, 700, 925).count, "the headline's place").toBe(0);
    expect(strip.at(300, 900)[3], "the headline's place").toBe(0);
    expect(strip.isRed(80, 1020), "the highlight's place").toBe(false);
    expect(strip.at(540, 1800)[3], "the darkening").toBe(0);
    expect(strip.white(72, 289, 250, 340).count, "the logo").toBeGreaterThan(300);
    expect(strip.videoBlur).toBe(0);

    const end = await picture(o, 22.1);
    expect(end.isRed(540, 955), "the square in the middle").toBe(true);
    expect(end.isRed(80, 433), "the strip's place").toBe(false);
    const logo = end.white(0, 715, 1080, 800);
    expect(logo.count, "the logo in the middle").toBeGreaterThan(1500);
    expect(end.white(72, 289, 250, 340).count, "the corner logo's place").toBe(0);
    const [r, g, b, a] = end.at(4, 4);
    expect(a / 255, "the darkening of the end card").toBeGreaterThanOrEqual(0.84);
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
      [6.37, 8.45],
      [9.05, 9.65],
    ]);
    for (const at of [3, 6.7, 7.2, 8.2, 9.2]) {
      expect((await picture(o, at)).isRed(80, 433), `the strip's place at ${at} s`).toBe(false);
    }
    expect((await picture(o, 3)).white(72, 851, 700, 925).count, "the headline at 3 s").toBeGreaterThan(3000);
    const end = await picture(o, 10.1);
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
    expect(strip.isRed(87, 417), "the square under the logo").toBe(true);
  });

  it("writes one word under the logo: the kind of piece or its place, never the headline", async () => {
    const o = await open(20);
    // biome-ignore lint/performance/useDomNodeTextContent: the test is about the transformed text
    const text = await o.page.locator(".strip").evaluate((e) => (e as HTMLElement).innerText);
    expect(text.trim()).toBe("FİLİSTİN");
    const one = await o.page.locator(".strip").boundingBox();
    expect([one?.x, one?.y === undefined ? 0 : Math.round(one.y), one?.height]).toEqual([72, 402, 62]);

    const long = await open(20, { fields: { category: fill("M", 24), headline: "Son dakika" } });
    const longest = await long.page.locator(".strip").boundingBox();
    expect(longest?.height).toBe(62);
    expect((longest?.x ?? 0) + (longest?.width ?? 0)).toBeLessThanOrEqual(1080 - 72);

    // With no word for it, the brand's square stands there.
    const none = await open(20, { fields: { headline: "Son dakika" } });
    const square = await none.page.locator(".strip").boundingBox();
    expect([square?.width, square?.height]).toEqual([30, 30]);
  });

  it("sets the source down the side across from the logo, where the owner's sample has it", async () => {
    // In the sample: the camera from 61 to 90 across and from 560 down, the words to 949.
    const source = "مشاهد أرشيفية - خاصة بالصفحة";
    const ar = await open(20, { lang: "ar", fields: { headline: "عنوان الخبر", source } });
    const camera = await ar.page.locator(".side-camera").boundingBox();
    const words = await ar.page.locator(".side-room").boundingBox();
    if (!camera || !words) throw new Error("the source is not on the page");
    expect(camera.x).toBeGreaterThan(55);
    expect(camera.x + camera.width).toBeLessThan(97);
    expect(Math.round(camera.y)).toBe(560);
    expect(words.height, "the words run down").toBeGreaterThan(5 * words.width);
    expect(words.y + words.height).toBeGreaterThan(920);
    expect(words.y + words.height).toBeLessThan(1000);

    const tr = await open(20);
    const across = await tr.page.locator(".side-camera").boundingBox();
    expect((across?.x ?? 0) + (across?.width ?? 0) / 2).toBeCloseTo(1080 - camera.x - camera.width / 2, 0);

    const none = await open(20, { fields: { category: "Gündem", headline: "Son dakika" } });
    expect(await none.page.locator(".side").count(), "a clip without a source").toBe(0);
  });

  it("keeps the card and the source apart, however long they are", async () => {
    for (const size of Object.keys(SIZES) as SizeId[]) {
      for (const c of [{ fields: longest("M", "m") }, { lang: "ar" as const, fields: longest("ع", "ع") }]) {
        const o = await open(20, c, size);
        const apart = await o.page.evaluate(() => {
          const side = document.querySelector(".side-room")?.getBoundingClientRect();
          if (!side) return undefined;
          return [...document.querySelectorAll(".chip, .headline, .ink, .description")].map((el) => {
            const box = el.getBoundingClientRect();
            return Math.max(side.left - box.right, box.left - side.right, box.top - side.bottom);
          });
        });
        expect(Math.min(...(apart ?? [-1])), `${size} ${c.lang ?? "tr"}`).toBeGreaterThanOrEqual(10);
      }
    }
  });

  it("brings the source out of its camera, and takes it back at the end", async () => {
    const o = await open(20);
    const words = async (at: number) => (await picture(o, at)).white(960, 598, 1080, 900, 190).count;
    const [before, coming, here, going, gone] = [
      await words(2.0),
      await words(2.25),
      await words(12),
      await words(18.85),
      await words(19.2),
    ];
    expect(before).toBe(0);
    expect(gone).toBe(0);
    for (const part of [coming, going]) {
      expect(part).toBeGreaterThan(0);
      expect(part).toBeLessThan(here);
    }
    const end = await picture(o, 22.1);
    expect(end.white(960, 500, 1080, 1000, 120).count, "over the end card").toBe(0);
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
      [18.87, 20.45],
      [21.05, 21.65],
    ]);
    const middle = await picture(o, 10);
    expect(middle.white(72, 289, 250, 340).count).toBeGreaterThan(300);
    expect(middle.isRed(80, 433)).toBe(false);
    expect(middle.at(540, 1800)[3]).toBe(0);
    const end = await picture(o, 22.1);
    expect(end.isRed(540, 955)).toBe(true);
    expect(end.white(0, 715, 1080, 800).count).toBeGreaterThan(1500);
  });

  for (const size of Object.keys(SIZES) as SizeId[]) {
    it(`centres the end card at ${size}`, async () => {
      const o = await open(20, { fields: REFERENCE }, size);
      const end = await picture(o, 22.1);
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

describe('template "news" over a clip in which someone speaks', () => {
  const harness = templateHarness("news");
  const opened: OpenedPage[] = [];
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((o) => o.close()));
  });
  const speaker = "Ayşe Yılmaz, mahalle sakini";
  const said = (look: SubtitleLook): Subtitles => ({
    look,
    cues: [
      { id: "c1", fromSec: 1, toSec: 5, text: "Yeni hat açılınca işe yirmi dakikada varıyorum", speaker },
      { id: "c2", fromSec: 9, toSec: 13, text: "Yeni hat açılınca işe yirmi dakikada varıyorum", speaker },
      { id: "c3", fromSec: 17, toSec: 20, text: "Yeni hat çok iyi oldu" },
    ].map((cue) => (look === "line" ? cue : { ...cue, key: cue.text.split(" ").slice(-2).join(" ") })),
  });
  const open = async (c: Partial<FitCase>, size: SizeId, duration = 20) => {
    const media = { main: "portrait" as const };
    const page = await harness.open({ fields: REFERENCE, media, ...c }, size, { duration });
    opened.push(page);
    return page;
  };
  const boxOf = (o: OpenedPage, selector: string) =>
    o.page.evaluate((which) => {
      const el = [...document.querySelectorAll(which)].find((one) => one.getClientRects().length > 0);
      return el ? (el.getBoundingClientRect().toJSON() as DOMRect) : undefined;
    }, selector);

  /** The boxes of the words that are drawn of a cue. */
  const wordsOf = (o: OpenedPage) =>
    o.page.evaluate(() => {
      const boxes: DOMRect[] = [];
      for (const cue of document.querySelectorAll(".rs-cue")) {
        const walker = document.createTreeWalker(cue, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const range = document.createRange();
          range.selectNodeContents(walker.currentNode);
          boxes.push(...[...range.getClientRects()].map((rect) => rect.toJSON() as DOMRect));
        }
      }
      return boxes.filter((box) => box.width > 0);
    });

  it.each(SIZE_IDS.flatMap((size) => SUBTITLE_LOOKS.map((look) => [size, look] as const)))(
    "writes it over the open card, and at the foot once the card has folded: %s, %s",
    async (size, look) => {
      for (const c of [{}, { lang: "ar" }]) {
        const o = await open({ ...c, subtitles: said(look) }, size);
        expect(o.report.overflow).toEqual([]);
        await o.frame(4);
        const [card, logo, side] = await Promise.all(
          [".card", ".logo", ".side"].map((part) => boxOf(o, part)),
        );
        if (!card || !logo || !side) throw new Error("a part is not drawn");
        const high = await wordsOf(o);
        expect(high.length).toBeGreaterThan(1);
        const apart = (a: DOMRect, b: DOMRect) =>
          a.right <= b.x || b.right <= a.x || a.bottom <= b.y || b.bottom <= a.y;
        for (const line of high) {
          expect(line.bottom).toBeLessThan(card.y);
          expect(line.y).toBeGreaterThan(0);
          expect(apart(line, logo), "off the logo").toBe(true);
          expect(apart(line, side), "off the source").toBe(true);
        }

        await o.frame(11);
        const low = await boxOf(o, ".rs-cue");
        const sideThen = await boxOf(o, ".side");
        if (!low || !sideThen) throw new Error("a part is not drawn");
        expect(low.y).toBeGreaterThan(SIZES[size].height * 0.5);
        if (size !== "9:16") expect(sideThen.bottom).toBeLessThanOrEqual(low.y);
      }
    },
  );

  it("asks for a shorter card when it leaves what is said no room", async () => {
    const crowded = { fields: longest("M", "m"), subtitles: said("line") };
    const o = await open(crowded, "1:1");
    expect(o.report.overflow).toEqual([{ field: "description", kind: "clipped", ratio: expect.any(Number) }]);
  });

  it("begins its end only when the last word is said", async () => {
    const o = await open({ subtitles: said("line") }, "9:16");
    // The footage ends at 20 s; the page plays 2.6 s more.
    expect((await o.frame(19.7)).videoBlur).toBeLessThan(0.1);
    expect((await o.frame(22.5)).videoBlur).toBeGreaterThan(10);
    const silent = await open({}, "9:16");
    expect((await silent.frame(19.7)).videoBlur).toBeGreaterThan(5);
  });
});
