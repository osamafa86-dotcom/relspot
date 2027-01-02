import { describe, expect, it } from "vitest";
import { ManifestError, parseManifest } from "../src/index.ts";

const f = (key: string) => ({ key, label: "حقل", type: "text", required: true, maxChars: 140 });
const slot = { slot: "main", accepts: ["image"], min: 1, max: 1, fits: ["cover"], defaultFit: "cover" };
const valid = {
  id: "news",
  name: "خبر",
  description: "خبر بصورة واحدة وعنوان",
  version: 1,
  kinds: ["image"],
  sizes: ["9:16", "1:1"],
  fields: [f("headline")],
  media: [slot],
  example: { fields: { headline: "عنوان تجريبي" } },
};
const bad = (patch: object) => () => parseManifest({ ...valid, ...patch });

describe("parseManifest", () => {
  it("accepts a complete manifest", () => {
    const m = parseManifest(valid);
    expect(m.id).toBe("news");
    expect(m.fields[0]).toMatchObject({ key: "headline", type: "text", maxChars: 140 });
    expect(m.media[0]?.defaultFit).toBe("cover");
  });

  it("accepts optional motion durations", () => {
    expect(parseManifest({ ...valid, motion: { inSec: 0.8, outSec: 0.5 } }).motion).toEqual({
      inSec: 0.8,
      outSec: 0.5,
    });
  });

  it("takes a film and a sound of its own where the template moves by itself, and nowhere else", () => {
    const own = { film: { fps: 60, grain: 3 }, sound: { calmFromSec: 3, calmUntilEndSec: 2 } };
    const moving = { media: [{ ...slot, accepts: ["image", "video"] }], kinds: ["video"] };
    const motion = { inSec: 1, outSec: 1, aloneSec: 5 };
    expect(parseManifest({ ...valid, ...moving, ...own, motion })).toMatchObject(own);
    expect(bad(own)).toThrow(/film.*aloneSec[\s\S]*sound.*aloneSec/);
    expect(bad({ ...moving, motion, film: { fps: 120 } })).toThrow(/fps/);
  });

  it("takes a hint for a field, and a field that is the last phrase of another", () => {
    const phrase = { ...f("phrase"), required: false, hint: "الأهم في الخبر", splitFrom: "headline" };
    expect(parseManifest({ ...valid, fields: [f("headline"), phrase] }).fields[1]).toMatchObject({
      hint: "الأهم في الخبر",
      splitFrom: "headline",
    });
    const color = { key: "tint", label: "لون", type: "color", required: false };
    for (const splitFrom of ["phrase", "nothing", "tint"]) {
      expect(bad({ fields: [f("headline"), color, { ...phrase, splitFrom }] })).toThrow(/splitFrom/);
    }
    // Two fields cannot each wait for the other.
    expect(bad({ fields: [{ ...f("headline"), splitFrom: "phrase" }, phrase] })).toThrow(/splitFrom/);
  });

  it("rejects an id that is not a lowercase slug", () => {
    expect(bad({ id: "News!" })).toThrow(ManifestError);
  });

  it("rejects missing or unknown sizes", () => {
    expect(bad({ sizes: [] })).toThrow(ManifestError);
    expect(bad({ sizes: ["3:2"] })).toThrow(ManifestError);
  });

  it("rejects duplicate field keys", () => {
    expect(bad({ fields: [f("headline"), f("headline")] })).toThrow(/duplicate/);
  });

  it("rejects a media slot named like a field, since templates refer to both by name", () => {
    expect(bad({ media: [{ ...slot, slot: "headline" }] })).toThrow(/media\.0\.slot.*field/);
  });

  it("rejects a field key that is not an identifier", () => {
    expect(bad({ fields: [f("Head line")] })).toThrow(ManifestError);
  });

  it("rejects slot counts that cannot be satisfied", () => {
    expect(bad({ media: [{ ...slot, min: 2, max: 1 }] })).toThrow(ManifestError);
    expect(bad({ media: [{ ...slot, max: 11 }] })).toThrow(ManifestError);
  });

  it("rejects a default fit the slot does not allow", () => {
    expect(bad({ media: [{ ...slot, defaultFit: "contain" }] })).toThrow(/defaultFit/);
  });

  it("rejects an enum default that is not one of its options", () => {
    const layout = {
      key: "layout",
      label: "تخطيط",
      type: "enum",
      required: false,
      options: ["a", "b"],
      default: "c",
    };
    expect(bad({ fields: [f("headline"), layout] })).toThrow(/layout/);
  });

  it("rejects an example that does not satisfy the required fields", () => {
    expect(bad({ example: { fields: {} } })).toThrow(/headline/);
  });

  it("reports each problem with its path", () => {
    try {
      parseManifest({ ...valid, name: 5 });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ManifestError);
      expect((e as ManifestError).issues[0]).toMatch(/name/);
    }
  });
});
