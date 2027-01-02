import { type Cut, type SceneText, type SizeId, SUBTITLE_LOOKS, sceneTextTimes } from "@relspot/core";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenedPage } from "../src/page.ts";
import { type FitCase, fill, templateHarness } from "./helpers/matrix.ts";

const CARD = {
  category: "عاجل",
  headline: "انطلاق أعمال القمة",
  highlight: "قرارات جديدة",
  source: "المصدر: وكالات",
};
const cutOf = (texts: (SceneText | undefined)[], seconds = 6): Cut => ({
  id: "cut",
  fps: { num: 25, den: 1 },
  scenes: texts.map((text, index) => ({
    id: `s${index + 1}`,
    mediaId: "m1",
    inSec: 0,
    outSec: seconds,
    ...(text === undefined ? {} : { text }),
  })),
});
const SAID: SceneText[] = [
  { kind: "statement", text: "فرق الإنقاذ تواصل العمل طوال الليل", detail: "المرحلة الثانية بدأت فجراً" },
  { kind: "label", text: "مستشفى المدينة", detail: "الحي الشرقي" },
  { kind: "number", text: "128", detail: "عائلة عادت إلى بيوتها" },
  { kind: "quote", text: "عدنا ولن نغادر مرة أخرى", detail: "أحد السكان" },
];

/** How many pixels of two frames differ by more than the rounding of one more layer. */
async function apart(one: { png: Buffer }, other: { png: Buffer }): Promise<number> {
  const [a, b] = await Promise.all([one, other].map(({ png }) => sharp(png).ensureAlpha().raw().toBuffer()));
  let count = 0;
  for (let i = 0; i < (a as Buffer).length; i += 4) {
    const alpha = a?.[i + 3] as number;
    const far = (k: number): boolean => Math.abs((a?.[i + k] as number) - (b?.[i + k] as number)) > 4;
    if (far(3) || (alpha > 8 && (far(0) || far(1) || far(2)))) count++;
  }
  return count;
}

