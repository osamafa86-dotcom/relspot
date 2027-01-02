import { describe, expect, it } from "vitest";
import type { Draft } from "../src/claude/schemas.ts";
import type { TermRow } from "../src/store/store.ts";
import { type TextProblem, textProblems } from "../src/translation/checks.ts";
import { termsIn, termUsed } from "../src/translation/terms.ts";
import { asWritten, type Unit, unitsOf, withUnits } from "../src/translation/units.ts";
import { builtinManifests, repositoryTemplates } from "./helpers/catalog.ts";

const unit = (text: string, maxChars?: number): Unit => ({
  id: "field:headline",
  what: "العنوان",
  text,
  ...(maxChars === undefined ? {} : { maxChars }),
});
const term = (source: string, target: string, language = "tr", id = 1): TermRow => ({
  id,
  source,
  language,
  target,
  status: "approved",
  byId: 1,
  jobId: null,
  createdAt: 1,
});
const found = (
  source: string,
  text: string,
  over: Partial<Parameters<typeof textProblems>[2]> & { maxChars?: number } = {},
): TextProblem[] => {
  const { maxChars, ...rules } = over;
  return textProblems(unit(source, maxChars), text, {
    from: "ar",
    to: "tr",
    terms: [],
    banned: [],
    ...rules,
  });
};

describe("the figures of a translation", () => {
  it.each([
    ["وصل 1500 شخص", "1.500 kişi geldi"],
    ["وصل ١٥٠٠ شخص", "1.500 kişi geldi"],
    ["وصل ١٬٥٠٠ شخص", "1 500 kişi geldi"],
    ["بنسبة 12.5%", "yüzde 12,5"],
    ["بنسبة ٪٢٠", "%20"],
    ["15 ألف نازح", "15.000 kişi yerinden edildi"],
    ["1.5 مليون", "1.500.000"],
    ["30000 شخص", "30 bin kişi"],
    ["يوم 1/10/2026", "1 Ekim 2026"],
    ["في 01-10-2026", "1 Ekim 2026'da"],
    ["الساعة 8:30 مساءً", "saat 20.30'da"],
    ["الساعة 8:30 صباحاً", "saat 8.30'da"],
    ["خبر بلا أرقام", "Rakamsız haber"],
  ])("are all there, however a language writes them: %s", (source, text) => {
    expect(found(source, text)).toEqual([]);
  });

  it("are named when they are missing or became others", () => {
    expect(found("وصل 1500 شخص و20 حافلة", "1.050 kişi ve 20 otobüs geldi")).toEqual([
      { code: "figure", figure: "1500" },
    ]);
    expect(found("بين 10-15 شخصاً", "10 kişi")).toEqual([{ code: "figure", figure: "15" }]);
    expect(found("يوم 1/10/2026", "1 Ekim")).toEqual([{ code: "figure", figure: "2026" }]);
  });
});

describe("the glossary in a translation", () => {
  const council = term("بلدية التل", "Tel Belediyesi");

  it("is found in the source as whole words, with what Arabic writes onto them, the longest first", () => {
    const rows = [council, term("التل", "Tel", "tr", 2), term("القرية", "Köy", "tr", 3)];
    expect(termsIn("قالت بلديّة التلّ إنها", rows)).toEqual([council]);
    expect(termsIn("وصل لبلدية التل وللقرية", rows).map(({ id }) => id)).toEqual([1, 3]);
    expect(termsIn("لا شيء منها", rows)).toEqual([]);
  });

  it.each([
    ["Tel Belediyesi açıkladı", "Tel Belediyesi"],
    ["Tel Belediyesi'nin kararı", "Tel Belediyesi"],
    ["Tel Belediyesine göre", "Tel Belediyesi"],
    ["TEL BELEDİYESİ AÇIKLADI", "Tel Belediyesi"],
    ["ekmeğin fiyatı", "ekmek"],
    ["ABD'nin açıklaması", "ABD"],
  ])("counts with the endings its language gives it: %s", (text, target) => {
    expect(termUsed(text, target)).toBe(true);
  });

  it("is missed when another word stands for it", () => {
    expect(termUsed("Tel Belediye Başkanı", "Tel Belediyesi")).toBe(false);
    expect(termUsed("Abdullah geldi", "ABD")).toBe(false);
    expect(found("قالت بلدية التل", "Tel Yerel Yönetimi dedi", { terms: [council] })).toEqual([
      { code: "term", source: "بلدية التل", target: "Tel Belediyesi" },
    ]);
  });
});

