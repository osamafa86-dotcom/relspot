import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { aloneCut, type JobSpec, SIZE_IDS, type SizeId } from "@relspot/core";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { renderJob } from "../src/job-runner.ts";
import type { OpenedPage } from "../src/page.ts";
import { frameAt, probeOutput } from "./helpers/clips.ts";
import { makeDeps } from "./helpers/deps.ts";
import { makeImage } from "./helpers/images.ts";
import {
  expectIdentityOnly,
  expectTemplateFits,
  expectVideoFits,
  type FitCase,
  fill,
  TEXT,
  templateHarness,
} from "./helpers/matrix.ts";
import { repoTemplates } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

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
expectIdentityOnly("breaking", "main", async (o) => {
  expect(await o.page.locator(".tag").isVisible()).toBe(false);
  expect(await o.page.locator('[data-slot="main"] img').evaluate((img) => getComputedStyle(img).filter)).toBe(
    "none",
  );
});

const opened: OpenedPage[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((o) => o.close()));
});

const boxOf = (o: OpenedPage, selector: string) =>
  o.page
    .locator(selector)
    .first()
    .evaluate((el) => el.getBoundingClientRect().toJSON() as DOMRect);
const opacityOf = (o: OpenedPage, selector: string) =>
  o.page
    .locator(selector)
    .first()
    .evaluate((el) => Number(getComputedStyle(el).opacity));
/** How much of the frame under the page shows through its middle: 0 is none of it. */
async function seenThrough(png: Buffer): Promise<number> {
  const { channels } = await sharp(png).ensureAlpha().stats();
  return 255 - (channels[3]?.mean ?? 255);
}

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

  it.each(SIZE_IDS)(
    "strikes at once, settles under the logo, tells the news and ends with the logo, at %s",
    async (size) => {
      const o = await open({}, size);
      const { width, height } = o.page.viewportSize() as { width: number; height: number };
      const inFrame = (box: DOMRect) =>
        box.left >= 0 && box.top >= 0 && box.right <= width && box.bottom <= height;

      await o.frame(0.55);
      const struck = await boxOf(o, ".word");
      expect(struck.width).toBeGreaterThan(Math.min(width, height) * 0.6);
      expect(inFrame(struck)).toBe(true);
      expect(Math.abs(struck.left + struck.width / 2 - width / 2)).toBeLessThan(3);
      const line = await boxOf(o, ".tag-body");
      expect(line.top).toBeGreaterThan(struck.bottom - 24);

      // The news is being told a second and a half in.
      await o.frame(1.55);
      const [logo, tag, word] = [
        await boxOf(o, ".logo"),
        await boxOf(o, ".tag-body"),
        await boxOf(o, ".word"),
      ];
      expect(tag.top).toBeGreaterThan(logo.bottom);
      expect(tag.top - logo.bottom).toBeLessThan(24);
      expect(Math.abs(tag.left - logo.left)).toBeLessThan(1);
      expect(word.width).toBeLessThan(tag.width);
      expect(word.left).toBeGreaterThan(tag.left);
      expect(await opacityOf(o, ".title .rs-word")).toBe(1);

      await o.frame(6);
      expect(await opacityOf(o, ".highlight .rs-line:last-child .rs-word:last-child")).toBe(1);
      await o.frame(8.6);
      expect(await opacityOf(o, ".news")).toBe(0);
      const end = await boxOf(o, ".logo");
      expect(inFrame(end)).toBe(true);
      expect(end.width).toBeGreaterThan(logo.width * 1.8);
      expect(Math.abs(end.left + end.width / 2 - width / 2)).toBeLessThan(2);
      expect((await boxOf(o, ".tag-body")).top).toBeGreaterThan(end.bottom);
    },
  );

  it.each(["ar", "tr"])(
    "stands, once the words are in, exactly as the still design does: %s",
    async (lang) => {
      const fields =
        lang === "ar" ? NEWS : { headline: TEXT.tr, highlight: "İlk sefer yarın sabah erkenden başlıyor" };
      const title = async (o: OpenedPage, atSec: number) => {
        const { png } = await o.frame(atSec);
        const box = await boxOf(o, ".title");
        const at = {
          left: Math.floor(box.left) - 20,
          top: Math.floor(box.top) - 10,
          width: Math.ceil(box.width) + 40,
          height: Math.ceil(box.height) + 20,
        };
        return sharp(png).extract(at).ensureAlpha().raw().toBuffer();
      };
      const c = { lang, fields, media: { main: "portrait" as const } };
      const still = await harness.open(c, "9:16", { duration: 7.5, still: true });
      opened.push(still);
      const rest = await title(still, 0);
      const moving = await open(c, "9:16");

      const settled = await title(moving, 6.5);
      expect(settled.length).toBe(rest.length);
      let apart = 0;
      for (let i = 0; i < rest.length; i += 4) if (Math.abs((rest[i] ?? 0) - (settled[i] ?? 0)) > 60) apart++;
      // A band's edge may lie on the next row of pixels: a line of the page's width, and no more.
      expect(apart).toBeLessThan(1000);
    },
  );

  it("draws its own ground over nothing, and none over footage", async () => {
    const blank = await open({}, "9:16", 7.5, true);
    for (const at of [0.1, 0.6, 3, 8.5]) {
      expect(await seenThrough((await blank.frame(at)).png), `at ${at} s`).toBe(0);
    }
    const over = await open({}, "9:16");
    expect(await over.page.locator(".ground").count()).toBe(0);
    expect(await seenThrough((await over.frame(0.6)).png)).toBeGreaterThan(120);
  });

  it("leaves a long clip free once the news has been read, and keeps the logo and the tag on it", async () => {
    const o = await open({}, "9:16", 20);
    const reading = await o.frame(6);
    expect(reading.videoBlur).toBeGreaterThan(4);
    const free = await o.frame(13);
    expect(free.videoBlur).toBe(0);
    expect(await opacityOf(o, ".news")).toBe(0);
    expect(await seenThrough(free.png)).toBeGreaterThan(200);
    expect((await boxOf(o, ".tag-body")).top).toBeGreaterThan((await boxOf(o, ".logo")).bottom);
  });

  it.each([
    ["ar", ".sign"],
    ["tr", '[data-says="tr"]'],
    ["en", '[data-says="en"]'],
  ])("writes its word in the language of the news: %s", async (lang, selector) => {
    const o = await open({ lang }, "1:1");
    await o.frame(4);
    for (const one of [".sign", '[data-says="tr"]', '[data-says="en"]']) {
      const { width } = await boxOf(o, `.word > ${one}`);
      expect(width > 0, one).toBe(one === selector);
    }
  });
});

