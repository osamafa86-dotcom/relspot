import { describe, expect, it } from "vitest";
import { addLooks, buildLog, clock, describeLog, isMusic, markRepeats } from "../src/montage/log.ts";
import { clip, logOf, music, picture } from "./helpers/montage-log.ts";

describe("the log of the shots", () => {
  it("numbers the shots through all the files and says what speaks against each", () => {
    const shaky = clip("m1", [0, 4, 8]);
    Object.assign(shaky.shots[0] as object, { shake: 1.2 });
    Object.assign(shaky.shots[1] as object, { light: 0.05, sharpness: 0.1 });
    const log = buildLog(
      [shaky, picture("m2"), { id: "m3", ok: false, code: "corrupt", message: "no" }],
      new Map([["m3", "a.mov"]]),
    );
    expect(log.shots.map((shot) => [shot.no, shot.mediaId, shot.flags])).toEqual([
      [1, "m1", ["shaky"]],
      [2, "m1", ["dark", "blurred"]],
      [3, "m2", []],
    ]);
    expect(log.failed).toEqual([{ id: "m3", name: "a.mov", code: "corrupt" }]);
  });

  it("marks the weaker of two shots that show the same, and never one in which someone speaks", () => {
    const one = clip("m1", [0, 4]);
    const same = clip("m2", [0, 4]);
    Object.assign(same.shots[0] as object, { print: one.shots[0]?.print, sharpness: 0.5 });
    const log = markRepeats(logOf([one, same]));
    expect(log.shots.map((shot) => [shot.flags, shot.sameAs])).toEqual([
      [[], undefined],
      [["repeated"], 1],
    ]);
    const spoken = logOf([one, same], { m2: [{ fromSec: 1, toSec: 2, speaker: "speaker 1", text: "نعم" }] });
    expect(markRepeats(spoken).shots.every((shot) => shot.flags.length === 0)).toBe(true);
  });

  it("does not take two stretches of one long take for repeats of each other", () => {
    const take = clip("m1", [0, 8, 16]);
    Object.assign(take.shots[1] as object, { print: take.shots[0]?.print });
    expect(markRepeats(logOf([take])).shots.every((shot) => shot.flags.length === 0)).toBe(true);
  });

  it("tells music from a recording of someone speaking", () => {
    const log = logOf([music("m1", 0.5), music("m2", 0.5, { pulse: 0.1 })]);
    expect(log.files.map(isMusic)).toEqual([true, false]);
  });

  it("adds what was seen, with the points to keep in view at their seconds", () => {
    const two = clip("m1", [0, 6]);
    const frame = two.shots[0]?.frames[0] as { atSec: number; file: string; width: number; height: number };
    Object.assign(two.shots[0] as object, {
      frames: [
        { ...frame, atSec: 1 },
        { ...frame, atSec: 5 },
      ],
    });
    const log = addLooks(logOf([two, picture("m2")]), [
      {
        shot: 1,
        seen: " رجل يدخل السوق ",
        use: "strong",
        whole: false,
        focus: [
          { picture: 1, x: 0.2, y: 0.5 },
          { picture: 2, x: 1.4, y: 0.5 },
          { picture: 3, x: 0.1, y: 0.1 },
        ],
      },
      { shot: 9, seen: "لا شيء", use: "weak", whole: false, focus: [] },
    ]);
    expect(log.shots[0]).toMatchObject({
      seen: "رجل يدخل السوق",
      use: "strong",
      focus: [
        { at: 1, x: 0.2, y: 0.5 },
        { at: 5, x: 1, y: 0.5 },
      ],
    });
    expect(log.shots[1]?.seen).toBeUndefined();
  });

  it("puts all of it in words for whoever cuts", () => {
    const log = markRepeats(
      logOf([clip("m1", [0, 4, 8]), music("m2", 0.5)], {
        m1: [{ fromSec: 4.5, toSec: 7, speaker: "speaker 1", text: "عدنا إلى السوق" }],
      }),
    );
    const words = describeLog(log);
    expect(words).toContain("- 2 | m1 | 4–8 s (4 s)");
    expect(words).toContain('4.5–7 s, speaker 1: "عدنا إلى السوق"');
    expect(words).toContain("a beat every 0.5 s");
    // Nobody is told to write out music.
    expect(words).not.toContain("Nobody wrote out");
    expect(describeLog(logOf([clip("m1", [0, 4])]))).toContain("Nobody wrote out what is said in m1");
    expect(clock(64.52)).toBe("1:04.5");
  });

  it("says how much there is of it, and how much of that is speech", () => {
    const log = markRepeats(
      logOf(
        [clip("m1", [0, 100, 200]), clip("m2", [0, 50], { speech: [] }), picture("m3"), music("m4", 0.5)],
        {
          m1: [
            { fromSec: 10, toSec: 70, speaker: "speaker 1", text: "عدنا إلى السوق" },
            { fromSec: 72, toSec: 102, speaker: "speaker 1", text: "بعد انتظار" },
          ],
        },
      ),
    );
    expect(describeLog(log)).toContain("In all: 3 shots of 4:10 and a picture; people speak for 1:30 of it.");
    const silent = logOf([clip("m1", [0, 30], { speech: [] })]);
    expect(describeLog(silent)).toContain("In all: a shot of 0:30; nobody is heard speaking.");
    // A part of the material, shown to have its shots looked at, is not all of it.
    expect(describeLog(log, { shots: log.shots.slice(0, 1) })).not.toContain("In all");
  });
});
