import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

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

  it("its first-installation text installs from the branch it names, also while main does not hold the kit", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "relspot-runbook-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    // A repository whose main holds a README alone, and whose branch "kit" holds the two scripts.
    const origin = path.join(dir, "origin");
    mkdirSync(origin);
    const git = (...args: string[]): void => {
      const ran = spawnSync(
        "git",
        ["-c", "user.name=runbook", "-c", "user.email=runbook@localhost", ...args],
        {
          cwd: origin,
          encoding: "utf8",
        },
      );
      if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr}`);
    };
    git("init", "--quiet", "-b", "main");
    writeFileSync(path.join(origin, "README.md"), "relspot\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "A README");
    git("checkout", "--quiet", "-b", "kit");
    mkdirSync(path.join(origin, "deploy"));
    for (const name of ["settings.sh", "relspot.sh"]) {
      copyFileSync(path.join(repoRoot, "deploy", name), path.join(origin, "deploy", name));
    }
    git("add", "-A");
    git("commit", "--quiet", "-m", "The kit");
    git("checkout", "--quiet", "main");
    // A docker that does not answer: the installation ends at the script's first look.
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "docker"), "#!/bin/sh\nexit 1\n");
    chmodSync(path.join(bin, "docker"), 0o755);

    const block = [...runbook.matchAll(/```bash\n([\s\S]*?)```/g)]
      .map((match) => match[1] as string)
      .find((text) => text.includes('relspot.sh" install'));
    expect(block).toBeDefined();
    const settings = path.join(dir, "etc", "relspot.env");
    const text = (block as string)
      .replace("<clone>", path.join(dir, "clone"))
      .replace("<settings-file>", settings)
      .replace("<data-folder>", path.join(dir, "data"))
      .replace("<ids>", "111")
      .replace("<zone>", "Asia/Riyadh")
      .replace(/https:\/\/github\.com\/\S+\.git/, origin)
      .replace(/^BRANCH=.*$/m, "BRANCH=kit");
    expect(text).not.toMatch(/<[a-z-]+>/);

    const ran = spawnSync("bash", ["-c", text], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: dir,
        RELSPOT_BOT_TOKEN: "7000009:MARKER-token-of-the-runbook",
      },
    });
    const out = ran.stdout + ran.stderr;
    // The settings script and the deploy script both ran, from the clone.
    expect(out).toContain("done: the settings file is written");
    expect(readFileSync(settings, "utf8")).toContain("RELSPOT_ADMIN_IDS=111");
    expect(out).toContain("failed: nothing was changed, nothing is installed yet");
    expect(ran.status).toBe(1);
    expect(out).not.toContain("MARKER");
  });
});
