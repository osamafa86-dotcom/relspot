import type { Cut, Scene } from "@relspot/core";
import { describe, expect, it } from "vitest";
import type { Said } from "../src/montage/log.ts";
import { MISSING } from "../src/translation/cues.ts";
import { linesInCut, spokenInCut } from "../src/translation/cut.ts";
import { changedLines } from "../src/translation/lines.ts";
import type { ClipLines, KeptLine } from "../src/translation/schemas.ts";
import { clip, logOf } from "./helpers/montage-log.ts";

/** Words of a second each, from this second on. */
const says = (fromSec: number, text: string, speaker = "speaker 1"): Said => {
  const words = text
    .split(" ")
    .map((word, i): [string, number, number] => [word, fromSec + i, fromSec + i + 0.8]);
  return { fromSec, toSec: fromSec + words.length - 0.2, speaker, text, words };
};
const { files } = logOf([clip("m1", [0, 10, 20]), clip("m2", [0, 10])], {
  m1: [says(1, "واحد اثنان ثلاثة"), says(5, "أربعة خمسة"), says(12, "ستة سبعة")],
  m2: [says(0, "ثمانية تسعة")],
});
const scene = (id: string, mediaId: string, inSec: number, outSec: number, over: Partial<Scene> = {}) => ({
  ...{ id, mediaId, inSec, outSec },
  ...over,
});
const cutOf = (...scenes: Scene[]): Cut => ({ id: "cut", fps: { num: 25, den: 1 }, scenes });
const texts = (cut: Cut): string[] =>
  spokenInCut(cut, files).map(({ words }) => words.map(({ text }) => text).join(" "));
const line = (mediaId: string, fromSec: number, toSec: number, text: string): KeptLine => ({
  ...{ fromSec: 0, toSec: 1, source: text, text },
  of: { mediaId, fromSec, toSec },
});
const before = (lines: KeptLine[], over: Partial<ClipLines> = {}): ClipLines => ({
  ...{ mediaId: "cut", from: "ar", language: "tr", sec: 20, lines, doubts: [], reviewed: true },
  ...over,
});

describe("what is said in a cut", () => {
  it("has the times of the finished video, and its words numbered through it", () => {
    const spoken = spokenInCut(cutOf(scene("s1", "m2", 0, 2), scene("s2", "m1", 4, 8)), files);
    expect(spoken.map(({ fromSec, toSec }) => [fromSec, toSec])).toEqual([
      [0, 1.8],
      [3, 4.8],
    ]);
    expect(spoken.flatMap(({ words }) => words.map(({ no, text }) => [no, text]))).toEqual([
      [1, "ثمانية"],
      [2, "تسعة"],
      [3, "أربعة"],
      [4, "خمسة"],
    ]);
  });

  it("is without a word that the edge of a scene cuts in half", () => {
    expect(texts(cutOf(scene("s1", "m1", 1.5, 3.4)))).toEqual(["اثنان"]);
    // So little that nobody hears it is no cut.
    expect(texts(cutOf(scene("s1", "m1", 1.03, 3.77)))).toEqual(["واحد اثنان ثلاثة"]);
  });

  it("is only what is heard: not under a scene whose sound is off or low", () => {
    expect(texts(cutOf(scene("s1", "m1", 0, 4, { sound: "off" }), scene("s2", "m1", 4, 8)))).toEqual([
      "أربعة خمسة",
    ]);
    expect(texts(cutOf(scene("s1", "m1", 0, 4, { sound: "low" })))).toEqual([]);
  });

  it("is the voice that is laid over a scene, and not the scene's own sound", () => {
    const over = { sound: "off", voice: { mediaId: "m1", inSec: 11.5 } } as const;
    const spoken = spokenInCut(cutOf(scene("s1", "m2", 4, 7, over)), files);
    expect(spoken.map(({ fromSec, toSec }) => [fromSec, toSec])).toEqual([[0.5, 2.3]]);
  });

  it("goes on through the scenes a voice goes on over, words on the seam included", () => {
    const spoken = spokenInCut(
      cutOf(
        scene("s1", "m1", 0, 2.4),
        scene("s2", "m2", 4, 8, { sound: "off", voice: { mediaId: "m1", inSec: 2.4 } }),
      ),
      files,
    );
    expect(spoken).toHaveLength(2);
    expect(spoken[0]).toMatchObject({ fromSec: 1, toSec: 3.8 });
  });

  it("is shorter in a scene that is faster", () => {
    const [only] = spokenInCut(cutOf(scene("s1", "m1", 0, 4, { speed: 2 })), files);
    expect(only).toMatchObject({ fromSec: 0.5, toSec: 1.9 });
  });

  it("keeps the speakers of two files apart", () => {
    const spoken = spokenInCut(cutOf(scene("s1", "m2", 0, 2), scene("s2", "m1", 4, 8)), files);
    expect(new Set(spoken.map(({ speaker }) => speaker)).size).toBe(2);
  });
});

