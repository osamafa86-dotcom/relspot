import { expect, it } from "vitest";
import { SIZE_IDS, SIZES } from "../src/index.ts";

it("defines the four output sizes in base CSS pixels", () => {
  expect(SIZE_IDS).toEqual(["9:16", "1:1", "4:5", "16:9"]);
  expect(SIZES["9:16"]).toEqual({ width: 1080, height: 1920, slug: "9x16" });
  expect(SIZES["1:1"]).toEqual({ width: 1080, height: 1080, slug: "1x1" });
  expect(SIZES["4:5"]).toEqual({ width: 1080, height: 1350, slug: "4x5" });
  expect(SIZES["16:9"]).toEqual({ width: 1920, height: 1080, slug: "16x9" });
});
