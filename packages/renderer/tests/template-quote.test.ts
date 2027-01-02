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

const QUOTE = "Bu şehirde herkesin evine yürüyerek on dakikada ulaşabileceği bir park olacak.";

expectTemplateFits("quote", [
  {
    name: "with portrait",
    fields: { quote: QUOTE, speaker: "Ayşe Yılmaz", role: "Belediye Başkanı" },
    media: { portrait: "portrait" },
  },
  { name: "no portrait, no role", fields: { quote: QUOTE, speaker: "Ayşe Yılmaz" } },
  {
    name: "longest Turkish",
    fields: { quote: fill("ş", 280), speaker: fill("İ", 50), role: fill("ğ", 60) },
    media: { portrait: "square" },
  },
  {
    name: "longest wide letters",
    fields: { quote: fill("m", 280), speaker: fill("M", 50), role: fill("m", 60) },
    media: { portrait: "landscape" },
  },
  {
    name: "longest wide letters, no portrait",
    fields: { quote: fill("m", 280), speaker: fill("M", 50), role: fill("m", 60) },
  },
  {
    name: "longest Arabic",
    lang: "ar",
    fields: { quote: fill("ع", 280), speaker: fill("ع", 50), role: fill("ع", 60) },
    media: { portrait: "square" },
  },
  {
    name: "Arabic",
    lang: "ar",
    fields: { quote: TEXT.arShort, speaker: "فلان الفلاني", role: "وزير الصحة" },
    media: { portrait: "portrait" },
  },
  {
    name: "Arabic that opens with Latin names",
    lang: "ar",
    fields: { quote: "UNICEF تحذّر: الوضع يزداد سوءًا في 2026.", speaker: "Dr. أحمد", role: "WHO" },
    media: { portrait: "portrait" },
  },
  { name: "English", fields: { quote: TEXT.latin, speaker: "Jane Doe", role: "Minister of Health" } },
  { name: "mixed scripts", fields: { quote: TEXT.mixed, speaker: "فلان" }, media: { portrait: "tiny" } },
  {
    name: "several lines",
    fields: { quote: "Birinci satır.\nİkinci satır.\nÜçüncü satır.", speaker: "Ayşe Yılmaz" },
  },
]);

expectIdentityOnly("quote", "portrait", async (o, size) => {
  // The photo takes the whole frame; the mark, the words and the name are gone.
  const { width, height } = SIZES[size];
  expect(await o.page.locator('[data-slot="portrait"]').boundingBox()).toEqual({ x: 0, y: 0, width, height });
  for (const part of [".mark", ".quote", ".who"]) {
    expect(await o.page.locator(part).isVisible(), part).toBe(false);
  }
  // The logo lies on the photo: it has the dark edge that keeps it readable there.
  const filter = await o.page.locator("img[data-logo]").evaluate((e) => getComputedStyle(e).filter);
  expect(filter).toContain("drop-shadow");
});

