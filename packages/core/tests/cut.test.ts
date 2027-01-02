import { describe, expect, it } from "vitest";
import {
  aloneCut,
  type Cut,
  cutFrames,
  cutIssues,
  cutMedia,
  cutSec,
  type MediaItem,
  type Piece,
  parseJobSpec,
  parseManifest,
  pieceMedia,
  type Scene,
  sceneFrames,
  sceneStarts,
  sceneTextTimes,
  validatePiece,
} from "../src/index.ts";

const media: MediaItem[] = [
  { id: "m1", kind: "video", file: "a.mp4" },
  { id: "m2", kind: "image", file: "b.jpg" },
  { id: "m3", kind: "audio", file: "c.mp3" },
  { id: "m4", kind: "video", file: "d.mp4" },
];
const scene = (id: string, patch: Partial<Scene> = {}): Scene => ({
  id,
  mediaId: "m1",
  inSec: 0,
  outSec: 2,
  ...patch,
});
const cut = (scenes: Scene[], patch: Partial<Cut> = {}): Cut => ({
  id: "cut-1",
  fps: { num: 25, den: 1 },
  scenes,
  ...patch,
});

describe("the clock of a cut", () => {
  it("counts whole frames: each scene's own, and their sum for the whole", () => {
    const c = cut([
      scene("s1", { inSec: 1, outSec: 3.02 }),
      scene("s2", { inSec: 0, outSec: 4, speed: 2 }),
      scene("s3", { mediaId: "m2", outSec: 1.5 }),
    ]);
    expect(c.scenes.map((s) => sceneFrames(s, c.fps))).toEqual([51, 50, 38]);
    expect(cutFrames(c)).toBe(139);
    expect(cutSec(c)).toBeCloseTo(5.56, 6);
    expect(sceneStarts(c)).toEqual([0, 2.04, 4.04]);
    // However short a scene is, it is one frame.
    expect(sceneFrames(scene("s4", { outSec: 0.001 }), c.fps)).toBe(1);
  });

  it("is, for a template that draws its videos whole, as long as it plays and at its own rate", () => {
    const film = { fps: 60 };
    const whole = { id: "b", fps: { num: 60, den: 1 }, whole: true };
    expect(aloneCut("b", 9.6, undefined, film)).toEqual({ ...whole, scenes: [], blankSec: 9.6 });
    const ground = aloneCut("b", 9.6, { mediaId: "g", clipSec: 12.6 }, film);
    expect(ground).toMatchObject({ ...whole, scenes: [{ inSec: 0, outSec: 9.6 }] });
    expect(ground.scenes[0]?.speed).toBeUndefined();
    const slow = aloneCut("b", 10, { mediaId: "g", clipSec: 8 }, film);
    expect(slow.scenes[0]).toMatchObject({ outSec: 8, speed: 0.8 });
    expect(cutSec(slow)).toBeCloseTo(10, 6);
  });

  it("counts a blank by its length, which stands in place of scenes", () => {
    const blank = aloneCut("b", 7.5);
    expect([cutFrames(blank), cutSec(blank), cutMedia(blank)]).toEqual([225, 7.5, []]);
    expect(cutIssues(blank, media)).toEqual([]);
    expect(cutIssues({ ...blank, blankSec: undefined }, media)).toEqual(["a cut needs at least one scene"]);
    expect(cutIssues({ ...blank, scenes: [scene("s1")] }, media)).toEqual(["a blank cut has no scenes"]);
  });

  it("holds one picture for a design that moves by itself", () => {
    const held = aloneCut("h", 7.5, { mediaId: "m2", focusX: 0.2 });
    expect(held.scenes).toEqual([
      { id: "s1", mediaId: "m2", inSec: 0, outSec: 7.5, focus: [{ at: 0, x: 0.2, y: 0.5 }] },
    ]);
    expect(cutIssues(held, media)).toEqual([]);
    expect(aloneCut("h", 7.5, { mediaId: "m2", whole: true }).scenes[0]).toMatchObject({ whole: true });
  });

  it("lists the files a cut is made from, each once", () => {
    const c = cut(
      [scene("s1", { voice: { mediaId: "m4", inSec: 3 } }), scene("s2"), scene("s3", { mediaId: "m2" })],
      { music: { mediaId: "m3" } },
    );
    expect(cutMedia(c)).toEqual(["m1", "m4", "m2", "m3"]);
  });
});

