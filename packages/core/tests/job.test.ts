import { describe, expect, it } from "vitest";
import {
  countGraphemes,
  JobSpecError,
  type MediaItem,
  type Piece,
  parseJobSpec,
  parseManifest,
  validatePiece,
} from "../src/index.ts";

const m = parseManifest({
  id: "news",
  name: "خبر",
  description: "خبر بصورة واحدة وعنوان",
  version: 1,
  kinds: ["image"],
  sizes: ["9:16", "1:1"],
  fields: [
    { key: "headline", label: "العنوان", type: "text", required: true, maxChars: 140 },
    { key: "source", label: "المصدر", type: "text", required: false, maxChars: 40 },
    { key: "layout", label: "التخطيط", type: "enum", required: false, options: ["a", "b"] },
    { key: "opacity", label: "الشفافية", type: "number", required: false, min: 0, max: 1 },
    { key: "accent", label: "اللون", type: "color", required: false },
    { key: "showLogo", label: "الشعار", type: "boolean", required: false },
  ],
  media: [{ slot: "main", accepts: ["image"], min: 1, max: 1, fits: ["cover"], defaultFit: "cover" }],
  example: { fields: { headline: "عنوان تجريبي" } },
});
const media: MediaItem[] = [
  { id: "m1", kind: "image", file: "a.jpg" },
  { id: "v1", kind: "video", file: "b.mp4" },
];
const piece = (patch: Partial<Piece>): Piece => ({
  id: "p1",
  templateId: "news",
  fields: { headline: "عنوان" },
  media: { main: [{ mediaId: "m1" }] },
  sizes: ["9:16"],
  ...patch,
});
const codes = (p: Piece) => validatePiece(p, m, media).map((i) => i.code);

describe("validatePiece", () => {
  it("accepts a piece whose optional fields are absent", () => {
    expect(codes(piece({}))).toEqual([]);
  });

  it("accepts every field type with a valid value", () => {
    const fields = {
      headline: "x",
      source: "",
      layout: "b",
      opacity: 0.5,
      accent: "#00FF00",
      showLogo: false,
    };
    expect(codes(piece({ fields, lang: "tr" }))).toEqual([]);
  });

  it("names the field problem", () => {
    expect(codes(piece({ fields: {} }))).toEqual(["missing_field"]);
    expect(codes(piece({ fields: { headline: "   " } }))).toEqual(["missing_field"]);
    expect(codes(piece({ fields: { headline: "x", extra: "y" } }))).toEqual(["unknown_field"]);
    expect(codes(piece({ fields: { headline: 5 } }))).toEqual(["bad_type"]);
    expect(codes(piece({ fields: { headline: "x", accent: "red" } }))).toEqual(["bad_type"]);
    expect(codes(piece({ fields: { headline: "ا".repeat(141) } }))).toEqual(["too_long"]);
    expect(codes(piece({ fields: { headline: "ا".repeat(140) } }))).toEqual([]);
    expect(codes(piece({ fields: { headline: "x", layout: "c" } }))).toEqual(["bad_option"]);
    expect(codes(piece({ fields: { headline: "x", opacity: 2 } }))).toEqual(["out_of_range"]);
  });

  it("names the media problem", () => {
    expect(codes(piece({ media: { main: [{ mediaId: "m1" }], other: [] } }))).toEqual(["unknown_slot"]);
    expect(codes(piece({ media: { main: [] } }))).toEqual(["slot_count"]);
    expect(codes(piece({ media: {} }))).toEqual(["slot_count"]);
    expect(codes(piece({ media: { main: [{ mediaId: "m1" }, { mediaId: "m1" }] } }))).toEqual(["slot_count"]);
    expect(codes(piece({ media: { main: [{ mediaId: "v1" }] } }))).toEqual(["media_kind"]);
    expect(codes(piece({ media: { main: [{ mediaId: "zz" }] } }))).toEqual(["unknown_media"]);
    expect(codes(piece({ media: { main: [{ mediaId: "m1", fit: "contain" }] } }))).toEqual(["bad_fit"]);
  });

  it("rejects a size the template does not support", () => {
    expect(codes(piece({ sizes: ["16:9"] }))).toEqual(["size_unsupported"]);
  });

  it("points at the offending value", () => {
    const issue = validatePiece(piece({ fields: { headline: "x", layout: "c" } }), m, media)[0];
    expect(issue?.path).toBe("fields.layout");
    expect(validatePiece(piece({ media: { main: [{ mediaId: "zz" }] } }), m, media)[0]?.path).toBe(
      "media.main[0]",
    );
  });
});

describe("validatePiece: the sound of a template", () => {
  const motion = { inSec: 1, outSec: 1, aloneSec: 5 };
  const signed = { ...m, motion, sound: { calmFromSec: 1, calmUntilEndSec: 1 } };
  const files: MediaItem[] = [...media, { id: "a1", kind: "audio", file: "c.wav" }];
  const found = (mediaId: string, manifest: typeof m = signed) =>
    validatePiece(piece({ sound: { mediaId } }), manifest, files).map(({ code }) => code);

  it("is a sound among the files, of a template that has a place for one", () => {
    expect(found("a1")).toEqual([]);
    expect(found("a2")).toEqual(["unknown_media"]);
    expect(found("v1")).toEqual(["media_kind"]);
    expect(found("a1", m)).toEqual(["sound_unsupported"]);
  });
});

