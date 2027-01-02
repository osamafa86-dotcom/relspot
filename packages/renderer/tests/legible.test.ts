import { mkdir } from "node:fs/promises";
import path from "node:path";
import { type Cut, SIZES, type SizeId } from "@relspot/core";
import sharp from "sharp";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { runFfmpeg } from "../src/ffmpeg.ts";
import { lookAt } from "../src/look.ts";
import type { PreparedVideo } from "../src/media.ts";
import type { OpenedPage } from "../src/page.ts";
import { probeVideo } from "../src/video-probe.ts";
import { type FitCase, templateHarness } from "./helpers/matrix.ts";
import { tempDir } from "./helpers/temp.ts";

const FIELDS = {
  category: "محليات",
  headline: "افتتاح المستشفى الحكومي",
  highlight: "في الحي الشرقي",
  description: "يستقبل المستشفى أول المراجعين صباحاً ويضم أقساماً للطوارئ والأطفال والعناية المركزة.",
  source: "المصدر: المكتب الإعلامي",
};
const BRIGHT = "#f4f6f8";
const DARK = "#2a2d33";

type Rgb = [number, number, number];
const luminance = (rgb: Rgb): number => {
  const [r, g, b] = rgb.map((v) => {
    const part = v / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
/** How far white stands from a ground: 1 is not at all, 21 is black. */
const underWhite = (rgb: Rgb): number => 1.05 / (luminance(rgb) + 0.05);

/**
 * The ground an element's words stand on, as drawn: the page with its words and logo taken
 * away, and for a layer over a clip the clip's colour under it. Of the element's rows the brightest.
 */
async function ground(
  opened: OpenedPage,
  selector: string,
  over?: { paint: string; at: number },
): Promise<Rgb> {
  const { page } = opened;
  const shot = over === undefined ? undefined : await opened.frame(over.at);
  const box = await page
    .locator(selector)
    .first()
    .evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const rects = el instanceof HTMLImageElement ? [] : [...range.getClientRects()];
      const all = rects.length > 0 ? rects : [el.getBoundingClientRect()];
      const left = Math.min(...all.map((r) => r.left));
      const top = Math.min(...all.map((r) => r.top));
      const right = Math.max(...all.map((r) => r.right));
      const bottom = Math.max(...all.map((r) => r.bottom));
      return { left, top, width: right - left, height: bottom - top };
    });
  const bare = await page.addStyleTag({
    content:
      "* { color: transparent !important; text-shadow: none !important } img[data-logo] { opacity: 0 !important }",
  });
  const png = shot === undefined ? await opened.capture() : (await opened.frame(over?.at ?? 0)).png;
  await bare.evaluate((el) => (el as unknown as HTMLElement).remove());
  const whole = over === undefined ? sharp(png) : sharp(png).flatten({ background: over.paint });
  const { data, info } = await sharp(await whole.png().toBuffer())
    .extract({
      left: Math.round(box.left),
      top: Math.round(box.top),
      width: Math.round(box.width),
      height: Math.round(box.height),
    })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let worst: Rgb = [0, 0, 0];
  for (let y = 0; y < info.height; y++) {
    const sum: Rgb = [0, 0, 0];
    for (let x = 0; x < info.width; x++) {
      for (const k of [0, 1, 2] as const) sum[k] += data[(y * info.width + x) * 3 + k] ?? 0;
    }
    const row = sum.map((v) => v / info.width) as Rgb;
    if (luminance(row) > luminance(worst)) worst = row;
  }
  return worst;
}

const opened: OpenedPage[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((page) => page.close()));
});
const needs = (page: OpenedPage) => page.page.locator("html").getAttribute("data-needs");

