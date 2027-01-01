import path from "node:path";
import { type Cue, SIZES, type SizeId, type SubtitleLook } from "@relspot/core";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { type Brand, loadBrand } from "../src/brand.ts";
import { openTemplatePage, type PageData } from "../src/page.ts";
import { loadTemplate } from "../src/templates.ts";
import { planFrames } from "../src/timeline.ts";
import { testBrowser } from "./helpers/browser.ts";
import { fixtures, repoBrand, repoShared } from "./helpers/paths.ts";

type Opened = Awaited<ReturnType<typeof openTemplatePage>>;
const opened: Opened[] = [];

afterEach(async () => {
  await Promise.all(opened.splice(0).map((one) => one.close()));
});

interface Asked {
  look: SubtitleLook;
  cues: Cue[];
  size?: SizeId;
  lang?: string;
  raisedUntilSec?: number;
  /** Changes to the page's data: a page that does not move has no duration. */
  patch?: Partial<PageData>;
  brand?: (brand: Brand) => Brand;
  builtin?: boolean;
}

/** A template with nothing in it but a clip and its subtitles. */
async function open({
  look,
  cues,
  size = "9:16",
  lang = "tr",
  raisedUntilSec,
  ...rest
}: Asked): Promise<Opened> {
  const template = await loadTemplate(path.join(fixtures, "rt-subtitles"), true);
  const repo = await loadBrand(repoBrand);
  const brand = rest.brand?.(repo) ?? repo;
  const page = await openTemplatePage(await testBrowser(), {
    template: { ...template, builtin: rest.builtin ?? true },
    brand,
    brandDir: repoBrand,
    sharedDir: repoShared,
    data: {
      mode: "overlay",
      lang,
      size: { id: size, ...SIZES[size] },
      outputScale: 1,
      identityOnly: false,
      fields: {},
      media: {
        main: [
          {
            ...{ id: "m1", kind: "video", url: "/media/m1", width: 1080, height: 1920 },
            ...{ fit: "cover", focusX: 0.5, focusY: 0.5 },
          },
        ],
      },
      brand: { name: brand.name, logoUrl: "", logoOnDarkUrl: "" },
      duration: 20,
      motion: "full",
      subtitles: { look, cues, ...(raisedUntilSec === undefined ? {} : { raisedUntilSec }) },
      ...rest.patch,
    },
    mediaFiles: {},
    scale: 1,
    timeoutMs: 15000,
  });
  opened.push(page);
  return page;
}

const cue = (fromSec: number, toSec: number, text: string, more: Partial<Cue> = {}): Cue => ({
  ...{ id: `c${Math.round(fromSec * 10)}`, fromSec, toSec, text },
  ...more,
});

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const WHITE = [255, 255, 255] as const;
const ACCENT = [246, 75, 48] as const;

/** The box of a picture's pixels of one colour, or undefined when it has none. */
async function boxOf(png: Buffer, [r, g, b]: readonly [number, number, number]): Promise<Box | undefined> {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let box: Box | undefined;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const at = (y * info.width + x) * 4;
      if ((data[at + 3] ?? 0) < 250) continue;
      const off = (one: number, other: number | undefined): boolean => Math.abs(one - (other ?? 0)) > 6;
      if (off(r, data[at]) || off(g, data[at + 1]) || off(b, data[at + 2])) continue;
      box ??= { left: x, top: y, right: x + 1, bottom: y + 1 };
      box.left = Math.min(box.left, x);
      box.right = Math.max(box.right, x + 1);
      box.bottom = y + 1;
    }
  }
  return box;
}

const at = async (page: Opened, sec: number, colour: readonly [number, number, number]) =>
  boxOf((await page.frame(sec)).png, colour);

const BABAM = cue(3, 7, "Bu yolun ustası babam", { key: "babam" });
/** The sides of the frame that text keeps away from, in each size. */
const EDGE: Record<SizeId, number> = { "9:16": 72, "4:5": 72, "1:1": 64, "16:9": 96 };
/** From the frame's bottom edge to where the blocks end. */
const BOTTOM: Record<SizeId, number> = { "9:16": 420, "4:5": 110, "1:1": 84, "16:9": 88 };

