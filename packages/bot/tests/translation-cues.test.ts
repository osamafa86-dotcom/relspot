import { subtitleIssues } from "@relspot/core";
import { describe, expect, it } from "vitest";
import type { Said } from "../src/montage/log.ts";
import {
  cuesOf,
  inLook,
  type Line,
  linesFrom,
  mendedSpans,
  partsOf,
  spanProblems,
  spokenOf,
} from "../src/translation/cues.ts";
import type { RawSpan } from "../src/translation/schemas.ts";

/** A sentence whose words each last half a second. */
const says = (speaker: string, fromSec: number, text: string): Said => {
  const words = text.split(" ");
  return {
    speaker,
    fromSec,
    toSec: fromSec + words.length * 0.5,
    text,
    words: words.map((word, i) => [word, fromSec + i * 0.5, fromSec + i * 0.5 + 0.5]),
  };
};
const span = (from: number, to: number, text: string, key = ""): RawSpan => ({ from, to, text, key });
const line = (fromSec: number, toSec: number, text: string, more: Partial<Line> = {}): Line => ({
  fromSec,
  toSec,
  source: "كلام",
  text,
  ...more,
});

const talk = [says("speaker 1", 0, "هذا الطريق بناه أبي"), says("speaker 2", 3, "ومتى كان ذلك")];
const spoken = spokenOf(talk);

describe("what is said, word by word", () => {
  it("has its words numbered through the whole clip", () => {
    expect(spoken.map(({ no, speaker, words }) => [no, speaker, words.map((word) => word.no)])).toEqual([
      [1, "speaker 1", [1, 2, 3, 4]],
      [2, "speaker 2", [5, 6, 7]],
    ]);
    expect(spoken[1]?.words[1]).toEqual({ no: 6, text: "كان", fromSec: 3.5, toSec: 4 });
  });

  it("shares a sentence's time out by letters where nobody measured its words", () => {
    const [only] = spokenOf([{ speaker: "speaker 1", fromSec: 2, toSec: 5, text: "نعم  وصلنا" }]);
    expect(only?.words).toEqual([
      { no: 1, text: "نعم", fromSec: 2, toSec: 3.125 },
      { no: 2, text: "وصلنا", fromSec: 3.125, toSec: 5 },
    ]);
  });

  it("is in the order of its times, without what holds no word", () => {
    const mixed = spokenOf([says("speaker 2", 5, "لا"), { ...says("speaker 1", 1, "نعم"), text: "نعم" }]);
    expect(mixed.map(({ speaker }) => speaker)).toEqual(["speaker 1", "speaker 2"]);
    expect(spokenOf([{ speaker: "speaker 1", fromSec: 0, toSec: 1, text: " " }])).toEqual([]);
  });
});

describe("the lines a translator returns", () => {
  const whole = [span(1, 4, "Bu yolu babam yaptı"), span(5, 7, "Ne zaman oldu?")];

  it("are right when together they stand for every word, in order", () => {
    expect(spanProblems(whole, spoken, "line")).toEqual([]);
  });

  it.each([
    ["nothing for the first words", [span(2, 4, "Babam yaptı"), whole[1]], /word 1 /],
    ["words that no line stands for", [span(1, 2, "Bu yol"), whole[1]], /words 3 to 4/],
    ["nothing for the last words", [whole[0]], /words 5 to 7/],
    ["a line that runs backwards", [span(4, 1, "Bu yol"), whole[1]], /from 4 to 1/],
    ["a word that two lines stand for", [whole[0], span(4, 7, "Ne zaman?")], /word 4/],
    ["words that are not there", [whole[0], span(5, 9, "Ne zaman?")], /word 9/],
    ["a line of two speakers", [span(1, 7, "Babam yaptı. Ne zaman?")], /two speakers/],
    ["a line without text", [span(1, 4, " "), whole[1]], /no text/],
    ["a line that is too long", [span(1, 4, "uzun ".repeat(14)), whole[1]], /69 .*64/],
    ["no line at all", [], /words 1 to 7/],
  ] as [string, RawSpan[], RegExp][])("are refused with %s", (_, spans, why) => {
    expect(spanProblems(spans, spoken, "line").join("\n")).toMatch(why);
  });

  it("have an end set apart in the look that shows one", () => {
    const keyed = [span(1, 4, "Bu yolu babam yaptı", "babam yaptı"), span(5, 7, "Ne zaman?", "Ne zaman?")];
    expect(spanProblems(keyed, spoken, "headline")).toEqual([]);
    const wrong = (key: string) =>
      spanProblems([span(1, 4, "Bu yolu babam yaptı", key), keyed[1] as RawSpan], spoken, "headline").join();
    expect(wrong("")).toMatch(/key/);
    expect(wrong("Bu yolu")).toMatch(/not the end/);
    expect(wrong("pti")).toMatch(/not the end/);
    expect(wrong("am yaptı")).toMatch(/not the end/);
    expect(wrong("Bu yolu babam yaptı")).toMatch(/three words/);
  });
});

