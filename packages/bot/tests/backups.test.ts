import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, onTestFinished } from "vitest";
import type { Archive } from "../src/archive.ts";
import { BackupError, Backups, databaseVersion, restoreDatabase, verifyBackup } from "../src/backups.ts";
import { createLogger } from "../src/log.ts";
import { SCHEMA_VERSION } from "../src/store/schema.ts";
import { Store } from "../src/store/store.ts";
import { makeApp } from "./helpers/app.ts";
import { FakeArchive } from "./helpers/fake-archive.ts";
import { FakeClock } from "./helpers/fake-clock.ts";
import { repoRoot } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

const DAY = 24 * 60 * 60 * 1000;
/** 22:30 UTC on 30 December 2026: already the 31st in Riyadh. */
const LATE = Date.UTC(2026, 11, 30, 22, 30);

async function setup(opts: { store?: Pick<Store, "backup">; keepDays?: number; archive?: Archive } = {}) {
  const dir = path.join(await tempDir(), "backups");
  const store = new Store(":memory:");
  onTestFinished(() => store.close());
  const clock = new FakeClock(LATE);
  const logs: string[] = [];
  const backups = new Backups({
    store: opts.store ?? store,
    clock,
    dir,
    keepDays: opts.keepDays ?? 7,
    timeZone: "Asia/Riyadh",
    log: createLogger({ secrets: [], write: (line) => logs.push(line) }),
    ...(opts.archive === undefined ? {} : { archive: opts.archive }),
  });
  return { dir, store, clock, backups, logs };
}

describe("Backups", () => {
  it("makes one backup a day, named by the team's date", async () => {
    const t = await setup();
    const first = await t.backups.run();
    expect(first.made).toBe(path.join(t.dir, "relspot-2026-12-31.db"));
    expect(existsSync(first.made as string)).toBe(true);
    // Later the same day there is nothing to make.
    t.clock.advance(3 * 60 * 60 * 1000);
    expect((await t.backups.run()).made).toBeUndefined();
    t.clock.advance(DAY);
    expect((await t.backups.run()).made).toBe(path.join(t.dir, "relspot-2027-01-01.db"));
    expect(readdirSync(t.dir).sort()).toEqual(["relspot-2026-12-31.db", "relspot-2027-01-01.db"]);
  });

  it("a backup holds what was written before it and passes the integrity check", async () => {
    const t = await setup();
    t.store.upsertUser({ telegramId: 5, name: "سلمى", username: "salma" });
    const { made } = await t.backups.run();
    t.store.upsertUser({ telegramId: 6, name: "خالد", username: null });

    expect(() => verifyBackup(made as string)).not.toThrow();
    const copy = new Store(made as string);
    onTestFinished(() => copy.close());
    expect(copy.getUser(5)?.name).toBe("سلمى");
    expect(copy.getUser(6)).toBeUndefined();
  });

  it("drops its own files older than seven days and leaves other files alone", async () => {
    const t = await setup();
    mkdirSync(t.dir, { recursive: true });
    const others = ["pre-deploy-abc1234.db", "notes.txt", "relspot-latest.db", "relspot-2026-12-01.db.txt"];
    for (const name of [
      "relspot-2026-12-20.db",
      "relspot-2026-12-24.db",
      "relspot-2026-12-25.db",
      "relspot-2026-12-30.db",
      ...others,
    ]) {
      writeFileSync(path.join(t.dir, name), "x");
    }
    const { dropped } = await t.backups.run();
    // Seven days are kept, today among them: the 25th to the 31st.
    expect(dropped.map((file) => path.basename(file)).sort()).toEqual([
      "relspot-2026-12-20.db",
      "relspot-2026-12-24.db",
    ]);
    expect(readdirSync(t.dir).sort()).toEqual(
      ["relspot-2026-12-25.db", "relspot-2026-12-30.db", "relspot-2026-12-31.db", ...others].sort(),
    );
  });

  it("leaves no partial file when the backup fails, and makes it at the next run", async () => {
    let fail = true;
    const real = new Store(":memory:");
    onTestFinished(() => real.close());
    const t = await setup({
      store: {
        backup: async (file) => {
          if (!fail) return real.backup(file);
          writeFileSync(file, "half a database");
          throw new Error("no space left on device");
        },
      },
    });
    mkdirSync(t.dir, { recursive: true });
    writeFileSync(path.join(t.dir, "relspot-2026-12-01.db"), "x");

    await expect(t.backups.run()).rejects.toThrow("no space left on device");
    // Nothing half-written, and nothing older dropped while there is no new one.
    expect(readdirSync(t.dir)).toEqual(["relspot-2026-12-01.db"]);

    fail = false;
    const next = await t.backups.run();
    expect(next.made).toBe(path.join(t.dir, "relspot-2026-12-31.db"));
    expect(next.dropped.map((file) => path.basename(file))).toEqual(["relspot-2026-12-01.db"]);
  });

  it("does not keep a copy that is not a database", async () => {
    const t = await setup({
      store: {
        backup: async (file) => writeFileSync(file, "this is not a database, only a file"),
      },
    });
    await expect(t.backups.run()).rejects.toThrow(BackupError);
    expect(existsSync(t.dir) ? readdirSync(t.dir) : []).toEqual([]);
  });

  it("clears a partial file an earlier run left behind", async () => {
    const t = await setup();
    mkdirSync(t.dir, { recursive: true });
    writeFileSync(path.join(t.dir, "relspot-2026-12-29.db.partial"), "half");
    await t.backups.run();
    expect(readdirSync(t.dir)).toEqual(["relspot-2026-12-31.db"]);
  });
});