describe.each(["line", "headline"] as const)("the look %s", (look) => {
  it("shows a cue from its start to its end, and nothing before or after", async () => {
    const page = await open({ look, cues: [BABAM] });
    expect(await at(page, 2.9, WHITE)).toBeUndefined();
    expect(await at(page, 5, WHITE)).toBeDefined();
    expect(await at(page, 7, WHITE)).toBeUndefined();
    expect(await at(page, 7, ACCENT)).toBeUndefined();
  });

  it.each(Object.keys(BOTTOM) as SizeId[])("stands where the approved clips have it, in %s", async (size) => {
    const page = await open({ look, size, cues: [BABAM] });
    const box = (await at(page, 5, ACCENT)) as Box;
    // The bar stands on the line of writing, just over the block's end; the band a little higher.
    const over = SIZES[size].height - box.bottom - BOTTOM[size] - (look === "line" ? 2 : 9);
    expect(Math.abs(over)).toBeLessThanOrEqual(3);
    const words = (await at(page, 5, WHITE)) as Box;
    if (look === "line") expect(Math.abs(words.left - EDGE[size])).toBeLessThan(8);
    else expect(Math.abs((words.left + words.right) / 2 - SIZES[size].width / 2)).toBeLessThan(8);
  });

  it("stands higher while something of the template's own is in its place", async () => {
    const early = cue(0.5, 2.5, "Bu yolun ustası", { key: "ustası" });
    const page = await open({ look, cues: [early, BABAM], raisedUntilSec: 2 });
    const high = (await at(page, 1.9, ACCENT)) as Box;
    const low = (await at(page, 5, ACCENT)) as Box;
    expect(low.bottom - high.bottom).toBeGreaterThan(470);
    expect(low.bottom - high.bottom).toBeLessThan(490);
  });

  it("makes long texts smaller, and never leaves the frame", async () => {
    const cues = [
      cue(1, 4, "Uluslararasılaştırılmasına"),
      cue(
        5,
        9,
        "Büyükşehir Ulaşım Müdürlüğü açıkladı: son yirmi dört saatte elli üç sefer yapıldı, yüzlerce kişi de ücretsiz taşındı.",
        { key: "yüzlerce kişi de ücretsiz taşındı." },
      ),
    ];
    for (const size of ["9:16", "1:1", "16:9"] as const) {
      const page = await open({ look, size, cues });
      expect(page.report.overflow).toEqual([]);
      for (const sec of [3, 8]) {
        const box = (await at(page, sec, WHITE)) as Box;
        expect(box.left).toBeGreaterThanOrEqual(EDGE[size] - 8);
        expect(box.right).toBeLessThanOrEqual(SIZES[size].width - EDGE[size] + 8);
      }
    }
  });

  it("names the cue whose text does not fit however small", async () => {
    const page = await open({
      look,
      cues: [
        cue(1, 2, "Kısa bir söz"),
        cue(3, 5, "Uluslararasılaştırılamayanlardanmışsınızcasına".repeat(3)),
      ],
    });
    expect(page.report.overflow).toEqual([{ field: "cue:c30", kind: "clipped", ratio: expect.any(Number) }]);
    expect(page.report.overflow[0]?.ratio).toBeGreaterThan(1);
  });

  it("starts an Arabic text from the right", async () => {
    const arabic = cue(1, 6, "هذا الطريق لأبي وهو يعمل فيه", { key: "يعمل فيه", speaker: "كمال أيدن" });
    const page = await open({ look, lang: "ar", cues: [arabic] });
    expect(page.missingGlyphs).toEqual([]);
    if (look === "line") {
      // Half written, it stands at the right edge, and the bar to the left of it.
      const words = (await at(page, 1.3, WHITE)) as Box;
      const bar = (await at(page, 1.3, ACCENT)) as Box;
      expect(1080 - 72 - words.right).toBeLessThan(12);
      expect(bar.right).toBeLessThan(words.left + 1);
      return;
    }
    // The band is drawn from the right.
    const half = (await at(page, 1.3, ACCENT)) as Box;
    const whole = (await at(page, 4, ACCENT)) as Box;
    expect(Math.abs(half.right - whole.right)).toBeLessThan(3);
    expect(half.left).toBeGreaterThan(whole.left + 20);
  });

  it("is drawn again only where something of it moves", async () => {
    const cues = [
      cue(1, 4, "Bu yolun ustası babam,"),
      cue(4, 8, "ekibiyle birlikte çalışıyor."),
      cue(12, 15, "Geldiler"),
    ];
    const page = await open({ look, cues });
    const plan = planFrames(page.timeline, 20, { num: 30, den: 1 });
    expect(plan.drawn.length).toBeLessThan(0.35 * plan.frames);
    // What a frame that is not drawn shows is what it would have been.
    for (const sec of [3, 3.5, 7, 7.6, 10, 14, 17]) {
      const shown = (plan.shows[Math.round(sec * 30)] as number) / 30;
      expect((await page.frame(shown)).png.equals((await page.frame(sec)).png)).toBe(true);
    }
  });

  it("says which characters the brand's fonts lack", async () => {
    const page = await open({ look, cues: [cue(1, 3, "Bu yolun 家 ustası")] });
    expect(page.missingGlyphs).toMatchObject([{ field: "subtitles", characters: ["家"] }]);
  });

  it("shows the cue of its moment, at rest, on a page that does not move", async () => {
    const cues = [cue(1, 3, "Bu yolun ustası"), cue(8, 9, "Bu yolun ustası babam ve ekibi")];
    const still = { duration: undefined, motion: undefined };
    const shown = async (atSec: number | undefined) => {
      const subtitles = { look, cues, ...(atSec === undefined ? {} : { atSec }) };
      const page = await open({ look, cues, patch: { ...still, subtitles } });
      expect(page.timeline).toEqual([]);
      const box = (await at(page, 0, WHITE)) as Box;
      expect(await at(page, 0, ACCENT)).toBeDefined();
      return box.right - box.left;
    };
    const first = await shown(undefined);
    expect(await shown(2)).toBe(first);
    // Between the two, the one to come.
    expect(await shown(5)).toBeGreaterThan(first);
  });

  it("is drawn in a template of the team's own, which may run no script of its own", async () => {
    const page = await open({ look, cues: [BABAM], builtin: false });
    expect(await at(page, 5, WHITE)).toBeDefined();
    expect(page.blocked).toEqual([]);
    expect(page.missing).toEqual([]);
  });
});

