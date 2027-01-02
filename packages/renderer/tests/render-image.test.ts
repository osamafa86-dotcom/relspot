import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Piece, SizeId } from "@relspot/core";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import type { PreparedMedia } from "../src/media.ts";
import { TemplatePageError, TemplateTimeoutError } from "../src/page.ts";
import {
  BlockedRequestError,
  buildPageData,
  MissingGlyphsError,
  OverflowError,
  type RenderDeps,
  type RenderImageRequest,
  renderImage,
  UnknownTemplateError,
} from "../src/render-image.ts";
import { makeDeps } from "./helpers/deps.ts";
import { makeImage } from "./helpers/images.ts";
import { tempDir } from "./helpers/temp.ts";

let deps: RenderDeps;
let dir: string;
let photo: PreparedMedia;
let mid: PreparedMedia;
let tiny: PreparedMedia;
let counter = 0;
const tmp = (name: string) => path.join(dir, name);
const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

const basePiece: Piece = {
  id: "p1",
  templateId: "rt-basic",
  fields: { headline: "عنوان الاختبار" },
  media: { main: [{ mediaId: "m1" }] },
  sizes: ["9:16"],
};
const withHeadline = (headline: string): Piece => ({ ...basePiece, fields: { headline } });
const forTemplate = (templateId: string): Piece => ({ ...basePiece, templateId });
const req = (patch: Partial<RenderImageRequest> = {}): RenderImageRequest => ({
  piece: basePiece,
  size: "9:16" as SizeId,
  media: [photo],
  outFile: tmp(`out-${counter++}.${patch.format ?? "jpeg"}`),
  scale: 1,
  format: "jpeg",
  jpegQuality: 95,
  ...patch,
});

beforeAll(async () => {
  deps = await makeDeps();
  dir = await tempDir();
  // Large enough for a 9:16 picture at twice the base size.
  await makeImage(tmp("photo.jpg"), 2400, 4000);
  photo = { id: "m1", kind: "image", file: tmp("photo.jpg"), width: 2400, height: 4000 };
  await makeImage(tmp("mid.jpg"), 2000, 3000);
  mid = { id: "m1", kind: "image", file: tmp("mid.jpg"), width: 2000, height: 3000 };
  await makeImage(tmp("tiny.jpg"), 200, 200);
  tiny = { id: "m1", kind: "image", file: tmp("tiny.jpg"), width: 200, height: 200 };
});

