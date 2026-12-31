import { readFileSync } from "node:fs";
import path from "node:path";
import { parseManifest, type SizeId, validatePiece } from "@relspot/core";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenedPage } from "../src/page.ts";
import { expectTemplateFits, type FitCase, fill, TEXT, templateHarness } from "./helpers/matrix.ts";
import { repoTemplates } from "./helpers/paths.ts";

const HEADLINE = "Belediye meclisi yeni ulaşım planını onayladı";
const BODY = "Plan kapsamında üç yeni hat açılacak ve seferler gece yarısına kadar sürecek.";
const SIZES_ALL = ["9:16", "4:5", "1:1", "16:9"] as const;

expectTemplateFits("text", [
  { name: "headline alone", fields: { headline: HEADLINE } },
  { name: "a very short headline", fields: { headline: "Acil" } },
  {
    name: "everything",
    fields: { headline: HEADLINE, body: BODY, label: "Son dakika", source: "Kaynak: Belediye basın bürosu" },
  },
  { name: "headline and body", fields: { headline: HEADLINE, body: BODY } },
  { name: "headline and label", fields: { headline: HEADLINE, label: "Gündem" } },
  { name: "headline and source", fields: { headline: HEADLINE, source: "Kaynak: AA" } },
  {
    name: "longest Turkish",
    fields: { headline: fill("ş", 120), body: fill("ğ", 320), label: fill("İ", 24), source: fill("ş", 60) },
  },
  {
    name: "longest wide letters",
    fields: { headline: fill("m", 120), body: fill("m", 320), label: fill("M", 24), source: fill("m", 60) },
  },
  { name: "longest headline alone", fields: { headline: fill("M", 120) } },
  {
    name: "longest Arabic",
    lang: "ar",
    fields: { headline: fill("ع", 120), body: fill("ع", 320), label: fill("ع", 24), source: fill("ع", 60) },
  },
  {
    name: "Arabic",
    lang: "ar",
    fields: {
      headline: TEXT.arShort,
      body: "تبدأ الجلسات غدًا بمشاركة واسعة، ويُنتظر صدور البيان الختامي مساء الخميس.",
      label: "عاجل",
      source: "المصدر: وكالة الأنباء",
    },
  },
  {
    name: "Arabic that opens with Latin names",
    lang: "ar",
    fields: { headline: "UNICEF تحذّر: الوضع يزداد سوءًا في 2026.", body: "WHO تؤكد الأرقام.", label: "UN" },
  },
  {
    name: "English",
    fields: { headline: TEXT.latin, body: "The vote passed by a wide margin.", label: "News" },
  },
  {
    name: "mixed scripts",
    fields: { headline: TEXT.mixed, body: TEXT.mixed, source: TEXT.mixed.slice(0, 60) },
  },
  {
    name: "several lines",
    fields: { headline: HEADLINE, body: "Birinci madde.\nİkinci madde.\nÜçüncü madde.\nDördüncü madde." },
  },
]);

