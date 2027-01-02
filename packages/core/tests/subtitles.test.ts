import { describe, expect, it } from "vitest";
import {
  type Cue,
  cueParts,
  JobSpecError,
  ManifestError,
  type Piece,
  parseJobSpec,
  parseManifest,
  srtOf,
  validatePiece,
} from "../src/index.ts";

const manifest = (over: object = {}) => ({
  id: "clip",
  name: "Clip",
  description: "A clip",
  version: 1,
  kinds: ["image", "video"],
  sizes: ["9:16"],
  fields: [],
  media: [
    { slot: "main", accepts: ["image", "video"], min: 1, max: 1, fits: ["cover"], defaultFit: "cover" },
  ],
  subtitles: {},
  example: { fields: {} },
  ...over,
});

const cue = (over: Partial<Cue> = {}): Cue => ({
  id: "c1",
  fromSec: 0,
  toSec: 2,
  text: "Bir cümle",
  ...over,
});
const piece = (cues: Cue[], mediaId = "m1"): Piece => ({
  id: "p1",
  templateId: "clip",
  lang: "tr",
  fields: {},
  media: { main: [{ mediaId }] },
  subtitles: { look: "line", cues },
  sizes: ["9:16"],
});
const spec = (cues: Cue[]) => ({
  version: 1,
  media: [{ id: "m1", kind: "video", file: "m1.mp4" }],
  pieces: [piece(cues)],
});

const issuesOf = (cues: Cue[]): string[] => {
  try {
    parseJobSpec(spec(cues));
    return [];
  } catch (error) {
    if (error instanceof JobSpecError) return error.issues;
    throw error;
  }
};

describe("the subtitles of a piece", () => {
  it("are cues one after the other, and one may begin where the one before ends", () => {
    const cues = [
      cue(),
      cue({ id: "c2", fromSec: 2, toSec: 3.5, text: "İkinci cümle", speaker: "Ad, unvan" }),
    ];
    expect(parseJobSpec(spec(cues)).pieces[0]?.subtitles).toEqual({ look: "line", cues });
  });

  it.each([
    ["two cues at once", [cue(), cue({ id: "c2", fromSec: 1.9, toSec: 3 })], /cues\.1\.fromSec: .*before/],
    ["a cue that ends before it begins", [cue({ fromSec: 2, toSec: 1 })], /cues\.0\.toSec: /],
    ["a cue without a word", [cue({ text: "  " })], /cues\.0\.text: /],
    ["the same id twice", [cue(), cue({ fromSec: 2, toSec: 3 })], /cues\.1\.id: duplicate id "c1"/],
    ["a key that is not the end of its text", [cue({ key: "Bir" })], /cues\.0\.key: /],
    ["a key that begins inside a word", [cue({ key: "ümle" })], /cues\.0\.key: .*begins inside a word/],
  ])("refuses %s", (_, cues, issue) => {
    expect(issuesOf(cues)).toEqual([expect.stringMatching(issue)]);
  });

  it("stand only on a template that shows them", () => {
    const plain = parseManifest(manifest({ subtitles: undefined }));
    const media = [{ id: "m1", kind: "video" as const, file: "m1.mp4" }];
    expect(validatePiece(piece([cue()]), plain, media).map((issue) => issue.code)).toEqual([
      "subtitles_unsupported",
    ]);
    expect(validatePiece(piece([cue()]), parseManifest(manifest()), media)).toEqual([]);
  });

  it("stand over a clip or a cut, and not over a picture", () => {
    const shown = parseManifest(manifest());
    const picture = [{ id: "m1", kind: "image" as const, file: "m1.jpg" }];
    expect(validatePiece(piece([cue()]), shown, picture).map((issue) => issue.code)).toEqual([
      "subtitles_no_clip",
    ]);
    const clips = [{ id: "m1", kind: "video" as const, file: "m1.mp4" }];
    const cut = {
      id: "cut",
      fps: { num: 30, den: 1 },
      scenes: [{ id: "s1", mediaId: "m1", inSec: 0, outSec: 4 }],
    };
    expect(validatePiece(piece([cue()], "cut"), shown, clips, [cut])).toEqual([]);
  });
});

describe("a template that shows subtitles", () => {
  it("may hold them higher while something of its own stands below", () => {
    expect(parseManifest(manifest({ subtitles: { raisedUntilSec: 6.5 } })).subtitles).toEqual({
      raisedUntilSec: 6.5,
    });
    expect(parseManifest(manifest({ subtitles: { only: true } })).subtitles).toEqual({ only: true });
    expect(() => parseManifest(manifest({ subtitles: { raisedUntilSec: -1 } }))).toThrow(ManifestError);
  });

  it("is one for clips", () => {
    const pictures = {
      kinds: ["image"],
      media: [{ slot: "main", accepts: ["image"], min: 1, max: 1, fits: ["cover"], defaultFit: "cover" }],
    };
    expect(() => parseManifest(manifest(pictures))).toThrow(/subtitles: .*clip/);
  });

  it("may say what its preview picture has someone say, and only when it shows subtitles", () => {
    const example = { fields: {}, cue: { text: "Kısa bir söz", key: "bir söz", speaker: "Ad" } };
    expect(parseManifest(manifest({ example })).example.cue).toEqual(example.cue);
    expect(() => parseManifest(manifest({ example, subtitles: undefined }))).toThrow(/example\.cue: /);
    const wrong = { fields: {}, cue: { text: "Kısa bir söz", key: "Kısa" } };
    expect(() => parseManifest(manifest({ example: wrong }))).toThrow(/example\.cue\.key: /);
  });
});

describe("the two parts of a cue", () => {
  it("are what leads to the key, and the key", () => {
    expect(cueParts(cue({ text: "Bu akşam hiç ummadığımız", key: "hiç ummadığımız" }))).toEqual({
      lead: "Bu akşam",
      key: "hiç ummadığımız",
    });
  });

  it("are the whole text as the key where none is marked", () => {
    expect(cueParts(cue({ text: "Bu akşam" }))).toEqual({ lead: "", key: "Bu akşam" });
  });
});

describe("the subtitles as an SRT file", () => {
  it("numbers the cues and writes their times to the millisecond", () => {
    const cues = [
      cue({ fromSec: 0.1, toSec: 2.66, text: "Birinci cümle" }),
      cue({ id: "c2", fromSec: 3723.5, toSec: 3725.0004, text: "İkinci cümle" }),
    ];
    expect(srtOf(cues)).toBe(
      "1\n00:00:00,100 --> 00:00:02,660\nBirinci cümle\n\n2\n01:02:03,500 --> 01:02:05,000\nİkinci cümle\n",
    );
  });

  it("keeps a blank line inside a text from ending the cue", () => {
    expect(srtOf([cue({ text: "Bir\n\niki" })])).toBe("1\n00:00:00,000 --> 00:00:02,000\nBir\niki\n");
  });
});