describe("lines that stayed wrong", () => {
  it("are mended, so that there is something to show", () => {
    const mended = mendedSpans(
      [span(3, 1, "Bu yol"), span(3, 99, "babam yaptı", "xx"), span(6, 7, "  "), span(9, 9, "?")],
      spoken,
    );
    expect(spanProblems(mended, spoken, "line")).toEqual([]);
    expect(mended.map(({ from, to, text }) => [from, to, text])).toEqual([
      [1, 2, "Bu yol"],
      [3, 4, "babam yaptı"],
      [5, 7, "…"],
    ]);
  });

  it("are the words themselves where a translator returned nothing of use", () => {
    expect(mendedSpans([], spoken)).toEqual([span(1, 4, "…"), span(5, 7, "…")]);
  });
});

describe("the lines with their times", () => {
  const speakers = [{ speaker: "speaker 1", name: "Kemal Haddad", role: "belediye başkanı" }];

  it("have the time of the words they stand for, and what was said then", () => {
    const lines = linesFrom(
      [span(1, 2, "Bu yolu"), span(3, 4, "babam yaptı"), span(5, 7, "Ne zaman?")],
      spoken,
      speakers,
      "tr",
    );
    expect(lines).toEqual([
      {
        fromSec: 0,
        toSec: 1,
        source: "هذا الطريق",
        text: "Bu yolu",
        speaker: "Kemal Haddad, belediye başkanı",
      },
      {
        fromSec: 1,
        toSec: 2,
        source: "بناه أبي",
        text: "babam yaptı",
        speaker: "Kemal Haddad, belediye başkanı",
      },
      { fromSec: 3, toSec: 4.5, source: "ومتى كان ذلك", text: "Ne zaman?" },
    ]);
  });

  it("name a speaker in the first seconds of their turn alone, and not over a line that says the name", () => {
    const long = spokenOf([
      says("speaker 1", 0, "أنا كمال حداد"),
      says("speaker 1", 2, "رئيس البلدية هنا"),
      says("speaker 1", 7, "وهذا طريقنا"),
      says("speaker 2", 9, "شكرا"),
      says("speaker 1", 10, "أهلا"),
    ]);
    const lines = linesFrom(
      [
        span(1, 3, "Ben Kemal Haddad"),
        span(4, 6, "Başkanım"),
        span(7, 8, "Bu bizim yol"),
        span(9, 9, "Sağ olun"),
        span(10, 10, "Buyurun"),
      ],
      long,
      [{ speaker: "speaker 1", name: "Kemal Haddad", role: "" }],
      "tr",
    );
    expect(lines.map(({ speaker }) => speaker)).toEqual([
      undefined,
      "Kemal Haddad",
      undefined,
      undefined,
      "Kemal Haddad",
    ]);
  });

  it("say a name and an office with the comma of their language", () => {
    const [first] = linesFrom(
      [span(1, 4, "نص")],
      spoken,
      [{ speaker: "speaker 1", name: "كمال", role: "رئيس" }],
      "ar",
    );
    expect(first?.speaker).toBe("كمال، رئيس");
  });
});

