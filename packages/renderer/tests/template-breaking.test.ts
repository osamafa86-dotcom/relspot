import { aloneCut, SIZE_IDS, type SizeId } from "@relspot/core";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenedPage } from "../src/page.ts";
import {
  expectIdentityOnly,
  expectTemplateFits,
  expectVideoFits,
  type FitCase,
  fill,
  TEXT,
  templateHarness,
} from "./helpers/matrix.ts";

const NEWS = {
  headline: "اتفاق على وقف إطلاق النار برعاية UNICEF و12 دولة يبدأ",
  highlight: "صباح يوم الأحد المقبل",
};
const longest = (upper: string, lower: string) => ({
  headline: fill(upper, 120),
  highlight: fill(upper, 50),
  account: fill(lower, 30),
  source: fill(lower, 40),
});
const cases: FitCase[] = [
  {
    name: "everything in Arabic",
    lang: "ar",
    fields: { ...NEWS, account: "example.page", source: "المصدر: رويترز" },
  },
  { name: "a few Arabic words", lang: "ar", fields: { headline: "هدنة" } },
  { name: "longest Arabic", lang: "ar", fields: longest("ع", "ع"), media: { main: "portrait" } },
  {
    name: "Turkish",
    fields: { headline: TEXT.tr, highlight: "İlk sefer yarın", account: "example", source: "Kaynak: AA" },
    media: { main: "landscape" },
  },
  { name: "longest Turkish capitals", lang: "tr", fields: longest("Ş", "ğ") },
  { name: "longest wide letters", lang: "en", fields: longest("M", "m"), media: { main: "square" } },
  { name: "English", lang: "en", fields: { headline: TEXT.latin } },
  { name: "mixed scripts", lang: "ar", fields: { headline: TEXT.mixed } },
];
expectTemplateFits("breaking", cases);
// Shorter than the motion, as a picture is held, and with room for the whole of it.
expectVideoFits(
  "breaking",
  cases.map((c) => ({ media: { main: "portrait" }, ...c })),
  { durations: [1, 7.5, 20] },
);
/** A white frame of footage. */
const WHITE = `data:image/png;base64,${(
  await sharp({ create: { width: 54, height: 96, channels: 3, background: "#fff" } })
    .png()
    .toBuffer()
).toString("base64")}`;
/** How light a picture is in a strip across it, this far down, from 0 to 255. */
async function lightOf(picture: Buffer, down: number): Promise<number> {
  const { width, height } = await sharp(picture).metadata();
  const strip = { left: 0, top: Math.round(height * down), width, height: 8 };
  const { channels } = await sharp(await sharp(picture).extract(strip).png().toBuffer()).stats();
  return channels.reduce((sum, { mean }) => sum + mean, 0) / channels.length;
}
expectIdentityOnly("breaking", "main", async (o) => {
  for (const id of ["word", "line", "news", "flash"])
    expect(await o.page.locator(`#${id}`).count(), id).toBe(0);
  // The picture is as it came: neither darkened nor lit, nor blurred, nor moved.
  expect(await lightOf(await o.film(4, { url: WHITE, soft: false }), 0.5)).toBeGreaterThan(252);
});

const opened: OpenedPage[] = [];
afterEach(async () => {
  for (const page of opened.splice(0)) await page.close();
});

const boxOf = (o: OpenedPage, selector: string): Promise<DOMRect> =>
  o.page.evaluate((of) => document.querySelector(of)?.getBoundingClientRect().toJSON(), selector);
const opacityOf = (o: OpenedPage, selector: string): Promise<number> =>
  o.page.evaluate(
    (of) => Number(getComputedStyle(document.querySelector(of) as HTMLElement).opacity),
    selector,
  );
/** The news as it stands: each row's words, and whether it is on a band. */
const rowsOf = (o: OpenedPage): Promise<{ text: string; band: boolean }[]> =>
  o.page.evaluate(() =>
    [...document.querySelectorAll(".ln")].map((row) => ({
      text: [...row.querySelectorAll(".w")].map((word) => word.textContent).join(" "),
      band: row.querySelector(".hl") !== null,
    })),
  );

