import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const read = (file: string): string => readFileSync(path.join(repoRoot, file), "utf8");
const runbook = read("deploy/README.md");

/** What the kit's scripts read from their own environment, not from the settings file. */
const OF_THE_KIT = [
  "RELSPOT_ENV_FILE",
  "RELSPOT_DATA_DIR",
  "RELSPOT_LOG_TAIL",
  "RELSPOT_SWITCH_TIMEOUT_S",
  "RELSPOT_COMPOSE_OVERRIDE",
  "RELSPOT_DOCKER_BUILD_FLAGS",
];

describe("the runbook", () => {
  it("hands the channel's secrets over under the names the settings script takes", () => {
    const help = spawnSync("bash", [path.join(repoRoot, "deploy/settings.sh"), "--help"], {
      encoding: "utf8",
    });
    const taken = [...help.stdout.matchAll(/^ {2}(RELSPOT_[A-Z0-9_]+) +[A-Z0-9_]+$/gm)].map((m) => m[1]);
    const handed = [...runbook.matchAll(/^([A-Z0-9_]+): \$\{\{ secrets\.([A-Z0-9_]+) \}\}$/gm)];

    expect(taken).toHaveLength(7);
    expect(handed.map((m) => m[1])).toEqual(taken);
    for (const [, name, secret] of handed) expect(secret).toBe(name);
  });

  it("names no setting that the example settings file does not know", () => {
    const known = new Set([
      ...[...read("deploy/env.example").matchAll(/^#? ?([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]),
      ...[...runbook.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]),
      ...OF_THE_KIT,
    ]);
    const named = new Set(
      [...runbook.matchAll(/\b((?:RELSPOT|TELEGRAM|ANTHROPIC|GEMINI)_[A-Z0-9_]+)\b/g)].map((m) => m[1]),
    );

    expect(named.size).toBeGreaterThan(20);
    expect([...named].filter((name) => !known.has(name as string))).toEqual([]);
  });

  it("uses no command the deploy script does not have", () => {
    const usage = spawnSync("bash", [path.join(repoRoot, "deploy/relspot.sh"), "help"], {
      encoding: "utf8",
    }).stdout;
    const commands = new Set(
      [...usage.matchAll(/^ {2}([a-z][a-z-]+(?: \| [a-z-]+)*)(?: |$)/gm)].flatMap((m) =>
        (m[1] as string).split(" | "),
      ),
    );
    const used = new Set(
      [...runbook.matchAll(/(?:deploy\/relspot\.sh"?|`relspot\.sh) ([a-z][a-z-]+)/g)].map((m) => m[1]),
    );

    expect(commands.has("install") && commands.has("telegram-logout") && commands.has("stop")).toBe(true);
    expect(used.size).toBeGreaterThan(8);
    expect([...used].filter((command) => !commands.has(command as string))).toEqual([]);
  });
});