describe("the same lines in another look", () => {
  it("keep their words, and get an end set apart", () => {
    const [only] = inLook([line(0, 2, "Bu yolu babam yaptı")], "headline");
    expect(only).toMatchObject({ text: "Bu yolu babam yaptı", key: "yolu babam yaptı" });
    expect(inLook([line(0, 2, "Evet, geldik")], "headline")[0]?.key).toBe("Evet, geldik");
    expect(inLook([line(0, 2, "Bu yolu babam yaptı", { key: "yaptı" })], "line")[0]).not.toHaveProperty(
      "key",
    );
  });

  it("keep an end that fits, and lose one that does not", () => {
    expect(inLook([line(0, 2, "Bu yolu babam yaptı", { key: "yaptı" })], "headline")[0]?.key).toBe("yaptı");
    expect(inLook([line(0, 2, "Bu yolu babam yaptı", { key: "başka" })], "headline")[0]?.key).toBe(
      "yolu babam yaptı",
    );
  });

  it("are divided where they are too long, at a pause if there is one, in the time they have", () => {
    const text = "Bu yolu babam köylülerle birlikte yaptı, biz de bugün onu yeniden açıyoruz";
    const parts = inLook([line(0, 6, text, { speaker: "Kemal" })], "line");
    expect(parts.map((part) => part.text)).toEqual([
      "Bu yolu babam köylülerle birlikte yaptı,",
      "biz de bugün onu yeniden açıyoruz",
    ]);
    expect(parts[0]?.toSec).toBe(parts[1]?.fromSec);
    expect(parts[0]?.toSec).toBeCloseTo((6 * 40) / 73, 1);
    expect(parts[1]).toMatchObject({ toSec: 6, speaker: "Kemal" });
    // What is said stands once, over the first of them.
    expect(parts.map((part) => part.source)).toEqual(["كلام", ""]);
    expect(
      inLook([line(0, 9, "uzunca bir söz ".repeat(12).trim())], "headline").every(
        (part) => part.text.length <= 50,
      ),
    ).toBe(true);
  });

  it("leave one word alone, however long it is", () => {
    const word = "x".repeat(80);
    expect(inLook([line(0, 2, word)], "line").map(({ text }) => text)).toEqual([word]);
  });
});

describe("the cues of a clip", () => {
  it("last long enough to be read where nobody speaks after them", () => {
    const cues = cuesOf([line(0, 0.4, "Evet"), line(5, 5.5, "Bu yolu babam köylülerle yaptı ve açtı")], 30);
    expect(cues[0]).toMatchObject({ id: "c1", fromSec: 0, toSec: 1.2 });
    expect(cues[1]?.toSec).toBeCloseTo(5 + 38 / 17, 2);
  });

  it("never stand past the next one or the end of the clip, and do not flicker", () => {
    const cues = cuesOf([line(0, 0.4, "Evet"), line(0.8, 1.6, "Hayır"), line(1.8, 2.5, "Belki")], 2.4);
    expect(cues.map(({ fromSec, toSec }) => [fromSec, toSec])).toEqual([
      [0, 0.8],
      [0.8, 1.8],
      [1.8, 2.4],
    ]);
  });

  it("come one after the other where two people speak at once", () => {
    const cues = cuesOf(
      [line(0, 4, "Birinci"), line(1, 2, "İkinci"), line(1, 1.5, "Üçüncü"), line(0.5, 3, "Geç")],
      10,
    );
    expect(subtitleIssues({ look: "line", cues })).toEqual([]);
    expect(cues.every(({ fromSec, toSec }) => toSec - fromSec >= 0.5)).toBe(true);
  });

  it("carry the end set apart and the speaker, and leave out what begins after the clip", () => {
    const cues = cuesOf([line(0, 2, "Bu yol", { key: "yol", speaker: "Kemal" }), line(12, 13, "Sonra")], 10);
    expect(cues).toEqual([{ id: "c1", fromSec: 0, toSec: 2, text: "Bu yol", key: "yol", speaker: "Kemal" }]);
  });
});

describe("a long clip", () => {
  const sentence = (no: number, gap = 0): Said =>
    says(no % 4 === 3 ? "speaker 2" : "speaker 1", no * 5 + gap, "كلمة ".repeat(8).trim());

  it("is taken in parts, each ending where somebody pauses or another begins to speak", () => {
    const all = spokenOf(Array.from({ length: 40 }, (_, i) => sentence(i, i >= 13 ? 3 : 0)));
    const parts = partsOf(all, 80);
    expect(parts.flat()).toEqual(all);
    expect(parts.length).toBeGreaterThan(2);
    for (const part of parts) {
      expect((part.at(-1)?.toSec ?? 0) - (part[0]?.fromSec ?? 0)).toBeLessThanOrEqual(80);
    }
    // The longest silence of the stretch where the first part may end is after the thirteenth.
    expect(parts[0]).toHaveLength(13);
  });

  it("is one part when it is short, and none when nobody speaks", () => {
    expect(partsOf(spoken, 80)).toEqual([spoken]);
    expect(partsOf([], 80)).toEqual([]);
  });
});
