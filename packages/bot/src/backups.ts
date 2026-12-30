import { existsSync, rmSync } from "node:fs";
import { copyFile, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import Database from "better-sqlite3";
import { type Archive, archiveKeys } from "./archive.ts";
import type { Clock } from "./clock.ts";
import type { Logger } from "./log.ts";
import { SCHEMA_VERSION } from "./store/schema.ts";
import type { Store } from "./store/store.ts";

/** A backup that could not be made, or a file that is not a backup of this bot's database. */
export class BackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupError";
  }
}

/** The file itself, and what SQLite may leave beside a database file it had open. */
const SIDE_FILES = ["", "-wal", "-shm"] as const;

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Checks that `file` is a whole database of this bot: it opens, passes SQLite's integrity
 * check and names a schema version. An empty file passes the first two, so the third counts.
 */
export function verifyBackup(file: string): void {
  backupVersion(file);
}

/**
 * The schema version a backup names, after that check. A backup is a copy that nothing
 * else has open, and it is left as it was found.
 */
function backupVersion(file: string): string {
  // Reading a copy of a database kept in WAL mode makes SQLite put two empty files beside
  // it. Those that were not there before are taken away again.
  const mine = SIDE_FILES.slice(1).filter((side) => !existsSync(file + side));
  try {
    return check(file);
  } finally {
    for (const side of mine) rmSync(file + side, { force: true });
  }
}

/**
 * The schema version the bot's own database names, after the same check. The file is
 * opened for reading only, and nothing beside it is touched: a bot that opens the
 * database while this looks has files of its own there, under the names SQLite would
 * give this reading's.
 */
export function databaseVersion(file: string): string {
  return check(file);
}

function check(file: string): string {
  let db: Database.Database;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
  } catch (error) {
    throw new BackupError(`"${file}" cannot be opened as a database (${reason(error)})`);
  }
  try {
    const result = db.pragma("integrity_check", { simple: true });
    if (result !== "ok") throw new BackupError(`"${file}" fails the integrity check (${String(result)})`);
    const version = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as
      | { value: string }
      | undefined;
    if (version === undefined) throw new BackupError(`"${file}" names no schema version`);
    return version.value;
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw new BackupError(`"${file}" is not a database of this bot (${reason(error)})`);
  } finally {
    db.close();
  }
}

/**
 * Writes a copy with `write`, checks it, and only then gives it its name. A copy that
 * could not be finished or does not pass the check leaves nothing behind.
 */
async function writeVerified(target: string, write: (file: string) => Promise<unknown>): Promise<void> {
  const partial = `${target}.partial`;
  await mkdir(path.dirname(target), { recursive: true });
  try {
    for (const side of SIDE_FILES) await rm(partial + side, { force: true });
    await write(partial);
    verifyBackup(partial);
    await rename(partial, target);
  } catch (error) {
    for (const side of SIDE_FILES) await rm(partial + side, { force: true });
    throw error;
  }
}

/**
 * Copies the database file `dbFile` to `target` while a bot may be writing to it. The
 * database is opened for reading only: it is copied as it stands, and a version of the
 * bot newer than the one that wrote it changes nothing in it by making the copy.
 */
export async function backupDatabase(dbFile: string, target: string): Promise<void> {
  let db: Database.Database;
  try {
    db = new Database(dbFile, { readonly: true, fileMustExist: true });
  } catch (error) {
    throw new BackupError(`the database "${dbFile}" cannot be opened (${reason(error)})`);
  }
  try {
    await writeVerified(target, (file) => db.backup(file));
  } finally {
    db.close();
  }
}

/**
 * Makes the backup `backup` the database `dbFile`, for a bot that is not running. The
 * database it replaces is kept beside it, with what SQLite left beside that one, as
 * `<dbFile>.replaced-<stamp>`: it still opens under that name, and nothing of it stays
 * where the restored database would read it. Returns that name, or undefined when there
 * was no database to replace. A file that is not a backup of this bot changes nothing.
 */
