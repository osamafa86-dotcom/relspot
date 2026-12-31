import { cp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BrandError, brandCss, loadBrand } from "../src/brand.ts";
import { repoBrand } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

// biome-ignore lint/suspicious/noExplicitAny: the tests edit raw brand.json on purpose
type RawBrand = any;

/** A copy of the repository's brand with brand.json edited by `change`. */
async function brandWith(change: (raw: RawBrand) => void): Promise<string> {
  const dir = await tempDir();
  await cp(repoBrand, dir, { recursive: true });
  const file = path.join(dir, "brand.json");
  const raw = JSON.parse(await readFile(file, "utf8"));
  change(raw);
  await writeFile(file, JSON.stringify(raw));
  return dir;
}
const rejects = (dir: Promise<string>) => expect(dir.then(loadBrand)).rejects.toThrow(BrandError);

describe("loadBrand", () => {
  it("loads the repository's brand", async () => {
    const brand = await loadBrand(repoBrand);
    expect(brand.name).toBe("saf_ post");
    expect(brand.language).toBe("tr");
    expect(brand.colors.accent).toBe("#F64B30");
    expect(brand.fonts.heading).toMatchObject({ family: "Sofia Sans", weight: 900, stretch: "62%" });
    expect(brand.fonts.body).toMatchObject({ family: "Sofia Sans", weight: 550, stretch: "100%" });
    expect(brand.fonts.fallbacks.map((f) => f.family)).toEqual([
      "IBM Plex Sans Arabic",
      "Archivo",
      "Noto Color Emoji",
    ]);
    expect(brand.logo).toEqual({ file: "logo.svg", fileOnDark: "logo-on-dark.svg" });
  });

  it("fills in the usual weight and width when a font role leaves them out", async () => {
    const brand = await loadBrand(
      await brandWith((raw) => {
        for (const role of [raw.fonts.heading, raw.fonts.body]) {
          delete role.weight;
          delete role.stretch;
        }
      }),
    );
    expect(brand.fonts.heading).toMatchObject({ weight: 700, stretch: "100%" });
    expect(brand.fonts.body).toMatchObject({ weight: 400, stretch: "100%" });
  });

  it("accepts colours written as #RRGGBB only", async () => {
    await rejects(brandWith((raw) => (raw.colors.primary = "red")));
    await rejects(brandWith((raw) => (raw.colors.primary = "#FFF")));
    await rejects(brandWith((raw) => delete raw.colors.onAccent));
  });

  it("refuses a font file outside the brand folder", async () => {
    await rejects(brandWith((raw) => (raw.fonts.heading.faces[0].file = "../x.woff2")));
    await rejects(brandWith((raw) => (raw.fonts.heading.faces[0].file = "/etc/x.woff2")));
  });

  it("refuses a font file that is a link", async () => {
    const dir = await brandWith(() => {});
    const font = path.join(dir, "fonts", "archivo-latin.woff2");
    await rm(font);
    await symlink(path.join(repoBrand, "fonts", "archivo-latin.woff2"), font);
    await expect(loadBrand(dir)).rejects.toThrow(BrandError);
  });

  it("refuses a font that is not a .woff2 file", async () => {
    await rejects(brandWith((raw) => (raw.fonts.body.faces[0].file = "brand.json")));
  });

  it("refuses a logo file that does not exist", async () => {
    await rejects(brandWith((raw) => (raw.logo.file = "missing.svg")));
    await rejects(brandWith((raw) => (raw.logo.fileOnDark = "missing.png")));
  });

  it("refuses values that would break out of the stylesheet", async () => {
    await rejects(brandWith((raw) => (raw.fonts.heading.family = 'A"; } body { display: none')));
    await rejects(brandWith((raw) => (raw.fonts.heading.faces[0].unicodeRange = "U+20; } * { color: red")));
    await rejects(brandWith((raw) => (raw.fonts.heading.stretch = "62%; color: red")));
    await rejects(brandWith((raw) => (raw.fonts.heading.faces[0].weight = "100 900; x")));
  });

  it("refuses an unknown setting and a malformed language", async () => {
    await rejects(brandWith((raw) => (raw.colours = {})));
    await rejects(brandWith((raw) => (raw.language = "turkish language")));
  });

  it("reports a missing or unreadable brand.json as a brand problem", async () => {
    await expect(loadBrand(await tempDir())).rejects.toThrow(BrandError);
    const dir = await tempDir();
    await writeFile(path.join(dir, "brand.json"), "{ not json");
    await expect(loadBrand(dir)).rejects.toThrow(BrandError);
  });
});

