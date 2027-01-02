import { writeFile } from "node:fs/promises";
import path from "node:path";
import { type MediaFit, SIZES, type SizeId } from "@relspot/core";
import { afterEach, describe, expect, it } from "vitest";
import { loadBrand } from "../src/brand.ts";
import {
  openTemplatePage,
  type PageData,
  type PageMedia,
  TemplatePageError,
  TemplateTimeoutError,
} from "../src/page.ts";
import { loadTemplate } from "../src/templates.ts";
import { testBrowser } from "./helpers/browser.ts";
import { makeImage } from "./helpers/images.ts";
import { fixtures, repoBrand, repoShared } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

type Opened = Awaited<ReturnType<typeof openTemplatePage>>;
const opened: Opened[] = [];
const mediaFiles: Record<string, string> = {};

afterEach(async () => {
  await Promise.all(opened.splice(0).map((o) => o.close()));
});

async function open(
  patch: Partial<PageData> = {},
  opts: { template?: string; timeoutMs?: number; size?: SizeId } = {},
): Promise<Opened> {
  const template = await loadTemplate(path.join(fixtures, opts.template ?? "rt-basic"), true);
  const brand = await loadBrand(repoBrand);
  const id = opts.size ?? "9:16";
  const data: PageData = {
    mode: "image",
    lang: brand.language,
    size: { id, ...SIZES[id] },
    outputScale: 1,
    identityOnly: false,
    fields: { headline: "Headline" },
    media: {},
    brand: {
      name: brand.name,
      logoUrl: `/brand/${brand.logo.file}`,
      logoOnDarkUrl: `/brand/${brand.logo.fileOnDark}`,
    },
    ...patch,
  };
  const page = await openTemplatePage(await testBrowser(), {
    template,
    brand,
    brandDir: repoBrand,
    sharedDir: repoShared,
    data,
    mediaFiles,
    scale: 1,
    timeoutMs: opts.timeoutMs ?? 15000,
  });
  opened.push(page);
  return page;
}

async function media(
  id: string,
  width: number,
  height: number,
  opts: { fit?: MediaFit; focusX?: number; focusY?: number } = {},
): Promise<PageMedia> {
  const file = path.join(await tempDir(), `${id}.png`);
  await makeImage(file, width, height);
  mediaFiles[id] = file;
  return {
    id,
    kind: "image",
    url: `/media/${id}`,
    width,
    height,
    fit: opts.fit ?? "cover",
    focusX: opts.focusX ?? 0.5,
    focusY: opts.focusY ?? 0.5,
  };
}

const headline = (o: Opened) => o.page.locator('[data-field="headline"]');
const fontSize = (o: Opened) => headline(o).evaluate((e) => Number.parseFloat(getComputedStyle(e).fontSize));
const loadedFonts = (o: Opened) =>
  o.page.evaluate(() =>
    [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family.replaceAll('"', "")),
  );
/** The text as drawn: unlike textContent, innerText reflects text-transform. */
const shownText = (o: Opened, selector: string) =>
  // biome-ignore lint/performance/useDomNodeTextContent: the test is about the transformed text
  o.page.locator(selector).evaluate((e) => (e as HTMLElement).innerText);
/** Where the given part of the headline's text is drawn: its left edge. */
const xOf = (o: Opened, part: string) =>
  headline(o).evaluate((el, needle) => {
    const texts = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode() as Text | null; node; node = texts.nextNode() as Text | null) {
      const at = node.data.indexOf(needle);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + needle.length);
      return range.getBoundingClientRect().x;
    }
    throw new Error(`"${needle}" is not in the headline`);
  }, part);
/** The left and right edges of the headline's text and of its box. */
const edges = (o: Opened) =>
  headline(o).evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const text = range.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    return { text: { left: text.left, right: text.right }, box: { left: box.left, right: box.right } };
  });
const root = (o: Opened, attribute: string) =>
  o.page.evaluate((name) => document.documentElement.getAttribute(name), attribute);

