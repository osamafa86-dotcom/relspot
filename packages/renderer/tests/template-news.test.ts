import { SIZES, type SizeId } from "@relspot/core";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenedPage } from "../src/page.ts";
import {
  expectIdentityOnly,
  expectTemplateFits,
  type FitCase,
  fill,
  TEXT,
  templateHarness,
} from "./helpers/matrix.ts";

// The owner's reference card, word for word.
const REFERENCE = {
  category: "Filistin",
  headline: "Gözyaşlarıyla",
  highlight: "Son veda",
  description: "Kadınlar, bayrağa sarılı cenazenin başında sevdiklerini son yolculuğuna uğurladı.",
  source: "Kaynak: Sosyal medya",
};

expectTemplateFits("news", [
  { name: "the reference card", fields: REFERENCE, media: { main: "portrait" } },
  { name: "headline only", fields: { headline: "Son dakika" }, media: { main: "portrait" } },
  {
    name: "headline and highlight",
    fields: { headline: TEXT.tr, highlight: "Yeni hatlar" },
    media: { main: "landscape" },
  },
  {
    name: "longest Turkish capitals",
    fields: {
      category: fill("Ş", 24),
      headline: fill("İ", 60),
      highlight: fill("Ğ", 40),
      description: fill("ö", 200),
      source: fill("ç", 60),
    },
    media: { main: "square" },
  },
  {
    name: "longest wide letters",
    fields: {
      category: fill("M", 24),
      headline: fill("M", 60),
      highlight: fill("M", 40),
      description: fill("m", 200),
      source: fill("m", 60),
    },
    media: { main: "landscape" },
  },
  {
    name: "longest Arabic",
    lang: "ar",
    fields: {
      category: fill("ع", 24),
      headline: fill("ع", 60),
      highlight: fill("ع", 40),
      description: fill("ع", 200),
      source: fill("ع", 60),
    },
    media: { main: "square" },
  },
  {
    name: "Arabic",
    lang: "ar",
    fields: { category: "عاجل", headline: TEXT.arShort, highlight: "قرارات جديدة", source: "المصدر: وكالات" },
    media: { main: "landscape" },
  },
  {
    name: "Arabic that opens with Latin names",
    lang: "ar",
    fields: {
      category: "AA",
      headline: "Apple تكشف",
      highlight: "iPhone 16 الجديد",
      description: "WHO: الوزارة تعلن 1,250 حالة جديدة اليوم.",
      source: "Reuters",
    },
    media: { main: "landscape" },
  },
  {
    name: "English",
    fields: { headline: TEXT.latin, source: "Source: agencies" },
    media: { main: "landscape" },
  },
  {
    name: "mixed scripts",
    fields: { headline: TEXT.mixed, description: TEXT.mixed },
    media: { main: "portrait" },
  },
  { name: "tiny picture", fields: { headline: TEXT.tr }, media: { main: "tiny" } },
  {
    name: "whole picture on a blurred back",
    fields: REFERENCE,
    media: { main: "landscape" },
    fit: "contain-blur",
  },
]);

expectIdentityOnly("news", "main", async (o, size) => {
  // The card and its darkening are gone; the photo has the whole frame.
  expect(await o.page.locator(".card").isVisible()).toBe(false);
  expect(await o.page.locator(".mark").isVisible()).toBe(false);
  const { width, height } = SIZES[size];
  expect(await o.page.locator('[data-slot="main"]').boundingBox()).toEqual({ x: 0, y: 0, width, height });
});