describe("the news card over a bright picture", () => {
  const harness = templateHarness("news");
  const open = async (c: Partial<FitCase>, size: SizeId, clip?: { duration: number; still?: boolean }) => {
    const page = await harness.open(
      { lang: "ar", media: { main: "portrait" }, fields: FIELDS, ...c },
      size,
      clip,
    );
    opened.push(page);
    return page;
  };

  for (const size of Object.keys(SIZES) as SizeId[]) {
    it(`darkens it under the logo and every text, at ${size}`, async () => {
      const page = await open({ paint: BRIGHT }, size);
      for (const [part, least] of [
        [".logo", 3],
        [".headline", 3],
        [".description", 4.5],
        [".source", 4.5],
      ] as const) {
        expect(underWhite(await ground(page, part)), part).toBeGreaterThanOrEqual(least);
      }
    });
  }

  it("leaves a picture as the design has it where its own darkening serves", async () => {
    expect(await needs(await open({ paint: DARK }, "9:16"))).toBeNull();
    // White on this grey is 2.5 to 1: too little without what the card and the shade lay on it.
    expect(underWhite([0xa0, 0xa4, 0xaa])).toBeLessThan(3);
    const grey = await open({ paint: "#a0a4aa" }, "4:5");
    expect(await needs(grey)).toBeNull();
    for (const part of [".logo", ".headline"]) {
      expect(underWhite(await ground(grey, part)), part).toBeGreaterThanOrEqual(3);
    }
    // At 9:16 the logo stands below the shade, and the slide that carries the brand only has none.
    expect(await needs(await open({ paint: "#a0a4aa" }, "9:16"))).toBe("logo");
    const slide = await open({ paint: "#a0a4aa", fields: {}, identityOnly: true }, "4:5");
    expect(await needs(slide)).toBe("logo");
  });

  it("keeps a slide that carries the brand only as it is, unless its logo would be lost", async () => {
    const dark = await open({ paint: DARK, fields: {}, identityOnly: true }, "4:5");
    expect(await dark.page.locator(".shade").isVisible()).toBe(false);
    const bright = await open({ paint: BRIGHT, fields: {}, identityOnly: true }, "4:5");
    expect(underWhite(await ground(bright, ".logo"))).toBeGreaterThanOrEqual(3);
    // The rest of the picture stays as it came.
    const png = await bright.capture();
    const low = await sharp(png)
      .extract({ left: 500, top: 1000, width: 1, height: 1 })
      .removeAlpha()
      .raw()
      .toBuffer();
    expect([...low]).toEqual([0xf4, 0xf6, 0xf8]);
  });

  it("darkens the side behind the source over a bright clip", async () => {
    const page = await open({ paint: [BRIGHT] }, "9:16", { duration: 20 });
    const at = 12;
    expect(underWhite(await ground(page, ".side-text", { paint: BRIGHT, at }))).toBeGreaterThanOrEqual(4.5);
    expect(underWhite(await ground(page, ".logo", { paint: BRIGHT, at }))).toBeGreaterThanOrEqual(3);
  });

  it("darkens the picture under the card's text, never the text", async () => {
    for (const lang of ["tr", "ar"] as const) {
      const highlight = lang === "tr" ? "Son veda ve büyük tören alanı" : "قرارات جديدة في اللقاء السنوي";
      const source = lang === "tr" ? "Kaynak: Ajanslar" : "المصدر: وكالات";
      const page = await open(
        { lang, paint: [BRIGHT], fields: { headline: "2026", highlight, source } },
        "9:16",
        {
          duration: 20,
        },
      );
      expect((await needs(page))?.split(" ")).toContain("side");
      const box = await page.page.locator(".highlight .rs-line").first().boundingBox();
      if (!box) throw new Error("no highlight");
      const end = lang === "tr" ? box.x + box.width - 8 : box.x + 8;
      const { png } = await page.frame(4);
      const pixel = await sharp(png)
        .extract({ left: Math.round(end), top: Math.round(box.y + box.height / 2), width: 1, height: 1 })
        .raw()
        .toBuffer();
      expect([...pixel].slice(0, 3), `${lang}: the end of the red box`).toEqual([0xf6, 0x4b, 0x30]);
    }
  });

  it("looks at every moment of a clip, and only then leaves it alone", async () => {
    const one = await open({ paint: [DARK, DARK, BRIGHT, DARK] }, "9:16", { duration: 20 });
    expect((await needs(one))?.split(" ")).toEqual(expect.arrayContaining(["logo", "side"]));
    const none = await open({ paint: [DARK, DARK] }, "9:16", { duration: 20 });
    expect(await needs(none)).toBeNull();
    const plain = await open({}, "9:16", { duration: 20 });
    for (const at of [3, 12]) {
      expect((await none.frame(at)).png.equals((await plain.frame(at)).png), `at ${at} s`).toBe(true);
    }
  });
});

