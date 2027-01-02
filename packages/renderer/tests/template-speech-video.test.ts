import { type Cue, SIZE_IDS, type SizeId, SUBTITLE_LOOKS, type SubtitleLook } from "@relspot/core";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenedPage } from "../src/page.ts";
import { expectVideoFits, type FitCase, fill, TEXT, templateHarness } from "./helpers/matrix.ts";

const cue = (id: string, fromSec: number, toSec: number, text: string, more: Partial<Cue> = {}): Cue => ({
  ...{ id, fromSec, toSec, text },
  ...more,
});
/** What someone says over the first seconds of a clip: two full lines, with a name over them. */
const said = (look: SubtitleLook = "line", speaker = "Ayşe Yılmaz, mahalle sakini") => ({
  look,
  cues: [
    cue("c1", 0.1, 0.9, "Merhaba"),
    cue("c2", 1, 5, "Yeni hat açılınca işe yirmi dakikada varmaya başladım", {
      speaker,
      ...(look === "headline" ? { key: "varmaya başladım" } : {}),
    }),
  ],
});
const arabic = {
  look: "line" as const,
  cues: [cue("c1", 0.1, 4, "صرنا نصل إلى العمل في عشرين دقيقة فقط", { speaker: "سلمى حداد، من سكان الحي" })],
};
const longest = (upper: string, lower: string) => ({
  category: fill(upper, 24),
  headline: fill(upper, 70),
  source: fill(lower, 60),
});

expectVideoFits(
  "speech",
  [
    {
      name: "everything",
      fields: { category: "Şehir merkezi", headline: TEXT.tr, source: "Kaynak: Belediye" },
      media: { main: "portrait" },
      subtitles: said(),
    },
    {
      name: "longest Turkish capitals",
      fields: longest("Ş", "ö"),
      media: { main: "landscape" },
      subtitles: said("headline"),
    },
    { name: "longest wide letters", fields: longest("M", "m"), media: { main: "portrait" } },
    {
      name: "longest Arabic",
      lang: "ar",
      fields: longest("ع", "ع"),
      media: { main: "portrait" },
      subtitles: arabic,
    },
    { name: "the place alone", fields: { category: "Gebze" }, media: { main: "portrait" } },
    { name: "the headline alone", fields: { headline: TEXT.latin }, media: { main: "portrait" } },
    { name: "the source alone", fields: { source: "Source: Reuters" }, media: { main: "portrait" } },
    { name: "nothing but what is said", fields: {}, media: { main: "portrait" }, subtitles: said() },
    { name: "the brand only", fields: {}, media: { main: "portrait" }, identityOnly: true },
  ],
  { durations: [1, 5, 20] },
);

expectVideoFits(
  "subtitles",
  [
    { name: "a name over two lines", fields: {}, media: { main: "portrait" }, subtitles: said() },
    { name: "a key", fields: {}, media: { main: "landscape" }, subtitles: said("headline") },
    { name: "Arabic", lang: "ar", fields: {}, media: { main: "portrait" }, subtitles: arabic },
  ],
  { durations: [1, 20] },
);

const overlap = (a: DOMRect, b: DOMRect): boolean =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

const opened: OpenedPage[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((o) => o.close()));
});

/** The box of an element as it is drawn now, or nothing when it is not. */
const boxOf = (o: OpenedPage, selector: string) =>
  o.page.evaluate((which) => {
    const el = [...document.querySelectorAll(which)].find((one) => one.getClientRects().length > 0);
    return el ? (el.getBoundingClientRect().toJSON() as DOMRect) : undefined;
  }, selector);
const opacityOf = (o: OpenedPage, selector: string) =>
  o.page.locator(selector).evaluate((el) => Number(getComputedStyle(el).opacity));
/** How far the layer covers a part of the frame: 0 nowhere, 255 where a letter stands. */
async function alphaOf(png: Buffer, at: { left: number; top: number; width: number; height: number }) {
  const { channels } = await sharp(await sharp(png).ensureAlpha().extract(at).png().toBuffer()).stats();
  return { max: channels[3]?.max ?? 0 };
}