describe("the look line", () => {
  it("writes whole letters only, and the bar leads them", async () => {
    const page = await open({ look: "line", cues: [cue(1, 6, "Bu akşam hiç ummadığımız")] });
    const rest = (await at(page, 5, WHITE)) as Box;
    const end = (await at(page, 5, ACCENT)) as Box;
    expect(end.right - end.left).toBeGreaterThan(54);
    expect(end.left - rest.right).toBeGreaterThan(5);
    expect(end.left - rest.right).toBeLessThan(20);
    const ends = new Set<number>();
    for (let sec = 1.05; sec < 1.8; sec += 1 / 60) {
      const words = await at(page, sec, WHITE);
      const bar = (await at(page, sec, ACCENT)) as Box;
      if (!words) continue;
      ends.add(words.right);
      expect(bar.left).toBeGreaterThan(words.right);
    }
    // Twenty-four letters have no more than so many ends, however many frames are looked at.
    expect(ends.size).toBeGreaterThan(8);
    expect(ends.size).toBeLessThanOrEqual(22);
  });

  it("breaks a line where the sentence pauses or a phrase begins", async () => {
    const wordsOf = async (text: string, band: { top: number; height: number }) => {
      const page = await open({ look: "line", cues: [cue(1, 6, text)] });
      const { png } = await page.frame(5);
      const part = await sharp(png)
        .extract({ left: 0, width: 1080, ...band })
        .png()
        .toBuffer();
      return ((await boxOf(part, WHITE)) as Box).right;
    };
    const first = (text: string) => wordsOf(text, { top: 1345, height: 75 });
    const alone = (text: string) => wordsOf(text, { top: 1425, height: 90 });
    expect(await first("Bu yolun ustası babam, ekibiyle burada çalışıyor.")).toBe(
      await alone("Bu yolun ustası babam,"),
    );
    expect(await first("Bu yola doğru yöneldiler ve hemen çalışmaya başladılar.")).toBe(
      await alone("Bu yola doğru yöneldiler"),
    );
    // A number keeps what it counts beside it, though the rows are less even.
    expect(await first("Yeni hat günde toplam 24 otobüsle hizmet veriyor.")).toBe(
      await alone("Yeni hat günde toplam"),
    );
  });

  it("leaves a sentence's full stop out, and keeps what is not one", async () => {
    const wide = async (text: string) => {
      const page = await open({ look: "line", cues: [cue(1, 6, text)] });
      const box = (await at(page, 5, WHITE)) as Box;
      return box.right;
    };
    expect(await wide("Geldiler.")).toBe(await wide("Geldiler"));
    expect(await wide("Geldiler...")).toBeGreaterThan(await wide("Geldiler"));
  });

  it("keeps the speaker's name in its place over cues that follow each other", async () => {
    const speaker = "Kemal Aydın, Yeşilova Belediye Başkanı";
    const cues = [
      cue(1, 4, "Bu yolun ustası babam", { speaker }),
      cue(4, 8, "ekibiyle birlikte burada çalışıyor", { speaker }),
      cue(10, 12, "Bu akşam hiç ummadığımız"),
    ];
    const page = await open({ look: "line", cues });
    const name = async (sec: number) => {
      const { png } = await page.frame(sec);
      const above = await sharp(png)
        .extract({ left: 0, top: 1300, width: 1080, height: 110 })
        .png()
        .toBuffer();
      const { channels } = await sharp(above).stats();
      return (channels[0]?.max ?? 0) > 200;
    };
    expect(await name(3)).toBe(true);
    expect(await name(3.99)).toBe(true);
    expect(await name(4.01)).toBe(true);
    expect(await name(7)).toBe(true);
    expect(await name(11)).toBe(false);
  });
});

