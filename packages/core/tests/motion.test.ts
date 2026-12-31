import { expect, it } from "vitest";
import { ManifestError, motionForm, parseManifest } from "../src/index.ts";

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
