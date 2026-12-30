import { heartbeatAge } from "./heartbeat.ts";
import { VERSION } from "./version.ts";

// A container's health check: `node packages/bot/src/health.ts` ends with 0 while the bot's
// heartbeat is fresh. With --version it prints the version this image runs.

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

if (process.argv.includes("--version")) {
  process.stdout.write(`${VERSION}\n`);
} else {
  const problem = check();
  if (problem !== undefined) {
    process.stderr.write(`${problem}\n`);
    process.exitCode = 1;
  }
}
