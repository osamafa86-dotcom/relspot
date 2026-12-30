import { execFile, spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { inspectImage, MediaError, type MediaLimits, prepareImage } from "../src/media.ts";
import { makeImage } from "./helpers/images.ts";
import { tempDir } from "./helpers/temp.ts";

const run = promisify(execFile);
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
/** Whether libheif's command line decoder is installed here, under either of its names. */
const heifTool = ["heif-dec", "heif-convert"].some(
  (tool) => spawnSync(tool, ["--version"]).error === undefined,
);
let jobDir: string;
const inp = (name: string) => path.join(jobDir, "input", name);
const LIMITS: MediaLimits = { maxEdge: 8192, maxPixels: 268_402_689, timeoutMs: 120_000 };
const prep = (file: string, limits: Partial<MediaLimits> = {}, id = "m1") =>
  prepareImage({ id, kind: "image", file }, jobDir, { ...LIMITS, ...limits });
const code = (file: string) =>
  prep(file).then(
    () => "ok",
    (e: unknown) => (e instanceof MediaError ? e.code : `not a MediaError: ${e}`),
  );
/** The colour of the pixel a quarter of the way in from the top left. */
async function topLeft(file: string): Promise<number[]> {
  const { data, info } = await sharp(file).raw().toBuffer({ resolveWithObject: true });
  const at = (Math.floor(info.height / 4) * info.width + Math.floor(info.width / 4)) * info.channels;
  return [...data.subarray(at, at + 3)];
}
/** The same pixel as the file stores it, with no colour profile applied. */
async function storedTopLeft(file: string): Promise<number[]> {
  const args = [
    "-v",
    "error",
    "-i",
    file,
    "-vf",
    "scale=1:1:flags=neighbor",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
    "-",
  ];
  const { stdout } = await run("ffmpeg", args, { encoding: "buffer" });
  return [...stdout.subarray(0, 3)];
}
const near = (actual: number[], expected: number[], within: number) =>
  actual.every((value, i) => Math.abs(value - (expected[i] ?? 0)) <= within);

beforeAll(async () => {
  jobDir = await tempDir();
  await mkdir(path.join(jobDir, "input"));
});

describe("prepareImage", () => {
  it("turns a sideways photo upright", async () => {
    await makeImage(inp("rot.jpg"), 400, 200, { orientation: 6 });
    const out = await prep("rot.jpg");
    expect(out).toMatchObject({ id: "m1", kind: "image", width: 200, height: 400 });
    // Orientation 6 means "turn a quarter clockwise": the stored bottom-left (blue) ends up top-left.
    expect(near(await topLeft(out.file), [0, 0, 255], 12)).toBe(true);
    expect((await sharp(out.file).metadata()).orientation).toBeUndefined();
  });

  it("converts a wide-gamut photo to sRGB rather than relabelling it", async () => {
    const red = {
      create: { width: 64, height: 64, channels: 3 as const, background: { r: 255, g: 0, b: 0 } },
    };
    await sharp(red)
      .withIccProfile("p3")
      .jpeg({ quality: 100, chromaSubsampling: "4:4:4" })
      .toFile(inp("p3.jpg"));
    // Stored in Display P3, sRGB red is a duller number; reading it as sRGB would wash the picture out.
    expect(near(await storedTopLeft(inp("p3.jpg")), [255, 0, 0], 12)).toBe(false);
    const out = await prep("p3.jpg");
    expect((await sharp(out.file).metadata()).space).toBe("srgb");
    expect(near(await topLeft(out.file), [255, 0, 0], 12)).toBe(true);
  });

  it("converts a print (CMYK) picture to sRGB", async () => {
    const red = {
      create: { width: 64, height: 64, channels: 3 as const, background: { r: 255, g: 0, b: 0 } },
    };
    await sharp(red).toColourspace("cmyk").jpeg({ quality: 100 }).toFile(inp("cmyk.jpg"));
    expect((await sharp(inp("cmyk.jpg")).metadata()).space).toBe("cmyk");
    const out = await prep("cmyk.jpg");
    const meta = await sharp(out.file).metadata();
    expect(meta.space).toBe("srgb");
    expect(meta.channels).toBe(3);
    const [r = 0, g = 0, b = 0] = await topLeft(out.file);
    expect(r).toBeGreaterThan(200);
    expect(g).toBeLessThan(80);
    expect(b).toBeLessThan(80);
  });

  it("reduces an oversize picture to the largest edge allowed and keeps its shape", async () => {
    await makeImage(inp("huge.jpg"), 10000, 5000);
    expect(await prep("huge.jpg")).toMatchObject({ width: 8192, height: 4096 });
    expect(await prep("huge.jpg", { maxEdge: 1000 })).toMatchObject({ width: 1000, height: 500 });
  });

  it("never enlarges a small picture", async () => {
    await makeImage(inp("small.jpg"), 300, 200);
    expect(await prep("small.jpg")).toMatchObject({ width: 300, height: 200 });
  });

  it("keeps transparency", async () => {
    await makeImage(inp("a.png"), 100, 100, { alpha: true });
    const out = await prep("a.png");
    expect(path.extname(out.file)).toBe(".png");
    expect((await sharp(out.file).metadata()).hasAlpha).toBe(true);
  });

  it("writes into work/, named after the media id, and leaves the input alone", async () => {
    await makeImage(inp("small2.jpg"), 300, 200);
    const out = await prep("small2.jpg", {}, "photo-2");
    expect(out.file).toBe(path.join(jobDir, "work", "photo-2.jpg"));
    expect((await sharp(inp("small2.jpg")).metadata()).width).toBe(300);
  });

  it("reads a format only ffmpeg knows", async () => {
    await run("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=64x64",
      "-frames:v",
      "1",
      inp("x.bmp"),
    ]);
    const out = await prep("x.bmp");
    expect(out).toMatchObject({ width: 64, height: 64 });
    expect(near(await topLeft(out.file), [255, 0, 0], 12)).toBe(true);
  });

  it.skipIf(!heifTool)("reads a tiled HEIC whole", async () => {
    // Named as a JPEG: what a file is shows in its content, not in its name.
    await copyFile(path.join(FIXTURES, "tiled.heic"), inp("IMG_0001.jpg"));
    const out = await prep("IMG_0001.jpg");
    expect([out.width, out.height]).toEqual([512, 512]);
    const { data, info } = await sharp(out.file).raw().toBuffer({ resolveWithObject: true });
    const at = (x: number, y: number): number[] => {
      const start = (y * info.width + x) * info.channels;
      return [...data.subarray(start, start + 3)];
    };
    expect(near(at(128, 128), [220, 40, 40], 12)).toBe(true);
    expect(near(at(384, 128), [40, 180, 60], 12)).toBe(true);
    expect(near(at(128, 384), [40, 70, 220], 12)).toBe(true);
    expect(near(at(384, 384), [240, 210, 40], 12)).toBe(true);
  });

  it.skipIf(!heifTool)("turns a sideways HEIC upright once, not twice", async () => {
    await copyFile(path.join(FIXTURES, "sideways.heic"), inp("portrait.heic"));
    const out = await prep("portrait.heic");
    expect([out.width, out.height]).toEqual([200, 400]);
    expect(near(await topLeft(out.file), [0, 0, 255], 12)).toBe(true);
    expect((await sharp(out.file).metadata()).orientation).toBeUndefined();
  });

  it.skipIf(!heifTool)(
    "takes the first picture of a HEIC that holds several, and leaves none behind",
    async () => {
      await copyFile(path.join(FIXTURES, "two.heic"), inp("two.heic"));
      const out = await prep("two.heic", {}, "pair");
      expect([out.width, out.height]).toEqual([512, 512]);
      const left = (await readdir(path.join(jobDir, "work"))).filter((name) => name.startsWith("pair."));
      expect(left).toEqual([path.basename(out.file)]);
    },
  );

  it("says that the decoder is missing when libheif cannot read the picture's kind", async () => {
    await copyFile(path.join(FIXTURES, "tiled.heic"), inp("no-codec.heic"));
    // A decoder that answers as libheif does when the plugin for HEVC is not installed.
    const bin = path.join(jobDir, "bin");
    await mkdir(bin, { recursive: true });
    const script =
      "#!/bin/sh\necho 'Could not decode image: 0: Unsupported feature: Unsupported codec' >&2\nexit 1\n";
    await writeFile(path.join(bin, "heif-dec"), script);
    await chmod(path.join(bin, "heif-dec"), 0o755);
    const before = process.env.PATH;
    process.env.PATH = bin;
    try {
      const error = await prep("no-codec.heic").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MediaError);
      expect((error as MediaError).code).toBe("unsupported");
      expect((error as MediaError).message).toContain("libheif-plugin-libde265");
    } finally {
      process.env.PATH = before;
    }
  });

  it.skipIf(!heifTool)("names a damaged HEIC", async () => {
    const whole = await readFile(path.join(FIXTURES, "tiled.heic"));
    await writeFile(inp("cut.heic"), whole.subarray(0, 700));
    expect(await code("cut.heic")).toBe("corrupt");
  });

  it.skipIf(!heifTool)("gives up on a HEIC after the time it is set to take", async () => {
    await copyFile(path.join(FIXTURES, "tiled.heic"), inp("slow.heic"));
    const error = await prep("slow.heic", { timeoutMs: 1 }).catch((e: unknown) => e);
    expect((error as MediaError).code).toBe("timeout");
  });

  it("names the missing tool when no HEIF decoder is installed", async () => {
    await copyFile(path.join(FIXTURES, "tiled.heic"), inp("no-tool.heic"));
    const before = process.env.PATH;
    // A folder with no programs in it: neither name of the decoder is found.
    process.env.PATH = path.join(jobDir, "input");
    try {
      const error = await prep("no-tool.heic").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MediaError);
      expect((error as MediaError).code).toBe("unsupported");
      expect((error as MediaError).message).toContain("heif-dec");
      expect((error as MediaError).message).toContain("heif-convert");
    } finally {
      process.env.PATH = before;
    }
  });

  it("still reads an AVIF picture without the HEIF decoder", async () => {
    await sharp({ create: { width: 64, height: 48, channels: 3, background: "#0000ff" } })
      .avif()
      .toFile(inp("blue.avif"));
    const before = process.env.PATH;
    process.env.PATH = path.join(jobDir, "input");
    try {
      const out = await prep("blue.avif");
      expect([out.width, out.height]).toEqual([64, 48]);
    } finally {
      process.env.PATH = before;
    }
  });

  it("gives up converting an input after the time it is set to take, and says so", async () => {
    // x.bmp, written by the test above, is converted by ffmpeg: it cannot even start in a millisecond.
    const error = await prep("x.bmp", { timeoutMs: 1 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MediaError);
    expect((error as MediaError).code).toBe("timeout");
    expect((error as MediaError).message).toContain("RELSPOT_MEDIA_TIMEOUT_MS");
  });

  it("names a picture with more pixels than the machine is set to read", async () => {
    await makeImage(inp("wide.jpg"), 400, 300);
    const error = await prep("wide.jpg", { maxPixels: 100_000 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MediaError);
    expect((error as MediaError).code).toBe("too_large");
    expect((error as MediaError).message).toContain("400x300");
    expect((error as MediaError).message).toContain("RELSPOT_MAX_INPUT_PIXELS");
  });

  it("reads a picture beyond the image library's own limit when the setting allows it", async () => {
    // 16500x16500 is more than the 268 million pixels the library reads when left to itself.
    await sharp({
      create: { width: 16500, height: 16500, channels: 3, background: "#204080" },
      limitInputPixels: false,
    })
      .jpeg()
      .toFile(inp("vast.jpg"));
    const out = await prep("vast.jpg", { maxPixels: 300_000_000 });
    expect(out).toMatchObject({ width: 8192, height: 8192 });
    expect(near(await topLeft(out.file), [0x20, 0x40, 0x80], 6)).toBe(true);
  }, 90_000);

  it("refuses a file that points ffmpeg at another file", async () => {
    await makeImage(inp("other.jpg"), 32, 32);
    await writeFile(inp("script.bmp"), "ffconcat version 1.0\nfile 'other.jpg'\n");
    expect(await code("script.bmp")).toBe("corrupt");
  });

  it("names a file outside the job's input folder", async () => {
    await writeFile(path.join(jobDir, "escape.jpg"), "x");
    expect(await code("../escape.jpg")).toBe("outside");
    expect(await code(path.join(jobDir, "escape.jpg"))).toBe("outside");
    await symlink(path.join(jobDir, "escape.jpg"), inp("link.jpg"));
    expect(await code("link.jpg")).toBe("outside");
  });

  it("names a file that is not there", async () => {
    expect(await code("nope.jpg")).toBe("missing");
    await mkdir(inp("folder.jpg"));
    expect(await code("folder.jpg")).toBe("missing");
  });

  it("names a damaged picture", async () => {
    const noise = Buffer.alloc(4096);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 7919 + 13) % 251;
    await writeFile(inp("garbage.jpg"), noise);
    expect(await code("garbage.jpg")).toBe("corrupt");
    await makeImage(inp("whole.jpg"), 600, 400);
    const whole = await readFile(inp("whole.jpg"));
    await writeFile(inp("cut.jpg"), whole.subarray(0, Math.floor(whole.length / 3)));
    expect(await code("cut.jpg")).toBe("corrupt");
  });

  it("names a file that is not a picture", async () => {
    await writeFile(inp("notes.txt"), "just some notes\n");
    expect(await code("notes.txt")).toBe("unsupported");
  });

  it("carries the media id and a readable reason on the error", async () => {
    const error = await prep("nope.jpg", {}, "cover-photo").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MediaError);
    expect((error as MediaError).mediaId).toBe("cover-photo");
    expect((error as MediaError).message).toMatch(/cover-photo/);
  });
});