describe("Backups with a permanent archive", () => {
  const puts = (archive: FakeArchive): string[] =>
    archive.calls.filter((call) => call.op === "put").map((call) => call.key);

  it("puts the day's backup in the archive, once", async () => {
    const archive = new FakeArchive();
    const t = await setup({ archive });
    const { made } = await t.backups.run();
    expect(archive.objects.get("backups/relspot-2026-12-31.db")).toEqual(readFileSync(made as string));
    t.clock.advance(60 * 60 * 1000);
    await t.backups.run();
    expect(puts(archive)).toEqual(["backups/relspot-2026-12-31.db"]);
    t.clock.advance(DAY);
    await t.backups.run();
    expect(puts(archive)).toEqual(["backups/relspot-2026-12-31.db", "backups/relspot-2027-01-01.db"]);
  });

  it("keeps the backup when the archive cannot be reached, and puts it there at the next run", async () => {
    const archive = new FakeArchive();
    archive.down = true;
    const t = await setup({ archive });
    const { made } = await t.backups.run();
    expect(existsSync(made as string)).toBe(true);
    expect(archive.keys()).toEqual([]);
    expect(t.logs.join("\n")).toContain("the backup could not be put in the archive");

    archive.down = false;
    t.clock.advance(60 * 60 * 1000);
    expect((await t.backups.run()).made).toBeUndefined();
    expect(archive.keys()).toEqual(["backups/relspot-2026-12-31.db"]);
  });

  it("does not put a backup again that a run before this one already put there", async () => {
    const archive = new FakeArchive();
    const first = await setup({ archive });
    const { made } = await first.backups.run();
    // The bot starts again the same day: another Backups over the same folder.
    const again = new Backups({
      store: first.store,
      clock: first.clock,
      dir: first.dir,
      keepDays: 7,
      timeZone: "Asia/Riyadh",
      log: createLogger({ secrets: [], write: () => {} }),
      archive,
    });
    await again.run();
    expect(puts(archive)).toEqual(["backups/relspot-2026-12-31.db"]);
    // A backup that is not the one in the archive is put there: the same name, other bytes.
    writeFileSync(made as string, "not what the archive holds");
    const third = new Backups({
      store: first.store,
      clock: first.clock,
      dir: first.dir,
      keepDays: 7,
      timeZone: "Asia/Riyadh",
      log: createLogger({ secrets: [], write: () => {} }),
      archive,
    });
    await third.run();
    expect(puts(archive)).toHaveLength(2);
  });
});

