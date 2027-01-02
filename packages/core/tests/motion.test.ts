import { expect, it } from "vitest";
import { ManifestError, motionForm, parseManifest, playedSec, playsAloneSec } from "../src/index.ts";

const news = { inSec: 2.3, outSec: 3.9, fullSec: 12 };

it("plays everything when a template says nothing about its motion", () => {
  expect(motionForm(undefined, 5)).toBe("full");
});

it("stays still in a clip shorter than the entrance", () => {
  expect(motionForm(news, 1)).toBe("still");
  expect(motionForm({ inSec: 0.5, outSec: 0 }, 0.4)).toBe("still");
});

it("plays the entrance only when the exit does not fit after it", () => {
  expect(motionForm(news, 2.3)).toBe("brief");
  expect(motionForm(news, 6.19)).toBe("brief");
});

it("plays entrance and exit when the middle does not fit", () => {
  expect(motionForm(news, 6.2)).toBe("short");
  expect(motionForm(news, 11.9)).toBe("short");
});

it("plays everything from the full length on", () => {
  expect(motionForm(news, 12)).toBe("full");
  expect(motionForm(news, 600)).toBe("full");
});

it("has nothing between brief and full without a full length", () => {
  expect(motionForm({ inSec: 0.5, outSec: 0 }, 0.5)).toBe("full");
  expect(motionForm({ inSec: 0.5, outSec: 0.3 }, 0.6)).toBe("brief");
  expect(motionForm({ inSec: 0.5, outSec: 0.3 }, 0.8)).toBe("full");
});

const manifest = (motion: unknown): unknown => ({
  id: "moving",
  name: "قالب",
  description: "قالب يتحرك فوق المقطع",
  version: 1,
  kinds: ["video"],
  sizes: ["9:16"],
  fields: [],
  media: [],
  motion,
  example: { fields: {} },
});

it("takes a full length in a manifest", () => {
  expect(parseManifest(manifest(news)).motion).toEqual(news);
});

it("refuses a full length that entrance and exit do not fit in", () => {
  expect(() => parseManifest(manifest({ inSec: 2, outSec: 3, fullSec: 4 }))).toThrow(ManifestError);
  expect(() => parseManifest(manifest({ inSec: 2, outSec: 3, fullSec: 4 }))).toThrow(/fullSec/);
});

const closing = { inSec: 3, outSec: 5, fullSec: 12, tailSec: 3.5 };

it("runs past the clip's end by the tail, so that the end covers nothing of the footage", () => {
  expect(playedSec(closing, 20)).toBe(23.5);
  expect(playedSec(closing, 5.8)).toBeCloseTo(9.3, 9);
});

it("gives a very short clip the time the entrance and the end need", () => {
  expect(playedSec(closing, 1)).toBe(8);
  expect(playedSec(closing, 4.4)).toBe(8);
});

const alone = { ...closing, aloneSec: 9 };

it("plays by itself as long as it says, and longer for a text that takes longer to read", () => {
  expect(playsAloneSec(alone, 0)).toBe(9);
  expect(playsAloneSec(alone, 100)).toBe(9);
  expect(playsAloneSec(alone, 145)).toBeCloseTo(12, 9);
  expect(playsAloneSec(closing, 40)).toBeUndefined();
  expect(playsAloneSec(undefined, 40)).toBeUndefined();
});

it("takes a template that plays by itself only when it has the time and a place for a clip", () => {
  const slot = { slot: "main", accepts: ["image", "video"], min: 0, max: 1 };
  const fits = { fits: ["cover"], defaultFit: "cover" };
  const moving = (motion: unknown, accepts = slot.accepts): unknown => ({
    ...(manifest(motion) as object),
    kinds: accepts,
    media: [{ ...slot, ...fits, accepts }],
  });
  expect(parseManifest(moving(alone)).motion).toEqual(alone);
  expect(() => parseManifest(moving({ ...alone, aloneSec: 7 }))).toThrow(/aloneSec/);
  expect(() => parseManifest(moving(alone, ["image"]))).toThrow(/aloneSec/);
});

it("is as long as the clip for a template without a tail", () => {
  expect(playedSec(news, 5)).toBe(5);
  expect(playedSec(undefined, 5)).toBe(5);
});

it("takes a tail in a manifest, and refuses one that is negative", () => {
  expect(parseManifest(manifest(closing)).motion).toEqual(closing);
  expect(() => parseManifest(manifest({ ...closing, tailSec: -1 }))).toThrow(/tailSec/);
});

it("has nothing after footage that was made as long as the design plays", () => {
  const closing = { inSec: 4.5, outSec: 3.5, tailSec: 3.5 };
  expect(playedSec(closing, 9.6, true)).toBe(9.6);
  expect(playedSec(closing, 2, true)).toBe(8);
  expect(playedSec(undefined, 2, true)).toBe(2);
});
