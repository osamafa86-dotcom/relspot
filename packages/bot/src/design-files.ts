import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  type FieldValue,
  ManifestError,
  OWN_TEMPLATE_ID,
  parseManifest,
  type TemplateManifest,
} from "@relspot/core";

/** One file as the designer reads and writes it. */
export interface DesignFile {
  name: string;
  content: string;
}

/** One part of a file put in place of another. What is found stands in the file exactly once. */
export interface DesignChange {
  file: string;
  find: string;
  replace: string;
}

/** A template's file as the database holds it. */
export interface StoredFile {
  name: string;
  base64: string;
}

/** How much a designer may write. Both are settings. */
export interface DesignLimits {
  maxFiles: number;
  maxBytes: number;
}

export type CheckedDesign =
  { ok: true; manifest: TemplateManifest; files: StoredFile[] } | { ok: false; problems: string[] };

const MANIFEST = "template.json";
const PAGE = "index.html";
/** What a designer may write: the description, the page, style sheets and drawings. */
const WRITABLE = /^(template\.json|index\.html|[a-z0-9][a-z0-9-]*\.(css|svg))$/;
/** What is kept from the template a design started from, beside what the designer wrote. */
const CARRIED = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(png|jpe?g|webp|woff2)$/;
const TEXT = /\.(json|html|css|svg)$/;
const PREVIEW = /^preview(\.new)?\.jpg$/;

/**
 * The template a designer's answer makes of the one it starts from: whole files take the
 * place of those of their name, then each change is made in order. A page and a description
 * without a change among them are a whole template, and nothing else stays. Without a start
 * there is nothing that could be changed. Either every change finds its one place or none
 * is made.
 */
export function written(
  start: DesignFile[] | undefined,
  files: DesignFile[],
  changes: DesignChange[],
): { ok: true; files: DesignFile[] } | { ok: false; problems: string[] } {
  if (changes.length === 0) {
    const whole = [MANIFEST, PAGE].every((name) => files.some((file) => file.name === name));
    if (start === undefined || whole) return { ok: true, files };
  }
  if (start === undefined) {
    return {
      ok: false,
      problems: [
        "`changes` has nothing to change: this design does not start from a template of its own. Write every file of it whole in `files`",
      ],
    };
  }
  const now = new Map([...start, ...files].map((file) => [file.name, file.content]));
  const problems: string[] = [];
  for (const { file, find, replace } of changes) {
    const content = now.get(file);
    const refuse = (why: string): void => {
      problems.push(
        `${file}: ${why}. None of your changes was made. Write this file whole in \`files\`, or give a \`find\` that is copied from it and occurs in it once`,
      );
    };
    if (content === undefined) {
      refuse("there is no such file");
      continue;
    }
    if (find === "") {
      refuse("a change has an empty `find`");
      continue;
    }
    const around = content.split(find);
    const shown = JSON.stringify(find.length > 80 ? `${find.slice(0, 80)}…` : find);
    if (around.length === 2) now.set(file, around.join(replace));
    else if (around.length === 1) refuse(`${shown} is not in the file`);
    else refuse(`${shown} occurs ${around.length - 1} times in the file`);
  }
  if (problems.length > 0) return { ok: false, problems: [...new Set(problems)] };
  return { ok: true, files: [...now].map(([name, content]) => ({ name, content })) };
}