export async function restoreDatabase(
  dbFile: string,
  backup: string,
  stamp: string,
): Promise<string | undefined> {
  if (!existsSync(backup)) throw new BackupError(`there is no file "${backup}"`);
  // A database of a newer version would be put in place and then refused by the bot.
  const named = backupVersion(backup);
  const version = Number(named);
  if (!Number.isInteger(version) || version < 1) {
    throw new BackupError(`"${backup}" names its version as "${named}", which is not one`);
  }
  if (version > SCHEMA_VERSION) {
    throw new BackupError(`"${backup}" is at version ${version}; this version reads up to ${SCHEMA_VERSION}`);
  }
  // The copy is finished and checked before anything is moved.
  const incoming = `${dbFile}.restoring`;
  try {
    for (const side of SIDE_FILES) await rm(incoming + side, { force: true });
    await copyFile(backup, incoming);
    verifyBackup(incoming);
  } catch (error) {
    for (const side of SIDE_FILES) await rm(incoming + side, { force: true });
    throw error instanceof BackupError
      ? error
      : new BackupError(`"${backup}" could not be copied to "${dbFile}" (${reason(error)})`);
  }
  const kept = `${dbFile}.replaced-${stamp}`;
  const replaced = existsSync(dbFile);
  for (const side of SIDE_FILES) {
    if (existsSync(dbFile + side)) await rename(dbFile + side, kept + side);
  }
  await rename(incoming, dbFile);
  return replaced ? kept : undefined;
}

/** The calendar date at `now` in `timeZone`, as YYYY-MM-DD. */
function localDate(now: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(now));
  const part = (type: string): string => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** The date `days` after `date` (before it, when negative). */
function shiftDate(date: string, days: number): string {
  const [year = 0, month = 1, day = 1] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

const OWN = /^relspot-(\d{4}-\d{2}-\d{2})\.db$/;
const OWN_PARTIAL = /^relspot-\d{4}-\d{2}-\d{2}\.db\.partial(-wal|-shm)?$/;

/**
 * The daily backups of the database: one file a day in `dir`, named by the team's date,
 * the last `keepDays` days kept. Other files in the folder are not its own and are left.
 * With an archive, each day's backup is also put there, where it stays.
 */
export class Backups {
  readonly #deps: {
    store: Pick<Store, "backup">;
    clock: Clock;
    dir: string;
    keepDays: number;
    timeZone: string;
    log: Logger;
    archive?: Archive;
  };
  /** The name of the backup this run of the bot knows to be in the archive. */
  #archived: string | undefined;

  constructor(deps: {
    store: Pick<Store, "backup">;
    clock: Clock;
    dir: string;
    keepDays: number;
    timeZone: string;
    log: Logger;
    /** The permanent archive: each day's backup is also put there, and never dropped from it. */
    archive?: Archive;
  }) {
    this.#deps = deps;
  }

  /** The file of the day `now` falls on. */
  fileFor(now: number): string {
    return path.join(this.#deps.dir, `relspot-${localDate(now, this.#deps.timeZone)}.db`);
  }

  /**
   * Makes today's backup when there is none, verifies it, and drops its own files older
   * than `keepDays`. Nothing is dropped unless today's backup is there.
   */
  async run(): Promise<{ made?: string; dropped: string[] }> {
    const { store, clock, dir, keepDays, timeZone, log, archive } = this.#deps;
    await mkdir(dir, { recursive: true });
    for (const name of await readdir(dir)) {
      if (OWN_PARTIAL.test(name)) await rm(path.join(dir, name), { force: true });
    }

    const today = localDate(clock.now(), timeZone);
    const file = path.join(dir, `relspot-${today}.db`);
    let made: string | undefined;
    if (!existsSync(file)) {
      await writeVerified(file, (partial) => store.backup(partial));
      made = file;
      log.info("the database was backed up", { file });
    }
    // One that did not get into the archive is put there with the next round.
    if (archive !== undefined && this.#archived !== today) {
      try {
        const key = archiveKeys.backup(path.basename(file));
        const { size } = await stat(file);
        // After a restart the same day, what is there already is not sent again.
        const there = (await archive.list(key)).some((entry) => entry.key === key && entry.bytes === size);
        if (!there) {
          await archive.put(key, file);
          log.info("the backup was put in the archive", { key });
        }
        this.#archived = today;
      } catch (error) {
        log.warn("the backup could not be put in the archive: it is tried again with the next round", {
          file,
          error,
        });
      }
    }

    const firstKept = shiftDate(today, -(keepDays - 1));
    const dropped: string[] = [];
    for (const name of (await readdir(dir)).sort()) {
      const date = OWN.exec(name)?.[1];
      if (date === undefined || date >= firstKept) continue;
      await rm(path.join(dir, name), { force: true });
      dropped.push(path.join(dir, name));
    }
    if (dropped.length > 0) log.info("old backups were dropped", { dropped });
    return made === undefined ? { dropped } : { made, dropped };
  }
}
