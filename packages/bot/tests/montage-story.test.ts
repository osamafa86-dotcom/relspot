import { cutIssues, cutSec, type Scene } from "@relspot/core";
import { describe, expect, it } from "vitest";
import { numbersIn, saysIt } from "../src/montage/facts.ts";
import type { RawStory } from "../src/montage/schemas.ts";
import { type CutRules, toCut } from "../src/montage/story.ts";
import { builtinManifests, catalogOf } from "./helpers/catalog.ts";
import { clip, logOf, music, picture, rawScene, rawStory } from "./helpers/montage-log.ts";

const catalog = catalogOf(builtinManifests());
const rules: CutRules = {
  catalog,
  defaultSizes: ["9:16"],
  editorText: "عاد السوق إلى العمل بعد 7 أشهر",
};
const said = {
  m1: [
    { fromSec: 1, toSec: 5, speaker: "speaker 1", text: "عدنا إلى السوق بعد خمسة وعشرين يوماً من الانتظار." },
    { fromSec: 5.5, toSec: 9, speaker: "speaker 1", text: "الناس فرحوا كثيراً." },
  ],
};
const log = logOf(
  [
    clip("m1", [0, 8, 16], {
      pauses: [
        [0, 1],
        [5, 5.5],
        [9, 10],
      ],
    }),
    clip("m2", [0, 4, 9, 14], { loudness: -32 }),
    picture("m3"),
    music("m4", 0.5),
  ],
  said,
);
const twenty = [
  rawScene(3, 0, 3.5, { sound: "low" }),
  rawScene(1, 0.5, 5.2),
  rawScene(4, 4.5, 8, { sound: "off" }),
  rawScene(6, 0, 3),
  rawScene(5, 9.5, 13, { sound: "low" }),
  rawScene(2, 9.5, 12, { sound: "low" }),
];
const good = (story: RawStory, over: Partial<CutRules> = {}) => {
  const made = toCut(story, log, { ...rules, ...over });
  if (!made.ok) throw new Error(made.problems.join("\n"));
  return made;
};
const problemsOf = (story: RawStory, over: Partial<CutRules> = {}): string => {
  const made = toCut(story, log, { ...rules, ...over });
  return made.problems.join("\n");
};

