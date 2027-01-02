import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { layOutBrand } from "../src/outlets/kit.ts";
import { plainProfile } from "../src/outlets/profile.ts";
import { Store } from "../src/store/store.ts";
import { addNorth } from "./helpers/outlets.ts";
import { tempDir } from "./helpers/temp.ts";

function opened(): Store {
  const store = new Store(":memory:");
  onTestFinished(() => store.close());
  return store;
}

describe("an outlet's brand in a request's folder", () => {
  it("is what it sets, with its files beside it", async () => {
    const store = opened();
    const outlet = store.addOutlet(
      {
        profile: {
          ...addNorth(store).profile,
          language: "ar",
          fonts: { heading: { file: "heading.ttf", weight: 800 }, body: null },
        },
        files: {
          "logo.png": Buffer.from("light"),
          "logo-on-dark.png": Buffer.from("dark"),
          "heading.ttf": Buffer.from("font"),
        },
        by: 1,
      },
      1,
    );
    const dir = await tempDir();
    await layOutBrand(dir, outlet, (sha) => store.outletFile(sha));
    await layOutBrand(dir, outlet, (sha) => store.outletFile(sha));
    expect(readdirSync(dir)).toEqual(["brand"]);
    const brand = path.join(dir, "brand");
    expect(readdirSync(brand).sort()).toEqual(["brand.json", "heading.ttf", "logo-on-dark.png", "logo.png"]);
    expect(JSON.parse(readFileSync(path.join(brand, "brand.json"), "utf8"))).toEqual({
      name: "الشمال بوست",
      language: "ar",
      colors: { primary: "#062B1C", accent: "#0A7A4B" },
      fonts: { heading: { file: "heading.ttf", weight: 800 } },
      logo: { file: "logo.png", fileOnDark: "logo-on-dark.png" },
    });
    expect(readFileSync(path.join(brand, "logo-on-dark.png"), "utf8")).toBe("dark");
  });

  it("is not there for an outlet that sets no shape, and goes when the request changes to one", async () => {
    const store = opened();
    const plain = store.addOutlet({ profile: plainProfile("البوت"), files: {}, builtin: true, by: null }, 1);
    const dir = await tempDir();
    await mkdir(path.join(dir, "input"));
    const read = (sha: string) => store.outletFile(sha);
    await layOutBrand(dir, addNorth(store), read);
    expect(existsSync(path.join(dir, "brand", "logo.png"))).toBe(true);
    await layOutBrand(dir, plain, read);
    expect(readdirSync(dir)).toEqual(["input"]);
    await layOutBrand(dir, undefined, read);
    expect(readdirSync(dir)).toEqual(["input"]);
  });
});