describe("the look headline", () => {
  it("writes the key in the capitals of its language", async () => {
    const tops = async (lang: string) => {
      const page = await open({ look: "headline", lang, cues: [cue(1, 5, "ili", { key: "ili" })] });
      return ((await at(page, 4, WHITE)) as Box).top;
    };
    // The dot of a Turkish capital İ stands over the letters; an English I has none.
    expect(await tops("en")).toBeGreaterThan((await tops("tr")) + 8);
  });

  it("darkens an accent that white letters would be lost on", async () => {
    const yellow = (brand: Brand): Brand => ({ ...brand, colors: { ...brand.colors, accent: "#FFE000" } });
    const page = await open({ look: "headline", cues: [BABAM], brand: yellow });
    expect(await at(page, 5, [255, 224, 0])).toBeUndefined();
    const plain = await open({ look: "headline", cues: [BABAM] });
    expect(await at(plain, 5, ACCENT)).toBeDefined();
  });

  it("sets a long key in rows, each on a band of its own", async () => {
    const key = "yol makineleriyle birlikte köye doğru yöneldiler";
    const page = await open({
      look: "headline",
      cues: [cue(1, 6, `Belediyenin yeni ekipleri ${key}`, { key })],
    });
    expect(page.report.overflow).toEqual([]);
    const band = (await at(page, 5, ACCENT)) as Box;
    expect(band.bottom - band.top).toBeGreaterThan(90);
  });
});

it("says what is wrong with a template that has no place for them", async () => {
  const template = await loadTemplate(path.join(fixtures, "moving"), true);
  const brand = await loadBrand(repoBrand);
  const data: PageData = {
    ...{
      mode: "overlay",
      lang: "tr",
      size: { id: "1:1", ...SIZES["1:1"] },
      outputScale: 1,
      identityOnly: false,
    },
    ...{
      fields: {},
      media: {},
      brand: { name: "x", logoUrl: "", logoOnDarkUrl: "" },
      duration: 4,
      motion: "full",
    },
    subtitles: { look: "line", cues: [BABAM] },
  };
  await expect(
    openTemplatePage(await testBrowser(), {
      ...{
        template,
        brand,
        brandDir: repoBrand,
        sharedDir: repoShared,
        data,
        mediaFiles: {},
        scale: 1,
        timeoutMs: 15000,
      },
    }),
  ).rejects.toThrow("no place for subtitles");
});