describe("fields", () => {
  it("fills a field with its text, in the direction of the piece's language", async () => {
    const AR = "عنوان قصير";
    const o = await open({ lang: "ar", fields: { headline: AR } });
    expect(await headline(o).textContent()).toBe(AR);
    expect(await headline(o).getAttribute("dir")).toBeNull();
    expect(await headline(o).evaluate((e) => getComputedStyle(e).direction)).toBe("rtl");

    const latin = await open({ fields: { headline: "Latin headline" } });
    expect(await headline(latin).textContent()).toBe("Latin headline");
    expect(await headline(latin).evaluate((e) => getComputedStyle(e).direction)).toBe("ltr");
  });

  it("keeps an Arabic sentence right to left when it opens with a Latin name", async () => {
    const SENTENCE = "Apple تعلن iPhone";
    const o = await open({ lang: "ar", fields: { headline: SENTENCE } });
    expect(await headline(o).textContent()).toBe(SENTENCE);
    // One line, read from the right: the first word is the rightmost, the last the leftmost.
    expect(await xOf(o, "Apple")).toBeGreaterThan(await xOf(o, "تعلن"));
    expect(await xOf(o, "تعلن")).toBeGreaterThan(await xOf(o, "iPhone"));
    const { text, box } = await edges(o);
    expect(Math.abs(text.right - box.right)).toBeLessThan(2);
  });

  it("keeps the order of a line written wholly in the other direction, aligned with the page", async () => {
    const latin = await open({ lang: "ar", fields: { headline: "Reuters (AA)." } });
    // Read left to right: the full stop ends the line on the right, the brackets face each other.
    expect(await xOf(latin, ".")).toBeGreaterThan(await xOf(latin, "Reuters"));
    expect(await xOf(latin, "(")).toBeLessThan(await xOf(latin, ")"));
    // …but it sits where the rest of an Arabic card sits: against the right edge.
    const onArabic = await edges(latin);
    expect(Math.abs(onArabic.text.right - onArabic.box.right)).toBeLessThan(2);
    expect(await headline(latin).evaluate((e) => getComputedStyle(e).direction)).toBe("rtl");

    const arabic = await open({ fields: { headline: "مرحبا بكم!" } });
    // Read right to left: the exclamation mark ends the line on the left.
    expect(await xOf(arabic, "!")).toBeLessThan(await xOf(arabic, "مرحبا"));
    const onLatin = await edges(arabic);
    expect(Math.abs(onLatin.text.left - onLatin.box.left)).toBeLessThan(2);
  });

  it("decides the direction of each line of a field on its own, adding no characters", async () => {
    const TYPED = "السطر الأول\nSecond line.\n2026";
    const o = await open({ lang: "ar", fields: { headline: TYPED } });
    // The Latin line is set apart in an element of its own direction; the Arabic line and
    // the digits follow the page. The text itself stays as typed.
    expect(await headline(o).textContent()).toBe(TYPED);
    const parts = await headline(o).evaluate((el) =>
      [...el.childNodes].map((node) =>
        node instanceof HTMLElement
          ? `<${node.localName} dir=${node.dir}>${node.textContent}`
          : node.textContent,
      ),
    );
    expect(parts).toEqual(["السطر الأول\n", "<span dir=ltr>Second line.", "\n2026"]);
  });

  it("treats field text as text, never as markup", async () => {
    const o = await open({ fields: { headline: '<img src=x onerror="window.hacked=1"><b>bold</b>' } });
    expect(await headline(o).locator("*").count()).toBe(0);
    expect(await o.page.evaluate(() => "hacked" in window)).toBe(false);
  });

  it("removes what depends on an absent field and keeps what depends on a present one", async () => {
    const without = await open({ fields: { headline: "H" } });
    expect(await without.page.locator('[data-if="source"]').count()).toBe(0);
    const empty = await open({ fields: { headline: "H", source: "   " } });
    expect(await empty.page.locator('[data-if="source"]').count()).toBe(0);
    const present = await open({ fields: { headline: "H", source: "Reuters" } });
    expect(await present.page.locator('[data-field="source"]').textContent()).toBe("Reuters");
  });

  it("describes the page on the root element", async () => {
    const o = await open(
      { fields: { headline: "H", layout: "b", accent: "#00FF00", showBadge: true, dim: 0.25 } },
      { size: "4:5" },
    );
    expect(await root(o, "data-size")).toBe("4x5");
    expect(await root(o, "data-mode")).toBe("image");
    expect(await root(o, "data-f-layout")).toBe("b");
    expect(await root(o, "data-f-show-badge")).toBe("true");
    const cssVar = (name: string) =>
      o.page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);
    expect(await cssVar("--f-accent")).toBe("#00FF00");
    expect(await cssVar("--f-dim")).toBe("0.25");
    expect(await root(o, "data-f-headline")).toBeNull();
    expect(await o.page.evaluate(() => (window as unknown as { RELSPOT: PageData }).RELSPOT.size.id)).toBe(
      "4:5",
    );
  });

  it("sets the language and its direction, so capitals follow the language's rules", async () => {
    const tr = await open({ lang: "tr", fields: { headline: "H", source: "istanbul" } });
    expect(await root(tr, "lang")).toBe("tr");
    expect(await root(tr, "dir")).toBe("ltr");
    expect(await shownText(tr, '[data-field="source"]')).toBe("İSTANBUL");
    const en = await open({ lang: "en", fields: { headline: "H", source: "istanbul" } });
    expect(await shownText(en, '[data-field="source"]')).toBe("ISTANBUL");
    const ar = await open({ lang: "ar-SA", fields: { headline: "عنوان" } });
    expect(await root(ar, "dir")).toBe("rtl");
  });

  it("sets both logos", async () => {
    const o = await open();
    const sources = await o.page
      .locator("img[data-logo]")
      .evaluateAll((imgs) =>
        imgs.map((i) => [
          (i as HTMLImageElement).getAttribute("src"),
          (i as HTMLImageElement).naturalWidth > 0,
        ]),
      );
    expect(sources).toEqual([
      ["/brand/logo.svg", true],
      ["/brand/logo-on-dark.svg", true],
    ]);
  });
});

