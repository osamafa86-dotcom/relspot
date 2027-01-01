import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { type FieldValue, parseManifest, type TemplateManifest } from "@relspot/core";
import {
  type Brand,
  brandCss,
  type FontFamily,
  loadBrand,
  loadJobBrand,
  type JobFailure as RenderFailure,
} from "@relspot/renderer";
import type { FieldEntry } from "./claude/schemas.ts";
import { type DesignFile, readTemplateFolder, type StoredFile, textFiles } from "./design-files.ts";
import type { RendererPort } from "./renderer-port.ts";

/** What the designer is asked for when the editor sent a picture and no words. */
export const STYLE_OF_REFERENCE = "Follow the style of the reference picture.";
/** The name of the reference picture among a job's inputs. It is no medium of the job. */
export const REFERENCE_ID = "reference";

/** What every designer request carries, whatever the job: read once. */
export interface DesignerBasics {
  /** The team's guide to writing a template. */
  contract: string;
  /** The stylesheet every template starts from. */
  baseCss: string;
  /** The built-in brand's colours and typefaces, by the names the stylesheets use. */
  brand: string;
  /** The same as it was read: what an outlet's own brand is laid over. */
  builtin: Brand;
  /** A built-in template, for a request whose own template cannot be read. */
  example: DesignFile[];
}

/** The built-in template shown as an example: it takes pictures and clips, and it moves. */
const EXAMPLE = "frame";

/**
 * Reads the contract, the shared stylesheet, the brand in words and a built-in template.
 * The contract and the stylesheet lie beside the built-in templates' folders.
 */
export async function loadDesignerBasics(
  renderer: Pick<RendererPort, "templates" | "brandDir">,
): Promise<DesignerBasics> {
  const builtin = renderer.templates().filter((info) => info.builtin);
  const example = builtin.find((info) => info.manifest.id === EXAMPLE) ?? builtin[0];
  if (example === undefined) throw new Error("there is no built-in template to show the designer");
  const root = path.dirname(example.dir);
  const [contract, baseCss, brand, files] = await Promise.all([
    readFile(path.join(root, "README.md"), "utf8"),
    readFile(path.join(root, "_shared", "base.css"), "utf8"),
    loadBrand(renderer.brandDir),
    readTemplateFolder(example.dir),
  ]);
  return { contract, baseCss, brand: brandInWords(brand), builtin: brand, example: textFiles(files) };
}

/** The brand one request is designed in, in words: that of its own folder where it holds one. */
export async function brandOfJob(jobFolder: string, basics: DesignerBasics): Promise<string> {
  const dir = path.join(jobFolder, "brand");
  return existsSync(dir) ? brandInWords(await loadJobBrand(dir, basics.builtin)) : basics.brand;
}

const weightsOf = (family: FontFamily): string =>
  [...new Set(family.faces.map((face) => String(face.weight).replace(" ", " to ")))].join(", ");

/** The variables of /brand/brand.css and the typefaces behind them, without the font files' own rules. */
function brandInWords(brand: Brand): string {
  const variables = /:root \{[^}]*\}/.exec(brandCss(brand))?.[0] ?? "";
  const { heading, body } = brand.fonts;
  const lacking = heading.before ?? body.before;
  return [
    `The brand is "${brand.name}". It publishes in the language "${brand.language}".`,
    "The variables /brand/brand.css defines:",
    variables,
    `The heading typeface is "${heading.family}" (weights it has: ${weightsOf(heading)}); the body typeface is "${body.family}" (weights it has: ${weightsOf(body)}). No other typeface can be loaded.${
      lacking === undefined
        ? ""
        : ` Characters they lack are drawn in "${lacking.family}" by themselves: always name a typeface by its variable, which holds both.`
    }`,
    "The logo is drawn by the runtime into the element that carries `data-logo`, as the contract describes.",
  ].join("\n");
}

/**
 * The designer's values for its fields, each in the type the design's own description gives
 * its field. Empty values of optional fields are left out. A description that does not read
 * leaves every value as text: the check of the design says what is wrong with it.
 */
export function designFields(files: DesignFile[], entries: FieldEntry[]): Record<string, FieldValue> {
  const defs = new Map<string, { type?: unknown; required?: unknown }>();
  try {
    const raw = JSON.parse(files.find((file) => file.name === "template.json")?.content ?? "") as {
      fields?: unknown;
    };
    for (const def of Array.isArray(raw.fields) ? raw.fields : []) {
      if (def !== null && typeof def === "object" && typeof (def as { key?: unknown }).key === "string") {
        defs.set((def as { key: string }).key, def as { type?: unknown; required?: unknown });
      }
    }
  } catch {
    // Not JSON: the check names it.
  }
  const fields: Record<string, FieldValue> = {};
  for (const { key, value } of entries) {
    const def = defs.get(key);
    const text = value.trim();
    if (def !== undefined && def.required !== true && text === "") continue;
    if (def?.type === "boolean" && /^(true|false)$/i.test(text)) fields[key] = text.toLowerCase() === "true";
    else if (def?.type === "number" && text !== "" && Number.isFinite(Number(text)))
      fields[key] = Number(text);
    else fields[key] = text;
  }
  return fields;
}

/** The description inside a stored template. Nothing when it has none that reads. */
export function storedManifest(files: StoredFile[]): TemplateManifest | undefined {
  const file = files.find((entry) => entry.name === "template.json");
  if (file === undefined) return undefined;
  try {
    return parseManifest(JSON.parse(Buffer.from(file.base64, "base64").toString("utf8")));
  } catch {
    return undefined;
  }
}

/** What a check render found, in sentences the designer can act on. `several` names the slide too. */
export function checkProblems(failures: RenderFailure[], several = false): string[] {
  const lines: string[] = [];
  for (const failure of failures) {
    const where = [
      ...(several ? [`piece ${failure.pieceId}`] : []),
      failure.size === undefined ? "every size" : `size ${failure.size}`,
    ].join(", ");
    const issues =
      failure.code === "overflow" && Array.isArray(failure.details)
        ? (failure.details as { field?: unknown; kind?: unknown; ratio?: unknown }[])
        : [];
    if (issues.length === 0) {
      lines.push(`${where}: ${failure.message} (${failure.code})`);
      continue;
    }
    for (const issue of issues) {
      const field = `the field "${String(issue.field)}"`;
      if (issue.kind !== "clipped") {
        lines.push(`${where}: the box of ${field} leaves the picture: keep it inside the canvas`);
      } else {
        const much =
          typeof issue.ratio === "number" ? `: it needs ${issue.ratio.toFixed(2)} times the room it has` : "";
        lines.push(
          `${where}: the text of ${field} does not fit its box${much}. Give the box more room, or let the runtime fit the text into it (data-fit) down to a smaller size`,
        );
      }
    }
  }
  return [...new Set(lines)];
}
