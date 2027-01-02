import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { databaseVersion } from "./backups.ts";
import { heartbeatAge } from "./heartbeat.ts";
import { VERSION } from "./version.ts";

// A container's health check: `node packages/bot/src/health.ts` ends with 0 while the bot's
// heartbeat is fresh. With --version it prints the version this image runs. With --status
// it prints that, the heartbeat's age, the database's schema version and the newest backup:
// a report, which ends with 0 whatever it has to say.

const setting = (name: string): string | undefined => {
  const value = process.env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
};

function check(): string | undefined {
  const file = setting("RELSPOT_HEARTBEAT_FILE");
  if (file === undefined) return "RELSPOT_HEARTBEAT_FILE is not set";
  const raw = setting("RELSPOT_HEALTH_MAX_AGE_S") ?? "60";
  const maxAgeS = Number(raw);
  if (!Number.isFinite(maxAgeS) || maxAgeS <= 0) {
    return `RELSPOT_HEALTH_MAX_AGE_S must be a number of seconds, got "${raw}"`;
  }
  const age = heartbeatAge(file, Date.now());
  if (age === undefined) return `the bot has written no heartbeat at ${file}`;
  if (age > maxAgeS * 1000) {
    return `the bot's last heartbeat is ${Math.round(age / 1000)} seconds old (at most ${maxAgeS})`;
  }
  return undefined;
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const ago = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 120) return `${seconds} seconds ago`;
  if (seconds < 2 * 3600) return `${Math.round(seconds / 60)} minutes ago`;
  if (seconds < 2 * 86_400) return `${Math.round(seconds / 3600)} hours ago`;
  return `${Math.round(seconds / 86_400)} days ago`;
};

function heartbeat(): string {
  const file = setting("RELSPOT_HEARTBEAT_FILE");
  const age = file === undefined ? undefined : heartbeatAge(file, Date.now());
  return age === undefined ? "none" : ago(age);
}

function database(dataDir: string | undefined): string {
  if (dataDir === undefined) return "RELSPOT_DATA_DIR is not set";
  const file = path.join(dataDir, "relspot.db");
  if (!existsSync(file)) return "none yet";
  try {
    return `schema version ${databaseVersion(file)}`;
  } catch (error) {
    return `cannot be read (${reason(error)})`;
  }
}

function newestBackup(dataDir: string | undefined): string {
  if (dataDir === undefined) return "RELSPOT_DATA_DIR is not set";
  const dir = path.join(dataDir, "backups");
  let newest: { name: string; at: number } | undefined;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".db")) continue;
      const at = statSync(path.join(dir, name)).mtimeMs;
      if (newest === undefined || at > newest.at) newest = { name, at };
    }
  } catch {
    // No folder yet is no backup yet.
  }
  return newest === undefined ? "none yet" : `${newest.name}, ${ago(Date.now() - newest.at)}`;
}

if (process.argv.includes("--version")) {
  process.stdout.write(`${VERSION}\n`);
} else if (process.argv.includes("--status")) {
  const dataDir = setting("RELSPOT_DATA_DIR");
  process.stdout.write(
    `${[
      `version    ${VERSION}`,
      `heartbeat  ${heartbeat()}`,
      `database   ${database(dataDir)}`,
      `backup     ${newestBackup(dataDir)}`,
    ].join("\n")}\n`,
  );
} else {
  const problem = check();
  if (problem !== undefined) {
    process.stderr.write(`${problem}\n`);
    process.exitCode = 1;
  }
}