describe("fonts and fitting", () => {
  it("draws with the brand's own fonts and keeps a short headline at the largest size", async () => {
    const o = await open({ fields: { headline: "Short headline" } });
    expect(await fontSize(o)).toBe(96);
    expect(await loadedFonts(o)).toContain("Sofia Sans");
    expect(o.report).toEqual({ overflow: [], lowRes: [], timeline: [], videoSlots: [] });
    expect(o.blocked).toEqual([]);
    expect(o.missing).toEqual([]);
  });

  it("takes the fit range written for the size being drawn", async () => {
    const wide = await open({ fields: { headline: "Short headline" } }, { size: "16:9" });
    expect(await fontSize(wide)).toBe(60);
    const square = await open({ fields: { headline: "Short headline" } }, { size: "1:1" });
    expect(await fontSize(square)).toBe(96);
  });

  it("uses the bundled Arabic face for Arabic text", async () => {
    const o = await open({ fields: { headline: "عنوان قصير" } });
    expect(await loadedFonts(o)).toContain("IBM Plex Sans Arabic");
    expect(await fontSize(o)).toBe(96);
  });

  it("shrinks long mixed text until it fits", async () => {
    const MIXED = "عاجل 🔴 وزارة الصحة تعلن 1,250 حالة — WHO report says مَرْحَبًا ".repeat(2).trim();
    const o = await open({ fields: { headline: MIXED } });
    const px = await fontSize(o);
    expect(px).toBeLessThan(96);
    expect(px).toBeGreaterThanOrEqual(40);
    expect(await loadedFonts(o)).toContain("Noto Color Emoji");
    expect(await headline(o).evaluate((e) => e.scrollHeight <= e.clientHeight + 1)).toBe(true);
    expect(o.report.overflow).toEqual([]);
  });

  it("picks the largest size that fits, not merely one that fits", async () => {
    const o = await open({ fields: { headline: "Kelime ".repeat(24).trim() } });
    const px = await fontSize(o);
    expect(px).toBeLessThan(96);
    const overflowsOneLarger = await headline(o).evaluate((e, size) => {
      (e as HTMLElement).style.fontSize = `${size + 1}px`;
      return e.scrollHeight > e.clientHeight + 1 || e.scrollWidth > e.clientWidth + 1;
    }, px);
    expect(overflowsOneLarger).toBe(true);
  });

  it("reports text that cannot fit even at the smallest size", async () => {
    const o = await open({ fields: { headline: "كلمة ".repeat(300) } });
    expect(await fontSize(o)).toBe(40);
    expect(o.report.overflow).toEqual([{ field: "headline", kind: "clipped", ratio: expect.any(Number) }]);
  });

  it("says how many times its box the clipped text needs", async () => {
    const o = await open({ fields: { headline: "كلمة ".repeat(300) } });
    const ratio = o.report.overflow[0]?.ratio ?? 0;
    // 300 words at the smallest size need several boxes of this height.
    expect(ratio).toBeGreaterThan(1.5);
    expect(ratio).toBeLessThan(50);
    expect(Number(ratio.toFixed(2))).toBe(ratio);
    const measured = await headline(o).evaluate((e) => e.scrollHeight / e.clientHeight);
    expect(ratio).toBeCloseTo(measured, 1);
  });

  it("gives no ratio for text whose box leaves the picture", async () => {
    const o = await open({ fields: { headline: "Kelime kelime" } }, { template: "rt-outside" });
    expect(o.report.overflow).toEqual([{ field: "headline", kind: "outside" }]);
  });

  it("reports one unbreakable word that is wider than its box", async () => {
    const o = await open({ fields: { headline: "W".repeat(80) } });
    expect(o.report.overflow).toContainEqual({
      field: "headline",
      kind: "clipped",
      ratio: expect.any(Number),
    });
    expect(o.report.overflow[0]?.ratio).toBeGreaterThan(1);
  });
});