describe("verifyBackup", () => {
  it("refuses an empty file, which SQLite itself would open", async () => {
    const file = path.join(await tempDir(), "empty.db");
    writeFileSync(file, "");
    expect(() => verifyBackup(file)).toThrow(BackupError);
    expect(() => verifyBackup(path.join(path.dirname(file), "none.db"))).toThrow(BackupError);
  });
});

describe("databaseVersion", () => {
  it("takes nothing away from beside a database: a bot may have opened it meanwhile", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "relspot.db");
    new Store(file).close();
    // A bot that ended cleanly leaves the database alone in its folder.
    expect(readdirSync(dir)).toEqual(["relspot.db"]);

    expect(databaseVersion(file)).toBe(String(SCHEMA_VERSION));
    // What SQLite put beside it for the reading has the names of a running bot's own
    // files, and stays.
    expect(readdirSync(dir).sort()).toEqual(["relspot.db", "relspot.db-shm", "relspot.db-wal"]);

    // A backup is a copy nothing else has open: it is left as it was found.
    const copy = path.join(dir, "copy.db");
    copyFileSync(file, copy);
    verifyBackup(copy);
    expect(readdirSync(dir).filter((name) => name.startsWith("copy.db"))).toEqual(["copy.db"]);
  });
});

describe("backup-now.ts", () => {
  const SCRIPT = path.join(repoRoot, "packages/bot/src/backup-now.ts");
  function backupNow(args: string[], env: Record<string, string>) {
    const child = spawn(process.execPath, ["--import", "tsx", SCRIPT, ...args], {
      cwd: repoRoot,
      env: { ...process.env, RELSPOT_DATA_DIR: "", ...env },
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    return new Promise<{ code: number | null; stderr: string }>((resolve) =>
      child.on("exit", (code) => resolve({ code, stderr })),
    );
  }

  it("backup-now writes a verified copy beside a running store", async () => {
    const dataDir = await tempDir();
    const running = new Store(path.join(dataDir, "relspot.db"));
    onTestFinished(() => running.close());
    running.upsertUser({ telegramId: 5, name: "سلمى", username: null });
    const target = path.join(dataDir, "backups", "pre-deploy-abc1234.db");

    const result = await backupNow([target], { RELSPOT_DATA_DIR: dataDir });
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(() => verifyBackup(target)).not.toThrow();
    expect(readdirSync(path.dirname(target))).toEqual(["pre-deploy-abc1234.db"]);
    const copy = new Store(target);
    onTestFinished(() => copy.close());
    expect(copy.getUser(5)?.name).toBe("سلمى");
    // The running bot goes on writing.
    running.upsertUser({ telegramId: 6, name: "خالد", username: null });
    expect(running.getUser(6)).toBeDefined();
  });

  it("ends with 1 and says why: no file named, no data folder, no database", async () => {
    const dataDir = await tempDir();
    const none = await backupNow([], { RELSPOT_DATA_DIR: dataDir });
    expect(none.code).toBe(1);
    expect(none.stderr).toContain("backup-now.ts <file>");

    const unset = await backupNow([path.join(dataDir, "x.db")], {});
    expect(unset.code).toBe(1);
    expect(unset.stderr).toContain("RELSPOT_DATA_DIR");

    const empty = await backupNow([path.join(dataDir, "x.db")], { RELSPOT_DATA_DIR: dataDir });
    expect(empty.code).toBe(1);
    expect(empty.stderr).toContain("relspot.db");
    expect(existsSync(path.join(dataDir, "x.db"))).toBe(false);
  });
});

/**
 * A data folder as a bot that was stopped hard leaves it: the database with its last
 * writes still in the file beside it. `backup` holds user 5 only; user 6 came after it.
 */
async function stoppedHard(): Promise<{ dataDir: string; dbFile: string; backup: string }> {
  const live = await tempDir();
  const running = new Store(path.join(live, "relspot.db"));
  onTestFinished(() => running.close());
  running.upsertUser({ telegramId: 5, name: "سلمى", username: null });
  const dataDir = await tempDir();
  const backup = path.join(dataDir, "backups", "pre-deploy-abc1234.db");
  mkdirSync(path.dirname(backup));
  await running.backup(backup);
  running.upsertUser({ telegramId: 6, name: "خالد", username: null });
  for (const side of ["", "-wal", "-shm"]) {
    copyFileSync(path.join(live, `relspot.db${side}`), path.join(dataDir, `relspot.db${side}`));
  }
  return { dataDir, dbFile: path.join(dataDir, "relspot.db"), backup };
}

describe("restoreDatabase", () => {
  it("puts the backup in place and keeps the database it replaces, whole, beside it", async () => {
    const t = await stoppedHard();
    const kept = await restoreDatabase(t.dbFile, t.backup, "20261230T220000Z");
    expect(kept).toBe(`${t.dbFile}.replaced-20261230T220000Z`);
    // Nothing of the old database is left where the new one would read it.
    expect(readdirSync(t.dataDir).sort()).toEqual([
      "backups",
      "relspot.db",
      "relspot.db.replaced-20261230T220000Z",
      "relspot.db.replaced-20261230T220000Z-shm",
      "relspot.db.replaced-20261230T220000Z-wal",
    ]);
    expect(() => verifyBackup(t.dbFile)).not.toThrow();
    const restored = new Store(t.dbFile);
    onTestFinished(() => restored.close());
    expect(restored.getUser(5)?.name).toBe("سلمى");
    expect(restored.getUser(6)).toBeUndefined();
    // The one it replaced still opens, with what was written after the backup.
    const old = new Store(kept as string);
    onTestFinished(() => old.close());
    expect(old.getUser(6)?.name).toBe("خالد");
    // The backup is still where it was.
    expect(() => verifyBackup(t.backup)).not.toThrow();
  });

  it("refuses a file that is not a database of this bot and leaves the database as it was", async () => {
    const t = await stoppedHard();
    const before = readdirSync(t.dataDir).sort();
    const notOne = path.join(t.dataDir, "backups", "notes.db");
    writeFileSync(notOne, "not a database");
    await expect(restoreDatabase(t.dbFile, notOne, "20261230T220000Z")).rejects.toThrow(BackupError);
    await expect(
      restoreDatabase(t.dbFile, path.join(t.dataDir, "backups", "missing.db"), "20261230T220000Z"),
    ).rejects.toThrow(BackupError);
    expect(readdirSync(t.dataDir).sort()).toEqual(before);
    const still = new Store(t.dbFile);
    onTestFinished(() => still.close());
    expect(still.getUser(6)?.name).toBe("خالد");
  });

  it("refuses a backup of a newer version by both versions, and leaves the database as it was", async () => {
    const t = await stoppedHard();
    const newer = path.join(t.dataDir, "backups", "pre-rollback-def5678.db");
    copyFileSync(t.backup, newer);
    const db = new Database(newer);
    db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(SCHEMA_VERSION + 1));
    db.close();
    const before = readdirSync(t.dataDir).sort();

    await expect(restoreDatabase(t.dbFile, newer, "20261230T220000Z")).rejects.toThrow(
      `is at version ${SCHEMA_VERSION + 1}; this version reads up to ${SCHEMA_VERSION}`,
    );
    expect(readdirSync(t.dataDir).sort()).toEqual(before);
    const still = new Store(t.dbFile);
    onTestFinished(() => still.close());
    expect(still.getUser(6)?.name).toBe("خالد");
  });

  it("puts the backup in place when there is no database to replace", async () => {
    const t = await stoppedHard();
    const empty = await tempDir();
    const kept = await restoreDatabase(path.join(empty, "relspot.db"), t.backup, "20261230T220000Z");
    expect(kept).toBeUndefined();
    expect(readdirSync(empty)).toEqual(["relspot.db"]);
    expect(() => verifyBackup(path.join(empty, "relspot.db"))).not.toThrow();
  });
});

describe("restore-now.ts", () => {
  const SCRIPT = path.join(repoRoot, "packages/bot/src/restore-now.ts");
  function restoreNow(args: string[], env: Record<string, string>) {
    const child = spawn(process.execPath, ["--import", "tsx", SCRIPT, ...args], {
      cwd: repoRoot,
      env: { ...process.env, RELSPOT_DATA_DIR: "", ...env },
    });
    const out = { stdout: "", stderr: "" };
    child.stdout.on("data", (chunk: Buffer) => {
      out.stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      out.stderr += chunk.toString("utf8");
    });
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) =>
      child.on("exit", (code) => resolve({ code, ...out })),
    );
  }

  it("restore-now puts a backup in place and names the file the old database is kept in", async () => {
    const t = await stoppedHard();
    const result = await restoreNow([t.backup], { RELSPOT_DATA_DIR: t.dataDir });
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/relspot\.db\.replaced-\d{8}T\d{6}Z/);
    const restored = new Store(t.dbFile);
    onTestFinished(() => restored.close());
    expect(restored.getUser(5)?.name).toBe("سلمى");
    expect(restored.getUser(6)).toBeUndefined();
  });

  it("ends with 1 and says why: no file named, no data folder, not a backup", async () => {
    const t = await stoppedHard();
    const none = await restoreNow([], { RELSPOT_DATA_DIR: t.dataDir });
    expect(none.code).toBe(1);
    expect(none.stderr).toContain("restore-now.ts <file>");

    const unset = await restoreNow([t.backup], {});
    expect(unset.code).toBe(1);
    expect(unset.stderr).toContain("RELSPOT_DATA_DIR");

    const notOne = path.join(t.dataDir, "backups", "notes.db");
    writeFileSync(notOne, "not a database");
    const refused = await restoreNow([notOne], { RELSPOT_DATA_DIR: t.dataDir });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("notes.db");
    expect(readdirSync(t.dataDir).filter((name) => name.includes("replaced"))).toEqual([]);
  });
});

