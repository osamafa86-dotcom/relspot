import { SIZE_IDS, type SizeId } from "@relspot/core";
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

const CAPTION = "Yeni metro hattının açılış töreninden bir kare";

expectTemplateFits("frame", [
  { name: "caption", fields: { caption: CAPTION }, media: { main: "landscape" } },
  { name: "no caption", fields: {}, media: { main: "portrait" } },
  { name: "longest Turkish", fields: { caption: fill("ş", 120) }, media: { main: "square" } },
  { name: "longest wide letters", fields: { caption: fill("m", 120) }, media: { main: "landscape" } },
  { name: "longest Arabic", lang: "ar", fields: { caption: fill("ع", 120) }, media: { main: "square" } },
  { name: "Arabic", lang: "ar", fields: { caption: TEXT.arShort }, media: { main: "landscape" } },
  {
    name: "Arabic that opens with a Latin name",
    lang: "ar",
    fields: { caption: "Reuters: صورة من موقع الحدث" },
    media: { main: "landscape" },
  },
  { name: "English", fields: { caption: TEXT.latin }, media: { main: "tiny" } },
  {
    name: "mixed scripts on plain bars",
    fields: { caption: TEXT.mixed },
    media: { main: "portrait" },
    fit: "contain",
  },
]);

expectIdentityOnly("frame", "main", async (o) => {
  // The strip carries the logo and nothing else; the picture stays whole above it.
  expect(await o.page.locator(".caption").count()).toBe(0);
  expect(await o.page.locator(".strip img[data-logo]").isVisible()).toBe(true);
  const shown = o.page.locator('[data-slot="main"] img').last();
  expect(await shown.evaluate((e) => getComputedStyle(e).objectFit)).toBe("contain");
});

