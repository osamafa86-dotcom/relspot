import { expect, it } from "vitest";
import { buildVersion } from "../src/index.ts";

it("is the package's version when the image was not built from a commit", () => {
  expect(buildVersion("0.1.0", {})).toBe("0.1.0");
});

it("carries the commit the image was built from", () => {
  expect(buildVersion("0.1.0", { RELSPOT_BUILD: "abc1234" })).toBe("0.1.0+abc1234");
});

it("ignores a blank build", () => {
  expect(buildVersion("0.1.0", { RELSPOT_BUILD: "  " })).toBe("0.1.0");
});