describe("what else a translation is checked for", () => {
  it("is letters of the script it was written from", () => {
    expect(found("قال كمال حداد", "كمال Haddad dedi")).toEqual([{ code: "script", word: "كمال" }]);
    // Names in Latin letters stay as they are in an Arabic text.
    expect(found("Said the UN", "قالت UN", { from: "en", to: "ar" })).toEqual([]);
  });

  it("is being there, being short enough, and words the page never uses", () => {
    expect(found("نص", "  ")).toEqual([{ code: "empty" }]);
    expect(found("نص", "Uzun bir başlık", { maxChars: 8 })).toEqual([{ code: "long", chars: 15, max: 8 }]);
    expect(found("نص", "Büyük felaket", { banned: ["felaket"] })).toEqual([
      { code: "banned", words: ["felaket"] },
    ]);
  });
});

describe("the texts of a draft", () => {
  const manifests = repositoryTemplates().map(({ manifest }) => manifest);
  const news = builtinManifests()[0] as (typeof manifests)[number];
  const draft: Draft = {
    outcome: "proposal",
    question: null,
    language: "ar",
    templateId: "news",
    sizes: [],
    fields: [
      { key: "category", value: "محليات" },
      { key: "headline", value: "افتتاح الخط" },
      { key: "highlight", value: "من المركز" },
      { key: "source", value: " " },
    ],
    slideFields: [{ mediaId: "m2", fields: [{ key: "headline", value: "اللقطة الثانية" }] }],
    placements: [],
    cut: {
      id: "cut",
      fps: { num: 30, den: 1 },
      scenes: [
        { id: "s1", mediaId: "m1", inSec: 0, outSec: 3 },
        {
          id: "s2",
          mediaId: "m1",
          inSec: 3,
          outSec: 6,
          text: { kind: "number", text: "1500", detail: "شخص" },
        },
      ],
    },
  };

  it("are those with words in them, each with its place and its room", () => {
    const units = unitsOf(draft, news);
    expect(units.map(({ id, text }) => [id, text])).toEqual([
      ["field:category", "محليات"],
      ["field:headline", "افتتاح الخط"],
      ["field:highlight", "من المركز"],
      ["slide:m2:headline", "اللقطة الثانية"],
      ["scene:s2:text", "1500"],
      ["scene:s2:detail", "شخص"],
    ]);
    const highlight = units.find(({ id }) => id === "field:highlight");
    const field = news.fields.find((def) => def.key === "highlight");
    expect(highlight).toMatchObject({
      continues: "field:headline",
      maxChars: field?.type === "text" ? field.maxChars : undefined,
    });
    expect(units.find(({ id }) => id === "scene:s2:detail")?.maxChars).toBe(news.sceneTexts?.detailMaxChars);
  });

  it("go back to the same fields, slides and scenes, and leave the rest as it was", () => {
    const back = withUnits(
      draft,
      new Map([
        ["field:headline", "Yeni hat açıldı"],
        ["slide:m2:headline", "İkinci kare"],
        ["scene:s2:detail", "kişi"],
      ]),
    );
    expect(back.fields).toEqual([
      { key: "category", value: "محليات" },
      { key: "headline", value: "Yeni hat açıldı" },
      { key: "highlight", value: "من المركز" },
      { key: "source", value: " " },
    ]);
    expect(back.slideFields[0]?.fields).toEqual([{ key: "headline", value: "İkinci kare" }]);
    expect(back.cut?.scenes[1]?.text).toEqual({ kind: "number", text: "1500", detail: "kişi" });
    expect(draft.fields[1]?.value).toBe("افتتاح الخط");
  });
  it("are the editor's again where a translation stands, and no others", () => {
    const shown: Draft = {
      ...withUnits(draft, new Map([["field:headline", "Yeni hat açıldı"]])),
      language: "tr",
      translation: {
        from: "ar",
        to: "tr",
        source: { "field:headline": "افتتاح الخط" },
        first: { "field:headline": "Yeni hat açıldı" },
        doubts: [],
        reviewed: true,
      },
      subtitles: [],
    };
    expect(asWritten(shown)).toEqual(draft);
    expect(asWritten({ ...draft, subtitles: [] })).toEqual(draft);
  });
});
