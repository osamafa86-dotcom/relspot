import type { Cut, SceneText } from "@relspot/core";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenedPage } from "../src/page.ts";
import { type FitCase, templateHarness } from "./helpers/matrix.ts";

// Final ي carries its dots lowest under the line of writing, and لأ its hamza highest over it.
const DEEP_AND_HIGH = "لأي";
const LONG = Array.from({ length: 12 }, () => DEEP_AND_HIGH).join(" ");

interface Reach {
  /** The size of the type, in pixels. Everything else is in parts of it. */
  size: number;
  /** From one line of writing to the next. */
  pitch: number;
  /** How far the letters reach over their line of writing and under it. */
  over: number;
  under: number;
  /** Where the writing's first and last lines lie in the page, in pixels. */
  first: number;
  last: number;
  /** The red boxes of the lines: how far each reaches over and under its line of writing. */
  boxes: { over: number; under: number; top: number }[];
}

/** Measures an element's letters with the face that draws them, and the lines they stand on. */
const reach = (page: OpenedPage, selector: string): Promise<Reach> =>
  page.page
    .locator(selector)
    .first()
    .evaluate((el, letters) => {
      const style = getComputedStyle(el);
      const size = Number.parseFloat(style.fontSize);
      const ink = (document.createElement("canvas") as HTMLCanvasElement).getContext("2d");
      if (!ink) throw new Error("no canvas");
      ink.font = `${style.fontWeight} 100px ${style.fontFamily}`;
      const drawn = ink.measureText(letters);

      // A mark with no height stands on the line of writing.
      const mark = () => {
        const made = document.createElement("span");
        made.style.cssText = "display:inline-block;width:0;height:0;padding:0";
        return made;
      };
      const [start, end] = [mark(), mark()];
      const boxed = el.querySelector(".ink") ?? (el.matches(".name") ? el.firstElementChild : null);
      const text = boxed ?? el;
      text.prepend(start);
      text.append(end);
      const first = start.getBoundingClientRect().bottom;
      const last = end.getBoundingClientRect().bottom;
      const rects = boxed ? [...boxed.getClientRects()] : [];
      start.remove();
      end.remove();
      const pitch = Number.parseFloat(style.lineHeight);
      return {
        size,
        pitch: pitch / size,
        over: drawn.actualBoundingBoxAscent / 100,
        under: drawn.actualBoundingBoxDescent / 100,
        first,
        last,
        boxes: rects.map((rect, line) => ({
          over: (first + line * pitch - rect.top) / size,
          under: (rect.bottom - first - line * pitch) / size,
          top: rect.top,
        })),
      };
    }, DEEP_AND_HIGH);

/** The dots of one line stay clear of the hamzas of the next. */
function expectApart(found: Reach, what: string): void {
  expect(found.under, `${what}: the letters reach under their line`).toBeGreaterThan(0.3);
  expect(found.last, `${what}: several lines`).toBeGreaterThan(found.first + found.size);
  expect(found.pitch, `${what}: from line to line`).toBeGreaterThanOrEqual(found.over + found.under + 0.03);
}

/** Every red box holds the letters of its line whole, and leaves the next box a gap. */
function expectBoxed(found: Reach, what: string): void {
  expect(found.boxes.length, `${what}: has boxes`).toBeGreaterThan(0);
  for (const box of found.boxes) {
    expect(box.over, `${what}: over the letters`).toBeGreaterThanOrEqual(found.over + 0.015);
    expect(box.under, `${what}: under the letters`).toBeGreaterThanOrEqual(found.under + 0.015);
    expect(found.pitch - box.over - box.under, `${what}: between two boxes`).toBeGreaterThan(0.03);
  }
}

const opened: OpenedPage[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((page) => page.close()));
});

describe("Turkish capitals in the red boxes", () => {
  const harness = templateHarness("news");
  /** The boxes of the highlight, and how many white pixels each has in its top edge and just over it. */
  const boxes = async (highlight: string) => {
    const page = await harness.open(
      {
        lang: "tr",
        media: { main: "portrait" },
        paint: "#101418",
        fields: { headline: "Son tören", highlight },
      },
      "9:16",
    );
    opened.push(page);
    const rects = await page.page
      .locator(".highlight .ink")
      .evaluate((el) => [...el.getClientRects()].map(({ x, y, width, height }) => ({ x, y, width, height })));
    const png = await page.capture();
    return Promise.all(
      rects.map(async (rect) => {
        const top = Math.round(rect.y);
        const { data, info } = await sharp(png)
          .extract({ left: Math.round(rect.x), top: top - 6, width: Math.round(rect.width), height: 8 })
          .raw()
          .toBuffer({ resolveWithObject: true });
        let white = 0;
        for (let i = 0; i < data.length; i += info.channels) {
          if (Math.min(data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0) > 150) white++;
        }
        return { ...rect, white };
      }),
    );
  };

  it("holds the dots of İ and the bow of Ğ, and keeps a gap between two boxes", async () => {
    const [first, second] = await boxes("En güzel dağlar ve eski şehirler");
    if (!first || !second) throw new Error("the highlight has one line");
    expect(first.white, "over the first box").toBe(0);
    expect(second.white, "over the second box").toBe(0);
    expect(second.y - first.y - first.height).toBeGreaterThanOrEqual(6);
  });

  it("leaves the box as the reference has it without such a mark", async () => {
    const [plain] = await boxes("Son veda");
    const [marked] = await boxes("Son düğün");
    expect(plain?.height).toBeLessThan(marked?.height ?? 0);
  });
});