describe("what is wrong with a cut", () => {
  it("is nothing for a sound one", () => {
    const c = cut(
      [
        scene("s1", { focus: [{ at: 0.5, x: 0.2, y: 0.5 }], voice: { mediaId: "m4", inSec: 0 } }),
        scene("s2", { mediaId: "m2", join: "dissolve" }),
      ],
      { music: { mediaId: "m3", inSec: 4 } },
    );
    expect(cutIssues(c, media)).toEqual([]);
  });

  it("is said by scene", () => {
    const c = cut(
      [
        scene("s1", { mediaId: "m9" }),
        scene("s1", { outSec: 0 }),
        scene("s2", { mediaId: "m3" }),
        scene("s3", { voice: { mediaId: "m2", inSec: 0 } }),
        scene("s4", { focus: [{ at: 5, x: 0.5, y: 0.5 }] }),
      ],
      { music: { mediaId: "m2" } },
    );
    expect(cutIssues(c, media)).toEqual([
      "scene s1: no media with id m9",
      "scene s1: the id is used by more than one scene",
      "scene s1: ends before it begins",
      "scene s2: m3 has no picture",
      "scene s3: the voice of m2 cannot be heard: it is a picture",
      "scene s4: a focus lies outside the scene",
      "music: m2 is a picture",
    ]);
    expect(cutIssues(cut([]), media)).toEqual(["a cut needs at least one scene"]);
  });
});