describe("a story becomes a cut", () => {
  it("makes each scene from its shot, and the whole a job that renders", () => {
    const made = good(rawStory(twenty));
    expect(made.problems).toEqual([]);
    expect(made.cut.scenes.map((scene) => scene.mediaId)).toEqual(["m2", "m1", "m2", "m3", "m2", "m1"]);
    expect(made.cut.scenes.map((scene) => scene.sound)).toEqual(["low", "full", "off", "off", "low", "low"]);
    expect(cutIssues(made.cut, log.files)).toEqual([]);
    expect(cutSec(made.cut)).toBeGreaterThan(18);
    expect(made.draft).toMatchObject({ outcome: "proposal", templateId: "news", cut: made.cut });
  });

  it("brings the sound of every file to the same strength, and its light near the others'", () => {
    const made = good(rawStory(twenty));
    const gains = made.cut.scenes.map((scene) => scene.gainDb ?? 0);
    expect((gains[0] as number) - (gains[1] as number)).toBeCloseTo(12, 0);
    const dark = logOf([clip("m1", [0, 8]), clip("m2", [0, 8])]);
    for (const shot of dark.shots)
      if (shot.mediaId === "m2") shot.tone = { luma: 0.3, red: 0.36, green: 0.3, blue: 0.24 };
    const cut = toCut(rawStory([rawScene(1, 0, 6), rawScene(2, 0, 6)]), dark, rules);
    if (!cut.ok) throw new Error("refused");
    const tone = cut.cut.scenes[1]?.tone;
    expect(tone?.gamma).toBeGreaterThan(1);
    // The red cast is taken back, a little.
    expect(tone?.red).toBeLessThan(1);
    expect(tone?.blue).toBeGreaterThan(1);
    expect(tone?.gamma).toBeLessThan(1.35);
  });

  it("gives a scene the same light and sound whatever the other scenes are", () => {
    const all = good(rawStory(twenty)).cut.scenes[2] as Scene;
    const fewer = good(rawStory([twenty[1], twenty[2], twenty[4], twenty[5]] as typeof twenty)).cut
      .scenes[1] as Scene;
    expect({ ...fewer, id: "" }).toEqual({ ...all, id: "" });
  });

  it("keeps in view what was pointed out, and holds still when it hardly moves", () => {
    const pointed = {
      ...log,
      shots: log.shots.map((shot) =>
        shot.no === 3
          ? {
              ...shot,
              focus: [
                { at: 1, x: 0.2, y: 0.5 },
                { at: 3, x: 0.8, y: 0.5 },
              ],
            }
          : shot.no === 4
            ? {
                ...shot,
                focus: [
                  { at: 5, x: 0.3, y: 0.5 },
                  { at: 8, x: 0.34, y: 0.5 },
                ],
              }
            : shot,
      ),
    };
    const made = toCut(rawStory(twenty), pointed, rules);
    if (!made.ok) throw new Error("refused");
    const moving = made.cut.scenes[0]?.focus ?? [];
    expect(moving.length).toBeGreaterThan(1);
    expect(moving[0]?.x).toBeCloseTo(0.2, 1);
    expect(moving.at(-1)?.x).toBeCloseTo(0.8, 1);
    expect(made.cut.scenes[2]?.focus).toHaveLength(1);
    expect(cutIssues(made.cut, log.files)).toEqual([]);
  });

  it("follows what moves through a long scene by the few points that matter most", () => {
    const at = (sec: number): { x: number; y: number } => ({
      // Still, then across, then back half the way: with a tremble all along.
      x: sec < 10 ? 0.2 : sec < 20 ? 0.2 + (sec - 10) * 0.06 : 0.8 - (sec - 20) * 0.03,
      y: 0.5 + (sec % 4 === 0 ? 0.01 : 0),
    });
    const long = logOf([clip("m1", [0, 40])]);
    (long.shots[0] as (typeof long.shots)[0]).focus = Array.from({ length: 20 }, (_, i) => ({
      at: i * 2,
      ...at(i * 2),
    }));
    const made = toCut(rawStory([rawScene(1, 0, 36)]), long, rules);
    if (!made.ok) throw new Error(made.problems.join());
    const path = made.cut.scenes[0]?.focus ?? [];
    expect(path.length).toBeGreaterThan(3);
    expect(path.length).toBeLessThanOrEqual(8);
    expect(cutIssues(made.cut, long.files)).toEqual([]);
    for (const sec of [0, 9, 14, 20, 28, 34]) {
      const b = path.findIndex((point) => point.at >= sec);
      const [from, to] = [path[Math.max(0, b - 1)], path[b]] as [(typeof path)[0], (typeof path)[0]];
      const part = to.at > from.at ? (sec - from.at) / (to.at - from.at) : 1;
      expect(from.x + (to.x - from.x) * part).toBeCloseTo(at(sec).x, 1);
    }
  });

  it("says by what a story fails", () => {
    const why = (story: RawStory, over: Partial<CutRules> = {}) =>
      toCut(story, log, { ...rules, ...over }).why;
    expect(why(rawStory(twenty))).toBeUndefined();
    expect(why(rawStory([...twenty, rawScene(99, 0, 3)]))).toBe("no_shot");
    expect(why(rawStory([rawScene(99, 0, 3)]))).toBe("no_shot");
    expect(why(rawStory([]))).toBe("nothing_left");
    expect(why(rawStory([rawScene(6, 0, 0.6)]))).toBeUndefined();
    expect(why(rawStory(twenty), { maxSec: 10 })).toBe("too_long");
  });

  it("takes the shake out of a shaking shot", () => {
    const shaking = {
      ...log,
      shots: log.shots.map((shot) => (shot.no === 3 ? { ...shot, shake: 1.4 } : shot)),
    };
    const made = toCut(rawStory(twenty), shaking, rules);
    expect(made.ok && made.cut.scenes.map((scene) => scene.steady === true)).toEqual([
      true,
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it("gives back the story with the seconds it was really cut at, which cut the same again", () => {
    const made = good(rawStory(twenty));
    expect(made.story.scenes[1]?.fromSec).toBe(made.cut.scenes[1]?.inSec);
    const again = good(made.story);
    expect(again.cut).toEqual(made.cut);
    expect(again.story).toEqual(made.story);
  });

  it("dissolves only where the scene before has footage left to dissolve out of", () => {
    const scenes = twenty.map((scene, index) =>
      index === 2 || index === 5 ? { ...scene, join: "dissolve" as const } : scene,
    );
    const made = good(rawStory(scenes));
    // Scene 2 ends before its shot does; scene 5 was cut to the last second of its file.
    expect(made.cut.scenes[2]?.join).toBe("dissolve");
    const short = good(
      rawStory([
        rawScene(1, 0.5, 5.2),
        rawScene(5, 9, 14, { sound: "off" }),
        rawScene(2, 9.5, 12, { join: "dissolve", sound: "low" }),
      ]),
    );
    const before = short.cut.scenes[1] as Scene;
    expect(short.cut.scenes[2]?.join === "dissolve" ? before.outSec <= 13.5 : true).toBe(true);
  });

  it("does not slow down what is said", () => {
    const made = good(rawStory([rawScene(1, 0.5, 5.2, { speed: 0.5 }), ...twenty.slice(2)]));
    expect(made.cut.scenes[0]).toMatchObject({ speed: 0.5, sound: "off" });
  });

  it("puts music under it at its usual strength, and none that is not music's place", () => {
    const made = good(rawStory(twenty, { music: { file: "m4", fromSec: 2, level: 0.8 } }));
    expect(made.cut.music).toMatchObject({ mediaId: "m4", inSec: 2, level: 0.8 });
    expect(made.cut.music?.gainDb).toBeLessThan(0);
    expect(problemsOf(rawStory(twenty, { music: { file: "m3", fromSec: 0, level: 1 } }))).toMatch(/m3/);
  });
});

describe("what a story is refused for", () => {
  it("a shot that is not there, a stretch outside its shot, and nothing at all", () => {
    expect(problemsOf(rawStory([...twenty, rawScene(40, 0, 3)]))).toMatch(/scene 7.*no shot 40.*1 to 6/);
    expect(problemsOf(rawStory([...twenty, rawScene(5, 0, 3)]))).toMatch(/scene 7.*shot 5.*9.*14/);
    expect(toCut(rawStory([]), log, rules).ok).toBe(false);
  });

  it("more time than a video may take", () => {
    expect(problemsOf(rawStory(twenty), { maxSec: 10 })).toMatch(/10 seconds/);
    expect(toCut(rawStory(twenty), log, { ...rules, maxSec: 10 }).ok).toBe(false);
  });

  it("no length: one of half an hour is cut as it is told", () => {
    const hour = logOf([clip("m1", [0, 3000])]);
    const scenes = Array.from({ length: 450 }, (_, index) => rawScene(1, index * 6, index * 6 + 4));
    const made = toCut(rawStory(scenes), hour, rules);
    if (!made.ok) throw new Error(made.problems.join());
    expect(made.cut.scenes).toHaveLength(450);
    expect(cutSec(made.cut)).toBeCloseTo(1800, 0);
    expect(made.problems).toEqual([]);
  });

  it("a length that is far from the one that was asked for, without losing the video", () => {
    const made = good(rawStory(twenty), { askedSec: 120 });
    const lasts = cutSec(made.cut);
    expect(made.problems).toEqual([
      expect.stringMatching(/^the video lasts \d+(\.\d)? seconds and the editor asked for 120: /),
    ]);
    expect(made.missed).toEqual({ askedSec: 120, sec: lasts });
    expect(problemsOf(rawStory(twenty), { askedSec: 8 })).toMatch(/asked for 8: .*take out/);
    // As near as whole sentences allow is near enough.
    for (const askedSec of [Math.round(lasts) + 3, Math.round(lasts) - 3]) {
      const near = good(rawStory(twenty), { askedSec });
      expect(near.problems).toEqual([]);
      expect(near.missed).toBeUndefined();
    }
  });

  it("text the template's card cannot take", () => {
    const made = toCut(
      rawStory(twenty, { fields: [{ key: "headline", value: "ا".repeat(400) }] }),
      log,
      rules,
    );
    expect(made.ok).toBe(false);
    expect(made.problems.join("\n")).toMatch(/headline/);
  });
});

describe("what stands on the screen is in the material", () => {
  const withText = (kind: "statement" | "number" | "quote" | "label", text: string, detail = ""): RawStory =>
    rawStory(
      twenty.map((scene, index) => (index === 2 ? { ...scene, text: { kind, text, detail } } : scene)),
    );

  it("takes a sentence, a figure from the editor and one that was said in words", () => {
    expect(problemsOf(withText("statement", "السوق مفتوح من جديد"))).toBe("");
    expect(problemsOf(withText("number", "7", "أشهر من الإغلاق"))).toBe("");
    expect(problemsOf(withText("number", "٢٥", "يوماً من الانتظار"))).toBe("");
    expect(good(withText("number", "٢٥", "يوماً")).cut.scenes[2]?.text).toEqual({
      kind: "number",
      text: "٢٥",
      detail: "يوماً",
    });
  });

  it("refuses a figure nobody gave, and leaves the text out of a cut made all the same", () => {
    const made = good(withText("number", "300", "متجر"));
    expect(made.problems.join("\n")).toMatch(/300/);
    expect(made.cut.scenes[2]?.text).toBeUndefined();
  });

  it("takes a quote word for word, whatever its marks, and refuses one that was not said", () => {
    expect(problemsOf(withText("quote", "«الناسُ فرحوا كثيرا»"))).toBe("");
    const made = good(withText("quote", "الناس حزنوا كثيراً"));
    expect(made.problems.join("\n")).toMatch(/word for word/);
    expect(made.cut.scenes[2]?.text).toBeUndefined();
  });

  it("refuses a headline with a figure nobody gave", () => {
    const story = rawStory(twenty, { fields: [{ key: "headline", value: "عودة 900 تاجر" }] });
    expect(toCut(story, log, rules).ok).toBe(false);
    expect(problemsOf(story)).toMatch(/900/);
  });

  it("asks for a shorter text when it is too long, or has no time to be read", () => {
    expect(problemsOf(withText("statement", "كلمة ".repeat(40)))).toMatch(/90/);
    const late = twenty.map((scene, index) =>
      index === 5
        ? { ...scene, text: { kind: "statement" as const, text: "النهاية هنا", detail: "" } }
        : scene,
    );
    const made = good(rawStory(late));
    expect(made.problems.join("\n")).toMatch(/scene 6/);
    expect(made.cut.scenes[5]?.text).toBeUndefined();
  });
});

describe("reading figures and words", () => {
  it("reads figures in every script, and the words for them", () => {
    expect(numbersIn("١٬٢٠٠ شخص و 3.5 مليون")).toEqual(expect.arrayContaining([1200, 3_500_000]));
    expect(numbersIn("خمسة وعشرون شهيداً")).toContain(25);
    expect(numbersIn("ثلاثمئة وأربعة عشر")).toContain(314);
    expect(numbersIn("ألفان وخمسمائة")).toContain(2500);
    expect(numbersIn("3 آلاف")).toContain(3000);
    expect(numbersIn("لا أرقام هنا")).toEqual([]);
  });

  it("finds words whatever their marks", () => {
    expect(saysIt("قال: إنَّ الأمرَ انتهى.", "ان الامر انتهى")).toBe(true);
    expect(saysIt("قال إن الأمر انتهى", "الأمر لم ينته")).toBe(false);
    // Parts left out are marked, and each part must be there.
    expect(saysIt("قال إن الأمر انتهى اليوم تماماً", "الأمر … تماماً")).toBe(true);
    expect(saysIt("قال إن الأمر انتهى", "…")).toBe(false);
  });
});