describe('template "news"', () => {
  const harness = templateHarness("news");
  const opened: OpenedPage[] = [];
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((o) => o.close()));
  });
  const open = async (c: Omit<FitCase, "name">, size: SizeId = "9:16") => {
    const page = await harness.open({ media: { main: "portrait" }, ...c }, size);
    opened.push(page);
    return page;
  };
  const box = async (o: OpenedPage, selector: string) => {
    const rect = await o.page.locator(selector).boundingBox();
    if (!rect) throw new Error(`${selector} is not on the page`);
    return rect;
  };
  const fontSize = (o: OpenedPage, selector: string) =>
    o.page.locator(selector).evaluate((e) => Number.parseFloat(getComputedStyle(e).fontSize));
  /** The text as drawn: unlike textContent, innerText reflects text-transform. */
  const shown = (o: OpenedPage, selector: string) =>
    // biome-ignore lint/performance/useDomNodeTextContent: the test is about the transformed text
    o.page.locator(selector).evaluate((e) => (e as HTMLElement).innerText);
  const near = (actual: number, wanted: number, by: number) => Math.abs(actual - wanted) <= by;

  it("follows the owner's reference card at 9:16", async () => {
    const o = await open({ fields: REFERENCE });
    const logo = await box(o, "img[data-logo]");
    expect([logo.x, logo.y, Math.round(logo.width)]).toEqual([72, 288, 172]);

    const chip = await box(o, '[data-if="category"]');
    expect([chip.x, chip.height]).toEqual([72, 48]);
    expect(near(chip.y, 760, 2), `chip top ${chip.y}`).toBe(true);

    expect(await fontSize(o, '[data-field="headline"]')).toBe(102);
    const red = await box(o, '[data-field="highlight"]');
    expect(red.x).toBe(72);
    expect(near(red.y, 958, 3), `red box top ${red.y}`).toBe(true);
    expect(near(red.height, 124, 3), `red box height ${red.height}`).toBe(true);
    expect(near(red.width, 402, 8), `red box width ${red.width}`).toBe(true);

    expect(await fontSize(o, '[data-field="description"]')).toBe(32.8);
    const description = await box(o, '[data-field="description"]');
    expect(near(description.height, 90, 2), `description height ${description.height}`).toBe(true);
    expect(near(description.y, 1101, 4), `description top ${description.y}`).toBe(true);

    expect(await fontSize(o, '[data-field="source"]')).toBe(27.3);
    const source = await box(o, '[data-field="source"]');
    expect(near(source.y + source.height, 1250, 4), `source bottom ${source.y + source.height}`).toBe(true);
  });

  it("sets the chip, the headline and the highlight in the language's capitals", async () => {
    const o = await open({
      fields: { category: "gündem", headline: "şehir ışıkları", highlight: "yeni dönem" },
    });
    expect(await shown(o, '[data-field="category"]')).toBe("GÜNDEM");
    expect(await shown(o, '[data-field="headline"]')).toBe("ŞEHİR IŞIKLARI");
    expect(await shown(o, '[data-field="highlight"]')).toBe("YENİ DÖNEM");
  });

  it("leaves no trace of the parts that are left out", async () => {
    const o = await open({ fields: { headline: "Son dakika" } });
    expect(await o.page.locator("[data-if]").count()).toBe(0);
    expect(await o.page.locator("[data-field]").count()).toBe(1);
  });

  it("marks a bare headline with the brand's red square, and only then", async () => {
    const bare = await open({ fields: { headline: "Son dakika" } });
    const mark = await box(bare, ".mark");
    expect([mark.width, mark.height]).toEqual([30, 30]);
    expect(await bare.page.locator(".mark").evaluate((e) => getComputedStyle(e).backgroundColor)).toBe(
      "rgb(246, 75, 48)",
    );
    const withChip = await open({ fields: { headline: "Son dakika", category: "Gündem" } });
    expect(await withChip.page.locator(".mark").count()).toBe(0);
    const withHighlight = await open({ fields: { headline: "Son dakika", highlight: "Yeni" } });
    expect(await withHighlight.page.locator(".mark").count()).toBe(0);
  });

  it("keeps headline and highlight at one size, shrinking them together", async () => {
    const o = await open({
      fields: {
        headline: "İstanbul'da toplu taşımada yeni dönem başlıyor",
        highlight: "Hatlar bu hafta açılıyor",
      },
    });
    const size = await fontSize(o, '[data-field="headline"]');
    expect(size).toBeLessThan(102);
    expect(await fontSize(o, '[data-field="highlight"]')).toBe(size);
  });

  it("gives each line of a long highlight its own red box", async () => {
    const o = await open({
      fields: { headline: "Ulaşım", highlight: "Yeni hatlar bu hafta hizmete giriyor" },
    });
    const lines = await o.page.locator('[data-field="highlight"]').evaluate((e) => e.getClientRects().length);
    expect(lines).toBeGreaterThan(1);
    const gaps = await o.page.locator('[data-field="highlight"]').evaluate((e) => {
      const rects = [...e.getClientRects()];
      return rects.slice(1).map((rect, i) => rect.top - (rects[i]?.bottom ?? 0));
    });
    for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(2);
  });

  it("shows the play sign only over a video", async () => {
    const o = await open({ fields: { headline: "Son dakika", category: "Gündem" } });
    expect(await o.page.locator(".chip .play").isVisible()).toBe(false);
  });

  it("starts from the right for Arabic", async () => {
    const o = await open({
      lang: "ar",
      fields: { category: "عاجل", headline: "عنوان الخبر", highlight: "تفاصيل" },
    });
    const chip = await box(o, '[data-if="category"]');
    expect(chip.x + chip.width).toBe(1080 - 72);
    const logo = await box(o, "img[data-logo]");
    expect(logo.x + logo.width).toBe(1080 - 72);
    const red = await box(o, '[data-field="highlight"]');
    expect(red.x + red.width).toBe(1080 - 72);
  });

  it("keeps an Arabic card right to left when its lines open with Latin names", async () => {
    const o = await open({
      lang: "ar",
      fields: {
        headline: "Apple تكشف",
        description: "WHO: الوزارة تعلن 1,250 حالة جديدة اليوم.",
        source: "Reuters (AA).",
      },
    });
    const xOf = (selector: string, part: string) =>
      o.page.locator(selector).evaluate((el, needle) => {
        const texts = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let node = texts.nextNode() as Text | null; node; node = texts.nextNode() as Text | null) {
          const at = node.data.indexOf(needle);
          if (at < 0) continue;
          const range = document.createRange();
          range.setStart(node, at);
          range.setEnd(node, at + needle.length);
          return range.getBoundingClientRect().x;
        }
        throw new Error(`"${needle}" is not there`);
      }, part);
    // Arabic sentences start at the right even when their first word is Latin.
    expect(await xOf('[data-field="headline"]', "Apple")).toBeGreaterThan(
      await xOf('[data-field="headline"]', "تكشف"),
    );
    expect(await xOf('[data-field="description"]', "WHO")).toBeGreaterThan(
      await xOf('[data-field="description"]', "الوزارة"),
    );
    // A wholly Latin line keeps its own order and sits against the right edge with the rest.
    expect(await xOf('[data-field="source"]', ".")).toBeGreaterThan(
      await xOf('[data-field="source"]', "Reuters"),
    );
    for (const selector of ['[data-field="headline"]', '[data-field="source"]']) {
      const right = await o.page.locator(selector).evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return range.getBoundingClientRect().right;
      });
      expect(Math.abs(right - (1080 - 72)), selector).toBeLessThan(3);
    }
  });

  it("keeps the whole picture when asked, on a blurred copy of it", async () => {
    const o = await open({
      fields: { headline: "Son dakika" },
      media: { main: "landscape" },
      fit: "contain-blur",
    });
    expect(await o.page.locator('[data-slot="main"] img').count()).toBe(2);
  });

  it("keeps the text clear of the logo at every size, even at full length", async () => {
    const longest = {
      category: fill("M", 24),
      headline: fill("M", 60),
      highlight: fill("M", 40),
      description: fill("m", 200),
      source: fill("m", 60),
    };
    for (const size of ["9:16", "4:5", "1:1", "16:9"] as const) {
      const o = await open({ fields: longest }, size);
      const logo = await box(o, "img[data-logo]");
      const chip = await box(o, '[data-if="category"]');
      expect(
        chip.y,
        `${size}: chip top ${chip.y}, logo bottom ${logo.y + logo.height}`,
      ).toBeGreaterThanOrEqual(logo.y + logo.height + 24);
    }
  });
});
