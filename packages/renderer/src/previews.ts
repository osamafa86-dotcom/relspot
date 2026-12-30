import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type Piece, validatePiece } from "@relspot/core";
import sharp from "sharp";
import type { PreparedMedia } from "./media.ts";
import { type RenderDeps, renderImage } from "./render-image.ts";

export interface PreviewWritten {
  templateId: string;
  file: string;
}

const PREVIEW_WIDTH = 540;

/**
 * Writes preview.jpg into the folder of every built-in template: the template's
 * first size, drawn from its own example text and the shared sample photo.
 */
export async function writePreviews(deps: RenderDeps): Promise<PreviewWritten[]> {
  const sampleFile = path.join(deps.config.sharedDir, "sample.jpg");
  const meta = await sharp(sampleFile).metadata();
  const sample: PreparedMedia = {
    id: "sample",
    kind: "image",
    file: sampleFile,
    width: meta.width,
    height: meta.height,
  };

  const work = await mkdtemp(path.join(os.tmpdir(), "relspot-previews-"));
  try {
    const written: PreviewWritten[] = [];
    for (const template of deps.catalog.values()) {
      if (!template.builtin) continue;
      const { manifest } = template;
      const size = manifest.sizes[0];
      if (!size) continue;

      const media: Piece["media"] = {};
      for (const slot of manifest.media) {
        if (!slot.accepts.includes("image")) continue;
        media[slot.slot] = Array.from({ length: Math.max(slot.min, 1) }, () => ({ mediaId: sample.id }));
      }
      const piece: Piece = {
        id: "preview",
        templateId: manifest.id,
        fields: manifest.example.fields,
        media,
        sizes: [size],
      };
      const issues = validatePiece(piece, manifest, [{ id: sample.id, kind: "image", file: "sample.jpg" }]);
      if (issues.length > 0) {
        throw new Error(`template "${manifest.id}": ${issues.map((issue) => issue.message).join("; ")}`);
      }

      const full = path.join(work, `${manifest.id}.png`);
      await renderImage(deps, {
        piece,
        size,
        media: [sample],
        outFile: full,
        scale: 1,
        format: "png",
        jpegQuality: 100,
      });
      const file = path.join(template.dir, "preview.jpg");
      await sharp(full).resize({ width: PREVIEW_WIDTH }).jpeg({ quality: 80, mozjpeg: true }).toFile(file);
      written.push({ templateId: manifest.id, file });
    }
    return written;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