describe("the lines of a cut that was changed", () => {
  const lines = [
    line("m1", 1, 3.8, "bir iki üç"),
    line("m1", 5, 6.8, "dört beş"),
    line("m2", 0, 1.8, "sekiz dokuz"),
  ];
  const textsOf = (kept: KeptLine[]): string[] => kept.map(({ text }) => text);

  it("stay where their words are still heard, at the times these have now", () => {
    const { kept, rest } = linesInCut(
      cutOf(scene("s1", "m2", 0, 2), scene("s2", "m1", 4, 8)),
      files,
      before(lines),
    );
    expect(rest).toEqual([]);
    expect(textsOf(kept)).toEqual(["sekiz dokuz", "dört beş"]);
    expect(kept.map(({ fromSec, toSec }) => [fromSec, toSec])).toEqual([
      [0, 1.8],
      [3, 4.8],
    ]);
  });

  it("leave only the words that came in to be translated", () => {
    const { kept, rest } = linesInCut(
      cutOf(scene("s1", "m1", 0, 8), scene("s2", "m1", 11, 15)),
      files,
      before(lines),
    );
    expect(textsOf(kept)).toEqual(["bir iki üç", "dört beş"]);
    expect(rest.map(({ words }) => words.map(({ no, text }) => [no, text]))).toEqual([
      [
        [1, "ستة"],
        [2, "سبعة"],
      ],
    ]);
  });

  it("are made anew of what is left of a line whose scene was made shorter", () => {
    const { kept, rest } = linesInCut(cutOf(scene("s1", "m1", 2, 8)), files, before(lines));
    expect(textsOf(kept)).toEqual(["dört beş"]);
    expect(rest.flatMap(({ words }) => words.map(({ text }) => text))).toEqual(["اثنان", "ثلاثة"]);
  });

  it("do not bring back a line that was taken out, and ask again for one that never came", () => {
    const taken = changedLines([before(lines)], "line", [{ no: 2, text: "" }]);
    const again = linesInCut(cutOf(scene("s1", "m1", 0, 8)), files, taken[0]);
    expect(textsOf(again.kept)).toEqual(["bir iki üç"]);
    expect(again.rest).toEqual([]);
    const missing = before([line("m1", 1, 3.8, MISSING), ...lines.slice(1)]);
    expect(linesInCut(cutOf(scene("s1", "m1", 0, 8)), files, missing).rest).toHaveLength(1);
  });

  it("stand for their share of the words where they were divided", () => {
    const long = "bu çok uzun bir satır ve iki parçaya bölünmesi gerekiyor çünkü ekranda buna yer yok hiç";
    const [divided] = changedLines([before([line("m1", 5, 6.8, `${long} ${long}`)])], "line", [
      { no: 1, text: "kısa" },
    ]);
    const parts = divided?.lines ?? [];
    expect(parts.length).toBeGreaterThan(1);
    expect(parts[0]?.of?.fromSec).toBe(5);
    expect(parts.at(-1)?.of?.toSec).toBe(6.8);
    parts.slice(1).forEach((part, i) => {
      expect(part.of?.fromSec).toBe(parts[i]?.of?.toSec);
    });
    const { kept, rest } = linesInCut(cutOf(scene("s1", "m1", 4, 8)), files, divided);
    expect(kept).toHaveLength(parts.length);
    expect(rest).toEqual([]);
  });
});
