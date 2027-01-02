import path from "node:path";
import { SIZES, type SizeId } from "@relspot/core";
import sharp from "sharp";
import { afterEach, expect, it } from "vitest";
import { loadBrand } from "../src/brand.ts";
import { openTemplatePage, type PageData } from "../src/page.ts";
import { loadTemplate } from "../src/templates.ts";
import { testBrowser } from "./helpers/browser.ts";
import { fixtures, repoBrand, repoShared } from "./helpers/paths.ts";

type Opened = Awaited<ReturnType<typeof openTemplatePage>>;
const opened: Opened[] = [];

afterEach(async () => {
  await Promise.all(opened.splice(0).map((o) => o.close()));
});

/** The fixture "moving" as a layer over a clip in its slot: 1080x1080, the slot is the upper half. */
async function open(patch: Partial<PageData> = {}, scale = 1): Promise<Opened> {
  const template = await loadTemplate(path.join(fixtures, "moving"), true);
  const brand = await loadBrand(repoBrand);
  const id: SizeId = "1:1";
  const data: PageData = {
    mode: "overlay",
    lang: "en",
    size: { id, ...SIZES[id] },
    outputScale: 1,
    identityOnly: false,
    fields: { headline: "Headline" },
    media: {
      main: [
        {
          id: "m1",
          kind: "video",
          url: "/media/m1",
          width: 1920,
          height: 1080,
          fit: "contain",
          focusX: 0.25,
          focusY: 0.5,
        },
      ],
    },
    brand: {
      name: brand.name,
      logoUrl: `/brand/${brand.logo.file}`,
      logoOnDarkUrl: `/brand/${brand.logo.fileOnDark}`,
    },
    duration: 4,
    motion: "full",
    ...patch,
  };
  const page = await openTemplatePage(await testBrowser(), {
    template,
    brand,
    brandDir: repoBrand,
    sharedDir: repoShared,
    data,
    mediaFiles: {},
    scale,
    timeoutMs: 15000,
  });
  opened.push(page);
  return page;
}

async function pixel(png: Buffer, x: number, y: number): Promise<[number, number, number, number]> {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const at = (y * info.width + x) * 4;
  return [data[at] ?? 0, data[at + 1] ?? 0, data[at + 2] ?? 0, data[at + 3] ?? 0];
}

/** Inside the box at rest: left 100, top 648 (60% of 1080), 400 by 100. */
const BOX = [300, 698] as const;
/** The middle of the slot. */
const SLOT = [540, 270] as const;

it("says when the page moves", async () => {
  const page = await open();
  expect(page.timeline).toEqual([
    [1, 1.5],
    [3, 4],
  ]);
});

it("says where the clip goes and how it fills its place", async () => {
  const page = await open();
  expect(page.videoSlots).toEqual([
    {
      slot: "main",
      mediaId: "m1",
      x: 0,
      y: 0,
      width: 1080,
      height: 540,
      fit: "contain",
      focusX: 0.25,
      focusY: 0.5,
      background: "#0000ff",
    },
  ]);
});

it("draws the page as it is at an instant, see-through where the clip shows", async () => {
  const page = await open();
  const start = await page.frame(0);
  expect((await pixel(start.png, ...SLOT))[3]).toBe(0);
  expect((await pixel(start.png, ...BOX))[3]).toBe(0);
  const later = await page.frame(2);
  expect(await pixel(later.png, ...BOX)).toEqual([0xf6, 0x4b, 0x30, 255]);
  expect((await pixel(later.png, ...SLOT))[3]).toBe(0);
  const size = await sharp(later.png).metadata();
  expect([size.width, size.height]).toEqual([1080, 1080]);
});

it("is half-way through a motion at its middle", async () => {
  const page = await open();
  // The box slides 600 px in half a second: at 1.25 s it is 300 px short of its place.
  const { png } = await page.frame(1.25);
  expect((await pixel(png, 450, 698))[3]).toBe(0);
  const inside = await pixel(png, 150, 698);
  expect(inside[3]).toBeGreaterThan(100);
  expect(inside[3]).toBeLessThan(160);
});

it("says how much the footage is blurred at an instant", async () => {
  const page = await open();
  expect((await page.frame(0)).videoBlur).toBe(0);
  expect((await page.frame(3.5)).videoBlur).toBeCloseTo(10, 0);
  expect((await page.frame(4)).videoBlur).toBeCloseTo(20, 0);
});

it("gives the same picture for the same instant, whatever was drawn between", async () => {
  const page = await open();
  const first = await page.frame(1.25);
  await page.frame(3);
  const again = await page.frame(1.25);
  expect(again.png.equals(first.png)).toBe(true);
});