describe('template "text"', () => {
  const harness = templateHarness("text");
  const opened: OpenedPage[] = [];
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((o) => o.close()));
  });
  const open = async (c: Omit<FitCase, "name">, size: SizeId = "9:16") => {
    const page = await harness.open(c, size);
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
  const style = (o: OpenedPage, selector: string, property: string) =>
    o.page.locator(selector).evaluate((e, name) => getComputedStyle(e).getPropertyValue(name), property);
  const all = { headline: HEADLINE, body: BODY, label: "Son dakika", source: "Kaynak: AA" };
  const longest = {
    headline: fill("m", 120),
    body: fill("m", 320),
    label: fill("M", 24),
    source: fill("m", 60),
  };

  it("is a template with no place for a picture: a piece with no media is whole", () => {
    const manifest = parseManifest(
      JSON.parse(readFileSync(path.join(repoTemplates, "text", "template.json"), "utf8")),
    );
    expect(manifest).toMatchObject({ id: "text", name: "نص", kinds: ["image"], media: [] });
    expect(manifest.sizes).toEqual([...SIZES_ALL]);
    expect(manifest.fields.map((f) => [f.key, f.required, f.type === "text" ? f.maxChars : null])).toEqual([
      ["headline", true, 120],
      ["body", false, 320],
      ["label", false, 24],
      ["source", false, 60],
    ]);
    const piece = {
      id: "p1",
      templateId: "text",
      fields: { headline: "عنوان" },
      media: {},
      sizes: ["1:1" as const],
    };
    expect(validatePiece(piece, manifest, [])).toEqual([]);
    expect(validatePiece({ ...piece, fields: {} }, manifest, []).map((issue) => issue.code)).toEqual([
      "missing_field",
    ]);
  });

  it("wears the brand: dark ground, white headline, the label on red", async () => {
    const o = await open({ fields: all });
    expect(await style(o, "body", "background-color")).toBe("rgb(17, 17, 17)");
    expect(await style(o, '[data-field="headline"]', "color")).toBe("rgb(255, 255, 255)");
    expect(await style(o, ".label", "background-color")).toBe("rgb(246, 75, 48)");
    expect(await style(o, ".label", "color")).toBe("rgb(255, 255, 255)");
  });

  it("puts the logo where the news card has it", async () => {
    const tall = await box(await open({ fields: all }), "img[data-logo]");
    expect([tall.x, tall.y, Math.round(tall.width)]).toEqual([72, 288, 172]);
    const square = await box(await open({ fields: all }, "1:1"), "img[data-logo]");
    expect([square.x, square.y]).toEqual([72, 72]);
    const wide = await box(await open({ fields: all }, "16:9"), "img[data-logo]");
    expect([wide.x, wide.y, Math.round(wide.width)]).toEqual([96, 96, 200]);
  });

  it("leaves nothing where the body, the label and the source would be, and marks the headline with the red square", async () => {
    const bare = await open({ fields: { headline: HEADLINE } });
    expect(await bare.page.locator('[data-if="body"], [data-if="label"], [data-if="source"]').count()).toBe(
      0,
    );
    expect(await style(bare, ".mark", "background-color")).toBe("rgb(246, 75, 48)");
    const mark = await box(bare, ".mark");
    expect(mark.width).toBe(mark.height);

    // With a label the band marks it, and the square is not drawn.
    const labelled = await open({ fields: all });
    expect(await labelled.page.locator(".mark").count()).toBe(0);
  });

  it("sets a short headline large and a long one smaller", async () => {
    const short = await open({ fields: { headline: "Acil durum" } });
    const large = await fontSize(short, '[data-field="headline"]');
    expect(large).toBeGreaterThanOrEqual(110);
    const wide = await open({ fields: { headline: "Acil durum" } }, "16:9");
    expect(await fontSize(wide, '[data-field="headline"]')).toBeGreaterThanOrEqual(110);
    const long = await open({ fields: { headline: fill("ş", 120), body: BODY } });
    const size = await fontSize(long, '[data-field="headline"]');
    expect(size).toBeLessThan(large);
    expect(size).toBeGreaterThanOrEqual(44);
  });

  it("sets the body under the headline, smaller, and keeps the line breaks the editor wrote", async () => {
    const o = await open({ fields: { headline: HEADLINE, body: "Bir.\nİki.\nÜç." } });
    const headline = await box(o, '[data-field="headline"]');
    const body = await box(o, '[data-field="body"]');
    expect(body.y).toBeGreaterThanOrEqual(headline.y + headline.height);
    expect(await fontSize(o, '[data-field="body"]')).toBeLessThan(
      await fontSize(o, '[data-field="headline"]'),
    );
    const lines = await o.page.locator('[data-field="body"]').evaluate((e) => {
      const range = document.createRange();
      range.selectNodeContents(e);
      return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
    });
    expect(lines).toBe(3);
  });

  it("starts every line of text on the logo's edge, and sets the source at the foot", async () => {
    for (const size of SIZES_ALL) {
      const o = await open({ fields: all }, size);
      const logo = await box(o, "img[data-logo]");
      for (const part of [".label", '[data-field="headline"]', '[data-field="body"]', ".source"]) {
        expect((await box(o, part)).x, `${size} ${part}`).toBe(logo.x);
      }
      const card = await box(o, ".card");
      const source = await box(o, ".source");
      expect(source.y, size).toBeGreaterThanOrEqual(card.y + card.height + 16);
    }
  });

  it("lays out from the right in Arabic: the mirror of the Latin page", async () => {
    for (const size of ["9:16", "16:9"] as const) {
      const fields = {
        headline: TEXT.arShort,
        body: "تبدأ الجلسات غدًا.",
        label: "عاجل",
        source: "المصدر: الوكالة",
      };
      const o = await open({ lang: "ar", fields }, size);
      const width = o.page.viewportSize()?.width ?? 0;
      const latin = await box(await open({ fields: all }, size), "img[data-logo]");
      const logo = await box(o, "img[data-logo]");
      expect(Math.round(logo.x + logo.width), size).toBe(width - latin.x);
      for (const part of [".label", '[data-field="headline"]', ".source"]) {
        const rect = await box(o, part);
        expect(Math.round(rect.x + rect.width), `${size} ${part}`).toBe(width - latin.x);
      }
    }
  });

  it("centres the text block in the room under the logo", async () => {
    for (const size of ["9:16", "16:9"] as const) {
      const o = await open({ fields: { headline: HEADLINE, body: BODY } }, size);
      const card = await box(o, ".card");
      const stage = await box(o, ".stage");
      const above = card.y - stage.y;
      const below = stage.y + stage.height - (card.y + card.height);
      expect(Math.abs(above - below), `${size}: ${above} above, ${below} below`).toBeLessThanOrEqual(2);
    }
  });

  it("keeps the text clear of the logo and inside the frame at every size, even at full length", async () => {
    for (const size of SIZES_ALL) {
      const o = await open({ fields: longest }, size);
      const logo = await box(o, "img[data-logo]");
      const card = await box(o, ".card");
      const source = await box(o, ".source");
      const { width, height } = o.page.viewportSize() ?? { width: 0, height: 0 };
      expect(
        card.y,
        `${size}: card top ${card.y}, logo bottom ${logo.y + logo.height}`,
      ).toBeGreaterThanOrEqual(logo.y + logo.height + 24);
      expect(source.y, `${size}: the source under the card`).toBeGreaterThanOrEqual(card.y + card.height);
      expect(source.y + source.height, `${size}: the source's foot`).toBeLessThanOrEqual(height - 40);
      expect(card.x + card.width, `${size}: the card's far edge`).toBeLessThanOrEqual(width - logo.x + 1);
    }
  });
});
