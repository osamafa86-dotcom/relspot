import { mkdtemp, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type Piece, validatePiece } from "@relspot/core";
import sharp from "sharp";
import type { PreparedMedia } from "./media.ts";
import { type RenderDeps, renderImage } from "./render-image.ts";
import type { LoadedTemplate } from "./templates.ts";

export interface PreviewWritten {
  templateId: string;
  file: string;
}

const PREVIEW_WIDTH = 540;

/**
 * Writes preview.jpg into the template's folder: its first size, drawn from its own
 * example text and the shared sample photo. Returns the file.
 */
export async function writePreview(deps: RenderDeps, template: LoadedTemplate): Promise<string> {
  const sampleFile = path.join(deps.config.sharedDir, "sample.jpg");
  const meta = await sharp(sampleFile).metadata();
  const sample: PreparedMedia = {
    id: "sample",
    kind: "image",
    file: sampleFile,
    width: meta.width,
    height: meta.height,
  };
  const { manifest } = template;
  const size = manifest.sizes[0];
  if (!size) throw new Error(`template "${manifest.id}" has no size`);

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

  const work = await mkdtemp(path.join(os.tmpdir(), "relspot-previews-"));
  try {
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
    // Written beside its place and moved in, so that nobody reads half a picture.
    const fresh = path.join(template.dir, "preview.new.jpg");
    await sharp(full).resize({ width: PREVIEW_WIDTH }).jpeg({ quality: 80, mozjpeg: true }).toFile(fresh);
    await rename(fresh, file);
    return file;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** Writes preview.jpg into the folder of every built-in template. */
export async function writePreviews(deps: RenderDeps): Promise<PreviewWritten[]> {
  const written: PreviewWritten[] = [];
  for (const template of deps.catalog.values()) {
    if (!template.builtin) continue;
    written.push({ templateId: template.manifest.id, file: await writePreview(deps, template) });
  }
  return written;
}