describe("renderImage", () => {
  it("writes a publish-quality JPEG at twice the base size", async () => {
    const res = await renderImage(deps, req({ scale: 2, format: "jpeg", jpegQuality: 95 }));
    const meta = await sharp(res.outFile).metadata();
    expect([meta.width, meta.height, meta.format]).toEqual([2160, 3840, "jpeg"]);
    expect(meta.chromaSubsampling).toBe("4:4:4");
    expect(res).toMatchObject({ width: 2160, height: 3840, lowResolution: false });
  });

  it("renders up to four times the base size, and every listed size", async () => {
    const big = await renderImage(deps, req({ scale: 4, format: "png" }));
    expect((await sharp(big.outFile).metadata()).width).toBe(4320);
    const wide = await renderImage(deps, req({ scale: 1, size: "16:9", format: "png" }));
    expect(await sharp(wide.outFile).metadata()).toMatchObject({ width: 1920, height: 1080, format: "png" });
  });

  it("draws the picture and the text", async () => {
    const res = await renderImage(deps, req({ format: "png" }));
    const { data, info } = await sharp(res.outFile).raw().toBuffer({ resolveWithObject: true });
    const pixel = (x: number, y: number) => [
      ...data.subarray((y * info.width + x) * info.channels).subarray(0, 3),
    ];
    // The test picture's quarters: red top left, white bottom right (see makeImage).
    const near = (actual: number[], wanted: number[]) =>
      actual.every((v, i) => Math.abs(v - (wanted[i] ?? 0)) <= 6);
    expect(near(pixel(40, 300), [255, 0, 0])).toBe(true);
    expect(near(pixel(1040, 1880), [255, 255, 255])).toBe(true);
    // The headline box (left 90, top 600, 900x400) holds dark text over the picture.
    let dark = 0;
    for (let y = 600; y < 1000; y += 2) {
      for (let x = 90; x < 990; x += 2) if (pixel(x, y).every((channel) => channel < 60)) dark++;
    }
    expect(dark).toBeGreaterThan(500);
  });

  it("gives the same bytes for the same input", async () => {
    const a = await renderImage(deps, req({ format: "png", outFile: tmp("a.png") }));
    const b = await renderImage(deps, req({ format: "png", outFile: tmp("b.png") }));
    expect(sha256(a.outFile)).toBe(sha256(b.outFile));
  });

  it("creates the output folder when it is not there", async () => {
    const res = await renderImage(deps, req({ outFile: tmp("deep/er/out.jpg") }));
    expect(existsSync(res.outFile)).toBe(true);
  });

  it("refuses text that does not fit, and writes nothing", async () => {
    const long = req({ piece: withHeadline("كلمة ".repeat(300)), outFile: tmp("o.png"), format: "png" });
    const error = await renderImage(deps, long).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OverflowError);
    expect((error as OverflowError).issues).toEqual([
      { field: "headline", kind: "clipped", ratio: expect.any(Number) },
    ]);
    expect(existsSync(tmp("o.png"))).toBe(false);
  });

  it("refuses a template that reaches for the network", async () => {
    const error = await renderImage(deps, req({ piece: forTemplate("rt-network") })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BlockedRequestError);
    expect((error as BlockedRequestError).urls).toEqual(["https://example.com/x.css"]);
  });

  it("refuses a template that asks for a file it does not have", async () => {
    const attempt = renderImage(deps, req({ piece: forTemplate("rt-missing-file") }));
    await expect(attempt).rejects.toThrow(TemplatePageError);
    await expect(attempt).rejects.toThrow(/gone\.css/);
  });

  it("gives up on a template that hangs while its picture is taken, and writes nothing", async () => {
    const quick: RenderDeps = { ...deps, config: { ...deps.config, pageTimeoutMs: 1500 } };
    const piece: Piece = { ...basePiece, templateId: "rt-hang", fields: { headline: "x", when: "capture" } };
    const started = Date.now();
    const attempt = renderImage(quick, req({ piece, outFile: tmp("hang.png"), format: "png" }));
    await expect(attempt).rejects.toThrow(TemplateTimeoutError);
    expect(Date.now() - started).toBeLessThan(6000);
    expect(existsSync(tmp("hang.png"))).toBe(false);
    // The pool's place is free again and the browser still draws.
    const after = await renderImage(quick, req());
    expect(existsSync(after.outFile)).toBe(true);
  }, 20000);

  it("refuses text the brand's fonts cannot draw, and writes nothing", async () => {
    const foreign = req({ piece: withHeadline("Саммит ★ 2026"), outFile: tmp("g.png"), format: "png" });
    const error = await renderImage(deps, foreign).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MissingGlyphsError);
    expect((error as MissingGlyphsError).issues).toEqual([
      { field: "headline", characters: ["С", "а", "м", "и", "т", "★"], drawnWith: expect.any(Array) },
    ]);
    expect((error as Error).message).toContain('headline: "С", "а", "м", "и", "т", "★"');
    expect(existsSync(tmp("g.png"))).toBe(false);
  });

  it("refuses a template it does not know", async () => {
    await expect(renderImage(deps, req({ piece: forTemplate("nope") }))).rejects.toThrow(
      UnknownTemplateError,
    );
  });

  it("flags a picture too small for its place but still renders", async () => {
    const res = await renderImage(deps, req({ media: [tiny] }));
    expect(res.lowResolution).toBe(true);
    expect(existsSync(res.outFile)).toBe(true);
  });

  it("flags a picture too small for the delivered size, in a preview of it as well", async () => {
    // 2000 wide covers the 1080-wide page, but not the 2160 pixels delivered at twice the size.
    const published = await renderImage(deps, req({ scale: 2, media: [mid] }));
    expect(published.lowResolution).toBe(true);
    const preview = await renderImage(deps, req({ scale: 1, deliveredScale: 2, media: [mid] }));
    expect(preview).toMatchObject({ width: 1080, lowResolution: true });
    const small = await renderImage(deps, req({ scale: 1, media: [mid] }));
    expect(small.lowResolution).toBe(false);
  });

  it("keeps simultaneous renders apart", async () => {
    const deps3 = await makeDeps({ concurrency: 3 });
    const heads = ["واحد", "اثنان", "ثلاثة", "أربعة", "خمسة", "ستة"];
    const parallel = await Promise.all(
      heads.map((t, i) =>
        renderImage(deps3, req({ piece: withHeadline(t), format: "png", outFile: tmp(`p${i}.png`) })),
      ),
    );
    const hashes = new Set<string>();
    for (const [i, t] of heads.entries()) {
      const solo = await renderImage(
        deps3,
        req({ piece: withHeadline(t), format: "png", outFile: tmp(`s${i}.png`) }),
      );
      expect(sha256(parallel[i]?.outFile ?? "")).toBe(sha256(solo.outFile));
      hashes.add(sha256(solo.outFile));
    }
    expect(hashes.size).toBe(heads.length);
  });
});