describe("validatePiece: identity-only pieces", () => {
  const optionalPicture = parseManifest({
    id: "quote",
    name: "اقتباس",
    description: "قول منسوب إلى شخص",
    version: 1,
    kinds: ["image"],
    sizes: ["9:16", "1:1"],
    fields: [{ key: "quote", label: "الاقتباس", type: "text", required: true, maxChars: 280 }],
    media: [{ slot: "portrait", accepts: ["image"], min: 0, max: 1, fits: ["cover"], defaultFit: "cover" }],
    example: { fields: { quote: "قول" } },
  });
  const bare = piece({ identityOnly: true, fields: {} });

  it("need none of the template's required fields", () => {
    expect(validatePiece(bare, m, media)).toEqual([]);
  });

  it("may carry no field at all, and say which they carry", () => {
    const issues = validatePiece(
      piece({ identityOnly: true, fields: { headline: "x", source: "y" } }),
      m,
      media,
    );
    expect(issues.map((i) => i.code)).toEqual(["identity_only"]);
    expect(issues[0]).toMatchObject({ path: "fields" });
    expect(issues[0]?.message).toMatch(/headline.*source/);
  });

  it("must place a picture", () => {
    const empty = piece({ identityOnly: true, fields: {}, media: {} });
    const issues = validatePiece(empty, optionalPicture, media);
    expect(issues.map((i) => i.code)).toEqual(["identity_only"]);
    expect(issues[0]).toMatchObject({ path: "media" });
    const withPicture = piece({ identityOnly: true, fields: {}, media: { portrait: [{ mediaId: "m1" }] } });
    expect(validatePiece(withPicture, optionalPicture, media)).toEqual([]);
  });

  it("are still checked for slots, media and sizes", () => {
    const wrong = piece({
      identityOnly: true,
      fields: {},
      media: { main: [{ mediaId: "nope" }] },
      sizes: ["16:9"],
    });
    expect(codes(wrong)).toEqual(["unknown_media", "size_unsupported"]);
  });

  it("are ordinary pieces when the flag is false", () => {
    expect(codes(piece({ identityOnly: false, fields: {} }))).toEqual(["missing_field"]);
  });
});

describe("countGraphemes", () => {
  it("counts what a reader sees as one character", () => {
    expect(countGraphemes("مَرْحَبًا")).toBe(5);
    expect(countGraphemes("👨‍👩‍👧")).toBe(1);
    expect(countGraphemes("abc")).toBe(3);
  });
});

describe("parseJobSpec", () => {
  const spec = { version: 1, media, pieces: [piece({})] };

  it("accepts a well-formed job", () => {
    expect(parseJobSpec(spec).pieces[0]?.id).toBe("p1");
  });

  it("keeps the flag of an identity-only piece and refuses one that is not true or false", () => {
    const flagged = { ...piece({ fields: {} }), identityOnly: true };
    expect(parseJobSpec({ version: 1, media, pieces: [flagged] }).pieces[0]?.identityOnly).toBe(true);
    expect(parseJobSpec({ version: 1, media, pieces: [piece({})] }).pieces[0]?.identityOnly).toBeUndefined();
    expect(() =>
      parseJobSpec({ version: 1, media, pieces: [{ ...piece({}), identityOnly: "yes" }] }),
    ).toThrow(JobSpecError);
  });

  it("rejects an unknown version", () => {
    expect(() => parseJobSpec({ ...spec, version: 2 })).toThrow(JobSpecError);
  });

  it("rejects duplicate ids", () => {
    expect(() => parseJobSpec({ ...spec, pieces: [piece({}), piece({})] })).toThrow(/duplicate/);
    expect(() => parseJobSpec({ ...spec, media: [media[0], media[0]] })).toThrow(/duplicate/);
  });

  it("rejects a piece with no size, a bad focus or a bad language tag", () => {
    expect(() => parseJobSpec({ ...spec, pieces: [piece({ sizes: [] })] })).toThrow(JobSpecError);
    const focus = { main: [{ mediaId: "m1", focusX: 1.5 }] };
    expect(() => parseJobSpec({ ...spec, pieces: [piece({ media: focus })] })).toThrow(JobSpecError);
    expect(() => parseJobSpec({ ...spec, pieces: [piece({ lang: "not a tag" })] })).toThrow(JobSpecError);
  });

  it("reports each problem with its path", () => {
    try {
      parseJobSpec({ ...spec, pieces: [{ ...piece({}), templateId: 7 }] });
      expect.unreachable();
    } catch (e) {
      expect((e as JobSpecError).issues[0]).toMatch(/pieces\.0\.templateId/);
    }
  });
});
