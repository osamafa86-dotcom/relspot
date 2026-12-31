import path from "node:path";
import { type JobSpec, SIZES, type SizeId } from "@relspot/core";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { renderJob } from "../src/job-runner.ts";
import type { OpenedPage } from "../src/page.ts";
import { frameAt } from "./helpers/clips.ts";
import { makeJob } from "./helpers/jobs.ts";
import { expectVideoFits, type FitCase, fill, TEXT, templateHarness } from "./helpers/matrix.ts";

const CAPTION = "Yeni metro hattının açılış töreninden bir kare";

expectVideoFits(
  "frame",
  [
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
    { name: "the brand only", fields: {}, media: { main: "portrait" }, identityOnly: true },
  ],
  { durations: [0.3, 5] },
);

/** One frame of the layer, read by its pixels. */
async function picture(o: OpenedPage, atSec: number) {
  const { png } = await o.frame(atSec);
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number): [number, number, number, number] => {
    const i = (Math.round(y) * info.width + Math.round(x)) * 4;
    return [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0, data[i + 3] ?? 0];
  };
  const isRed = (x: number, y: number): boolean => {
    const [r, g, b, a] = at(x, y);
    return a === 255 && r > 230 && g > 55 && g < 95 && b > 30 && b < 70;
  };
  /** How many light pixels the box holds. */
  const light = (box: { x: number; y: number; width: number; height: number }): number => {
    let count = 0;
    for (let y = Math.ceil(box.y); y < Math.floor(box.y + box.height); y++) {
      for (let x = Math.ceil(box.x); x < Math.floor(box.x + box.width); x++) {
        const [r, g, b, a] = at(x, y);
        if (a > 200 && r > 200 && g > 200 && b > 200) count++;
      }
    }
    return count;
  };
  return { png, at, isRed, light };
}

describe('template "frame" over a clip', () => {
  const harness = templateHarness("frame");
  const opened: OpenedPage[] = [];
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((o) => o.close()));
  });
  const open = async (duration: number, c: Omit<FitCase, "name">, size: SizeId) => {
    const page = await harness.open(c, size, { duration });
    opened.push(page);
    return page;
  };
  const box = async (o: OpenedPage, selector: string) => {
    const rect = await o.page.locator(selector).boundingBox();
    if (!rect) throw new Error(`${selector} is not on the page`);
    return rect;
  };

  for (const size of Object.keys(SIZES) as SizeId[]) {
    it(`shows the clip whole above a strip that comes in, at ${size}`, async () => {
      const o = await open(5, { fields: { caption: CAPTION }, media: { main: "landscape" } }, size);
      const frame = await box(o, ".picture");
      const strip = await box(o, ".strip");
      const logo = await box(o, "img[data-logo]");
      const caption = await box(o, ".caption");
      const words = await box(o, '[data-field="caption"]');

      // The clip's place is the picture's box, see-through, on the brand's dark colour.
      expect(o.report.videoSlots).toHaveLength(1);
      expect(o.report.videoSlots[0]).toMatchObject({
        slot: "main",
        x: frame.x,
        y: frame.y,
        width: frame.width,
        height: frame.height,
        fit: "contain-blur",
        background: "#111111",
      });
      expect(frame.y + frame.height).toBeCloseTo(strip.y, 0);
      expect(o.timeline).toEqual([[0, 0.5]]);

      const first = await picture(o, 0);
      expect(first.at(frame.width / 2, frame.height / 2)[3], "the clip's place").toBe(0);
      expect(first.at(4, strip.y + 4), "the strip's ground").toEqual([17, 17, 17, 255]);
      expect(first.at(strip.width - 4, strip.y + strip.height - 4)).toEqual([17, 17, 17, 255]);
      expect(first.light(words), "the caption at the start").toBe(0);
      expect(first.light(logo), "the logo at the start").toBe(0);
      expect(first.isRed(caption.x + 2, caption.y + caption.height / 2), "the rule at the start").toBe(false);

      // The rule grows from its middle.
      const growing = await picture(o, 0.12);
      expect(growing.isRed(caption.x + 2, caption.y + caption.height / 2)).toBe(true);
      expect(growing.isRed(caption.x + 2, caption.y + 1)).toBe(false);

      const settled = await picture(o, 1);
      expect(settled.at(frame.width / 2, frame.height / 2)[3]).toBe(0);
      expect(settled.light(words), "the caption").toBeGreaterThan(200);
      expect(settled.light(logo), "the logo").toBeGreaterThan(200);
      expect(settled.isRed(caption.x + 2, caption.y + caption.height / 2)).toBe(true);
      expect(settled.isRed(caption.x + 2, caption.y + 1)).toBe(true);
      expect(settled.isRed(caption.x + 2, caption.y + caption.height - 2)).toBe(true);

      // Nothing leaves at the end.
      expect((await o.frame(4.99)).png.equals(settled.png)).toBe(true);
    });
  }

  it("brings in the logo alone when there is no caption", async () => {
    const o = await open(5, { fields: {}, media: { main: "portrait" } }, "4:5");
    expect(o.timeline).toEqual([[0, 0.3]]);
    const logo = await box(o, "img[data-logo]");
    expect((await picture(o, 0)).light(logo)).toBe(0);
    expect((await picture(o, 1)).light(logo)).toBeGreaterThan(200);
  });

  it("puts the rule at the right for Arabic", async () => {
    const o = await open(
      5,
      { lang: "ar", fields: { caption: TEXT.arShort }, media: { main: "landscape" } },
      "1:1",
    );
    const caption = await box(o, ".caption");
    const settled = await picture(o, 1);
    expect(settled.isRed(caption.x + caption.width - 2, caption.y + caption.height / 2)).toBe(true);
    expect(settled.isRed(caption.x + 2, caption.y + caption.height / 2)).toBe(false);
  });

  it("is the still design in a clip shorter than its entrance", async () => {
    const o = await open(0.3, { fields: { caption: CAPTION }, media: { main: "landscape" } }, "9:16");
    expect(await o.page.locator("html").getAttribute("data-motion")).toBe("still");
    expect(o.timeline).toEqual([]);
    const first = await picture(o, 0);
    expect(first.light(await box(o, '[data-field="caption"]'))).toBeGreaterThan(200);
    expect(first.light(await box(o, "img[data-logo]"))).toBeGreaterThan(200);
  });
});