describe("the quote card's logo over a bright portrait", () => {
  const harness = templateHarness("quote");
  const FULL = { quote: "سنبني في كل حي مدرسة", speaker: "اسم القائل" };

  it("is seen on the wide size's panel and on a slide that carries the brand only", async () => {
    const wide = await harness.open(
      { lang: "ar", paint: BRIGHT, media: { portrait: "portrait" }, fields: FULL },
      "16:9",
    );
    opened.push(wide);
    expect(underWhite(await ground(wide, ".logo"))).toBeGreaterThanOrEqual(3);
    const slide = await harness.open(
      { paint: BRIGHT, media: { portrait: "portrait" }, fields: {}, identityOnly: true },
      "9:16",
    );
    opened.push(slide);
    expect(underWhite(await ground(slide, ".logo"))).toBeGreaterThanOrEqual(3);
  });

  it("stays as it is on the card's own ground", async () => {
    const page = await harness.open(
      { lang: "ar", paint: BRIGHT, media: { portrait: "portrait" }, fields: FULL },
      "4:5",
    );
    opened.push(page);
    expect(await needs(page)).toBeNull();
  });
});

describe("the look a page is given of a clip", () => {
  const limits = { maxPixels: 7680 * 4320, timeoutMs: 60_000 };
  let dir: string;
  let night: PreparedVideo;
  let day: PreparedVideo;
  const clip = async (id: string, source: string): Promise<PreparedVideo> => {
    await runFfmpeg(
      [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        source,
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-y",
        path.join(dir, "input", `${id}.mp4`),
      ],
      { mediaId: id, timeoutMs: 60_000 },
    );
    return probeVideo(dir, { id, kind: "video", file: `${id}.mp4` }, limits);
  };
  beforeAll(async () => {
    dir = await tempDir();
    await mkdir(path.join(dir, "input"), { recursive: true });
    // Dark for its first half, white after.
    night = await clip("v1", "color=c=black:s=320x568:r=25:d=6,drawbox=c=white:t=fill:enable='gte(t,3)'");
    day = await clip("v2", "color=c=white:s=640x360:r=25:d=3");
  });
  const tones = async (look: { file: string; frames: number } | undefined): Promise<string> => {
    if (!look) throw new Error("there is no look");
    const { data, info } = await sharp(look.file).greyscale().raw().toBuffer({ resolveWithObject: true });
    const across = info.width / look.frames;
    return Array.from({ length: look.frames }, (_, i) => {
      const at = Math.floor((i + 0.5) * across) + Math.floor(info.height / 2) * info.width;
      return (data[at * info.channels] ?? 0) > 128 ? "W" : "B";
    }).join("");
  };
  const run = { timeoutMs: 60_000 };

  it("has small moments of it from its start to its end", async () => {
    const look = await lookAt(night, path.join(dir, "look.png"), run);
    expect(await tones(look)).toMatch(/^B{2,}W{2,}$/);
    const { width = 0, height = 0 } = await sharp(look?.file).metadata();
    expect(Math.max(width / (look?.frames ?? 1), height)).toBeLessThanOrEqual(200);
    expect(height / (width / (look?.frames ?? 1))).toBeCloseTo(568 / 320, 1);
  });

  it("has every scene of a montage, in the page's shape", async () => {
    const cut: Cut = {
      id: "cut",
      fps: { num: 25, den: 1 },
      scenes: [
        { id: "s1", mediaId: "v1", inSec: 0, outSec: 2 },
        { id: "s2", mediaId: "v2", inSec: 0, outSec: 1 },
        { id: "s3", mediaId: "v1", inSec: 0.5, outSec: 2.5 },
      ],
    };
    const whole: PreparedVideo = {
      ...night,
      ...{ id: "cut", file: "", width: 1080, height: 1920, durationSec: 5 },
      from: {
        cut,
        sources: new Map([
          ["v1", night],
          ["v2", day],
        ]),
      },
    };
    const look = await lookAt(whole, path.join(dir, "cut.png"), run);
    expect(await tones(look)).toBe("BWB");
  });

  it("is there for a short clip whose only key frame is its first", async () => {
    const file = path.join(dir, "one-key.mp4");
    await runFfmpeg(
      [
        ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25:duration=3"],
        ...["-c:v", "libx264", "-g", "250", "-sc_threshold", "0", "-pix_fmt", "yuv420p", "-y", file],
      ],
      { mediaId: "test", timeoutMs: 60_000 },
    );
    const clip = { ...night, file, width: 320, height: 240, durationSec: 3 };
    const look = await lookAt(clip, path.join(dir, "one-key.png"), run);
    expect((await sharp(look?.file).metadata()).width).toBeGreaterThan(200);
  });

  it("is none for a clip that cannot be read: the render says what is wrong with it", async () => {
    expect(
      await lookAt({ ...night, file: path.join(dir, "gone.mp4") }, path.join(dir, "no.png"), run),
    ).toBeUndefined();
  });
});
