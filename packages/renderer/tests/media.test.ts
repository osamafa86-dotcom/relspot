import { execFile } from "node:child_process";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { MediaError, prepareImage } from "../src/media.ts";
import { makeImage } from "./helpers/images.ts";
import { tempDir } from "./helpers/temp.ts";

const run = promisify(execFile);
let jobDir: string;
const inp = (name: string) => path.join(jobDir, "input", name);
const prep = (file: string, maxEdge = 8192, id = "m1") =>
  prepareImage({ id, kind: "image", file }, jobDir, maxEdge);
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
    expect(await prep("huge.jpg", 1000)).toMatchObject({ width: 1000, height: 500 });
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
    const out = await prep("small2.jpg", 8192, "photo-2");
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
    const error = await prep("nope.jpg", 8192, "cover-photo").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MediaError);
    expect((error as MediaError).mediaId).toBe("cover-photo");
    expect((error as MediaError).message).toMatch(/cover-photo/);
  });
});