describe("a cut in a job", () => {
  const manifest = parseManifest({
    id: "news",
    name: "خبر",
    description: "خبر",
    version: 1,
    kinds: ["image", "video"],
    sizes: ["9:16"],
    fields: [{ key: "headline", label: "العنوان", type: "text", required: true, maxChars: 140 }],
    media: [
      { slot: "main", accepts: ["image", "video"], min: 1, max: 1, fits: ["cover"], defaultFit: "cover" },
    ],
    example: { fields: { headline: "عنوان" } },
  });
  const piece = (mediaId: string): Piece => ({
    id: "p1",
    templateId: "news",
    fields: { headline: "عنوان" },
    media: { main: [{ mediaId }] },
    sizes: ["9:16"],
  });
  const cuts = [cut([scene("s1"), scene("s2", { mediaId: "m2" })])];

  it("stands in a slot that takes a clip, and only there", () => {
    expect(validatePiece(piece("cut-1"), manifest, media, cuts)).toEqual([]);
    expect(validatePiece(piece("cut-1"), manifest, media).map((i) => i.code)).toEqual(["unknown_media"]);
    const stills = { ...manifest, media: [{ ...manifest.media[0], accepts: ["image"] }] } as typeof manifest;
    expect(validatePiece(piece("cut-1"), stills, media, cuts).map((i) => i.code)).toEqual(["media_kind"]);
    // A sound has no place in a template.
    expect(validatePiece(piece("m3"), manifest, media, cuts).map((i) => i.code)).toEqual(["media_kind"]);
  });

  it("brings the files its piece needs", () => {
    const spec = { version: 1 as const, media, pieces: [piece("cut-1")], cuts };
    expect(pieceMedia(spec, piece("cut-1")).map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(pieceMedia(spec, piece("m4")).map((m) => m.id)).toEqual(["m4"]);
  });

  it("is read from a job.json, and refused when it is broken or its id is taken", () => {
    const job = { version: 1, media, pieces: [piece("cut-1")], cuts };
    expect(parseJobSpec(job).cuts).toEqual(cuts);
    expect(parseJobSpec({ ...job, cuts: undefined }).cuts).toBeUndefined();
    expect(() => parseJobSpec({ ...job, cuts: [cut([scene("s1")], { id: "m1" })] })).toThrow(
      /duplicate id "m1"/,
    );
    expect(() => parseJobSpec({ ...job, cuts: [cut([scene("s1", { mediaId: "zz" })])] })).toThrow(
      /cuts\.0: scene s1: no media with id zz/,
    );
    expect(() => parseJobSpec({ ...job, cuts: [cut([scene("s1", { speed: 40 })])] })).toThrow(/speed/);
  });
});

describe("the texts of the scenes", () => {
  const rules = {
    kinds: ["statement", "label", "number", "quote"] as const,
    fromSec: 6,
    untilSec: 4,
    maxChars: 90,
    detailMaxChars: 60,
  };
  const said = (text: string, kind: "statement" | "label" = "statement") => ({ text: { kind, text } });

  it("stand while their scene does, inside the time the template leaves them", () => {
    const c = cut([
      scene("s1", { outSec: 10, ...said("أول") }),
      scene("s2", { outSec: 4, ...said("ثان") }),
      scene("s3", { outSec: 8, ...said("ثالث") }),
    ]);
    const times = sceneTextTimes(c, rules, 22);
    expect(times.map((t) => [t.sceneId, t.fromSec, t.toSec])).toEqual([
      ["s1", 6, 10],
      ["s2", 10, 14],
      ["s3", 14, 18],
    ]);
  });

  it("run on over following scenes without a text until they can be read", () => {
    const long = "نص طويل يحتاج من يقرؤه إلى أربع ثوانٍ على الأقل حتى يصل إلى آخره";
    const c = cut([
      scene("s1", { outSec: 7 }),
      scene("s2", { outSec: 2.8, ...said(long) }),
      scene("s3", { outSec: 0.2 }),
      scene("s4", { outSec: 6 }),
      scene("s5", { outSec: 8, ...said("بعده") }),
    ]);
    const [first, second] = sceneTextTimes(c, rules, 24);
    expect(first?.fromSec).toBe(7);
    expect((first?.toSec as number) - 7).toBeGreaterThan(4);
    expect(first?.toSec).toBeLessThan(16);
    expect(second).toMatchObject({ sceneId: "s5", fromSec: 16, toSec: 20 });
  });

  it("are left out when too little time is left for them", () => {
    const c = cut([scene("s1", { outSec: 7, ...said("لا وقت") }), scene("s2", { outSec: 7 })]);
    // The scene is over a second after the card has gone, and the next has a text of its own.
    const crowded = cut([
      scene("s1", { outSec: 7, ...said("لا وقت") }),
      scene("s2", { outSec: 7, ...said("التالي") }),
    ]);
    expect(sceneTextTimes(crowded, rules, 14).map((t) => t.sceneId)).toEqual(["s2"]);
    expect(sceneTextTimes(c, rules, 14).map((t) => t.sceneId)).toEqual(["s1"]);
    expect(sceneTextTimes(c, rules, 9)).toEqual([]);
  });

  it("are left out where they would stand over other scenes for most of their time", () => {
    // The card covers the scene but for its last half second: what the text says of it would
    // be read over the picture of the next.
    const c = cut([
      scene("s1", { outSec: 1.5 }),
      scene("s2", { outSec: 5, ...said("مشفى المدينة") }),
      scene("s3", { outSec: 9 }),
    ]);
    expect(sceneTextTimes(c, rules, 20)).toEqual([]);
    // With half of its time over its own scene it stays.
    const longer = cut([
      scene("s1", { outSec: 2 }),
      scene("s2", { outSec: 5, ...said("مشفى المدينة") }),
      scene("s3", { outSec: 9 }),
    ]);
    expect(sceneTextTimes(longer, rules, 20).map((t) => t.sceneId)).toEqual(["s2"]);
  });
});

describe("a template that takes scene texts", () => {
  const base = {
    id: "news",
    name: "خبر",
    description: "خبر",
    version: 1,
    kinds: ["video"],
    sizes: ["9:16"],
    fields: [],
    media: [{ slot: "main", accepts: ["video"], min: 1, max: 1, fits: ["cover"], defaultFit: "cover" }],
    example: { fields: {} },
  };
  it("says so in its manifest", () => {
    const sceneTexts = { kinds: ["statement"], fromSec: 6, untilSec: 4, maxChars: 90, detailMaxChars: 60 };
    expect(parseManifest({ ...base, sceneTexts }).sceneTexts).toEqual(sceneTexts);
    expect(() => parseManifest({ ...base, sceneTexts: { ...sceneTexts, kinds: ["song"] } })).toThrow(/kinds/);
    // A slot takes pictures and clips, and never a sound.
    const sound = [{ ...base.media[0], accepts: ["audio"] }];
    expect(() => parseManifest({ ...base, media: sound })).toThrow(/accepts/);
  });
});
