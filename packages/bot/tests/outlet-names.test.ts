import { describe, expect, it } from "vitest";
import { oneSpelling, outletsNamedIn } from "../src/outlets/names.ts";

const QUDS = { id: 1, name: "القدس", aliases: ["Quds Post", "ق.ب"] };
const NORTH = { id: 2, name: "الشمال بوست", aliases: ["الشمال"] };
const NORTH_SPORT = { id: 3, name: "الشمال الرياضي", aliases: ["رياضة الشمال"] };
const SAFIR = { id: 4, name: "Safir Haber", aliases: ["SAFİR"] };
const ALL = [QUDS, NORTH, NORTH_SPORT, SAFIR];
const named = (text: string): number[] => outletsNamedIn(text, ALL);

describe("one spelling of a name", () => {
  it.each([
    ["القُدْس", "القدس"],
    ["القـــدس", "القدس"],
    ["  أخبار   المدينة ", "اخبار المدينه"],
    ["مرسى", "مرسي"],
    ["QUDS Post!", "quds post"],
    ["SAFİR", "safir"],
    ["٢٤ ساعة", "24 ساعه"],
  ])("%s is %s", (written, one) => {
    expect(oneSpelling(written)).toBe(one);
  });
});

describe("the outlets a text names", () => {
  it.each([
    "اعمل هذا الخبر لمنصة القدس",
    "اعملها للقدس",
    "اعملها لقدس",
    "القُدس.",
    "«القدس»: خبر عاجل",
    "وللقدس كمان",
    "بالقدس",
    "for QUDS POST please",
    "quds post",
  ])("finds the name however it is written: %s", (text) => {
    expect(named(text)).toEqual([1]);
  });

  it.each(["وزير مقدسي يزور المدينة", "القدسية", "الشماليون", "safirler", ""])(
    "finds no name inside a longer word: %s",
    (text) => {
      expect(named(text)).toEqual([]);
    },
  );

  it("takes the longest name that fits, and each outlet once, in the text's order", () => {
    expect(named("للشمال الرياضي")).toEqual([3]);
    expect(named("للشمال")).toEqual([2]);
    expect(named("اعمله لسفير Safir Haber وللقدس ثم القدس")).toEqual([4, 1]);
  });
});