describe('template "breaking" in time', () => {
  const harness = templateHarness("breaking");
  const open = async (c: Partial<FitCase>, size: SizeId, duration = 7.5, blank = false) => {
    const clip = { duration, ...(blank ? { cut: aloneCut("blank", duration) } : {}) };
    const page = await harness.open(
      { lang: "ar", fields: NEWS, media: { main: "portrait" }, ...c },
      size,
      clip,
    );
    opened.push(page);
    return page;
  };

  it("is the reel it was approved as, to the pixel, for the news it was approved with", async () => {
    const o = await open(
      {
        fields: {
          headline: "ترمب: إيران تصعد هجماتها على الملاحة والتجارة العالمية بهدف إحداث",
          highlight: "نقص عالمي في النفط والطاقة",
          account: "*pal*postn",
        },
      },
      "9:16",
    );
    expect(o.report.timeline).toEqual([[0, 9.6]]);
    expect(await rowsOf(o)).toEqual([
      { text: "ترمب:", band: false },
      { text: "إيران تصعد هجماتها", band: false },
      { text: "على الملاحة والتجارة", band: false },
      { text: "العالمية بهدف إحداث", band: false },
      { text: "نقص عالمي", band: true },
      { text: "في النفط والطاقة", band: true },
    ]);
    const places = async (...selectors: string[]) => {
      const boxes = await Promise.all(selectors.map((selector) => boxOf(o, selector)));
      return boxes.map(({ x, y, width, height }) =>
        [x, y, width, height].map((v) => Math.round(v * 100) / 100),
      );
    };
    await o.film(4);
    expect(await places("#handle", ".ln:nth-child(2) .w:last-child i")).toEqual([
      [90, 1462, 351.59, 46.2],
      [163.61, 705, 345.91, 104],
    ]);
    // The tag hangs from the logo, which is as high as an outlet's own logo is.
    const [logo, tag] = [await boxOf(o, "#logo"), await boxOf(o, "#line")];
    expect([logo.x, logo.y, tag.x, tag.width, tag.height]).toEqual([90, 200, 90, 200, 66]);
    expect(Math.abs(tag.y - (logo.y + logo.height) - 18.6)).toBeLessThan(0.6);
    expect(await places(".ln:nth-child(5) .hl", ".ln:nth-child(6) .hl")).toEqual([
      [466.73, 1122, 543.27, 143],
      [300.02, 1264, 709.98, 160],
    ]);
  });

  it.each(SIZE_IDS)(
    "strikes at once, settles under the logo, tells the news and ends with the logo, at %s",
    async (size) => {
      const o = await open({}, size);
      const { width, height } = o.page.viewportSize() as { width: number; height: number };
      const inFrame = (box: DOMRect) =>
        box.left >= 0 && box.top >= 0 && box.right <= width && box.bottom <= height;

      await o.film(0.65);
      const struck = await boxOf(o, "#word");
      expect(struck.width).toBeGreaterThan(Math.min(width, height) * 0.55);
      expect(inFrame(struck)).toBe(true);
      expect(Math.abs(struck.left + struck.width / 2 - width / 2)).toBeLessThan(20);
      expect((await boxOf(o, "#line")).top).toBeGreaterThan(struck.bottom);

      await o.film(1.55);
      const [logo, tag, word] = [await boxOf(o, "#logo"), await boxOf(o, "#line"), await boxOf(o, "#word")];
      expect(tag.top).toBeGreaterThan(logo.bottom);
      expect(tag.top - logo.bottom).toBeLessThan(24);
      expect(Math.abs(tag.left - logo.left)).toBeLessThan(1);
      expect(word.width).toBeLessThan(tag.width);
      expect(word.left).toBeGreaterThan(tag.left);
      expect(await opacityOf(o, ".w i")).toBe(1);

      await o.film(6);
      expect(await opacityOf(o, ".ln:last-child .w:last-child i")).toBe(1);
      expect((await boxOf(o, ".ln")).top).toBeGreaterThan((await boxOf(o, "#line")).bottom);
      await o.film(8.6);
      expect(await opacityOf(o, "#news")).toBe(0);
      const end = await boxOf(o, "#logo");
      expect(inFrame(end)).toBe(true);
      expect(end.width).toBeGreaterThan(logo.width * 1.8);
      expect(Math.abs(end.left + end.width / 2 - width / 2)).toBeLessThan(2);
      expect((await boxOf(o, "#line")).top).toBeGreaterThan(end.bottom);
    },
  );

  it.each([1, 7.5, 12.6, 17, 30])(
    "opens its bands where its sound has its blow: over a clip of %i s",
    async (sec) => {
      const o = await open({}, "9:16", sec);
      const wide = async (at: number) => {
        await o.film(at);
        return (await boxOf(o, ".hl")).width;
      };
      expect(await wide(1.78)).toBe(0);
      expect(await wide(2.06)).toBeGreaterThan(40);
    },
  );

  it("draws the same instant the same way, wherever it came from", async () => {
    const [one, two] = [await open({}, "9:16"), await open({}, "9:16")];
    for (const at of [1.2, 1.5, 1.9, 2.4]) await one.film(at);
    const [moved, fresh] = await Promise.all(
      [await one.film(5), await two.film(5)].map((shot) => sharp(shot).raw().toBuffer()),
    );
    // The browser draws again only what changed: the edge of a letter may come out a shade apart.
    let most = 0;
    moved?.forEach((value, i) => {
      most = Math.max(most, Math.abs(value - (fresh?.[i] as number)));
    });
    expect(most).toBeLessThan(8);
  });

  it("draws its own ground over nothing, and none over footage", async () => {
    const blank = await open({}, "9:16", 7.5, true);
    const { channels } = await sharp(await blank.film(0.9)).stats();
    expect(channels[0]?.mean).toBeGreaterThan(30);
    expect(await blank.page.locator(".no-picture").count()).toBe(1);
    expect(await (await open({}, "9:16")).page.locator(".no-picture").count()).toBe(0);
  });

  it("leaves a long clip free once the news has been read, and keeps the logo and the tag on it", async () => {
    const o = await open({}, "9:16", 20);
    const white = { url: WHITE, soft: false };
    expect(await lightOf(await o.film(6, white), 0.85)).toBeLessThan(90);
    expect(await lightOf(await o.film(13, white), 0.5)).toBeGreaterThan(215);
    expect(await opacityOf(o, "#news")).toBe(0);
    expect((await boxOf(o, "#line")).top).toBeGreaterThan((await boxOf(o, "#logo")).bottom);
    expect(await opacityOf(o, "#word")).toBe(1);
  });

  it.each([
    ["ar", "ar"],
    ["tr", "tr"],
    ["en", "en"],
    ["de", "en"],
  ])("writes its word in the language of the news: %s", async (lang, word) => {
    const o = await open({ lang }, "1:1");
    const said = await o.page.evaluate(() =>
      [...document.querySelectorAll<SVGElement>("#word svg")].map((svg) => svg.dataset.word),
    );
    expect(said).toEqual([word]);
  });

  it("keeps a name in the other script in its own order", async () => {
    const o = await open({ fields: { headline: "شركة Open AI تطلق GPT 5 اليوم" } }, "16:9");
    await o.film(5);
    const left = await o.page.evaluate(() =>
      Object.fromEntries(
        [...document.querySelectorAll(".w")].map((w) => [w.textContent, w.getBoundingClientRect().left]),
      ),
    );
    expect(left.Open).toBeLessThan(left.AI as number);
    expect(left.GPT).toBeLessThan(left["5"] as number);
    expect(left["اليوم"]).toBeLessThan(left.GPT as number);
  });

  it("says so when a word is wider than the page", async () => {
    const o = await open({ fields: { headline: "م".repeat(100) } }, "9:16");
    expect(o.report.overflow).toMatchObject([{ field: "headline", kind: "clipped" }]);
  });
});
