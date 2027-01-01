import path from "node:path";
import { type MotionForm, SIZES } from "@relspot/core";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { loadBrand } from "../src/brand.ts";
import { type OpenedPage, openTemplatePage } from "../src/page.ts";
import { loadTemplate } from "../src/templates.ts";
import { testBrowser } from "./helpers/browser.ts";
import { fixtures, repoBrand, repoShared } from "./helpers/paths.ts";

const opened: OpenedPage[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((o) => o.close()));
});

/** The fixture "rt-lines" over a clip of ten seconds: line n of a text comes in from n to n + 1 s. */
async function open(
  fields: Record<string, string>,
  lang = "en",
  motion: MotionForm = "full",
): Promise<OpenedPage> {
  const template = await loadTemplate(path.join(fixtures, "rt-lines"), true);
  const brand = await loadBrand(repoBrand);
  const page = await openTemplatePage(await testBrowser(), {
    template,
    brand,
    brandDir: repoBrand,
    sharedDir: repoShared,
    data: {
      mode: "overlay",
      lang,
      size: { id: "1:1", ...SIZES["1:1"] },
      outputScale: 1,
      identityOnly: false,
      fields,
      media: {},
      brand: {
        name: brand.name,
        logoUrl: `/brand/${brand.logo.file}`,
        logoOnDarkUrl: `/brand/${brand.logo.fileOnDark}`,
      },
      duration: 10,
      motion,
    },
    mediaFiles: {},
    scale: 1,
    timeoutMs: 15000,
  });
  opened.push(page);
  return page;
}

const raw = async (png: Buffer) => sharp(png).ensureAlpha().raw().toBuffer();

/** How many pixels of two pictures differ by more than an edge's shade. */
async function differing(a: Buffer, b: Buffer): Promise<number> {
  const [one, two] = [await raw(a), await raw(b)];
  let count = 0;
  for (let i = 3; i < one.length; i += 4) if (Math.abs((one[i] ?? 0) - (two[i] ?? 0)) > 48) count++;
  return count;
}

const drawnPixels = async (png: Buffer) => (await raw(png)).filter((v, i) => i % 4 === 3 && v > 200).length;

const LONG = {
  headline: "City council approves the new transport plan for the whole region",
  tag: "New lines open this week",
};