describe('template "quote"', () => {
  const harness = templateHarness("quote");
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
  /** The text as drawn: unlike textContent, innerText reflects text-transform. */
  const shown = (o: OpenedPage, selector: string) =>
    // biome-ignore lint/performance/useDomNodeTextContent: the test is about the transformed text
    o.page.locator(selector).evaluate((e) => (e as HTMLElement).innerText);

  it("leaves nothing where the photo and the role would be", async () => {
    const o = await open({ fields: { quote: QUOTE, speaker: "Ayşe Yılmaz" } });
    expect(await o.page.locator('[data-if="portrait"], [data-if="role"]').count()).toBe(0);
    expect(await o.page.locator("[data-slot] img").count()).toBe(0);
  });

  it("wears the brand: dark ground, white quote, the name on red in capitals", async () => {
    const o = await open({ fields: { quote: QUOTE, speaker: "Ayşe Yılmaz", role: "Belediye Başkanı" } });
    expect(await style(o, "body", "background-color")).toBe("rgb(17, 17, 17)");
    expect(await style(o, '[data-field="quote"]', "color")).toBe("rgb(255, 255, 255)");
    expect(await style(o, '[data-field="speaker"]', "background-color")).toBe("rgb(246, 75, 48)");
    expect(await shown(o, '[data-field="speaker"]')).toBe("AYŞE YILMAZ");
    expect(await style(o, ".mark", "background-color")).toBe("rgb(246, 75, 48)");
  });

  it("puts the logo where the news card has it", async () => {
    const tall = await box(
      await open({ fields: { quote: QUOTE, speaker: "Ayşe Yılmaz" } }),
      "img[data-logo]",
    );
    expect([tall.x, tall.y, Math.round(tall.width)]).toEqual([72, 288, 172]);
    const square = await box(
      await open({ fields: { quote: QUOTE, speaker: "Ayşe Yılmaz" } }, "1:1"),
      "img[data-logo]",
    );
    expect([square.x, square.y]).toEqual([72, 72]);
  });

  it("sets a short quote large and a long one smaller", async () => {
    const short = await open({ fields: { quote: "Söz verdik, yapacağız.", speaker: "Ayşe Yılmaz" } });
    expect(await fontSize(short, '[data-field="quote"]')).toBe(88);
    const wide = await open({ fields: { quote: "Söz verdik, yapacağız.", speaker: "Ayşe Yılmaz" } }, "16:9");
    expect(await fontSize(wide, '[data-field="quote"]')).toBe(104);
    const long = await open({ fields: { quote: fill("ş", 280), speaker: "Ayşe Yılmaz" } });
    const size = await fontSize(long, '[data-field="quote"]');
    expect(size).toBeLessThan(88);
    expect(size).toBeGreaterThanOrEqual(40);
  });

  it("keeps the line breaks the editor wrote", async () => {
    const o = await open({ fields: { quote: "Bir.\nİki.\nÜç.", speaker: "Ayşe Yılmaz" } });
    const lines = await o.page.locator('[data-field="quote"]').evaluate((e) => {
      const range = document.createRange();
      range.selectNodeContents(e);
      return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
    });
    expect(lines).toBe(3);
  });

  it("shows the photo as a small square beside the name on the tall and square sizes", async () => {
    for (const size of ["9:16", "4:5", "1:1"] as const) {
      const o = await open(
        { fields: { quote: QUOTE, speaker: "Ayşe Yılmaz" }, media: { portrait: "portrait" } },
        size,
      );
      const photo = await box(o, '[data-slot="portrait"]');
      const name = await box(o, '[data-field="speaker"]');
      expect(Math.round(photo.width), size).toBe(Math.round(photo.height));
      expect(photo.width, size).toBeLessThan(220);
      expect(name.x, size).toBeGreaterThan(photo.x + photo.width);
      expect(name.y, size).toBeGreaterThanOrEqual(photo.y - 1);
      expect(name.y + name.height, size).toBeLessThanOrEqual(photo.y + photo.height + 1);
    }
  });

  it("shows the photo as a full-height panel on the wide size, with the text beside it", async () => {
    const o = await open(
      { fields: { quote: QUOTE, speaker: "Ayşe Yılmaz" }, media: { portrait: "portrait" } },
      "16:9",
    );
    const photo = await box(o, '[data-slot="portrait"]');
    expect([photo.x, photo.y, photo.height]).toEqual([0, 0, 1080]);
    expect(photo.width).toBeGreaterThanOrEqual(560);
    const quote = await box(o, '[data-field="quote"]');
    expect(quote.x).toBeGreaterThanOrEqual(photo.width + 64);

    const arabic = await open(
      { lang: "ar", fields: { quote: TEXT.arShort, speaker: "فلان" }, media: { portrait: "portrait" } },
      "16:9",
    );
    const panel = await box(arabic, '[data-slot="portrait"]');
    expect(panel.x + panel.width).toBe(1920);
  });

  it("starts the text on the logo's edge at every size when there is no photo", async () => {
    for (const size of ["9:16", "4:5", "1:1", "16:9"] as const) {
      const o = await open({ fields: { quote: QUOTE, speaker: "Ayşe Yılmaz" } }, size);
      const logo = await box(o, "img[data-logo]");
      expect((await box(o, ".mark")).x, size).toBe(logo.x);
      expect((await box(o, '[data-field="quote"]')).x, size).toBe(logo.x);
    }
  });

  it("gives the logo a dark edge only where it lies on the photo", async () => {
    const plain = await open({
      fields: { quote: QUOTE, speaker: "Ayşe Yılmaz" },
      media: { portrait: "portrait" },
    });
    expect(await style(plain, "img[data-logo]", "filter")).toBe("none");
    const onPhoto = await open(
      { fields: { quote: QUOTE, speaker: "Ayşe Yılmaz" }, media: { portrait: "portrait" } },
      "16:9",
    );
    expect(await style(onPhoto, "img[data-logo]", "filter")).toContain("drop-shadow");
    // And the top of the photo panel is shaded behind it.
    const shade = await onPhoto.page
      .locator('[data-slot="portrait"]')
      .evaluate((e) => getComputedStyle(e, "::after").backgroundImage);
    expect(shade).toContain("linear-gradient");
  });

  it("centres the text block when there is no photo", async () => {
    for (const size of ["9:16", "16:9"] as const) {
      const o = await open({ fields: { quote: QUOTE, speaker: "Ayşe Yılmaz" } }, size);
      const card = await box(o, ".card");
      const stage = await box(o, ".stage");
      const above = card.y - stage.y;
      const below = stage.y + stage.height - (card.y + card.height);
      expect(Math.abs(above - below), `${size}: ${above} above, ${below} below`).toBeLessThanOrEqual(2);
    }
  });

  it("keeps the text clear of the logo at every size, even at full length", async () => {
    const longest = { quote: fill("m", 280), speaker: fill("M", 50), role: fill("m", 60) };
    for (const size of ["9:16", "4:5", "1:1", "16:9"] as const) {
      const o = await open({ fields: longest }, size);
      const logo = await box(o, "img[data-logo]");
      const card = await box(o, ".card");
      expect(
        card.y,
        `${size}: card top ${card.y}, logo bottom ${logo.y + logo.height}`,
      ).toBeGreaterThanOrEqual(logo.y + logo.height + 24);
      expect(card.y + card.height, `${size}: card bottom`).toBeLessThanOrEqual(
        o.page.viewportSize()?.height ?? 0,
      );
    }
  });
});