const HEAD_LINES = [
  {
    line: '<link rel="stylesheet" href="/brand/brand.css" />',
    find: /<link\b[^>]*\bhref\s*=\s*["']\/brand\/brand\.css["'][^>]*>/i,
  },
  {
    line: '<link rel="stylesheet" href="/shared/base.css" />',
    find: /<link\b[^>]*\bhref\s*=\s*["']\/shared\/base\.css["'][^>]*>/i,
  },
  {
    // The whole tag, with these two attributes and nothing else: an address that only looks like
    // the runtime's, a second address or anything more in the tag makes it another script.
    line: '<script src="/shared/runtime.js" defer></script>',
    find: /<script\s+(?:src=(["'])\/shared\/runtime\.js\1\s+defer|defer\s+src=(["'])\/shared\/runtime\.js\2)\s*>\s*<\/script\s*>/i,
  },
] as const;

/**
 * How long the words of a description may be. They are printed in the chat's cards, and a saved
 * template's are read by the model with every later request: both must stay short.
 */
const WORDS = { name: 40, description: 300, label: 40, option: 40, fields: 20 } as const;

/** Counted as a reader counts. */
const count = (text: string): number => [...text].length;

/** What a description says at greater length than a card and a later request can carry. */
function tooLong(manifest: TemplateManifest): string[] {
  const problems: string[] = [];
  const hold = (what: string, text: string, limit: number): void => {
    if (count(text) > limit) {
      problems.push(`${MANIFEST}: ${what} is ${count(text)} characters; the limit is ${limit}`);
    }
  };
  hold("name", manifest.name, WORDS.name);
  hold("description", manifest.description, WORDS.description);
  if (manifest.fields.length > WORDS.fields) {
    problems.push(`${MANIFEST}: describes ${manifest.fields.length} fields; the limit is ${WORDS.fields}`);
  }
  for (const field of manifest.fields) {
    hold(`the label of the field "${field.key}"`, field.label, WORDS.label);
    if (field.type === "enum") {
      for (const option of field.options) hold(`an option of the field "${field.key}"`, option, WORDS.option);
    }
  }
  return problems;
}

const FORBIDDEN_TAGS = /<\s*(iframe|frame|frameset|object|embed|applet|base|portal|fencedframe)\b/gi;

const base64 = (content: string): string => Buffer.from(content, "utf8").toString("base64");
const utf8 = (file: StoredFile): string => Buffer.from(file.base64, "base64").toString("utf8");

/** What a page or a drawing holds that could run code, or leave the page. */
function unsafe(name: string, content: string): string[] {
  const problems: string[] = [];
  // The shared runtime is the one script, loaded once, by exactly its line.
  const rest = name === PAGE ? content.replace(HEAD_LINES[2].find, "") : content;
  if (/<\s*script\b/i.test(rest)) {
    problems.push(
      `${name}: holds a <script> of its own. The only script a template may load is /shared/runtime.js, once, by exactly this line: ${HEAD_LINES[2].line}`,
    );
  }
  const handler = /[\s"'/](on[a-z]+)\s*=/i.exec(content);
  if (handler) {
    problems.push(
      `${name}: holds the handler ${handler[1]?.toLowerCase()}=; a template runs no code of its own`,
    );
  }
  if (/javascript\s*:/i.test(content)) {
    problems.push(`${name}: holds a javascript: address; a template runs no code of its own`);
  }
  if (/data:text\/html/i.test(content)) {
    problems.push(`${name}: holds a data:text/html address; a template is one page`);
  }
  for (const tag of new Set([...content.matchAll(FORBIDDEN_TAGS)].map((found) => found[1]?.toLowerCase()))) {
    problems.push(`${name}: holds <${tag}>; a template is one page and embeds no other`);
  }
  if (/<\s*meta\b[^>]*\bhttp-equiv\b/i.test(content)) {
    problems.push(`${name}: holds <meta http-equiv>; a template sets no headers`);
  }
  for (const link of content.match(/<\s*link\b[^>]*>/gi) ?? []) {
    if (!/\brel\s*=\s*["']?stylesheet["']?(\s|\/|>)/i.test(link)) {
      problems.push(`${name}: holds a <link> that is not a style sheet (${link})`);
      break;
    }
  }
  return problems;
}

/** The three lines every page starts from, in the order the runtime needs them. */
function headLines(html: string): string[] {
  const head = /<head\b[^>]*>([\s\S]*?)<\/head\s*>/i.exec(html)?.[1];
  const wanted = HEAD_LINES.map((entry) => `  ${entry.line}`).join("\n");
  if (head === undefined)
    return [`${PAGE}: has no <head>. Its <head> must hold these three lines, in this order:\n${wanted}`];
  const at = HEAD_LINES.map((entry) => entry.find.exec(head)?.index ?? -1);
  const missing = HEAD_LINES.filter((_, index) => (at[index] ?? -1) < 0);
  if (missing.length > 0) {
    return [
      `${PAGE}: its <head> lacks ${missing.map((entry) => entry.line).join(" and ")}. It must hold these three lines, in this order:\n${wanted}`,
    ];
  }
  const problems: string[] = [];
  if (!((at[0] ?? 0) < (at[1] ?? 0) && (at[1] ?? 0) < (at[2] ?? 0))) {
    problems.push(`${PAGE}: its <head> must hold these three lines in this order:\n${wanted}`);
  }
  return problems;
}

/**
 * Checks what the designer wrote. `fields` are the request's values for the design's fields:
 * they must suit the description, and become its example. `carried` are files of the template
 * it started from that are not text; they are kept as they are. The id is always set to
 * OWN_TEMPLATE_ID. Every problem is an English sentence for the model, naming the file.
 */
export function checkDesign(
  files: DesignFile[],
  fields: Record<string, FieldValue>,
  limits: DesignLimits,
  carried: StoredFile[] = [],
): CheckedDesign {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    if (!WRITABLE.test(file.name)) {
      problems.push(
        `a file named ${JSON.stringify(file.name)} may not be written: a design holds ${MANIFEST}, ${PAGE}, style sheets (.css) and drawings (.svg), in one folder, named in small letters, digits and hyphens`,
      );
    } else if (seen.has(file.name)) {
      problems.push(`${JSON.stringify(file.name)} is written twice`);
    }
    seen.add(file.name);
  }
  if (files.length > limits.maxFiles) {
    problems.push(`the design is ${files.length} files; the limit is ${limits.maxFiles}`);
  }
  const bytes = files.reduce((sum, file) => sum + Buffer.byteLength(file.content, "utf8"), 0);
  if (bytes > limits.maxBytes) {
    problems.push(
      `the design is ${Math.ceil(bytes / 1024)} KB; the limit is ${Math.floor(limits.maxBytes / 1024)} KB`,
    );
  }

  const sound = files.filter((file) => WRITABLE.test(file.name));
  for (const file of sound) {
    if (/\.(html|svg)$/.test(file.name)) problems.push(...unsafe(file.name, file.content));
  }
  const page = sound.find((file) => file.name === PAGE);
  if (page === undefined) problems.push(`${PAGE} is missing`);
  else problems.push(...headLines(page.content));

  let manifest: TemplateManifest | undefined;
  const described = sound.find((file) => file.name === MANIFEST);
  if (described === undefined) problems.push(`${MANIFEST} is missing`);
  else {
    try {
      const json: unknown = JSON.parse(described.content);
      if (json === null || typeof json !== "object" || Array.isArray(json)) {
        problems.push(`${MANIFEST} must be one JSON object`);
      } else {
        // The id and the example are not the designer's to choose.
        manifest = parseManifest({ ...json, id: OWN_TEMPLATE_ID, example: { fields } });
        problems.push(...tooLong(manifest));
      }
    } catch (error) {
      if (error instanceof ManifestError) {
        for (const issue of error.issues) {
          const value = /^example\.fields\.([^:]+): (.*)$/s.exec(issue);
          problems.push(
            value
              ? `${MANIFEST}: the request's value for the field "${value[1]}" ${value[2]}`
              : `${MANIFEST}: ${issue}`,
          );
        }
      } else {
        problems.push(`${MANIFEST} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  if (problems.length > 0 || manifest === undefined) return { ok: false, problems };
  const written: StoredFile[] = sound.map((file) => ({
    name: file.name,
    base64: base64(file.name === MANIFEST ? `${JSON.stringify(manifest, null, 2)}\n` : file.content),
  }));
  const kept = carried.filter(
    (file) => CARRIED.test(file.name) && !PREVIEW.test(file.name) && !seen.has(file.name),
  );
  return { ok: true, manifest, files: [...written, ...kept] };
}

/** The files the designer reads and may write: the text ones. */
export function textFiles(files: StoredFile[]): DesignFile[] {
  return files
    .filter((file) => TEXT.test(file.name))
    .map((file) => ({ name: file.name, content: utf8(file) }));
}

/** Every file of a template's folder except its preview. A template is one flat folder. */
export async function readTemplateFolder(dir: string): Promise<StoredFile[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: StoredFile[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || entry.name.startsWith(".") || PREVIEW.test(entry.name)) continue;
    files.push({ name: entry.name, base64: (await readFile(path.join(dir, entry.name))).toString("base64") });
  }
  return files;
}

/**
 * Lays the files out as a folder, replacing what was there in one move: the folder is
 * written beside its place, under a name no catalogue reads, and moved in. `as` renames
 * the template: its id, which must be the folder's name, and its name when one is given.
 */
export async function writeTemplateFolder(
  dir: string,
  files: StoredFile[],
  as?: { id: string; name?: string },
): Promise<void> {
  for (const file of files) {
    if (file.name === "" || file.name.startsWith(".") || path.basename(file.name) !== file.name) {
      throw new Error(`"${file.name}" is not the name of a file in a template's folder`);
    }
  }
  const fresh = path.join(path.dirname(dir), `.${path.basename(dir)}.new`);
  await rm(fresh, { recursive: true, force: true });
  await mkdir(fresh, { recursive: true });
  try {
    for (const file of files) {
      let content = Buffer.from(file.base64, "base64");
      if (as !== undefined && file.name === MANIFEST) {
        const manifest = JSON.parse(content.toString("utf8")) as Record<string, unknown>;
        const renamed = { ...manifest, id: as.id, ...(as.name === undefined ? {} : { name: as.name }) };
        content = Buffer.from(`${JSON.stringify(renamed, null, 2)}\n`, "utf8");
      }
      await writeFile(path.join(fresh, file.name), content);
    }
    await rm(dir, { recursive: true, force: true });
    await rename(fresh, dir);
  } catch (error) {
    await rm(fresh, { recursive: true, force: true });
    throw error;
  }
}

export async function removeTemplateFolder(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}