describe("a text split into its lines", () => {
  it("has one element for each line, numbered, and says how many there are", async () => {
    const o = await open(LONG);
    const lines = await o.page.locator(".headline .rs-line").evaluateAll((els) =>
      els.map((el) => ({
        line: getComputedStyle(el).getPropertyValue("--line"),
        // biome-ignore lint/performance/useDomNodeTextContent: only what is drawn counts
        text: (el as HTMLElement).innerText.replace(/\s+/g, " ").trim(),
      })),
    );
    expect(lines.length).toBeGreaterThan(2);
    expect(lines.map((l) => Number(l.line))).toEqual(lines.map((_, i) => i));
    expect(lines.map((l) => l.text).join(" ")).toBe(LONG.headline.toUpperCase());
    const count = await o.page
      .locator(".headline")
      .evaluate((el) => getComputedStyle(el).getPropertyValue("--lines"));
    expect(Number(count)).toBe(lines.length);
  });

  for (const [name, lang, fields] of [
    ["English", "en", LONG],
    [
      "Turkish",
      "tr",
      { headline: "Şehirde yeni dönem: İstanbul'da ulaşım ağı hızla genişliyor", tag: "Yeni hatlar" },
    ],
    [
      "Arabic",
      "ar",
      { headline: "تواجد للمستوطنين عند بوابة بلدة قصرة جنوب مدينة نابلس", tag: "مشاهد من المكان قبل قليل" },
    ],
    [
      "Arabic in a padded box of several lines",
      "ar",
      {
        headline: "تواجد للمستوطنين عند بوابة بلدة قصرة جنوب مدينة نابلس",
        tag: "ثلاثة خطوط نقل جديدة للمدينة تبدأ عملها مطلع الأسبوع المقبل وتصل الأحياء الشرقية",
      },
    ],
    [
      "Arabic with Latin and digits across the break",
      "ar",
      { headline: "انطلاق قمة Summit 2026 New York City (1,250) بمشاركة 22 دولة", tag: "WHO: 15 حالة" },
    ],
  ] as const) {
    it(`looks at rest exactly as the still design does: ${name}`, async () => {
      const still = (await (await open({ ...fields }, lang, "still")).frame(0)).png;
      const o = await open({ ...fields }, lang);
      expect(await o.page.locator(".headline .rs-line").count()).toBeGreaterThan(1);
      const settled = (await o.frame(9.9)).png;
      expect(await drawnPixels(still)).toBeGreaterThan(5000);
      expect(await differing(settled, still)).toBeLessThan(20);
    });
  }

  it("brings its lines in one after the other", async () => {
    const o = await open({ headline: LONG.headline });
    const lines = await o.page.locator(".headline .rs-line").count();
    const drawn: number[] = [];
    for (let line = 0; line <= lines; line++) drawn.push(await drawnPixels((await o.frame(line)).png));
    expect(drawn[0]).toBe(0);
    for (let line = 1; line <= lines; line++)
      expect(drawn[line]).toBeGreaterThan((drawn[line - 1] ?? 0) + 500);
  });

  it("gives each line the box its text has, padding and all", async () => {
    const o = await open(LONG, "ar");
    const boxes = await o.page.locator(".tag").evaluate((el) => {
      const flat = (r: DOMRect) => [r.x, r.y, r.width, r.height].map((v) => Math.round(v * 8) / 8);
      const own = [...(el.querySelector(":scope > .ink") as HTMLElement).getClientRects()].map(flat);
      // The lines are measured where they rest.
      for (const animation of document.getAnimations()) animation.currentTime = 9900;
      const lines = [...el.querySelectorAll(".rs-line")].map((line) => flat(line.getBoundingClientRect()));
      const first = ["x", "y", "w", "h"].map((side) =>
        Number.parseFloat(document.documentElement.style.getPropertyValue(`--rect-tag-${side}`)),
      );
      return { own, lines, first: first.map((v) => Math.round(v * 8) / 8) };
    });
    expect(boxes.lines.length).toBeGreaterThan(0);
    expect(boxes.lines).toEqual(boxes.own);
    // The name after data-lines gives the first line's place to the whole page.
    expect(boxes.first).toEqual(boxes.own[0]);
  });

  // Chromium sets an Arabic line of a cloned box apart by the box's padding where its text node
  // ends with the space that ends the line.
  for (const [name, lang, tag] of [
    ["Arabic", "ar", "ثلاثة خطوط نقل جديدة للمدينة تبدأ عملها مطلع الأسبوع المقبل وتصل الأحياء الشرقية"],
    ["Turkish", "tr", "Üç yeni ulaşım hattı birden geliyor ve şehrin doğu mahallelerine kadar uzanıyor"],
  ] as const) {
    it(`keeps every line's words where they stood in their padded box: ${name}`, async () => {
      const o = await open({ headline: "x", tag }, lang);
      const places = await o.page.locator(".tag").evaluate((el) => {
        for (const animation of document.getAnimations()) animation.currentTime = 9900;
        const box = (r: DOMRect) => [r.left, r.right].map((v) => Math.round(v));
        const ink = (of: Element) => [...(of.querySelector(".ink") as HTMLElement).getClientRects()].map(box);
        const copies = [...el.querySelectorAll(".rs-line-text")].map(ink);
        return { own: ink(el), copies };
      });
      expect(places.own.length).toBeGreaterThan(1);
      expect(places.copies.length).toBe(places.own.length);
      for (const copy of places.copies) expect(copy).toEqual(places.own);
    });
  }

  it("leaves a page that does not move as it is", async () => {
    const o = await open(LONG, "en", "still");
    expect(await o.page.locator(".rs-line").count()).toBe(0);
  });

  it("does not hold the text twice for whoever reads the fields", async () => {
    const o = await open(LONG);
    expect(await o.page.locator('[data-field="headline"]').count()).toBe(1);
    expect(o.missingGlyphs).toEqual([]);
    expect(o.report.overflow).toEqual([]);
  });

  it("names a character the brand's fonts lack once, with its field", async () => {
    const o = await open({ headline: "Yeni 漢 dönem" }, "tr");
    expect(o.missingGlyphs.map((issue) => [issue.field, issue.characters])).toEqual([["headline", ["漢"]]]);
  });
});
