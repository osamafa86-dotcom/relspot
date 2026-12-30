import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/** What a fake program does when its arguments match. The first rule that matches wins. */
export interface Rule {
  /** A regular expression against the arguments, joined by spaces. */
  match: string;
  /** Only for a call made with this RELSPOT_BUILD. */
  build?: string;
  /** Only this many times; later calls go on to the next rule. */
  times?: number;
  exit?: number;
  /** ${RELSPOT_BUILD} in it becomes the build the call was made with. */
  stdout?: string;
  stderr?: string;
  /** The call does not return before this file exists. */
  waitFor?: string;
}

export interface Call {
  bin: "docker" | "git";
  argv: string[];
  /** The variables the stack files ask for, as the call was given them. */
  env: Record<string, string>;
}

export interface Behavior {
  docker?: Rule[];
  git?: Rule[];
  /** What git resolves a name such as origin/main to. */
  refs?: Record<string, string>;
}

export interface FakeBin {
  /** The folder to put first in PATH. */
  dir: string;
  behave(behavior: Behavior): void;
  calls(): Call[];
  forget(): void;
}

// The program both fakes run. With no rule for a call: git remembers what was checked out
// and resolves names from `refs`; docker succeeds in silence, names a Compose version and
// lets the bot report the build it was started with.
const PROGRAM = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const dir = path.dirname(new URL(import.meta.url).pathname);
const [bin, ...raw] = process.argv.slice(2);
const argv = bin === "git" && raw[0] === "-C" ? raw.slice(2) : raw;
const line = argv.join(" ");
const env = {};
for (const name of ["RELSPOT_BUILD", "RELSPOT_HOST_DATA", "RELSPOT_ENV_FILE", "RELSPOT_TG_API_TAG"]) {
  if (process.env[name] !== undefined) env[name] = process.env[name];
}
appendFileSync(path.join(dir, "calls.jsonl"), JSON.stringify({ bin, argv, env }) + "\\n");

const behavior = JSON.parse(readFileSync(path.join(dir, "behavior.json"), "utf8"));
const countsFile = path.join(dir, "counts.json");
const counts = existsSync(countsFile) ? JSON.parse(readFileSync(countsFile, "utf8")) : {};
const print = (text) => process.stdout.write(text.replaceAll("\${RELSPOT_BUILD}", process.env.RELSPOT_BUILD ?? "") + "\\n");

let rule;
for (const [index, candidate] of (behavior[bin] ?? []).entries()) {
  if (!new RegExp(candidate.match).test(line)) continue;
  if (candidate.build !== undefined && candidate.build !== process.env.RELSPOT_BUILD) continue;
  const used = counts[bin + index] ?? 0;
  if (candidate.times !== undefined && used >= candidate.times) continue;
  counts[bin + index] = used + 1;
  writeFileSync(countsFile, JSON.stringify(counts));
  rule = candidate;
  break;
}
if (rule !== undefined) {
  while (rule.waitFor !== undefined && !existsSync(rule.waitFor)) await new Promise((r) => setTimeout(r, 20));
  if (rule.stdout !== undefined) print(rule.stdout);
  if (rule.stderr !== undefined) process.stderr.write(rule.stderr + "\\n");
  process.exit(rule.exit ?? 0);
}

if (bin === "git") {
  const headFile = path.join(dir, "head");
  const head = existsSync(headFile) ? readFileSync(headFile, "utf8").trim() : "";
  if (argv[0] === "rev-parse") {
    const name = argv[argv.length - 1].replace(/\\^\\{commit\\}$/, "");
    const commit = /^[0-9a-f]{40}$/.test(name) ? name : name === "HEAD" ? head : behavior.refs?.[name];
    if (commit === undefined || commit === "") process.exit(128);
    print(commit);
  }
  if (argv[0] === "checkout") writeFileSync(headFile, argv[argv.length - 1]);
}
if (bin === "docker") {
  if (line === "compose version --short") print("2.40.0");
  if (/ exec .*health\\.ts --version$/.test(line)) print("0.1.0+\${RELSPOT_BUILD}");
}
`;

/**
 * Puts a `docker` and a `git` into `dir` that run nothing: they write down how they were
 * called and end the way their rules say.
 */
export function fakeBin(dir: string): FakeBin {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "fake.mjs"), PROGRAM);
  for (const bin of ["docker", "git"]) {
    const file = path.join(dir, bin);
    writeFileSync(
      file,
      `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, "fake.mjs")}" ${bin} "$@"\n`,
    );
    chmodSync(file, 0o755);
  }
  const calls = path.join(dir, "calls.jsonl");
  const fake: FakeBin = {
    dir,
    behave(behavior) {
      writeFileSync(path.join(dir, "behavior.json"), JSON.stringify(behavior));
      rmSync(path.join(dir, "counts.json"), { force: true });
    },
    calls() {
      if (!existsSync(calls)) return [];
      return readFileSync(calls, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Call);
    },
    forget() {
      rmSync(calls, { force: true });
    },
  };
  fake.behave({});
  return fake;
}