describe("buildPageData", () => {
  it("marks a generated voice over the clip, and not in a picture, where nothing is heard", async () => {
    const clip = {
      ...{ id: "v1", kind: "video", file: "/v1.mp4", width: 1920, height: 1080, durationSec: 4 },
      from: { cut: { id: "v1", maxSec: 60, scenes: [], generatedVoice: true } },
    } as unknown as PreparedMedia;
    const marked = (mode: "image" | "overlay", over: PreparedMedia) =>
      buildPageData(template(), deps.brand, { ...basePiece, media: {} }, "9:16", [over], { mode })
        .generatedVoice;
    expect(marked("overlay", clip)).toBe(true);
    expect(marked("image", clip)).toBeUndefined();
    const plain = {
      ...clip,
      from: { cut: { id: "v1", maxSec: 60, scenes: [] } },
    } as unknown as PreparedMedia;
    expect(marked("overlay", plain)).toBeUndefined();
  });

  const template = () => {
    const t = deps.catalog.get("rt-basic");
    if (!t) throw new Error("fixture rt-basic is missing");
    return t;
  };

  it("fills in the template's defaults for fields the piece leaves out", async () => {
    const data = buildPageData(template(), deps.brand, basePiece, "9:16", [photo]);
    expect(data.fields).toEqual({ headline: "عنوان الاختبار", layout: "a", showBadge: false, dim: 0.5 });
    const own = buildPageData(
      template(),
      deps.brand,
      { ...basePiece, fields: { headline: "H", layout: "b" } },
      "9:16",
      [photo],
    );
    expect(own.fields.layout).toBe("b");
  });

  it("places media with the slot's default fit and a centred focus", async () => {
    const data = buildPageData(template(), deps.brand, basePiece, "1:1", [photo]);
    expect(data.media).toEqual({
      main: [
        {
          id: "m1",
          kind: "image",
          url: "/media/m1",
          width: 2400,
          height: 4000,
          fit: "cover",
          focusX: 0.5,
          focusY: 0.5,
        },
      ],
    });
    expect(data.size).toEqual({ id: "1:1", slug: "1x1", width: 1080, height: 1080 });
    const placed = { main: [{ mediaId: "m1", fit: "contain-blur" as const, focusX: 0.2, focusY: 0.9 }] };
    const custom = buildPageData(template(), deps.brand, { ...basePiece, media: placed }, "9:16", [photo]);
    expect(custom.media.main?.[0]).toMatchObject({ fit: "contain-blur", focusX: 0.2, focusY: 0.9 });
  });

  it("takes the language from the piece, else from the brand", async () => {
    expect(buildPageData(template(), deps.brand, basePiece, "9:16", [photo]).lang).toBe(deps.brand.language);
    expect(buildPageData(template(), deps.brand, { ...basePiece, lang: "ar" }, "9:16", [photo]).lang).toBe(
      "ar",
    );
  });

  it("points the page at the brand's logos", async () => {
    const data = buildPageData(template(), deps.brand, basePiece, "9:16", [photo]);
    expect(data.brand).toEqual({
      name: "saf_ post",
      logoUrl: "/brand/logo.svg",
      logoOnDarkUrl: "/brand/logo-on-dark.svg",
    });
    expect(data.mode).toBe("image");
  });
});