describe("the texts of scenes in the news template", () => {
  const harness = templateHarness("news");
  const opened: OpenedPage[] = [];
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((page) => page.close()));
  });
  const open = async (cut: Cut | undefined, size: SizeId = "9:16", c: Partial<FitCase> = {}, sec = 30) => {
    const page = await harness.open({ media: { main: "portrait" }, lang: "ar", fields: CARD, ...c }, size, {
      duration: sec,
      ...(cut === undefined ? {} : { cut }),
    });
    opened.push(page);
    return page;
  };
  const rules = () => {
    const found = harness.deps().catalog.get("news")?.manifest.sceneTexts;
    if (!found) throw new Error("the news template has no room for the texts of scenes");
    return found;
  };

  it("leaves a clip without them as it was", async () => {
    const [plain, silent] = [
      await open(undefined),
      await open(cutOf([undefined, undefined, undefined, undefined, undefined])),
    ];
    expect(silent.timeline).toEqual(plain.timeline);
    expect(await plain.page.locator("template, .scene").count()).toBe(0);
    for (const at of [1, 4, 9, 20, 31]) {
      expect((await silent.frame(at)).png.equals((await plain.frame(at)).png), `at ${at} s`).toBe(true);
    }
  });

  it("shows each text while its scene lasts, and nothing of it before or after", async () => {
    const cut = cutOf([undefined, ...SAID, undefined], 5);
    const page = await open(cut);
    const plain = await open(undefined);
    const times = sceneTextTimes(cut, rules(), 32.6);
    expect(times.map(({ sceneId }) => sceneId)).toEqual(["s2", "s3", "s4", "s5"]);
    for (const { sceneId, fromSec, toSec } of times) {
      const scene = page.page.locator(`[data-scene-id="${sceneId}"]`);
      expect(await scene.count()).toBe(1);
      const at = (fromSec + toSec) / 2;
      expect(await apart(await page.frame(at), await plain.frame(at)), sceneId).toBeGreaterThan(20_000);
    }
    // Between the card's folding and the end card, and nowhere else.
    const [first, last] = [times[0], times.at(-1)];
    expect(first?.fromSec).toBeGreaterThanOrEqual(rules().fromSec);
    expect(last?.toSec).toBeLessThanOrEqual(32.6 - rules().untilSec + 1e-9);
    for (const at of [3, 6.9, 29.5, 31]) {
      expect(await apart(await page.frame(at), await plain.frame(at)), `at ${at} s`).toBe(0);
    }
  });

  it("sets a short number large", async () => {
    const page = await open(cutOf([undefined, undefined, { kind: "number", text: "128" }]));
    expect(await page.page.locator(".scene-number").evaluate((el) => getComputedStyle(el).fontSize)).toBe(
      "250px",
    );
  });

  const kinds = ["statement", "label", "number", "quote"] as const;
  for (const size of ["9:16", "4:5", "1:1", "16:9"] as const) {
    it(`holds the longest of each kind at ${size}, and they stay off the strip`, async () => {
      const { maxChars, detailMaxChars } = rules();
      for (const [lang, letter] of [
        ["ar", "ع"],
        ["tr", "M"],
      ] as const) {
        const texts = kinds.map((kind) => ({
          kind,
          text: fill(letter, maxChars),
          detail: fill(letter, detailMaxChars),
        }));
        const fields = lang === "ar" ? CARD : { headline: "Şehirde", highlight: "Yeni dönem" };
        const page = await open(cutOf([undefined, ...texts, undefined], 10), size, { lang, fields }, 60);
        expect(page.report.overflow, lang).toEqual([]);
        expect(page.missingGlyphs, lang).toEqual([]);
        const strip = await page.page.locator(".compact").boundingBox();
        for (const scene of await page.page.locator(".scene").all()) {
          const box = await scene.boundingBox();
          expect(box?.y, `${lang} under the strip`).toBeGreaterThan((strip?.y ?? 0) + (strip?.height ?? 0));
        }
      }
    });
  }

  for (const size of ["9:16", "4:5", "1:1", "16:9"] as const) {
    it.each(SUBTITLE_LOOKS)(
      `stands over what is said in the video at ${size}, in the look %s`,
      async (look) => {
        const { maxChars, detailMaxChars } = rules();
        // The longest a translator may write in each look.
        const said = {
          line: {
            ar: "فتحنا السوق منذ الصباح وعاد الباعة إلى أماكنهم والناس يشترون",
            tr: "Çarşıyı sabah erkenden açtık, esnaf döndü, herkes alışverişte",
          },
          headline: {
            ar: "فتحنا السوق منذ الصباح وعاد الباعة إلى أماكنهم",
            tr: "Çarşıyı sabah açtık, herkes yeniden alışverişte",
          },
        } as const;
        for (const [lang, letter] of [
          ["ar", "ع"],
          ["tr", "M"],
        ] as const) {
          const texts = kinds.map((kind) => ({
            kind,
            text: fill(letter, maxChars),
            detail: fill(letter, detailMaxChars),
          }));
          const cut = cutOf([undefined, ...texts, undefined], 10);
          const text = said[look][lang];
          const key = text.split(" ").slice(-2).join(" ");
          const cues = [1, 2, 3, 4].map((scene) => ({
            id: `c${scene}`,
            fromSec: scene * 10 + 2,
            toSec: scene * 10 + 8,
            text,
            speaker: lang === "ar" ? "سناء عوض، بائعة" : "Ayşe Yılmaz, esnaf",
            ...(look === "headline" ? { key } : {}),
          }));
          const fields = lang === "ar" ? CARD : { headline: "Şehirde", highlight: "Yeni dönem" };
          const page = await open(cut, size, { lang, fields, subtitles: { look, cues } }, 60);
          expect(page.report.overflow, lang).toEqual([]);
          const strip = await page.page.locator(".compact").boundingBox();
          for (const scene of [1, 2, 3, 4]) {
            await page.frame(scene * 10 + 7);
            const box = await page.page.locator(`[data-scene-id="s${scene + 1}"]`).boundingBox();
            const top = await page.page.evaluate(() => {
              const shown = [...document.querySelectorAll(".rs-cue, .rs-cue *")].map((el) =>
                el.getBoundingClientRect(),
              );
              return Math.min(...shown.filter(({ height }) => height > 0).map(({ y }) => y));
            });
            const where = `${lang}, ${kinds[scene - 1]}`;
            expect((box?.y ?? 0) + (box?.height ?? 0), `${where}, over the line`).toBeLessThan(top - 15);
            expect(box?.y, `${where}, under the strip`).toBeGreaterThan(
              (strip?.y ?? 0) + (strip?.height ?? 0),
            );
          }
        }
      },
    );
  }

  it("says which scene's text does not fit, in a still too", async () => {
    const cut = cutOf([undefined, undefined, { kind: "statement", text: fill("M", 400) }, undefined]);
    const issue = { field: "scene:s3", kind: "clipped" };
    expect((await open(cut)).report.overflow).toMatchObject([issue]);
    const still = await harness.open({ media: { main: "portrait" }, lang: "ar", fields: CARD }, "9:16", {
      duration: 24,
      cut,
      still: true,
    });
    opened.push(still);
    expect(still.report.overflow).toMatchObject([issue]);
    // It was there to be measured only.
    expect(await still.page.locator(".scene").count()).toBe(0);
  });
});