describe('template "frame"', () => {
  const harness = templateHarness("frame");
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
  const style = (o: OpenedPage, selector: string, property: string) =>
    o.page.locator(selector).evaluate((e, name) => getComputedStyle(e).getPropertyValue(name), property);
  const fontSize = async (o: OpenedPage, selector: string) =>
    Number.parseFloat(await style(o, selector, "font-size"));

  it("never crops or covers the picture, at every size and with both fits", async () => {
    for (const size of SIZE_IDS) {
      for (const fit of ["contain-blur", "contain"] as const) {
        for (const shape of ["landscape", "portrait"] as const) {
          const o = await open({ fields: { caption: CAPTION }, media: { main: shape }, fit }, size);
          const shown = o.page.locator('[data-slot="main"] img').last();
          expect(await shown.evaluate((e) => getComputedStyle(e).objectFit), `${size} ${fit}`).toBe(
            "contain",
          );
          const clear = await o.page.evaluate(() => {
            const rect = (selector: string) => {
              const found = document.querySelector(selector);
              if (!found) throw new Error(`${selector} is not on the page`);
              return found.getBoundingClientRect();
            };
            const pictures = document.querySelectorAll('[data-slot="main"] img');
            const img = pictures[pictures.length - 1]?.getBoundingClientRect();
            const slot = rect('[data-slot="main"]');
            const strip = rect("[data-strip]");
            if (!img) return "no picture";
            const inside =
              img.left >= slot.left - 1 &&
              img.right <= slot.right + 1 &&
              img.top >= slot.top - 1 &&
              img.bottom <= slot.bottom + 1;
            if (!inside) return "the picture leaves its place";
            if (slot.top < 0 || slot.left < 0 || slot.right > innerWidth + 1)
              return "the place leaves the frame";
            if (slot.bottom > strip.top + 1) return "the strip covers the place";
            if (strip.bottom > innerHeight + 1) return "the strip leaves the frame";
            // Nothing but the picture is drawn over its place.
            for (const selector of ["img[data-logo]", '[data-field="caption"]']) {
              const part = rect(selector);
              if (part.top < strip.top - 1 || part.bottom > strip.bottom + 1)
                return `${selector} leaves the strip`;
            }
            return "clear";
          });
          expect(clear, `${size} ${fit} ${shape}`).toBe("clear");
        }
      }
    }
  });

  it("gives the picture all of the frame above the strip", async () => {
    for (const size of SIZE_IDS) {
      const o = await open({ fields: {}, media: { main: "square" } }, size);
      const slot = await box(o, '[data-slot="main"]');
      const strip = await box(o, "[data-strip]");
      const frame = o.page.viewportSize() ?? { width: 0, height: 0 };
      expect([slot.x, slot.y, slot.width], size).toEqual([0, 0, frame.width]);
      expect(Math.abs(slot.y + slot.height - strip.y), size).toBeLessThanOrEqual(1);
      expect(Math.abs(strip.y + strip.height - frame.height), size).toBeLessThanOrEqual(1);
    }
  });

  it("leaves no trace of the caption when there is none, and the strip is thinner", async () => {
    const bare = await open({ fields: {}, media: { main: "landscape" } }, "1:1");
    expect(await bare.page.locator('[data-if="caption"]').count()).toBe(0);
    expect(await bare.page.locator("[data-strip] img[data-logo]").count()).toBe(1);
    const withCaption = await open(
      { fields: { caption: fill("m", 120) }, media: { main: "landscape" } },
      "1:1",
    );
    const thin = (await box(bare, "[data-strip]")).height;
    expect(thin).toBeLessThanOrEqual(140);
    expect((await box(withCaption, "[data-strip]")).height).toBeGreaterThan(thin);
  });

  it("wears the brand: a dark strip, the logo for dark grounds, a white caption with a red rule", async () => {
    const o = await open({ fields: { caption: CAPTION }, media: { main: "landscape" } }, "4:5");
    expect(await style(o, "[data-strip]", "background-color")).toBe("rgb(17, 17, 17)");
    expect(await o.page.locator("[data-strip] img[data-logo]").getAttribute("data-logo")).toBe("on-dark");
    expect(await style(o, '[data-field="caption"]', "color")).toBe("rgb(255, 255, 255)");
    expect(await style(o, ".caption", "border-inline-start-color")).toBe("rgb(246, 75, 48)");
  });

  it("sets a short caption large and a long one smaller, within 28 to 48", async () => {
    const short = await open({ fields: { caption: "Açılış töreni" }, media: { main: "landscape" } }, "1:1");
    expect(await fontSize(short, '[data-field="caption"]')).toBe(48);
    const long = await open({ fields: { caption: fill("m", 120) }, media: { main: "landscape" } }, "1:1");
    const size = await fontSize(long, '[data-field="caption"]');
    expect(size).toBeLessThan(48);
    expect(size).toBeGreaterThanOrEqual(28);
  });

  it("backs the picture with a blurred copy, or with the brand's dark colour on plain bars", async () => {
    const blurred = await open({ fields: {}, media: { main: "landscape" } }, "1:1");
    expect(await blurred.page.locator('[data-slot="main"] img').count()).toBe(2);
    const plain = await open({ fields: {}, media: { main: "landscape" }, fit: "contain" }, "1:1");
    expect(await plain.page.locator('[data-slot="main"] img').count()).toBe(1);
    expect(await style(plain, '[data-slot="main"]', "background-color")).toBe("rgb(17, 17, 17)");
  });

  it("keeps the logo and the caption above the apps' own buttons on the tall size", async () => {
    const o = await open({ fields: { caption: CAPTION }, media: { main: "portrait" } }, "9:16");
    for (const selector of ["img[data-logo]", '[data-field="caption"]']) {
      const part = await box(o, selector);
      expect(part.y + part.height, selector).toBeLessThanOrEqual(1920 - 270);
    }
  });

  it("starts from the right in Arabic", async () => {
    const o = await open(
      { lang: "ar", fields: { caption: TEXT.arShort }, media: { main: "landscape" } },
      "1:1",
    );
    const logo = await box(o, "img[data-logo]");
    const caption = await box(o, '[data-field="caption"]');
    expect(Math.round(logo.x + logo.width)).toBe(1080 - 72);
    expect(caption.x + caption.width).toBeLessThan(logo.x);
  });
});
