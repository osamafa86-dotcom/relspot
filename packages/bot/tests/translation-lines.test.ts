import { describe, expect, it } from "vitest";
import {
  type ClipLines,
  changedLines,
  dividedLines,
  isInWords,
  lineOfCue,
  linesAsFile,
  linesSaid,
  numberedLines,
} from "../src/translation/lines.ts";

const clip = (over: Partial<ClipLines> = {}): ClipLines => ({
  mediaId: "m1",
  from: "ar",
  language: "tr",
  sec: 20,
  lines: [
    { fromSec: 0, toSec: 3, source: "أنا كمال حداد", text: "Ben Kemal Haddad", speaker: "Kemal Haddad" },
    { fromSec: 3, toSec: 8, source: "هذا الطريق بناه أبي", text: "Bu yolu babam yaptı" },
    { fromSec: 9, toSec: 12, source: "مع أهل القرية", text: "köylülerle birlikte" },
  ],
  doubts: [],
  reviewed: true,
  ...over,
});

describe("lines a person writes by their number", () => {
  it("are read however the number and its mark are written", () => {
    expect(linesSaid("السطر 2: Bu yolu dedem yaptı")).toEqual([{ no: 2, text: "Bu yolu dedem yaptı" }]);
    expect(linesSaid("سطر رقم ٣ - köy halkıyla birlikte")).toEqual([
      { no: 3, text: "köy halkıyla birlikte" },
    ]);
    expect(linesSaid("3. köy halkıyla")).toEqual([{ no: 3, text: "köy halkıyla" }]);
    expect(linesSaid("السطر 1: Ben Kemal\n\nالسطر 2: Bu yolu")).toEqual([
      { no: 1, text: "Ben Kemal" },
      { no: 2, text: "Bu yolu" },
    ]);
    expect(linesSaid("line 4: The road")).toEqual([{ no: 4, text: "The road" }]);
  });

  it("are not found in a size, in a wish about the whole, or beside other words", () => {
    for (const words of ["1:1", "9:16 أفضل", "كبّر الخط", "السطر 3", "السطر 2: Bu yolu\nوكبّر الخط", ""]) {
      expect(linesSaid(words), words).toBeUndefined();
    }
  });

  it("are the words of the line, or words about it", () => {
    const line = { source: "هذا الطريق بناه أبي", text: "Bu yolu babam yaptı" };
    expect(isInWords("Bu yolu dedem yaptı", "tr", line)).toBe(true);
    expect(isInWords("المقصود الجد لا الأب", "tr", line)).toBe(false);
    expect(isInWords("المقصود Dede لا الأب", "tr", line)).toBe(false);
    // In the language that is spoken, what keeps most of the line stands for it.
    const own = { source: "هذا الطريق بناه أبي", text: "هذا الطريق بناه أبي" };
    expect(isInWords("هذا الطريق بناه جدي", "ar", own)).toBe(true);
    expect(isInWords("المقصود الجد", "ar", own)).toBe(false);
  });
});