describe('template "speech" over a clip', () => {
  const harness = templateHarness("speech");
  const open = async (c: Omit<FitCase, "name">, size: SizeId, duration = 20) => {
    const page = await harness.open({ media: { main: "portrait" }, ...c }, size, { duration });
    opened.push(page);
    return page;
  };

  it.each(SIZE_IDS.flatMap((size) => SUBTITLE_LOOKS.map((look) => [size, look] as const)))(
    "keeps its own texts off what is said, at %s in the look %s",
    async (size, look) => {
      for (const c of [
        { fields: longest("Ş", "ö"), subtitles: said(look, fill("m", 40)) },
        { lang: "ar", fields: longest("ع", "ع"), subtitles: { ...arabic, look } },
      ]) {
        const o = await open(c, size);
        await o.frame(3);
        const cueBox = await boxOf(o, ".rs-cue");
        if (!cueBox) throw new Error("no cue is drawn");
        const who = await boxOf(o, ".rs-cue-who");
        for (const own of [".logo", ".category", ".headline", ".side"]) {
          const box = await boxOf(o, own);
          if (!box) throw new Error(`${own} is not drawn`);
          expect(overlap(box, cueBox), `${own} on a cue at ${size}`).toBe(false);
          if (who) expect(overlap(box, who), `${own} on the speaker's name at ${size}`).toBe(false);
        }
      }
    },
  );

  it("opens on its headline, which leaves; the logo and the place stay until the end", async () => {
    const o = await open(
      { fields: { category: "Merkez", headline: TEXT.tr, source: "Kaynak: Belediye" }, subtitles: said() },
      "9:16",
    );
    const title = { left: 72, top: 360, width: 800, height: 200 };
    const head = { left: 72, top: 168, width: 186, height: 90 };
    const strong = async (sec: number, where: typeof title) =>
      (await alphaOf((await o.frame(sec)).png, where)).max;
    expect(await strong(0, title)).toBeLessThan(40);
    expect(await strong(3, title)).toBe(255);
    expect(await strong(7, title)).toBeLessThan(160);
    for (const sec of [3, 7, 12, 19]) expect(await strong(sec, head), `the logo at ${sec} s`).toBe(255);
  });

  it("ends on the logo once the last word is said, over the clip's last frame", async () => {
    const o = await open({ fields: { category: "Merkez" }, subtitles: said() }, "9:16");
    // The clip's 20 s, and 3.6 s in which its last frame stands.
    expect(await o.page.evaluate(() => document.documentElement.style.getPropertyValue("--duration"))).toBe(
      "23.6s",
    );
    expect((await o.frame(19.8)).videoBlur).toBe(0);
    expect(await opacityOf(o, ".veil")).toBe(0);
    const { videoBlur } = await o.frame(23);
    expect(videoBlur).toBeGreaterThan(10);
    expect(await opacityOf(o, ".veil")).toBe(1);
    expect(await opacityOf(o, ".category")).toBe(0);
    const logo = await boxOf(o, ".logo");
    expect((logo?.x ?? 0) + (logo?.width ?? 0) / 2).toBeCloseTo(540, 0);
  });
});

describe('template "subtitles"', () => {
  const harness = templateHarness("subtitles");

  it("adds nothing to the clip but what is said, and no time", async () => {
    const subtitles = { look: "line" as const, cues: [cue("c1", 2, 5, "Yeni hat bu sabah açıldı")] };
    const o = await harness.open({ fields: {}, media: { main: "portrait" }, subtitles }, "9:16", {
      duration: 20,
    });
    opened.push(o);
    expect(await o.page.evaluate(() => document.documentElement.style.getPropertyValue("--duration"))).toBe(
      "20s",
    );
    expect(await o.page.locator("img[data-logo]").count()).toBe(0);
    // Above the darkening at the foot, which stands throughout, the clip is as it came.
    const above = { left: 0, top: 0, width: 1080, height: 900 };
    const foot = { left: 72, top: 1380, width: 900, height: 130 };
    for (const sec of [0, 3, 12, 19.9]) {
      const { png } = await o.frame(sec);
      expect((await alphaOf(png, above)).max, `above, at ${sec} s`).toBe(0);
      if (sec === 3) expect((await alphaOf(png, foot)).max, "the words").toBe(255);
      else expect((await alphaOf(png, foot)).max, `no words at ${sec} s`).toBeLessThan(215);
    }
  });
});