describe("identity-only pages", () => {
  it("are marked on <html>, and every field counts as absent", async () => {
    const o = await open({
      identityOnly: true,
      fields: { headline: "Headline", source: "AA" },
      media: { main: [await media("id-only", 600, 800)] },
    });
    expect(await o.page.locator("html").getAttribute("data-identity-only")).toBe("");
    expect(await o.page.locator("[data-if]").count()).toBe(0);
    expect(await headline(o).textContent()).toBe("");
    expect(await o.page.locator('[data-slot="main"] img').first().isVisible()).toBe(true);
    expect(o.report).toEqual({ overflow: [], lowRes: ["id-only"], timeline: [], videoSlots: [] });
  });

  it("an ordinary page is not marked", async () => {
    const o = await open();
    expect(await o.page.locator("html").getAttribute("data-identity-only")).toBeNull();
  });
});

describe("the brand's fonts", () => {
  it("draw Turkish, Arabic and emoji without a font of the machine", async () => {
    const o = await open({ fields: { headline: "Şehirde yeni dönem — عاجل ۱۲۳ ✅ 🇹🇷", source: "İğne" } });
    expect(o.missingGlyphs).toEqual([]);
  });

  it("are the only ones used: characters they lack are named, with the font that drew them", async () => {
    const o = await open({ fields: { headline: "Привет ★ yıldız ★", source: "Kaynak ✓" } });
    expect(o.missingGlyphs).toEqual([
      { field: "headline", characters: ["П", "р", "и", "в", "е", "т", "★"], drawnWith: expect.any(Array) },
      { field: "source", characters: ["✓"], drawnWith: expect.any(Array) },
    ]);
    for (const issue of o.missingGlyphs) expect(issue.drawnWith.join()).toMatch(/\w/);
    // The check leaves the page as it found it.
    expect(await o.page.locator("[data-rs-glyph-probe]").count()).toBe(0);
    expect(await headline(o).textContent()).toBe("Привет ★ yıldız ★");
  });

  it("names a character by the letter typed when the page draws its capital", async () => {
    // rt-basic sets the source in capitals: what is drawn is the capital of what was typed.
    const o = await open({ fields: { headline: "x", source: "жук" } });
    expect(o.missingGlyphs).toEqual([
      { field: "source", characters: ["ж", "у", "к"], drawnWith: expect.any(Array) },
    ]);
  });

  it("need no font of the machine for a line set apart for its direction", async () => {
    const latin = await open({ lang: "ar", fields: { headline: "Reuters (AA).", source: "AFP" } });
    expect(latin.missingGlyphs).toEqual([]);
    const arabic = await open({ fields: { headline: "مرحبا بكم!" } });
    expect(arabic.missingGlyphs).toEqual([]);
  });

  it("are checked for the template's own text too, where it is drawn", async () => {
    const o = await open({}, { template: "rt-own-text" });
    expect(o.missingGlyphs).toEqual([{ characters: ["★"], drawnWith: expect.any(Array) }]);
  });
});

