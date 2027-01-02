import { copyFile, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { JobSpec, Piece } from "@relspot/core";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { type Brand, BrandError, brandCss, loadBrand, loadJobBrand, logoScale } from "../src/brand.ts";
import { renderJob } from "../src/job-runner.ts";
import type { RenderDeps } from "../src/render-image.ts";
import { makeDeps } from "./helpers/deps.ts";
import { makeJob } from "./helpers/jobs.ts";
import { fixtures, repoBrand, repoTemplates } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

const BLOCKS = path.join(fixtures, "..", "fonts", "blocks.ttf");

let deps: RenderDeps;
let base: Brand;
beforeAll(async () => {
  deps = await makeDeps({ concurrency: 3, roots: [repoTemplates] });
  base = await loadBrand(repoBrand);
});

/** A logo of one colour that fills its file. */
const logo = (file: string, width: number, height: number, background: string): Promise<unknown> =>
  sharp({ create: { width, height, channels: 3, background } })
    .png()
    .toFile(file);

/** Gives a job folder a brand of its own. */
async function giveBrand(
  jobDir: string,
  brand: Record<string, unknown>,
  files: (dir: string) => Promise<unknown> = async () => undefined,
): Promise<string> {
  const dir = path.join(jobDir, "brand");
  await mkdir(dir, { recursive: true });
  await files(dir);
  await writeFile(path.join(dir, "brand.json"), JSON.stringify(brand));
  return dir;
}

const text = (patch: Partial<Piece> = {}): JobSpec => ({
  version: 1,
  media: [],
  pieces: [
    {
      id: "p1",
      templateId: "text",
      fields: { headline: "HEADLINE" },
      media: {},
      sizes: ["1:1"],
      ...patch,
    },
  ],
});

const pixel = async (file: string, left: number, top: number): Promise<number[]> => {
  const { data } = await sharp(file)
    .extract({ left, top, width: 1, height: 1 })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return [...data.subarray(0, 3)];
};
const out = "output/preview/p1-1x1.jpg";

describe("loadJobBrand", () => {
  it("takes what the job's brand says over the built-in, and the rest from the built-in", async () => {
    const dir = await giveBrand(
      await tempDir(),
      { name: "Kuzey", colors: { accent: "#00AA55" }, logo: { file: "logo.png" } },
      (to) => logo(path.join(to, "logo.png"), 400, 400, "#00AA55"),
    );
    const brand = await loadJobBrand(dir, base);
    expect(brand.name).toBe("Kuzey");
    expect(brand.language).toBe(base.language);
    expect(brand.colors).toEqual({ ...base.colors, accent: "#00AA55" });
    expect(brand.fonts).toEqual(base.fonts);
    // One file serves light and dark backgrounds alike, and is found beside the built-in's files.
    expect(brand.logo).toMatchObject({ file: "own/logo.png", fileOnDark: "own/logo.png" });
  });

  it("keeps the built-in logo when the job's brand has none", async () => {
    const dir = await giveBrand(await tempDir(), { name: "Kuzey" });
    expect((await loadJobBrand(dir, base)).logo).toEqual(base.logo);
  });

  it("puts a typeface of its own before the built-in's, which draw what it lacks", async () => {
    const dir = await giveBrand(
      await tempDir(),
      { name: "Kuzey", fonts: { heading: { file: "title.ttf", weight: 800 } } },
      (to) => copyFile(BLOCKS, path.join(to, "title.ttf")),
    );
    const brand = await loadJobBrand(dir, base);
    expect(brand.fonts.heading).toMatchObject({ family: "Own Heading", weight: 800 });
    expect(brand.fonts.body).toEqual(base.fonts.body);
    const css = brandCss(brand);
    expect(css).toContain('src: url("/brand/own/title.ttf") format("truetype");');
    expect(css).toMatch(
      /--font-heading: "Own Heading", "Sofia Sans", "IBM Plex Sans Arabic", "Archivo", "Noto Color Emoji";/,
    );
    expect(css).toMatch(/--font-body: "Sofia Sans", "IBM Plex Sans Arabic"/);
  });

  it.each([
    ["a file that is not there", { name: "K", logo: { file: "logo.png" } }, "does not exist"],
    ["a file of another folder", { name: "K", logo: { file: "../logo.png" } }, "logo.file"],
    ["a colour that is none", { name: "K", colors: { accent: "red" } }, "colors.accent"],
    ["something nobody knows", { name: "K", shadow: 1 }, "shadow"],
    ["a file that is no typeface's", { name: "K", fonts: { body: { file: "a.txt" } } }, "fonts.body.file"],
  ])("refuses %s, by name", async (_, brand, said) => {
    const dir = await giveBrand(await tempDir(), brand);
    await expect(loadJobBrand(dir, base)).rejects.toThrow(said);
    await expect(loadJobBrand(dir, base)).rejects.toThrow(BrandError);
  });

  it("refuses a link and a logo that is no picture", async () => {
    const linked = await giveBrand(await tempDir(), { name: "K", logo: { file: "logo.png" } }, (to) =>
      symlink(path.join(repoBrand, "logo.svg"), path.join(to, "logo.png")),
    );
    await expect(loadJobBrand(linked, base)).rejects.toThrow("plain file");
    const broken = await giveBrand(await tempDir(), { name: "K", logo: { file: "logo.png" } }, (to) =>
      writeFile(path.join(to, "logo.png"), "no picture"),
    );
    await expect(loadJobBrand(broken, base)).rejects.toThrow("logo.png");
  });
});

describe("the size a logo is drawn at", () => {
  it("is the templates' own for the shape they were written for", () => {
    expect(logoScale(2348, 1194)).toBe(1);
    expect(brandCss(base)).not.toContain("--logo-scale");
  });

  it("gives other shapes about the same area, within bounds of height and width", () => {
    const shape = 2348 / 1194;
    /** Width and height against the built-in logo's. */
    const drawn = (width: number, height: number): [number, number] => {
      const scale = logoScale(width, height);
      return [scale, (scale * shape) / (width / height)];
    };
    const [, square] = drawn(500, 500);
    expect(square).toBeGreaterThan(1.2);
    expect(square).toBeLessThanOrEqual(1.35);
    const [, tall] = drawn(300, 900);
    expect(tall).toBeCloseTo(1.35, 2);
    const [wide, low] = drawn(900, 300);
    expect(wide * low).toBeCloseTo(1, 2);
    expect(drawn(5000, 200)[0]).toBe(2.4);
  });
});

describe("a job's own brand", () => {
  it("is what the job is drawn with, and no other job", async () => {
    const own = await makeJob(text());
    await giveBrand(
      own,
      {
        name: "Kuzey",
        colors: { primary: "#004400", accent: "#00FF00" },
        logo: { file: "logo.png" },
      },
      (to) => logo(path.join(to, "logo.png"), 500, 500, "#0000FF"),
    );
    const plain = await makeJob(text());
    const [first, second] = await Promise.all([
      renderJob(deps, own, { quality: "preview" }),
      renderJob(deps, plain, { quality: "preview" }),
    ]);
    expect(first.failures).toEqual([]);
    expect(second.failures).toEqual([]);
    // In the middle of the logo's place: the own logo is blue all over.
    const [red, green, blue] = await pixel(path.join(own, out), 130, 130);
    expect(blue).toBeGreaterThan(200);
    expect((red ?? 255) + (green ?? 255)).toBeLessThan(80);
    const builtin = await pixel(path.join(plain, out), 130, 130);
    expect(Math.abs((builtin[2] ?? 0) - (builtin[0] ?? 0))).toBeLessThan(60);
  });

  it("draws Arabic with the built-in's letters when its typeface has none", async () => {
    const dir = await makeJob(text({ fields: { headline: "HEADLINE خبر عاجل" } }));
    await giveBrand(dir, { name: "Kuzey", fonts: { heading: { file: "title.ttf" } } }, (to) =>
      copyFile(BLOCKS, path.join(to, "title.ttf")),
    );
    const result = await renderJob(deps, dir, { quality: "preview" });
    expect(result.failures).toEqual([]);
    const plain = await makeJob(text({ fields: { headline: "HEADLINE خبر عاجل" } }));
    await renderJob(deps, plain, { quality: "preview" });
    /** How much of the picture is bright: the own typeface draws every letter as a full block. */
    const bright = async (folder: string): Promise<number> =>
      (await sharp(path.join(folder, out)).greyscale().threshold(200).stats()).channels[0]?.mean ?? 0;
    expect(await bright(dir)).toBeGreaterThan((await bright(plain)) * 1.1);
  });

  // Most Arabic typefaces ask for lines of 1.5 to 1.9 times their size, and this is one of them.
  it("sets a typeface made for high lines on the lines the templates were drawn with", async () => {
    const word = "الانتخابات";
    const spec: JobSpec = {
      version: 1,
      media: [{ id: "m1", kind: "image", file: "m1.jpg" }],
      pieces: [
        { id: "p1", templateId: "text", fields: { headline: word }, media: {}, sizes: ["1:1"] },
        {
          id: "p2",
          templateId: "news",
          fields: {
            category: "محليات",
            headline: "افتتاح خط القطار الجديد بين المركز والمطار",
            highlight: word,
          },
          media: { main: [{ mediaId: "m1" }] },
          sizes: ["4:5", "16:9"],
        },
        {
          id: "p3",
          templateId: "quote",
          fields: { quote: "افتتاح خط القطار الجديد بين المركز والمطار", speaker: word },
          media: {},
          sizes: ["9:16"],
        },
      ],
    };
    const own = await makeJob(spec);
    const face = { file: "title.woff2", weight: 700 };
    await giveBrand(own, { name: "Kuzey", fonts: { heading: face, body: face } }, (to) =>
      copyFile(path.join(repoBrand, "fonts", "ibm-plex-sans-arabic-700.woff2"), path.join(to, face.file)),
    );
    const plain = await makeJob(spec);
    const [drawn, builtin] = await Promise.all([
      renderJob(deps, own, { quality: "preview" }),
      renderJob(deps, plain, { quality: "preview" }),
    ]);
    expect(builtin.failures).toEqual([]);
    expect(drawn.failures).toEqual([]);
    // The built-in brand draws Arabic with the same file, so the word stands where it stood.
    const [here, there] = await Promise.all(
      [own, plain].map((dir) => sharp(path.join(dir, out)).greyscale().raw().toBuffer()),
    );
    if (here === undefined || there === undefined) throw new Error("no picture");
    const apart = here.reduce(
      (count, value, at) => count + (Math.abs(value - (there[at] ?? 0)) > 60 ? 1 : 0),
      0,
    );
    expect(apart / here.length).toBeLessThan(0.002);
  });

  it("fails every piece by name when it cannot be used", async () => {
    const dir = await makeJob(text({ sizes: ["1:1", "9:16"] }));
    await giveBrand(dir, { name: "Kuzey", logo: { file: "gone.png" } });
    const result = await renderJob(deps, dir, { quality: "preview" });
    expect(result.ok).toBe(false);
    expect(result.failures).toMatchObject([{ pieceId: "p1", code: "invalid_brand" }]);
    expect(result.failures[0]?.message).toContain("gone.png");
  });

  it("is part of what a clip was made from: the final is not taken from another brand's preview", async () => {
    const spec: JobSpec = {
      version: 1,
      media: [{ id: "v1", kind: "video", file: "v1.mp4" }],
      pieces: [
        {
          id: "p1",
          templateId: "frame",
          fields: {},
          media: { main: [{ mediaId: "v1" }] },
          sizes: ["1:1"],
        },
      ],
    };
    const small = await makeDeps({
      roots: [repoTemplates],
      env: { RELSPOT_VIDEO_PREVIEW_SCALE: "1", RELSPOT_VIDEO_PREVIEW_MAX_FPS: "60" },
    });
    const same = { preset: small.config.video.preset, crf: small.config.video.crf };
    small.config.video.previewPreset = same.preset;
    small.config.video.previewCrf = same.crf;
    small.config.video.previewMaxFps = small.config.video.maxFps;
    small.config.video.scale = 1;
    const dir = await makeJob(spec, { clip: { seconds: 1 } });
    const drawn = async (quality: "preview" | "final"): Promise<number | undefined> => {
      const result = await renderJob(small, dir, { quality });
      expect(result.failures).toEqual([]);
      return result.outputs.find((output) => output.kind === "video")?.took?.drawSec;
    };
    await giveBrand(dir, { name: "Kuzey", colors: { accent: "#00FF00" } });
    await drawn("preview");
    expect(await drawn("final")).toBe(0);
    await giveBrand(dir, { name: "Kuzey", colors: { accent: "#0000FF" } });
    expect(await drawn("final")).toBeGreaterThan(0);
    await rm(path.join(dir, "brand"), { recursive: true });
    expect(await drawn("final")).toBeGreaterThan(0);
  });
});
