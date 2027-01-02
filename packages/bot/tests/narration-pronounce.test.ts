import { describe, expect, it } from "vitest";
import {
  findNames,
  ipaOf,
  MarksError,
  spokenPieces,
  toldNames,
  withoutMarks,
} from "../src/narration/pronounce.ts";

/** Heard and approved by the owner, in the voice of a reporter. */
const APPROVED: [string, string][] = [
  ["اليَامُون", "aljaːˈmuːn"],
  ["قَبَاطْيَة", "qaˈbaːtˤja"],
  ["عَرَّابَة", "ʕarˈraːba"],
  ["بُرْقِين", "burˈqiːn"],
  ["يَعْبَد", "ˈjaʕbad"],
  ["سِيلَة الحَارِثِيَّة", "ˈsiːlat alħaːriˈθijja"],
  ["مَيْثَلُون", "majθaˈluːn"],
  ["الزَّبَابْدَة", "azzaˈbaːbda"],
  ["فَقُّوعَة", "faqˈquːʕa"],
];
const entries = APPROVED.map(([marked, ipa]) => ({ name: withoutMarks(marked), ipa }));

describe("a name with its vowel marks", () => {
  it.each(APPROVED)("%s is said %s", (marked, ipa) => {
    expect(ipaOf(marked)).toBe(ipa);
  });

  it.each([
    ["جَنِين", "ʒaˈniːn"],
    ["أَرِيحَا", "ʔaˈriːħa"],
    ["حَيْفَا", "ˈħajfa"],
    ["بَلَد", "ˈbalad"],
    ["رَام", "raːm"],
    ["الخَلِيل", "alxaˈliːl"],
    ["الظَّاهِرِيَّة", "aðˤðˤaːhiˈrijja"],
    ["كَفْر رَاعِي", "kafr ˈraːʕi"],
  ])("%s is said %s", (marked, ipa) => {
    expect(ipaOf(marked)).toBe(ipa);
  });

  it("may leave out what the letters around it say", () => {
    expect(ipaOf("قَباطيَة")).toBe("qaˈbaːtˤja");
    expect(ipaOf("الزَبابدَة")).toBe("azzaˈbaːbda");
  });

  it("is not guessed where its marks leave it open", () => {
    expect(() => ipaOf("قباطية")).toThrow(MarksError);
    expect(() => ipaOf("يعبَد")).toThrow(MarksError);
  });
});

describe("the names in a text", () => {
  const names = entries.map(({ name }) => name);

  it("are found with what is joined to them, in any spelling", () => {
    const text = "اقتحمت قوات الاحتلال بلدتي قباطيه والزبابدة، ثم وصلت للزبابدة وبيعبد وسيلة الحارثية.";
    expect(findNames(text, names).map(({ name, before }) => [name, before])).toEqual([
      ["قباطية", ""],
      ["الزبابدة", "wa"],
      ["الزبابدة", "li"],
      ["يعبد", "wabi"],
      ["سيلة الحارثية", "wa"],
    ]);
  });

  it("are not found inside other words", () => {
    expect(findNames("العرابات القباطيون يعبدون الطرق", names)).toEqual([]);
  });

  it("are spoken by the dictionary, and everything else as it is written", () => {
    const script = "في قباطية وعرابة والزبابدة 24/7.";
    const pieces = spokenPieces(script, entries);
    expect(pieces.map(({ spoken }) => spoken).join("")).toBe(
      "في /qaˈbaːtˤja/ /waʕarˈraːba/ /wazzaˈbaːbda/ 24 7.",
    );
    expect(pieces.map(({ written }) => written).join("")).toBe(script);
  });
});

describe("what a person writes of a name", () => {
  it("is read one name after another", () => {
    expect(toldNames("قَبَاطْيَة، بُرْقِين\nعرابة = عَرَّابَة")).toEqual([
      { name: "قباطية", marked: "قَبَاطْيَة", ipa: "qaˈbaːtˤja" },
      { name: "برقين", marked: "بُرْقِين", ipa: "burˈqiːn" },
      { name: "عرابة", marked: "عَرَّابَة", ipa: "ʕarˈraːba" },
    ]);
  });

  it("may be in the phonetic alphabet, with the name it is for", () => {
    expect(toldNames("بيت ليد = /beːt ˈliːd/")).toEqual([{ name: "بيت ليد", marked: "", ipa: "beːt ˈliːd" }]);
    expect(toldNames("/beːt/")).toBeUndefined();
  });

  it("says which letter lacks a mark", () => {
    expect(toldNames("قبَاطْيَة")).toEqual([{ name: "قباطية", lacks: "ق" }]);
  });

  it("is anything else when no word of it is marked, or it is a sentence", () => {
    expect(toldNames("ابدأ المونتاج")).toBeUndefined();
    expect(toldNames("اقتحمت قوّات الاحتلال بلدة قباطية فجر اليوم")).toBeUndefined();
  });
});