describe("media slots", () => {
  it("fills a slot with a cropped picture placed by its focus point", async () => {
    const o = await open({ media: { main: [await media("m1", 2000, 3000, { focusX: 0.3, focusY: 0.5 })] } });
    const img = o.page.locator('[data-slot="main"]:not([data-index]) img');
    expect(await img.count()).toBe(1);
    expect(await img.evaluate((e) => getComputedStyle(e).objectFit)).toBe("cover");
    expect(await img.evaluate((e) => getComputedStyle(e).objectPosition)).toBe("30% 50%");
    expect(await img.evaluate((e) => (e as HTMLImageElement).naturalWidth)).toBe(2000);
    expect(await img.evaluate((e) => e.getBoundingClientRect().height)).toBe(1920);
    expect(o.report.lowRes).toEqual([]);
    expect(await o.page.locator('[data-if-not="main"]').count()).toBe(0);
  });

  it("shows a whole picture when asked to", async () => {
    const o = await open({ media: { main: [await media("m2", 2000, 3000, { fit: "contain" })] } });
    const img = o.page.locator('[data-slot="main"]:not([data-index]) img');
    expect(await img.count()).toBe(1);
    expect(await img.evaluate((e) => getComputedStyle(e).objectFit)).toBe("contain");
  });

  it("backs a whole picture with a blurred copy of itself", async () => {
    const o = await open({ media: { main: [await media("m3", 3000, 2000, { fit: "contain-blur" })] } });
    const fits = await o.page
      .locator('[data-slot="main"]:not([data-index]) img')
      .evaluateAll((imgs) =>
        imgs.map((i) => [getComputedStyle(i).objectFit, getComputedStyle(i).filter !== "none"]),
      );
    expect(fits).toEqual([
      ["cover", true],
      ["contain", false],
    ]);
  });

  it("puts each picture of a slot in the element that asks for it", async () => {
    const o = await open({ media: { main: [await media("m4", 2000, 3000), await media("m5", 900, 900)] } });
    const second = o.page.locator('[data-slot="main"][data-index="1"] img');
    expect(await second.getAttribute("src")).toBe("/media/m5");
    expect(await o.page.locator('[data-slot="main"]:not([data-index]) img').getAttribute("src")).toBe(
      "/media/m4",
    );
  });

  it("leaves a slot empty and says so when there is no picture", async () => {
    const o = await open();
    expect(await o.page.locator("[data-slot] img").count()).toBe(0);
    expect(await o.page.locator('[data-if-not="main"]').count()).toBe(1);
  });

  it("warns when a picture is drawn larger than it is", async () => {
    const cover = await open({ media: { main: [await media("m6", 200, 200)] } });
    expect(cover.report.lowRes).toEqual(["m6"]);
    // 1080 wide fills the width exactly: a whole picture is not enlarged, a cropped one is.
    const contain = await open({ media: { main: [await media("m7", 1080, 1080, { fit: "contain" })] } });
    expect(contain.report.lowRes).toEqual([]);
    const cropped = await open({ media: { main: [await media("m8", 1080, 1080, { fit: "cover" })] } });
    expect(cropped.report.lowRes).toEqual(["m8"]);
  });

  it("judges a picture against the pixels of the delivered picture, not of the page", async () => {
    // 1280 wide is more than the 1080-wide page needs, and less than the 2160 delivered at twice the size.
    const item = await media("m9", 1280, 2400, { fit: "contain" });
    const base = await open({ media: { main: [item] } });
    expect(base.report.lowRes).toEqual([]);
    const doubled = await open({ outputScale: 2, media: { main: [item] } });
    expect(doubled.report.lowRes).toEqual(["m9"]);
  });

  it("leaves a video's place empty and see-through in overlay mode", async () => {
    const video: PageMedia = { ...(await media("v1", 1920, 1080)), kind: "video" };
    const o = await open({ mode: "overlay", media: { main: [video] } });
    expect(await o.page.locator('[data-slot="main"] > *').count()).toBe(0);
    expect(await root(o, "data-mode")).toBe("overlay");
    expect(await o.page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
      "rgba(0, 0, 0, 0)",
    );
    expect(await o.page.locator('[data-if-not="main"]').count()).toBe(0);
  });
});

describe("failures", () => {
  it("gives up on a page that never says it is ready", async () => {
    await expect(open({}, { template: "rt-no-runtime", timeoutMs: 1000 })).rejects.toThrow(
      TemplateTimeoutError,
    );
  });

  it("gives up on a page that hangs after saying it is ready, and leaves the browser usable", async () => {
    const started = Date.now();
    await expect(
      open({ fields: { headline: "Headline", when: "read" } }, { template: "rt-hang", timeoutMs: 1500 }),
    ).rejects.toThrow(TemplateTimeoutError);
    expect(Date.now() - started).toBeLessThan(6000);
    // The next page opens in the same browser as if nothing had happened.
    const next = await open();
    expect(await headline(next).textContent()).toBe("Headline");
  }, 12000);

  it("names a picture that cannot be drawn", async () => {
    const broken = path.join(await tempDir(), "broken.png");
    await writeFile(broken, "not a picture");
    mediaFiles.bad = broken;
    const item: PageMedia = {
      id: "bad",
      kind: "image",
      url: "/media/bad",
      width: 10,
      height: 10,
      fit: "cover",
      focusX: 0.5,
      focusY: 0.5,
    };
    const attempt = open({ media: { main: [item] } });
    await expect(attempt).rejects.toThrow(TemplatePageError);
    await expect(attempt).rejects.toThrow(/bad/);
  });
});
