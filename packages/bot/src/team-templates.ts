import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import Database from "better-sqlite3";
import { type StoredFile, writeTemplateFolder } from "./design-files.ts";
import type { Store, TeamTemplateRow } from "./store/store.ts";

/** Where the templates the team saved lie as folders: the renderer reads them from here. */
export const teamTemplatesDir = (dataDir: string): string => path.join(dataDir, "templates");

/**
 * The settings of a renderer that draws inside the bot's process: it reads the team's
 * templates from the bot's data folder, also when that folder is the default one and the
 * environment names none.
 */
export const localRendererEnv = (
  env: Record<string, string | undefined>,
  dataDir: string,
): Record<string, string | undefined> => ({ ...env, RELSPOT_DATA_DIR: dataDir });

/** A template's name is a button's label in a menu of two to a row. */
export const TEMPLATE_NAME_MAX = 40;

/** The picture the renderer draws of a template, once, into its folder. */
const PREVIEW = "preview.jpg";

/**
 * How many templates the database at this path holds, read without touching it. Nothing
 * when it is of a version that had no saved templates yet.
 */
export function savedTemplateCount(file: string): number | undefined {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'templates'").get();
    if (table === undefined) return undefined;
    return (db.prepare("SELECT COUNT(*) AS n FROM templates").get() as { n: number }).n;
  } finally {
    db.close();
  }
}

/** A name as it is kept: one line, without space around it. */
export const cleanTemplateName = (name: string): string => name.normalize("NFC").replace(/\s+/gu, " ").trim();

/** A name the team can read in a menu: one line, 1 to 40 characters, not the name of another template. */
export function checkTemplateName(name: string, taken: string[]): "ok" | "empty" | "long" | "taken" {
  const clean = cleanTemplateName(name);
  if (clean === "") return "empty";
  // Counted as a reader counts them.
  if ([...clean].length > TEMPLATE_NAME_MAX) return "long";
  const key = (text: string): string => cleanTemplateName(text).toLocaleLowerCase();
  return taken.some((other) => key(other) === key(clean)) ? "taken" : "ok";
}

/** Lays one saved template out as its folder, under its id and name. Its preview is kept. */
export async function layOutTeamTemplate(
  dataDir: string,
  saved: Pick<TeamTemplateRow, "id" | "name" | "files">,
): Promise<void> {
  const dir = path.join(teamTemplatesDir(dataDir), saved.id);
  const files: StoredFile[] = [...saved.files];
  if (!files.some((file) => file.name === PREVIEW)) {
    const preview = await readFile(path.join(dir, PREVIEW)).catch(() => undefined);
    if (preview !== undefined) files.push({ name: PREVIEW, base64: preview.toString("base64") });
  }
  await writeTemplateFolder(dir, files, { id: saved.id, name: saved.name });
}

/**
 * Lays every saved template out under the data folder and removes folders that belong to
 * none. Previews are kept. The database is what holds the templates: the folders are made
 * from it, so a restored backup or a new machine has them again. A template that cannot be
 * laid out does not keep the others from it: the first such error is thrown at the end.
 */
export async function layOutTeamTemplates(store: Store, dataDir: string): Promise<void> {
  const root = teamTemplatesDir(dataDir);
  await mkdir(root, { recursive: true });
  const saved = store.teamTemplates();
  let failure: unknown;
  for (const template of saved) {
    try {
      await layOutTeamTemplate(dataDir, template);
    } catch (error) {
      failure ??= new Error(`the template "${template.id}" could not be laid out`, { cause: error });
    }
  }
  const known = new Set(saved.map((template) => template.id));
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && !known.has(entry.name)) {
      await rm(path.join(root, entry.name), { recursive: true, force: true });
    }
  }
  if (failure !== undefined) throw failure;
}
