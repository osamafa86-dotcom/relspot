import path from "node:path";

export const repoRoot = path.resolve(import.meta.dirname, "../../../..");
export const fixtures = path.resolve(import.meta.dirname, "../fixtures");
export const photo = path.join(fixtures, "photo.jpg");
export const tiny = path.join(fixtures, "tiny.jpg");