describe("the bot's backups", () => {
  it("backs the database up at start and again with the hourly sweep on a new day", async () => {
    const t = await makeApp({ env: { RELSPOT_TIME_ZONE: "UTC" } });
    const dir = path.join(t.dataDir, "backups");
    await t.app.start();
    const first = readdirSync(dir);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatch(/^relspot-\d{4}-\d{2}-\d{2}\.db$/);
    expect(() => verifyBackup(path.join(dir, first[0] as string))).not.toThrow();

    t.clock.advance(DAY);
    await t.app.settled();
    expect(readdirSync(dir)).toHaveLength(2);
    await t.app.stop();
  });

  it("keeps as many days as RELSPOT_BACKUP_KEEP_DAYS says, seven unless set", async () => {
    expect((await makeApp()).config.backupKeepDays).toBe(7);
    expect((await makeApp({ env: { RELSPOT_BACKUP_KEEP_DAYS: "30" } })).config.backupKeepDays).toBe(30);
    await expect(makeApp({ env: { RELSPOT_BACKUP_KEEP_DAYS: "0" } })).rejects.toThrow(
      "RELSPOT_BACKUP_KEEP_DAYS",
    );
  });

  it("goes on listening when the backup cannot be made, and says so in the log", async () => {
    const t = await makeApp();
    // A file where the backups folder should be.
    writeFileSync(path.join(t.dataDir, "backups"), "in the way");
    await t.app.start();
    expect(t.logs.join("\n")).toContain("the database could not be backed up");
    expect(t.logs.join("\n")).toContain("the bot is listening");
    await t.app.stop();
  });
});
