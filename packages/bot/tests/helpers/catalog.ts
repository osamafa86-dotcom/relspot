import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseManifest, type TemplateManifest } from "@relspot/core";
import type { TemplateInfo } from "../../src/renderer-port.ts";
import { repoRoot } from "./paths.ts";

/** The repository's templates as the renderer would list them. */
export function repositoryTemplates(): TemplateInfo[] {
  const root = path.join(repoRoot, "templates");
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(root, entry.name, "template.json")))
    .map((entry) => {
      const dir = path.join(root, entry.name);
      const manifest = parseManifest(JSON.parse(readFileSync(path.join(dir, "template.json"), "utf8")));
      const preview = path.join(dir, "preview.jpg");
      return { manifest, builtin: true, dir, ...(existsSync(preview) ? { previewFile: preview } : {}) };
    });
}

/** The built-in manifests of requests without subtitles, in the order the tests name them. */
export function builtinManifests(): TemplateManifest[] {
  const all = new Map(repositoryTemplates().map((t) => [t.manifest.id, t.manifest]));
  return ["news", "quote", "frame", "text"].map((id) => {
    const manifest = all.get(id);
    if (!manifest) throw new Error(`the repository has no template "${id}"`);
    return manifest;
  });
}

export function catalogOf(manifests: TemplateManifest[]): Map<string, TemplateManifest> {
  return new Map(manifests.map((m) => [m.id, m]));
}
