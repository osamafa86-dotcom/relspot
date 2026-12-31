import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { type JobSpec, parseJobSpec } from "@relspot/core";
import { describe, expect, it } from "vitest";
import { folderBytes, inputName, jobDir, removeJobMedia, writeJobSpec } from "../src/job-files.ts";
import { tempDir } from "./helpers/temp.ts";

const spec: JobSpec = {
  version: 1,
  media: [{ id: "m1", kind: "image", file: "m1.jpg" }],
  pieces: [
    {
      id: "p1",
      templateId: "news",
      fields: { headline: "عنوان" },
      media: { main: [{ mediaId: "m1" }] },
      sizes: ["1:1"],
    },
  ],
};

async function filled(): Promise<string> {
  const dir = await tempDir();
  for (const [file, bytes] of [
    ["input/m1.jpg", 1000],
    ["work/m1.png", 300],
    ["work/snap-m1.jpg", 50],
    ["output/preview/p1-1x1.jpg", 200],
    ["output/final/p1-1x1.jpg", 4000],
  ] as const) {
    await mkdir(path.join(dir, path.dirname(file)), { recursive: true });
    await writeFile(path.join(dir, file), Buffer.alloc(bytes));
  }
  await writeJobSpec(dir, spec);
  return dir;
}

describe("jobDir", () => {
  it("is the job's number under jobs/", () => {
    expect(jobDir("/data", 42)).toBe(path.join("/data", "jobs", "42"));
  });
});

describe("inputName", () => {
  it("never comes from the user: the media id plus an extension from a short list", () => {
    expect(inputName("m1", "image/png", "My Photo.PNG")).toBe("m1.png");
    expect(inputName("m2", "image/jpeg", null)).toBe("m2.jpg");
    expect(inputName("m3", null, "IMG_1.HEIC")).toBe("m3.heic");
    expect(inputName("m4", "application/x-msdownload", "../../x.exe")).toBe("m4.bin");
  });

  it("takes the type first, then the name, then gives up", () => {
    expect(inputName("m1", "image/webp", "photo.jpg")).toBe("m1.webp");
    expect(inputName("m1", "application/octet-stream", "scan.TIFF")).toBe("m1.tiff");
    expect(inputName("m1", "IMAGE/JPEG; charset=binary", "x")).toBe("m1.jpg");
    expect(inputName("m1", null, null)).toBe("m1.bin");
    expect(inputName("m1", null, "archive.jpg.zip")).toBe("m1.bin");
    expect(inputName("m1", null, ".png")).toBe("m1.png");
  });

  it("knows every picture type the renderer reads", () => {
    for (const ext of ["jpg", "jpeg", "png", "webp", "gif", "bmp", "tif", "tiff", "avif", "heic", "heif"]) {
      expect(inputName("m9", null, `a.${ext}`)).toBe(`m9.${ext}`);
    }
    expect(inputName("m1", "image/tiff", null)).toBe("m1.tif");
    expect(inputName("m1", "image/avif", null)).toBe("m1.avif");
    expect(inputName("m1", "image/heif", null)).toBe("m1.heif");
    expect(inputName("m1", "image/gif", null)).toBe("m1.gif");
    expect(inputName("m1", "image/bmp", null)).toBe("m1.bmp");
  });

  it("gives a clip the ending of its type, else of its name", () => {
    expect(inputName("m1", "video/quicktime", "IMG_1.MOV")).toBe("m1.mov");
    expect(inputName("m1", null, "a.mkv")).toBe("m1.mkv");
    expect(inputName("m1", "video/x-matroska", null)).toBe("m1.mkv");
    expect(inputName("m1", "video/mp4", null)).toBe("m1.mp4");
    expect(inputName("m1", "video/webm", "x")).toBe("m1.webm");
    expect(inputName("m1", "application/octet-stream", "x.exe")).toBe("m1.bin");
    for (const ending of [
      "mp4",
      "mov",
      "m4v",
      "webm",
      "mkv",
      "avi",
      "mpg",
      "mpeg",
      "3gp",
      "ts",
      "wmv",
      "flv",
    ]) {
      expect(inputName("m2", null, `clip.${ending.toUpperCase()}`)).toBe(`m2.${ending}`);
    }
  });

  it("refuses a media id that is not a plain id", () => {
    expect(() => inputName("../m1", "image/png", null)).toThrow(/media id/);
    expect(() => inputName("", "image/png", null)).toThrow(/media id/);
  });
});

describe("writeJobSpec", () => {
  it("leaves a job.json the renderer accepts, and nothing else beside it", async () => {
    const dir = path.join(await tempDir(), "jobs", "7");
    await writeJobSpec(dir, spec);
    expect(parseJobSpec(JSON.parse(await readFile(path.join(dir, "job.json"), "utf8")))).toEqual(spec);
    expect(await readdir(dir)).toEqual(["job.json"]);
  });

  it("replaces the previous description", async () => {
    const dir = await tempDir();
    await writeJobSpec(dir, spec);
    const next: JobSpec = { ...spec, pieces: [{ ...spec.pieces[0], id: "p2" } as JobSpec["pieces"][number]] };
    await writeJobSpec(dir, next);
    expect(JSON.parse(await readFile(path.join(dir, "job.json"), "utf8")).pieces[0].id).toBe("p2");
    expect(await readdir(dir)).toEqual(["job.json"]);
  });
});

describe("folderBytes", () => {
  it("adds up every file below the folder", async () => {
    expect(await folderBytes(path.join(await filled(), "work"))).toBe(350);
  });

  it("is zero for a folder that is not there", async () => {
    expect(await folderBytes(path.join(await tempDir(), "nope"))).toBe(0);
  });

  it("does not follow links out of the folder", async () => {
    const dir = await filled();
    const outside = path.join(await tempDir(), "big.bin");
    await writeFile(outside, Buffer.alloc(100_000));
    await symlink(outside, path.join(dir, "work", "link.bin"));
    expect(await folderBytes(path.join(dir, "work"))).toBeLessThan(1000);
  });
});

describe("removeJobMedia", () => {
  it("work: removes the temporary files only, and says how much it freed", async () => {
    const dir = await filled();
    expect(await removeJobMedia(dir, "work")).toBe(350);
    expect(existsSync(path.join(dir, "work"))).toBe(false);
    expect(existsSync(path.join(dir, "input/m1.jpg"))).toBe(true);
    expect(existsSync(path.join(dir, "output/final/p1-1x1.jpg"))).toBe(true);
    expect(existsSync(path.join(dir, "job.json"))).toBe(true);
  });

  it("all: removes inputs, temporary files and outputs, and keeps the description", async () => {
    const dir = await filled();
    expect(await removeJobMedia(dir, "all")).toBe(1000 + 350 + 200 + 4000);
    expect(await readdir(dir)).toEqual(["job.json"]);
  });

  it("leaves the job's own template where it is", async () => {
    const dir = await filled();
    await mkdir(path.join(dir, "custom"), { recursive: true });
    await writeFile(path.join(dir, "custom/template.json"), "{}");
    expect(await removeJobMedia(dir, "all")).toBe(1000 + 350 + 200 + 4000);
    expect((await readdir(dir)).sort()).toEqual(["custom", "job.json"]);
    expect(await readdir(path.join(dir, "custom"))).toEqual(["template.json"]);
  });

  it("is harmless on a folder that is already empty or gone", async () => {
    const dir = await filled();
    await removeJobMedia(dir, "all");
    expect(await removeJobMedia(dir, "all")).toBe(0);
    expect(await removeJobMedia(path.join(dir, "nope"), "work")).toBe(0);
  });
});
