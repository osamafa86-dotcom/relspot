import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { heartbeatAge, startHeartbeat } from "../src/heartbeat.ts";
import { Store } from "../src/store/store.ts";
import { makeApp } from "./helpers/app.ts";
import { FakeClock } from "./helpers/fake-clock.ts";
import { repoRoot } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

const HEALTH = path.join(repoRoot, "packages/bot/src/health.ts");
const VERSION = JSON.parse(readFileSync(path.join(repoRoot, "packages/bot/package.json"), "utf8")).version;

function health(args: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, ["--import", "tsx", HEALTH, ...args], {
    cwd: repoRoot,
    env: { ...process.env, RELSPOT_HEARTBEAT_FILE: "", RELSPOT_BUILD: "", ...env },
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

describe("the heartbeat", () => {
  it("writes the time at once and again every fifteen seconds, until stopped", async () => {
    const clock = new FakeClock();
    const file = path.join(await tempDir(), "bot.heartbeat");
    const stop = startHeartbeat({ file, clock });
    expect(heartbeatAge(file, clock.now())).toBe(0);
    clock.advance(14_000);
    expect(heartbeatAge(file, clock.now())).toBe(14_000);
    clock.advance(1_000);
    expect(heartbeatAge(file, clock.now())).toBe(0);
    clock.advance(31_000);
    expect(heartbeatAge(file, clock.now())).toBe(1_000);
    stop();
    expect(clock.pending).toBe(0);
    clock.advance(60_000);
    expect(heartbeatAge(file, clock.now())).toBe(61_000);
  });

  it("has no age when there is no heartbeat, or one that cannot be read", async () => {
    const dir = await tempDir();
    expect(heartbeatAge(path.join(dir, "none"), 5)).toBeUndefined();
    writeFileSync(path.join(dir, "torn"), '{"at":');
    expect(heartbeatAge(path.join(dir, "torn"), 5)).toBeUndefined();
  });

  it("goes on when the heartbeat cannot be written, and says so once per failure", async () => {
    const clock = new FakeClock();
    const dir = await tempDir();
    writeFileSync(path.join(dir, "a-file"), "");
    const failures: unknown[] = [];
    const stop = startHeartbeat({
      file: path.join(dir, "a-file", "bot.heartbeat"),
      clock,
      onError: (error) => failures.push(error),
    });
    clock.advance(15_000);
    stop();
    expect(failures).toHaveLength(2);
  });
});

describe("health.ts", () => {
  it("ends with 0 for a fresh heartbeat, 1 for a stale one and 1 for none", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "bot.heartbeat");
    expect((await health([], { RELSPOT_HEARTBEAT_FILE: file })).code).toBe(1);

    writeFileSync(file, JSON.stringify({ at: Date.now() }));
    expect((await health([], { RELSPOT_HEARTBEAT_FILE: file })).code).toBe(0);

    writeFileSync(file, JSON.stringify({ at: Date.now() - 120_000 }));
    const stale = await health([], { RELSPOT_HEARTBEAT_FILE: file });
    expect(stale.code).toBe(1);
    expect(stale.stderr).toMatch(/12\d seconds/);
    // How old a heartbeat may be is a setting.
    expect((await health([], { RELSPOT_HEARTBEAT_FILE: file, RELSPOT_HEALTH_MAX_AGE_S: "600" })).code).toBe(
      0,
    );
  });

  it("names the setting when no heartbeat file is set", async () => {
    const result = await health([], {});
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("RELSPOT_HEARTBEAT_FILE");
  });

  it("prints the version it runs, with the build", async () => {
    const result = await health(["--version"], { RELSPOT_BUILD: "abc1234" });
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe(`${VERSION}+abc1234`);
  });
});

describe("health.ts --status", () => {
  it("says what it runs and that there is nothing yet: no heartbeat, no database, no backup", async () => {
    const dataDir = await tempDir();
    const result = await health(["--status"], {
      RELSPOT_HEARTBEAT_FILE: path.join(dataDir, "bot.heartbeat"),
      RELSPOT_DATA_DIR: dataDir,
      RELSPOT_BUILD: "abc1234",
    });
    expect(result.stdout.split("\n").filter((line) => line !== "")).toEqual([
      `version    ${VERSION}+abc1234`,
      "heartbeat  none",
      "database   none yet",
      "backup     none yet",
    ]);
    // A report, not a check: it ends with 0 whatever it has to say.
    expect(result.code).toBe(0);
  });

  it("gives the heartbeat's age, the database's version and the newest backup", async () => {
    const dataDir = await tempDir();
    const file = path.join(dataDir, "bot.heartbeat");
    const store = new Store(path.join(dataDir, "relspot.db"));
    mkdirSync(path.join(dataDir, "backups"), { recursive: true });
    await store.backup(path.join(dataDir, "backups", "relspot-2026-12-29.db"));
    await store.backup(path.join(dataDir, "backups", "relspot-2026-12-30.db"));
    utimesSync(
      path.join(dataDir, "backups", "relspot-2026-12-29.db"),
      new Date(),
      new Date(Date.now() - 86_400_000),
    );
    writeFileSync(path.join(dataDir, "backups", "notes.txt"), "not a backup");
    store.close();
    writeFileSync(file, JSON.stringify({ at: Date.now() - 4000 }));

    const result = await health(["--status"], {
      RELSPOT_HEARTBEAT_FILE: file,
      RELSPOT_DATA_DIR: dataDir,
      RELSPOT_BUILD: "abc1234",
    });
    expect(result.stderr).toBe("");
    const lines = result.stdout.split("\n");
    expect(lines[1]).toMatch(/^heartbeat {2}[4-9] seconds ago$/);
    expect(lines[2]).toMatch(/^database {3}schema version \d+$/);
    expect(lines[3]).toMatch(/^backup {5}relspot-2026-12-30\.db, \d+ seconds ago$/);
    expect(result.code).toBe(0);
  });
});

describe("the bot's heartbeat", () => {
  it("is written while the bot listens and no longer after stop()", async () => {
    const file = path.join(await tempDir(), "bot.heartbeat");
    const t = await makeApp({ env: { RELSPOT_HEARTBEAT_FILE: file } });
    expect(existsSync(file)).toBe(false);
    await t.app.start();
    expect(heartbeatAge(file, t.clock.now())).toBe(0);
    t.clock.advance(15_000);
    expect(heartbeatAge(file, t.clock.now())).toBe(0);
    await t.app.stop();
    t.clock.advance(45_000);
    expect(heartbeatAge(file, t.clock.now())).toBe(45_000);
  });

  it("writes none when no file is set", async () => {
    const t = await makeApp();
    await t.app.start();
    expect(t.config.heartbeatFile).toBeUndefined();
    await t.app.stop();
  });
});