it("draws at the scale it was opened with", async () => {
  const page = await open({}, 0.5);
  const size = await sharp((await page.frame(2)).png).metadata();
  expect([size.width, size.height]).toEqual([540, 540]);
});

it("draws twice the size with twice the detail, not an enlarged picture", async () => {
  const large = (await (await open({}, 2)).frame(2)).png;
  const size = await sharp(large).metadata();
  expect([size.width, size.height]).toEqual([2160, 2160]);
  const small = (await (await open()).frame(2)).png;
  const doubled = await sharp(small).resize(2160, 2160, { kernel: "nearest" }).raw().toBuffer();
  const drawn = await sharp(large).raw().toBuffer();
  let differing = 0;
  for (let i = 3; i < drawn.length; i += 4)
    if (Math.abs((drawn[i] ?? 0) - (doubled[i] ?? 0)) > 32) differing++;
  // The edges of letters drawn at twice the size fall between the pixels of the small picture.
  expect(differing).toBeGreaterThan(500);
});

it("carries the parts marked for motion only while it plays", async () => {
  const count = (page: Opened): Promise<number> => page.page.locator("[data-motion-only]").count();
  expect(await count(await open())).toBe(1);
  expect(await count(await open({ duration: 1, motion: "still" }))).toBe(0);
  expect(await count(await open({ duration: undefined, motion: undefined }))).toBe(0);
});

it("is the still design without a length", async () => {
  const page = await open({ duration: undefined, motion: undefined });
  expect(page.timeline).toEqual([]);
  expect(await page.page.evaluate("document.documentElement.hasAttribute('data-motion')")).toBe(false);
  const shot = await page.capture();
  expect((await pixel(shot, ...BOX)).slice(0, 3)).toEqual([0xf6, 0x4b, 0x30]);
  // Asked for an instant, a still page gives the same design, see-through.
  const frame = await page.frame(0);
  expect(await pixel(frame.png, ...BOX)).toEqual([0xf6, 0x4b, 0x30, 255]);
  expect(frame.videoBlur).toBe(0);
});

it("marks the page with the form of its motion and the clip's length", async () => {
  const page = await open({ duration: 2.75, motion: "brief" });
  expect(await page.page.evaluate("document.documentElement.dataset.motion")).toBe("brief");
  expect(await page.page.evaluate("document.documentElement.style.getPropertyValue('--duration')")).toBe(
    "2.75s",
  );
});

it("measures the text at rest, not where its entrance starts it", async () => {
  // The text starts below its mask, which would count as cut were it measured in motion.
  const page = await open();
  expect(page.report.overflow).toEqual([]);
});

it("still finds a text that does not fit at rest", async () => {
  const page = await open({ fields: { headline: "A headline far too long to fit in its mask ".repeat(4) } });
  expect(page.report.overflow).toContainEqual(
    expect.objectContaining({ field: "headline", kind: "clipped" }),
  );
});

it("writes the box of a marked element on the page", async () => {
  const page = await open();
  const read = (name: string): Promise<string> =>
    page.page.evaluate(`document.documentElement.style.getPropertyValue('--rect-box-${name}')`);
  expect(await read("x")).toBe("100px");
  expect(await read("y")).toBe("648px");
  expect(await read("w")).toBe("400px");
  expect(await read("h")).toBe("100px");
});

/** What the mark of a generated voice says, and how much of it is seen at an instant. */
async function markAt(page: Opened, atSec: number): Promise<{ text: string; seen: number } | undefined> {
  await page.frame(atSec);
  return page.page.evaluate(() => {
    const mark = document.querySelector<HTMLElement>(".rs-voice");
    if (mark === null) return undefined;
    const { x, y, width, height } = mark.getBoundingClientRect();
    const inside = x >= 0 && y >= 0 && x + width <= innerWidth && y + height <= innerHeight && width > 0;
    return { text: mark.textContent ?? "", seen: inside ? Number(getComputedStyle(mark).opacity) : 0 };
  });
}

it.each([
  ["ar", "صوت مولّد"],
  ["tr", "Yapay ses"],
  ["tr-TR", "Yapay ses"],
  ["en", "AI voice"],
])("says in %s that a voice was generated, from the first frame to the last", async (lang, text) => {
  const page = await open({ lang, generatedVoice: true });
  for (const at of [0, 2, 3.96]) expect(await markAt(page, at)).toEqual({ text, seen: 1 });
});

it("says nothing of a voice that nobody generated", async () => {
  expect(await markAt(await open(), 2)).toBeUndefined();
});