describe('a job in "breaking" without a clip', () => {
  const job = (media: JobSpec["media"], cut: NonNullable<JobSpec["cuts"]>[number]): JobSpec => ({
    version: 1,
    media,
    cuts: [cut],
    pieces: [
      {
        id: "p1",
        templateId: "breaking",
        lang: "ar",
        fields: NEWS,
        media: { main: [{ mediaId: cut.id }] },
        sizes: ["1:1"],
      },
    ],
  });

  it.each(["text", "picture"])(
    "is a video with its closing: %s",
    async (from) => {
      const deps = await makeDeps({ roots: [repoTemplates] });
      const dir = await tempDir("relspot-breaking-");
      await mkdir(path.join(dir, "input"), { recursive: true });
      if (from === "picture") await makeImage(path.join(dir, "input", "a.jpg"), 1200, 900);
      const spec =
        from === "picture"
          ? job([{ id: "m1", kind: "image", file: "a.jpg" }], aloneCut("held", 7.5, { mediaId: "m1" }))
          : job([], aloneCut("blank", 7.5));
      await writeFile(path.join(dir, "job.json"), JSON.stringify(spec));
      const made = await renderJob(deps, dir, { quality: "preview" });
      expect(made.failures).toEqual([]);
      expect(made.outputs.map(({ kind }) => kind)).toEqual(["image", "video"]);
      const file = path.join(dir, made.outputs[1]?.file as string);
      const facts = await probeOutput(file);
      expect(facts.durationSec).toBeCloseTo(9.6, 1);
      // The band of the key phrase: the brand's accent, in the picture and in the video.
      const still = await sharp(path.join(dir, made.outputs[0]?.file as string)).stats();
      expect(still.isOpaque).toBe(true);
      const shown = await frameAt(file, 5);
      expect(shown.mean(0, 0, 1080, 1080)[0]).toBeGreaterThan(10);
    },
    120_000,
  );
});
