import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { ManifestError, OWN_TEMPLATE_ID, parseManifest, type TemplateManifest } from "@relspot/core";

export interface LoadedTemplate {
  manifest: TemplateManifest;
  dir: string;
  /** Built-in templates ship with the repository; the others were saved by the team. */
  builtin: boolean;
}

export type TemplateProblemCode =
  | "manifest_invalid"
  | "id_mismatch"
  | "missing_index"
  | "file_not_allowed"
  | "too_large"
  | "duplicate_id"
  | "reserved_id"
  | "preview_failed";

export interface TemplateProblem {
  dir: string;
  code: TemplateProblemCode;
  message: string;
}

export class TemplateError extends Error {
  problem: TemplateProblem;
  constructor(problem: TemplateProblem) {
    super(`${problem.dir}: ${problem.message}`);
    this.name = "TemplateError";
    this.problem = problem;
  }
}

const ALLOWED_EXTENSIONS = new Set([
  ".html",
  ".css",
  ".js",
  ".json",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".woff2",
]);

/** How much a template folder may hold. Both are settings: see loadRendererConfig. */
export interface TemplateLimits {
  maxFiles: number;
  maxBytes: number;
}

const MB = 1024 * 1024;
export const DEFAULT_TEMPLATE_LIMITS: TemplateLimits = { maxFiles: 40, maxBytes: 5 * MB };

/**
 * Lists a template's files, refusing links, unexpected file types and oversized folders. Only a
 * built-in template may hold code: one a designer wrote or the team saved runs the shared runtime
 * and nothing else.
 */
async function scanFiles(dir: string, builtin: boolean, limits: TemplateLimits): Promise<string[]> {
  const files: string[] = [];
  let bytes = 0;
  const fail = (code: TemplateProblemCode, message: string): never => {
    throw new TemplateError({ dir, code, message });
  };
  const walk = async (current: string): Promise<void> => {
    const names = (await readdir(current)).sort();
    for (const name of names) {
      const full = path.join(current, name);
      const rel = path.relative(dir, full);
      const info = await lstat(full);
      if (info.isSymbolicLink())
        fail("file_not_allowed", `${rel} is a link; templates may hold plain files only`);
      if (info.isDirectory()) {
        await walk(full);
        continue;
      }
      const extension = path.extname(name).toLowerCase();
      if (!info.isFile() || name.startsWith(".") || !ALLOWED_EXTENSIONS.has(extension)) {
        fail("file_not_allowed", `${rel} is not a kind of file a template may hold`);
      }
      if (extension === ".js" && !builtin) {
        fail("file_not_allowed", `${rel} is code; only a built-in template may hold a script`);
      }
      files.push(rel);
      bytes += info.size;
      if (files.length > limits.maxFiles) {
        fail("too_large", `more than ${limits.maxFiles} files (RELSPOT_TEMPLATE_MAX_FILES)`);
      }
      if (bytes > limits.maxBytes) {
        fail("too_large", `larger than ${limits.maxBytes / MB} MB (RELSPOT_TEMPLATE_MAX_MB)`);
      }
    }
  };
  await walk(dir);
  return files;
}

/** Loads one template folder. Throws TemplateError naming what is wrong with it. */
export async function loadTemplate(
  dir: string,
  builtin: boolean,
  limits: TemplateLimits = DEFAULT_TEMPLATE_LIMITS,
): Promise<LoadedTemplate> {
  const files = await scanFiles(dir, builtin, limits);

  let manifest: TemplateManifest;
  try {
    manifest = parseManifest(JSON.parse(await readFile(path.join(dir, "template.json"), "utf8")));
  } catch (error) {
    const message =
      error instanceof ManifestError
        ? error.issues.join("; ")
        : `template.json could not be read: ${error instanceof Error ? error.message : String(error)}`;
    throw new TemplateError({ dir, code: "manifest_invalid", message });
  }

  const folder = path.basename(dir);
  if (manifest.id !== folder) {
    throw new TemplateError({
      dir,
      code: "id_mismatch",
      message: `the manifest id "${manifest.id}" must equal the folder name "${folder}"`,
    });
  }
  if (manifest.film !== undefined && !builtin) {
    throw new TemplateError({
      dir,
      code: "manifest_invalid",
      message: "film: only a built-in template may draw its videos whole, which takes a script",
    });
  }
  if (!files.includes("index.html")) {
    throw new TemplateError({ dir, code: "missing_index", message: "index.html is missing" });
  }
  return { manifest, dir, builtin };
}

/**
 * Loads every template under the given roots. A broken template is reported
 * and skipped; it never stops the others from loading.
 */
export async function loadCatalog(
  roots: { dir: string; builtin: boolean }[],
  limits: TemplateLimits = DEFAULT_TEMPLATE_LIMITS,
): Promise<{ templates: Map<string, LoadedTemplate>; problems: TemplateProblem[] }> {
  const templates = new Map<string, LoadedTemplate>();
  const problems: TemplateProblem[] = [];

  for (const root of roots) {
    let names: string[];
    try {
      const entries = await readdir(root.dir, { withFileTypes: true });
      names = entries
        .filter((e) => e.isDirectory() && !e.name.startsWith("_") && !e.name.startsWith("."))
        .map((e) => e.name)
        .sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const name of names) {
      const dir = path.join(root.dir, name);
      if (name === OWN_TEMPLATE_ID) {
        problems.push({
          dir,
          code: "reserved_id",
          message: `"${OWN_TEMPLATE_ID}" names the template that belongs to one request; give the folder another name`,
        });
        continue;
      }
      try {
        const template = await loadTemplate(dir, root.builtin, limits);
        const existing = templates.get(template.manifest.id);
        if (existing) {
          problems.push({
            dir,
            code: "duplicate_id",
            message: `a template with id "${template.manifest.id}" was already loaded from ${existing.dir}`,
          });
          continue;
        }
        templates.set(template.manifest.id, template);
      } catch (error) {
        if (!(error instanceof TemplateError)) throw error;
        problems.push(error.problem);
      }
    }
  }
  return { templates, problems };
}