describe("Arabic in the news card", () => {
  const harness = templateHarness("news");
  const open = async (fields: FitCase["fields"], clip?: { duration: number; cut?: Cut }) => {
    const page = await harness.open({ lang: "ar", media: { main: "portrait" }, fields }, "9:16", clip);
    opened.push(page);
    return page;
  };

  it("keeps the lines of the headline and of the highlight apart", async () => {
    const page = await open({
      headline: LONG.slice(0, 47),
      highlight: LONG.slice(0, 39),
      description: `${LONG} ${LONG}`,
    });
    const headline = await reach(page, ".headline");
    const highlight = await reach(page, ".highlight");
    expectApart(headline, "headline");
    expectApart(highlight, "highlight");
    expectApart(await reach(page, ".description"), "description");
    expectBoxed(highlight, "highlight");
    // The first red box begins under the headline's lowest dots.
    const lowest = headline.last + headline.under * headline.size;
    expect(highlight.boxes[0]?.top).toBeGreaterThan(lowest);
  });

  it("holds the letters whole in the strip the card folds into", async () => {
    const page = await open({ category: DEEP_AND_HIGH, headline: "عنوان الخبر" }, { duration: 15 });
    const strip = await reach(page, ".strip");
    const box = await page.page.locator(".strip").evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    });
    expect(strip.first - strip.over * strip.size - box.top, "over the letters").toBeGreaterThanOrEqual(2);
    expect(box.bottom - strip.first - strip.under * strip.size, "under them").toBeGreaterThanOrEqual(2);
  });

  it("keeps the texts of a montage's scenes apart and inside their boxes", async () => {
    const texts: SceneText[] = [
      { kind: "statement", text: LONG.slice(0, 47), detail: `${LONG} ${LONG}`.slice(0, 87) },
      { kind: "label", text: LONG },
      { kind: "number", text: "128", detail: LONG.slice(0, 47) },
      { kind: "quote", text: LONG, detail: LONG.slice(0, 31) },
    ];
    const cut: Cut = {
      id: "cut",
      fps: { num: 25, den: 1 },
      scenes: [undefined, ...texts, undefined].map((text, index) => ({
        id: `s${index + 1}`,
        mediaId: "m1",
        inSec: 0,
        outSec: 6,
        ...(text === undefined ? {} : { text }),
      })),
    };
    const page = await open({ headline: DEEP_AND_HIGH }, { duration: 36, cut });
    const scene = (id: string, part: string) => reach(page, `[data-scene-id="${id}"] ${part}`);
    expectApart(await scene("s2", ".scene-text"), "statement");
    expectApart(await scene("s2", ".scene-detail"), "its detail");
    expectApart(await scene("s3", ".scene-text"), "label");
    expectBoxed(await scene("s3", ".scene-text"), "label");
    expectBoxed(await scene("s4", ".scene-detail"), "what a number counts");
    expectApart(await scene("s5", ".scene-text"), "quote");
    expectBoxed(await scene("s5", ".scene-detail"), "who said it");
  });
});

describe("Arabic in the other templates", () => {
  const quote = templateHarness("quote");
  const text = templateHarness("text");
  const frame = templateHarness("frame");
  const keep = (page: OpenedPage) => {
    opened.push(page);
    return page;
  };

  it("keeps a quotation's lines apart, and the name whole in its box", async () => {
    const page = keep(
      await quote.open({ lang: "ar", fields: { quote: LONG, speaker: LONG.slice(0, 43) } }, "4:5"),
    );
    expectApart(await reach(page, ".quote"), "quote");
    expectBoxed(await reach(page, ".name"), "name");
  });

  it("keeps the lines of a text card apart", async () => {
    const fields = { headline: LONG, body: `${LONG} ${LONG} ${LONG}` };
    const page = keep(await text.open({ lang: "ar", fields }, "4:5"));
    expectApart(await reach(page, ".headline"), "headline");
    expectApart(await reach(page, ".body"), "body");
  });

  it("keeps the lines of a frame's caption apart", async () => {
    const page = keep(
      await frame.open({ lang: "ar", media: { main: "landscape" }, fields: { caption: LONG } }, "4:5"),
    );
    expectApart(await reach(page, ".words"), "caption");
  });
});