describe("inspectImage", () => {
  const look = (file: string, edge = 1568, id = "m1") =>
    inspectImage({ id, kind: "image", file }, jobDir, LIMITS, edge);

  it("tells the upright size of a picture and makes a snapshot of it", async () => {
    await makeImage(inp("big-sideways.jpg"), 4000, 3000, { orientation: 6 });
    const info = await look("big-sideways.jpg", 1568, "snap1");
    expect(info).toEqual({ id: "snap1", width: 3000, height: 4000, snapshot: "work/snap-snap1.jpg" });
    const meta = await sharp(path.join(jobDir, info.snapshot)).metadata();
    expect(meta).toMatchObject({ width: 1176, height: 1568, format: "jpeg" });
    // Upright: the red quarter is at the top left of the snapshot, as in the prepared copy.
    expect(await topLeft(path.join(jobDir, info.snapshot))).toEqual(
      await topLeft(path.join(jobDir, "work/snap1.jpg")),
    );
  });

  it("does not enlarge a small picture", async () => {
    await makeImage(inp("small.png"), 300, 200);
    const info = await look("small.png", 1568, "snap2");
    expect(info).toMatchObject({ width: 300, height: 200 });
    expect(await sharp(path.join(jobDir, info.snapshot)).metadata()).toMatchObject({
      width: 300,
      height: 200,
    });
  });

  it("flattens a see-through picture onto white for its snapshot", async () => {
    await makeImage(inp("alpha.png"), 400, 400, { alpha: true });
    const info = await look("alpha.png", 200, "snap3");
    const meta = await sharp(path.join(jobDir, info.snapshot)).metadata();
    expect(meta).toMatchObject({ width: 200, height: 200, format: "jpeg", hasAlpha: false });
  });

  it("fails the way prepareImage does for a file that is not a picture", async () => {
    await writeFile(inp("noise.jpg"), Buffer.from("this is not a picture at all"));
    await expect(look("noise.jpg", 1568, "snap4")).rejects.toMatchObject({
      name: "MediaError",
      code: "corrupt",
    });
    await expect(look("absent.jpg", 1568, "snap5")).rejects.toMatchObject({ code: "missing" });
  });
});
