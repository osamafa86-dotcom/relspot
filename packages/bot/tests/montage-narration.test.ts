import { cutIssues, cutSec, type Scene } from "@relspot/core";
import { describe, expect, it } from "vitest";
import { describeLog, type ShotLog } from "../src/montage/log.ts";
import type { RawStory } from "../src/montage/schemas.ts";
import { type CutRules, toCut } from "../src/montage/story.ts";
import type { NarrationOf } from "../src/store/store.ts";
import { builtinManifests, catalogOf } from "./helpers/catalog.ts";
import { clip, logOf, music, rawScene, rawStory } from "./helpers/montage-log.ts";

const narration: NarrationOf = {
  voice: 1,
  name: "مراسل جنين",
  lines: [
    { fromSec: 0.1, toSec: 4, text: "اقتحمت قوات الاحتلال بلدة قباطية فجر اليوم." },
    { fromSec: 4.5, toSec: 9, text: "وانسحبت بعد ساعتين من البلدة." },
    { fromSec: 9.4, toSec: 14, text: "ولم يُبلَّغ عن إصابات حتى الآن." },
  ],
};
const said = {
  m1: [{ fromSec: 1, toSec: 5, speaker: "speaker 1", text: "سمعنا الأصوات منذ الفجر." }],
};
/** Two clips, in one of which somebody speaks, and a narration of 14.2 seconds. */
const narrated = (clips = [clip("m1", [0, 8, 16]), clip("m2", [0, 4, 9, 14], { speech: [] })]): ShotLog => {
  const voice = music("m3", 0.5, { durationSec: 14.2, pulse: 0.5, loudness: -16 });
  const plain = logOf([...clips, voice], said);
  const files = plain.files.map((file) =>
    file.id === "m3"
      ? {
          ...file,
          narration: narration.name,
          said: narration.lines.map((line) => ({ ...line, speaker: "narrator" })),
        }
      : file,
  );
  return { ...plain, files };
};
const rules: CutRules = {
  catalog: catalogOf(builtinManifests()),
  defaultSizes: ["9:16"],
  editorText: "اقتحمت قوات الاحتلال بلدة قباطية فجر اليوم.",
};
const voice = { file: "m3", fromSec: 0 };
const good = (story: RawStory, log = narrated(), over: Partial<CutRules> = {}) => {
  const made = toCut(story, log, { ...rules, ...over });
  if (!made.ok) throw new Error(made.problems.join("\n"));
  expect(cutIssues(made.cut, log.files)).toEqual([]);
  return made;
};
/** The stretches of the narration that are heard, one after the other. */
const heard = (scenes: Scene[]): [number, number][] =>
  scenes.flatMap((scene) => {
    if (scene.voice?.mediaId !== "m3") return [];
    const from = scene.voice.inSec;
    return [[from, from + (scene.outSec - scene.inSec) / (scene.speed ?? 1)] as [number, number]];
  });
/** It is heard from its beginning to its last word, and nothing of it twice. */
const whole = (scenes: Scene[], rests: number[] = []): void => {
  const parts = heard(scenes);
  expect(parts[0]?.[0]).toBe(0);
  parts.slice(1).forEach(([from], index) => {
    const gap = from - (parts[index]?.[1] as number);
    expect(Math.abs(gap)).toBeLessThan(rests.includes(index + 1) ? 0.6 : 0.05);
  });
  expect(parts.at(-1)?.[1]).toBeGreaterThan(14.1);
};

describe("a narration under a cut", () => {
  it("is heard whole, once and in order, whatever seconds the model wrote", () => {
    const made = good(
      rawStory([
        rawScene(3, 0, 4, { voice }),
        rawScene(4, 4, 8.5, { voice: { file: "m3", fromSec: 9 } }),
        rawScene(5, 9.5, 13.5),
        rawScene(2, 9, 12, { voice }),
      ]),
    );
    expect(made.problems).toEqual([]);
    whole(made.cut.scenes);
    expect(made.cut.generatedVoice).toBe(true);
    expect(made.cut.scenes.every((scene) => scene.sound === "off")).toBe(true);
    expect(cutSec(made.cut)).toBeGreaterThan(14.2);
  });

  it("is filled up with the shots that are left when the scenes are too few", () => {
    const made = good(rawStory([rawScene(3, 0, 4, { voice }), rawScene(4, 4, 8, { voice })]));
    expect(made.problems.join("\n")).toContain("add scenes for 6.6");
    whole(made.cut.scenes);
    expect(new Set(made.cut.scenes.map(({ id }) => id)).size).toBe(made.cut.scenes.length);
  });

  it("waits while somebody of the footage speaks between two of its sentences", () => {
    const made = good(
      rawStory([
        rawScene(3, 0, 4, { voice }),
        rawScene(1, 0.5, 5.5),
        rawScene(4, 4, 8.5, { voice }),
        rawScene(5, 9.5, 13.5, { voice }),
        rawScene(2, 9, 12, { voice }),
      ]),
    );
    expect(made.problems).toEqual([]);
    const [, speaker] = made.cut.scenes;
    expect(speaker).toMatchObject({ mediaId: "m1", sound: "full" });
    expect(speaker?.voice).toBeUndefined();
    whole(made.cut.scenes, [1]);
  });

  it("goes on over somebody who would break into a sentence, and says so", () => {
    const made = good(
      rawStory([
        rawScene(3, 0, 2, { voice }),
        rawScene(1, 0.5, 5.5),
        rawScene(4, 4, 8.5, { voice }),
        rawScene(5, 9.5, 13.5, { voice }),
      ]),
    );
    expect(made.problems.join("\n")).toContain("in the middle of a sentence");
    whole(made.cut.scenes);
  });

  it("is enough for a single picture, and outlasts the length a page allows", () => {
    const log = narrated([clip("m2", [0, 4], { speech: [] })]);
    const made = good(rawStory([rawScene(1, 0, 4, { voice })]), log, { maxSec: 10, askedSec: 6 });
    whole(made.cut.scenes);
    expect(made.missed).toBeUndefined();
  });

  it("is no music and no footage, and the model is told what it is", () => {
    const log = narrated();
    expect(describeLog(log)).toContain("m3: the narration, 14.2 s, heard only");
    const without = good(rawStory([rawScene(1, 0, 4)]), logOf([clip("m2", [0, 4, 9])]));
    expect(without.cut.generatedVoice).toBeUndefined();
  });
});
