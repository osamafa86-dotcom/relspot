import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { type KitFile, type KitReading, readKit } from "../src/kit.ts";
import type { RenderDeps } from "../src/render-image.ts";
import { makeDeps } from "./helpers/deps.ts";
import { fixtures, repoBrand } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

let deps: RenderDeps;
beforeAll(async () => {
  deps = await makeDeps();
});

const svg = (width: number, height: number, body: string): Buffer =>
  Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${body}</svg>`);

/** Reads files that lie in the input folder of a job, as an admin's would. */
async function read(
  files: Record<string, Buffer | string>,
  kinds: Record<string, "picture" | "font"> = {},
): Promise<{ dir: string; kit: Record<string, KitReading> }> {
  const dir = await tempDir("relspot-kit-");
  await mkdir(path.join(dir, "input"));
  const asked: KitFile[] = [];
  for (const [file, content] of Object.entries(files)) {
    const to = path.join(dir, "input", file);
    if (typeof content === "string") await copyFile(content, to);
    else await writeFile(to, content);
    const id = path.parse(file).name;
    asked.push({ id, kind: kinds[id] ?? "picture", file });
  }
  const readings = await readKit(deps, dir, asked);
  expect(readings.map((one) => one.id)).toEqual(asked.map((one) => one.id));
  return { dir, kit: Object.fromEntries(readings.map((one) => [one.id, one])) };
}

const picture = (reading: KitReading | undefined): Extract<KitReading, { kind: "picture" }> => {
  if (reading?.ok !== true || reading.kind !== "picture") throw new Error(JSON.stringify(reading));
  return reading;
};

describe("a logo", () => {
  it("is cut to its shape, and its colours are measured", async () => {
    const wide = svg(
      1000,
      1000,
      '<rect x="200" y="400" width="600" height="200" fill="#C8102E"/><rect x="200" y="400" width="150" height="200" fill="#FFFFFF"/>',
    );
    const { dir, kit } = await read({ "logo.png": await sharp(wide).png().toBuffer() });
    const logo = picture(kit.logo);
    expect(logo).toMatchObject({ width: 1000, height: 1000, transparent: true, tone: "mixed", plain: false });
    expect(logo.colors).toEqual([
      { hex: "#C8102E", share: expect.closeTo(0.75, 1) },
      { hex: "#FFFFFF", share: expect.closeTo(0.25, 1) },
    ]);
    const cut = await sharp(path.join(dir, logo.logo)).metadata();
    expect(Math.abs((cut.width ?? 0) - 600)).toBeLessThanOrEqual(4);
    expect(Math.abs((cut.height ?? 0) - 200)).toBeLessThanOrEqual(4);
    expect(cut.hasAlpha).toBe(true);
    expect((await sharp(path.join(dir, logo.snapshot)).metadata()).format).toBe("jpeg");
  });

  it("of one dark colour has a white copy, for dark backgrounds", async () => {
    const dark = svg(400, 200, '<circle cx="100" cy="100" r="90" fill="#101820"/>');
    const { dir, kit } = await read({ "logo.png": await sharp(dark).png().toBuffer() });
    const logo = picture(kit.logo);
    expect(logo).toMatchObject({ tone: "dark", plain: true });
    const white = sharp(path.join(dir, logo.white ?? ""));
    const { data, info } = await white.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const at = (x: number, y: number): number[] => [
      ...data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4),
    ];
    expect(at(Math.floor(info.width / 2), Math.floor(info.height / 2))).toEqual([255, 255, 255, 255]);
    expect(at(1, 1)[3]).toBe(0);
  });

  it("on a background of its own says so, and is left as it came", async () => {
    const white = await sharp({ create: { width: 600, height: 300, channels: 3, background: "#ffffff" } })
      .composite([{ input: svg(200, 100, '<rect width="200" height="100" fill="#0057B8"/>') }])
      .jpeg()
      .toBuffer();
    const { dir, kit } = await read({ "logo.jpg": white });
    const logo = picture(kit.logo);
    expect(logo.transparent).toBe(false);
    expect(logo.white).toBeUndefined();
    expect(await sharp(path.join(dir, logo.logo)).metadata()).toMatchObject({ width: 600, height: 300 });
  });

  it("drawn in lines is made as large as it can be needed", async () => {
    const { dir, kit } = await read({
      "logo.svg": svg(60, 30, '<rect width="60" height="30" rx="8" fill="#0057B8"/>'),
    });
    const logo = picture(kit.logo);
    expect(logo).toMatchObject({ transparent: true, plain: true });
    expect((await sharp(path.join(dir, logo.logo)).metadata()).width).toBeGreaterThan(2000);
  });

  it("that is no picture is told of, and the other files are read", async () => {
    const { kit } = await read({
      "broken.png": Buffer.from("no picture"),
      "logo.png": await sharp(svg(90, 90, '<circle cx="45" cy="45" r="40" fill="#0057B8"/>'))
        .png()
        .toBuffer(),
    });
    expect(kit.broken).toMatchObject({ ok: false, message: expect.stringContaining("broken.png") });
    expect(kit.logo?.ok).toBe(true);
  });
});

describe("a font file", () => {
  it("is known by its family and by the letters it has", async () => {
    const fonts = path.join(repoBrand, "fonts");
    const { kit } = await read(
      {
        "blocks.ttf": path.join(fixtures, "..", "fonts", "blocks.ttf"),
        "arabic.woff2": path.join(fonts, "ibm-plex-sans-arabic-700.woff2"),
      },
      { blocks: "font", arabic: "font" },
    );
    expect(kit.blocks).toEqual({
      id: "blocks",
      ok: true,
      kind: "font",
      family: "Relspot Blocks",
      latin: true,
      turkish: false,
      arabic: false,
    });
    expect(kit.arabic).toMatchObject({ ok: true, arabic: true });
  });

  it("that holds no typeface is refused, by name", async () => {
    const { kit } = await read({ "title.ttf": Buffer.from("no typeface") }, { title: "font" });
    expect(kit.title).toMatchObject({ ok: false, message: expect.stringContaining("title.ttf") });
  });
});