describe("the lines as an editor sees them", () => {
  it("are numbered through every clip, in the look they stand in", () => {
    const long = "Bu yolu babam ve köyün bütün erkekleri, kırk yıl önce elleriyle yaptı";
    const clips = [
      clip({ lines: [{ fromSec: 0, toSec: 8, source: "هذا الطريق", text: long }] }),
      clip({ mediaId: "m2", lines: [{ fromSec: 2, toSec: 4, source: "نعم", text: "Evet" }] }),
    ];
    const shown = numberedLines(clips, "headline");
    expect(shown.map(({ no, clip, atSec }) => [no, clip, atSec])).toEqual([
      [1, 1, 0],
      [2, 1, expect.any(Number)],
      [3, 2, 2],
    ]);
    expect(shown[0]).toMatchObject({ source: "هذا الطريق" });
    expect(shown[1]).toMatchObject({ source: "" });
    expect(numberedLines(clips, "line").length).toBeLessThanOrEqual(shown.length);
  });

  it("change where they are named and nowhere else, and remember what stood there", () => {
    const before = clip();
    const after = changedLines([before], "line", [{ no: 2, text: "Bu yolu dedem yaptı" }]);
    expect(after[0]?.lines).toEqual([
      before.lines[0],
      { ...before.lines[1], text: "Bu yolu dedem yaptı", was: "Bu yolu babam yaptı" },
      before.lines[2],
    ]);
    // Corrected twice, it is still compared with what the translator wrote.
    const twice = changedLines(after, "line", [{ no: 2, text: "Bu yolu dedem açtı" }]);
    expect(twice[0]?.lines[1]).toMatchObject({ text: "Bu yolu dedem açtı", was: "Bu yolu babam yaptı" });
    expect(before.lines[1]).not.toHaveProperty("was");
  });

  it("are reached by the number they have in the look on the screen", () => {
    const long = "Bu yolu babam ve köyün bütün erkekleri, kırk yıl önce elleriyle yaptı";
    const two = clip({
      lines: [
        { fromSec: 0, toSec: 8, source: "هذا الطريق", text: long },
        { fromSec: 9, toSec: 12, source: "مع أهل القرية", text: "köylülerle birlikte" },
      ],
    });
    const third = numberedLines([two], "headline").at(-1)?.no ?? 0;
    expect(third).toBe(3);
    const [after] = changedLines([two], "headline", [{ no: third, text: "köy halkıyla" }]);
    expect(after?.lines.at(-1)).toMatchObject({ text: "köy halkıyla", was: "köylülerle birlikte" });
    expect(
      after?.lines
        .slice(0, -1)
        .map(({ text }) => text)
        .join(" "),
    ).toBe(long);
  });

  it("go when nothing is to stand there", () => {
    const [after] = changedLines([clip()], "line", [{ no: 3, text: "" }]);
    expect(after?.lines.map(({ text }) => text)).toEqual(["Ben Kemal Haddad", "Bu yolu babam yaptı"]);
  });

  it("are found by the cue that shows them, whichever began first", () => {
    const second = clip({
      mediaId: "m2",
      lines: [
        { fromSec: 5, toSec: 7, source: "ثم هذا", text: "Sonra bu" },
        { fromSec: 1, toSec: 3, source: "هذا أولاً", text: "Önce bu" },
      ],
    });
    const clips = [clip(), second];
    expect(lineOfCue(clips, "line", "m1", "c2")).toBe(2);
    // The second clip's first cue is the line that is written after the other.
    expect(lineOfCue(clips, "line", "m2", "c1")).toBe(5);
    expect(lineOfCue(clips, "line", "m2", "c2")).toBe(4);
    expect(lineOfCue(clips, "line", "m2", "c9")).toBeUndefined();
    expect(lineOfCue(clips, "line", "m7", "c1")).toBeUndefined();
  });

  it("are divided where there is no room for one of them, with all of its words", () => {
    const before = clip({
      lines: clip().lines.map((line) => (line.text.startsWith("Bu") ? { ...line, was: "ilk hali" } : line)),
    });
    const [after] = dividedLines([before], "line", new Set([2])) ?? [];
    expect(after?.lines).toHaveLength(4);
    expect(after?.lines[0]).toEqual(before.lines[0]);
    expect(after?.lines[3]).toEqual(before.lines[2]);
    const halves = after?.lines.slice(1, 3) ?? [];
    expect(halves.map(({ text }) => text).join(" ")).toBe("Bu yolu babam yaptı");
    expect(halves.map(({ was }) => was)).toEqual(["ilk hali", "ilk hali"]);
    expect(halves[0]?.fromSec).toBe(3);
    expect(halves[0]?.toSec).toBe(halves[1]?.fromSec);
    expect(halves[1]?.toSec).toBe(8);
  });

  it("cannot be divided inside a word", () => {
    const one = clip({ lines: [{ fromSec: 0, toSec: 2, source: "نعم", text: "Evet" }] });
    expect(dividedLines([one], "line", new Set([1]))).toBeUndefined();
  });

  it("are written out whole in a file, both languages", () => {
    const text = linesAsFile(numberedLines([clip()], "line"));
    expect(text).toContain("2. 0:03\nهذا الطريق بناه أبي\nBu yolu babam yaptı");
    expect(text).toContain("Kemal Haddad");
  });
});