describe("brandCss", () => {
  it("exposes the colours as variables", async () => {
    const css = brandCss(await loadBrand(repoBrand));
    expect(css).toContain("--brand-primary: #111111;");
    expect(css).toContain("--brand-on-primary: #FFFFFF;");
    expect(css).toContain("--brand-accent: #F64B30;");
    expect(css).toContain("--brand-on-accent: #FFFFFF;");
    expect(css).toContain("--brand-muted: #6B6B6B;");
  });

  it("puts the fallback families after the main one in both font stacks", async () => {
    const css = brandCss(await loadBrand(repoBrand));
    expect(css).toContain(
      '--font-heading: "Sofia Sans", "IBM Plex Sans Arabic", "Archivo", "Noto Color Emoji";',
    );
    expect(css).toContain(
      '--font-body: "Sofia Sans", "IBM Plex Sans Arabic", "Archivo", "Noto Color Emoji";',
    );
  });

  it("exposes each role's weight and width", async () => {
    const css = brandCss(await loadBrand(repoBrand));
    expect(css).toContain("--font-heading-weight: 900;");
    expect(css).toContain("--font-heading-stretch: 62%;");
    expect(css).toContain("--font-body-weight: 550;");
    expect(css).toContain("--font-body-stretch: 100%;");
  });

  it("draws a face at the scale and with the line metrics the brand gives it", async () => {
    const css = brandCss(await loadBrand(repoBrand));
    const rules = css.split("\n\n").filter((rule) => rule.startsWith("@font-face"));
    const own = rules.filter((rule) => rule.includes('font-family: "Sofia Sans";'));
    expect(own).toHaveLength(9);
    for (const rule of own) {
      expect(rule).toContain("size-adjust: 109.8%;");
      expect(rule).toContain("ascent-override: 80%;");
      expect(rule).toContain("descent-override: 19.1%;");
    }
    for (const rule of rules.filter((rule) => !own.includes(rule)))
      expect(rule).not.toMatch(/size-adjust|override/);
  });

  it("refuses a scale that is not a plain percentage", async () => {
    await rejects(
      brandWith((raw) => {
        raw.fonts.heading.faces[0].sizeAdjust = "109%; } body { color: red";
      }),
    );
  });

  it("declares each font file once, served from /brand/", async () => {
    const brand = await loadBrand(repoBrand);
    const css = brandCss(brand);
    const families = [brand.fonts.heading, brand.fonts.body, ...brand.fonts.fallbacks];
    const distinct = new Set(families.flatMap((f) => f.faces.map((face) => `${f.family}|${face.file}`)));
    expect(distinct.size).toBe(16);
    expect(css.match(/@font-face/g)).toHaveLength(distinct.size);
    expect(css).toMatch(/url\("\/brand\/fonts\/[^"]+\.woff2"\) format\("woff2"\)/);
    expect(css).toContain('url("/brand/fonts/noto-color-emoji.woff2")');
  });

  it("carries the character ranges and the variable font's weight and width ranges", async () => {
    const css = brandCss(await loadBrand(repoBrand));
    expect(css).toContain("unicode-range: U+D, U+20-7E");
    expect(css).toContain("font-weight: 100 900;");
    expect(css).toContain("font-stretch: 62% 125%;");
    expect(css).toContain("font-weight: 700;");
  });
});