describe("a job that frames a clip", () => {
  const harness = templateHarness("frame");

  it("shows a wide clip whole on the tall size, over its own blurred copy, with the strip under it", async () => {
    const spec: JobSpec = {
      version: 1,
      media: [{ id: "v1", kind: "video", file: "v1.mp4" }],
      pieces: [
        {
          id: "p1",
          templateId: "frame",
          fields: { caption: CAPTION },
          media: { main: [{ mediaId: "v1", fit: "contain-blur" }] },
          sizes: ["9:16"],
        },
      ],
    };
    const dir = await makeJob(spec, { clip: { width: 1280, height: 720, seconds: 2 } });
    const result = await renderJob(harness.deps(), dir, { quality: "final" });
    expect(result.failures).toEqual([]);
    expect(result.outputs[0]).toMatchObject({ kind: "video", width: 1080, height: 1920, durationSec: 2 });

    // Where the page puts the clip and the strip.
    const page = await harness.open({ fields: { caption: CAPTION }, media: { main: "landscape" } }, "9:16", {
      duration: 2,
    });
    const slot = page.report.videoSlots[0];
    const words = await page.page.locator('[data-field="caption"]').boundingBox();
    await page.close();
    if (!slot || !words) throw new Error("the page has no place for the clip");

    const file = path.join(dir, "output/final/p1-9x16.mp4");
    const shown = await frameAt(file, 1);
    // The whole clip, as wide as the page: 1080 by 607.5, in the middle of its place.
    const height = (1080 * 720) / 1280;
    const top = slot.y + (slot.height - height) / 2;
    const middle = Math.round(top + height / 2);
    const [lr, lg, lb] = shown.at(20, middle);
    expect([lr > 180, lg < 80, lb < 80], "the clip's left band").toEqual([true, true, true]);
    const [rr, rg, rb] = shown.at(1060, middle);
    expect([rr < 80, rg < 80, rb > 180], "the clip's right band").toEqual([true, true, true]);
    const [gr, gg, gb] = shown.at(40, Math.round(top + 30));
    expect([gr < 70, gg > 90, gb < 70], "the clip's top left corner").toEqual([true, true, true]);
    // Above and below it the same footage, enlarged and blurred: no sharp grid.
    const sharpGrid = shown.variance(440, middle - 40, 200, 80);
    const above = shown.variance(440, Math.round(top / 2) - 40, 200, 80);
    expect(sharpGrid).toBeGreaterThan(500);
    expect(above).toBeLessThan(sharpGrid / 10);
    expect(
      Math.max(...shown.mean(440, Math.round(top / 2) - 40, 200, 80)),
      "the backdrop is footage",
    ).toBeGreaterThan(40);
    // The strip, with its caption once it has come in.
    const [sr, sg, sb] = shown.at(6, 1912);
    expect(Math.max(sr, sg, sb)).toBeLessThan(30);
    expect(
      shown.variance(
        Math.round(words.x),
        Math.round(words.y),
        Math.round(words.width),
        Math.round(words.height),
      ),
    ).toBeGreaterThan(500);
    const start = await frameAt(file, 0);
    expect(
      start.variance(
        Math.round(words.x),
        Math.round(words.y),
        Math.round(words.width),
        Math.round(words.height),
      ),
    ).toBeLessThan(20);
  });
});
