import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type Behavior, type Call, fakeBin, type Rule } from "./helpers/fake-bin.ts";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const SCRIPT = path.join(repoRoot, "deploy/relspot.sh");

/** Three versions: the one before the last, the one that serves, and the one to deploy. */
const C0 = "0".repeat(40);
const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
const T0 = C0.slice(0, 12);
const T1 = C1.slice(0, 12);
const T2 = C2.slice(0, 12);

/** Values of the settings file. None of them may ever be printed, or passed on a command line. */
const SECRETS = {
  RELSPOT_BOT_TOKEN: "7000005:MARKER-token-of-the-settings",
  ANTHROPIC_API_KEY: "MARKER-key-of-the-settings",
  RELSPOT_ADMIN_IDS: "777000111222",
  TELEGRAM_API_ID: "9988776655",
  TELEGRAM_API_HASH: "MARKER-hash-of-the-settings",
};

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

interface Outcome {
  code: number | null;
  out: string;
  last: string;
}

function world(opts: { current?: string; previous?: string; settings?: Record<string, string> } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "relspot-deploy-"));
  made.push(dir);
  const fake = fakeBin(path.join(dir, "bin"));
  const data = path.join(dir, "data");
  const state = path.join(data, "deploy");
  mkdirSync(state, { recursive: true });
  const settings = path.join(dir, "settings.env");
  writeFileSync(
    settings,
    `${Object.entries({ ...SECRETS, ...opts.settings })
      .map(([name, value]) => `${name}=${value}`)
      .join("\n")}\n`,
  );
  chmodSync(settings, 0o600);
  if (opts.current !== undefined) writeFileSync(path.join(state, "current"), `${opts.current}\n`);
  if (opts.previous !== undefined) writeFileSync(path.join(state, "previous"), `${opts.previous}\n`);
  writeFileSync(path.join(fake.dir, "head"), opts.current ?? C0);
  const behave = (behavior: Behavior = {}) => fake.behave({ refs: { "origin/main": C2 }, ...behavior });
  behave();

  const start = (args: string[], env: Record<string, string | undefined> = {}) => {
    const child = spawn("bash", [SCRIPT, ...args], {
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${fake.dir}:${process.env.PATH}`,
        RELSPOT_ENV_FILE: settings,
        RELSPOT_DATA_DIR: data,
        RELSPOT_COMPOSE_OVERRIDE: "",
        RELSPOT_DOCKER_BUILD_FLAGS: "",
        ...env,
      } as NodeJS.ProcessEnv,
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    return new Promise<Outcome>((resolve) =>
      child.on("exit", (code) => {
        const lines = out.split("\n").filter((line) => line.trim() !== "");
        resolve({ code, out, last: lines[lines.length - 1] ?? "" });
      }),
    );
  };

  const recorded = (name: string): string | undefined =>
    existsSync(path.join(state, name)) ? readFileSync(path.join(state, name), "utf8").trim() : undefined;

  return { dir, data, state, settings, fake, behave, run: start, recorded };
}

/** What a call did, in a word or two. Calls that only look are left out. */
function step(call: Call): string | undefined {
  const line = call.argv.join(" ");
  const last = call.argv[call.argv.length - 1] ?? "";
  const build = call.env.RELSPOT_BUILD ?? "";
  if (call.bin === "git") {
    if (call.argv[0] === "fetch") return "fetch";
    if (call.argv[0] === "checkout") return `checkout ${last.slice(0, 12)}`;
    return undefined;
  }
  if (call.argv[0] === "build") {
    const tag = call.argv[call.argv.indexOf("-t") + 1] ?? "";
    return tag.startsWith("relspot-tg-api:") ? "build tg-api" : `build ${tag.replace("relspot:", "")}`;
  }
  if (call.argv[0] === "image" && call.argv[1] === "rm") return `remove ${last}`;
  if (call.argv[0] !== "compose") return undefined;
  if (line.includes("doctor.ts")) return `doctor ${build}${line.includes("--live") ? " --live" : ""}`;
  if (line.includes("backup-now.ts")) return `backup ${last}`;
  if (line.includes("restore-now.ts")) return `restore ${last}`;
  if (line.includes("logout.ts")) return `logout${line.endsWith("--local") ? " --local" : ""}`;
  if (/ up /.test(line)) return last === "tg-api" ? "up tg-api" : `up ${build}`;
  if (line.endsWith("health.ts --version")) return `version ${build}`;
  if (line.endsWith("health.ts --status")) return "status";
  if (/ stop( |$)/.test(line)) return last === "stop" ? "stop" : `stop ${last}`;
  if (/ ps( |$)/.test(line)) return "ps";
  if (/ logs( |$)/.test(line)) return "logs";
  return undefined;
}

const steps = (calls: Call[]): string[] => calls.map(step).filter((s) => s !== undefined);

const fail = (match: string, more: Partial<Rule> = {}): Rule => ({ match, exit: 1, ...more });
const UP = " up -d ";

describe("relspot.sh: what it needs", () => {
  it("names the two paths it needs when one is missing", async () => {
    const t = world({ current: C1 });
    for (const missing of ["RELSPOT_ENV_FILE", "RELSPOT_DATA_DIR"]) {
      const result = await t.run(["status"], { [missing]: undefined });
      expect(result.code).toBe(1);
      expect(result.out).toContain("RELSPOT_ENV_FILE");
      expect(result.out).toContain("RELSPOT_DATA_DIR");
    }
    const relative = await t.run(["status"], { RELSPOT_DATA_DIR: "data" });
    expect(relative.code).toBe(1);
    expect(relative.out).toContain("absolute");
    const nowhere = await t.run(["status"], { RELSPOT_ENV_FILE: path.join(t.dir, "no-such-file") });
    expect(nowhere.code).toBe(1);
    expect(nowhere.out).toContain("env.example");
    expect(t.fake.calls()).toEqual([]);
  });

  it("refuses a settings file that others can read, and says how to close it", async () => {
    const t = world({ current: C1 });
    for (const mode of [0o644, 0o640, 0o604]) {
      chmodSync(t.settings, mode);
      const result = await t.run(["deploy"]);
      expect(result.code).toBe(1);
      expect(result.out).toContain(`chmod 600 ${t.settings}`);
    }
    expect(t.fake.calls()).toEqual([]);
  });

  it("says what it can do when the command is not one of its own", async () => {
    const t = world({ current: C1 });
    const result = await t.run(["explode"]);
    expect(result.code).toBe(1);
    for (const command of [
      "install",
      "deploy",
      "rollback",
      "status",
      "doctor",
      "backup",
      "restore",
      "logs",
    ]) {
      expect(result.out).toContain(command);
    }
    expect(t.fake.calls()).toEqual([]);
  });

  it("stops before anything else when Docker or its Compose is not there", async () => {
    const t = world();
    t.behave({ docker: [fail("^compose version")] });
    const result = await t.run(["install"]);
    expect(result.code).toBe(1);
    expect(result.out).toContain("Compose");
    expect(steps(t.fake.calls())).toEqual([]);

    t.behave({ docker: [{ match: "^compose version", stdout: "2.3.3" }] });
    const old = await t.run(["install"]);
    expect(old.code).toBe(1);
    expect(old.out).toContain("2.3.3");
    expect(steps(t.fake.calls())).toEqual([]);
  });
});

describe("relspot.sh deploy", () => {
  it("deploy builds, checks, backs up, switches and records the version, in that order", async () => {
    const t = world({ current: C1, previous: C0 });
    const result = await t.run(["deploy"]);
    expect(result.out).toContain("done");
    expect(steps(t.fake.calls())).toEqual([
      "fetch",
      `checkout ${T2}`,
      `build ${T2}`,
      `doctor ${T2}`,
      `backup /data/backups/pre-deploy-${T2}.db`,
      "ps",
      `up ${T2}`,
      `version ${T2}`,
      "ps",
    ]);
    expect(result.code).toBe(0);
    expect(result.last).toBe(`done: ${T2} is serving`);
    expect(t.recorded("current")).toBe(C2);
    expect(t.recorded("previous")).toBe(C1);
    expect(t.recorded("pending")).toBeUndefined();

    // The image is built from the repository with the build's name in it, and every
    // compose call is given the settings file, the data folder and the build.
    const build = t.fake.calls().find((call) => call.argv[0] === "build");
    expect(build?.argv).toEqual([
      "build",
      "-f",
      path.join(repoRoot, "deploy/Dockerfile"),
      "--build-arg",
      `RELSPOT_BUILD=${T2}`,
      "-t",
      `relspot:${T2}`,
      repoRoot,
    ]);
    const up = t.fake.calls().find((call) => call.argv.join(" ").includes(UP));
    expect(up?.argv.slice(0, 5)).toEqual([
      "compose",
      "--env-file",
      t.settings,
      "-f",
      path.join(repoRoot, "deploy/compose.yml"),
    ]);
    expect(up?.argv).toContain("--wait");
    expect(up?.env).toMatchObject({
      RELSPOT_BUILD: T2,
      RELSPOT_HOST_DATA: t.data,
      RELSPOT_ENV_FILE: t.settings,
    });
    // The doctor checks the new image by itself, not the renderer that is serving.
    const doctor = t.fake.calls().find((call) => call.argv.join(" ").includes("doctor.ts"));
    expect(doctor?.argv.join(" ")).toContain("run --rm --no-deps");
    expect(doctor?.argv).toContain("RELSPOT_RENDERER_URL=");
  });

  it("deploys the version it is told, and install the one that is checked out, without fetching", async () => {
    const t = world({ current: C1 });
    const named = await t.run(["deploy", C0]);
    expect(named.last).toBe(`done: ${T0} is serving`);
    expect(steps(t.fake.calls()).slice(0, 3)).toEqual(["fetch", `checkout ${T0}`, `build ${T0}`]);

    const unknown = await t.run(["deploy", "no-such-branch"]);
    expect(unknown.code).toBe(1);
    expect(unknown.out).toContain("no-such-branch");
    expect(t.recorded("current")).toBe(C0);

    const fresh = world();
    const installed = await fresh.run(["install"]);
    expect(installed.last).toBe(`done: ${T0} is serving`);
    expect(steps(fresh.fake.calls())).toEqual([
      `checkout ${T0}`,
      `build ${T0}`,
      `doctor ${T0}`,
      `backup /data/backups/pre-deploy-${T0}.db`,
      "ps",
      `up ${T0}`,
      `version ${T0}`,
      "ps",
    ]);
    expect(fresh.recorded("current")).toBe(C0);
    expect(fresh.recorded("previous")).toBeUndefined();
  });

  it("deploy installs a named version when nothing is installed yet", async () => {
    const t = world();
    const first = await t.run(["deploy", "origin/main"]);

    expect(first.code).toBe(0);
    expect(first.last).toBe(`done: ${T2} is serving`);
    expect(steps(t.fake.calls()).slice(0, 4)).toEqual([
      "fetch",
      `checkout ${T2}`,
      `build ${T2}`,
      `doctor ${T2}`,
    ]);
    expect(steps(t.fake.calls())).toContain(`up ${T2}`);
    expect(t.recorded("current")).toBe(C2);
    expect(t.recorded("previous")).toBeUndefined();
    expect(t.recorded("pending")).toBeUndefined();
  });

  it("makes the data folders the image's user's own, from a container", async () => {
    const t = world();
    await t.run(["install"]);
    expect(existsSync(path.join(t.data, "bot"))).toBe(true);
    expect(existsSync(path.join(t.data, "tg-api"))).toBe(true);
    const chown = t.fake.calls().find((call) => call.argv.join(" ").includes("chown 10001:10001"));
    expect(chown?.argv.join(" ")).toContain(`${path.join(t.data, "bot")}:`);
    expect(chown?.argv.join(" ")).toContain(`${path.join(t.data, "tg-api")}:`);
    expect(chown?.argv.join(" ")).toContain("--network none");
  });

  it("makes no backup when there is no database yet", async () => {
    const t = world();
    t.behave({ docker: [fail("test -f /data/relspot.db")] });
    const result = await t.run(["install"]);
    expect(result.code).toBe(0);
    expect(steps(t.fake.calls())).not.toContain(`backup /data/backups/pre-deploy-${T0}.db`);
    expect(steps(t.fake.calls())).toContain(`up ${T0}`);
  });

  it("a doctor that fails stops the deploy before anything running is touched", async () => {
    const t = world({ current: C1, previous: C0 });
    t.behave({ docker: [fail("doctor\\.ts")] });
    const result = await t.run(["deploy"]);
    expect(result.code).toBe(1);
    expect(steps(t.fake.calls())).toEqual([
      "fetch",
      `checkout ${T2}`,
      `build ${T2}`,
      `doctor ${T2}`,
      // The working tree goes back to the version that serves.
      `checkout ${T1}`,
    ]);
    expect(result.last).toBe(`failed: nothing was changed, ${T1} goes on as it was`);
    expect(t.recorded("current")).toBe(C1);
    expect(t.recorded("previous")).toBe(C0);
  });

  it("a build or a backup that fails stops the deploy the same way", async () => {
    const t = world({ current: C1 });
    t.behave({ docker: [fail("^build ")] });
    const unbuilt = await t.run(["deploy"]);
    expect(unbuilt.code).toBe(1);
    expect(steps(t.fake.calls())).toEqual(["fetch", `checkout ${T2}`, `build ${T2}`, `checkout ${T1}`]);

    t.fake.forget();
    t.behave({ docker: [fail("backup-now\\.ts")] });
    const unsaved = await t.run(["deploy"]);
    expect(unsaved.code).toBe(1);
    expect(unsaved.last).toBe(`failed: nothing was changed, ${T1} goes on as it was`);
    expect(steps(t.fake.calls())).not.toContain(`up ${T2}`);
    expect(t.recorded("current")).toBe(C1);
  });

  it("a switch that does not come up brings the previous version back and exits 1", async () => {
    const t = world({ current: C1, previous: C0 });
    t.behave({ docker: [fail(UP, { build: T2 })] });
    const result = await t.run(["deploy"]);
    expect(steps(t.fake.calls())).toEqual([
      "fetch",
      `checkout ${T2}`,
      `build ${T2}`,
      `doctor ${T2}`,
      `backup /data/backups/pre-deploy-${T2}.db`,
      "ps",
      `up ${T2}`,
      // What the version that failed wrote is kept before it is replaced.
      "logs",
      `checkout ${T1}`,
      `up ${T1}`,
      `version ${T1}`,
      "ps",
    ]);
    expect(result.code).toBe(1);
    expect(result.last).toBe(`failed: the previous version, ${T1}, is serving`);
    expect(t.recorded("current")).toBe(C1);
    expect(t.recorded("previous")).toBe(C0);
    expect(existsSync(path.join(t.state, `failed-${T2}.log`))).toBe(true);
    expect(result.out).toContain(`failed-${T2}.log`);
  });

  it("restores the backup made before the switch when the previous version does not come up", async () => {
    const t = world({ current: C1, previous: C0 });
    t.behave({ docker: [fail(UP, { build: T2 }), fail(UP, { build: T1, times: 1 })] });
    const result = await t.run(["deploy"]);
    expect(steps(t.fake.calls()).slice(6)).toEqual([
      `up ${T2}`,
      "logs",
      `checkout ${T1}`,
      `up ${T1}`,
      "stop",
      `restore /data/backups/pre-deploy-${T2}.db`,
      `up ${T1}`,
      `version ${T1}`,
      "ps",
    ]);
    expect(result.code).toBe(1);
    expect(result.last).toBe(
      `failed: the previous version, ${T1}, is serving, on the database as it was before the switch`,
    );
    expect(t.recorded("current")).toBe(C1);
  });

  it("says that nothing is serving and exits 2 when the previous version cannot be brought back", async () => {
    const t = world({ current: C1, previous: C0 });
    t.behave({ docker: [fail(UP)] });
    const result = await t.run(["deploy"]);
    expect(steps(t.fake.calls()).slice(6)).toEqual([
      `up ${T2}`,
      "logs",
      `checkout ${T1}`,
      `up ${T1}`,
      "stop",
      `restore /data/backups/pre-deploy-${T2}.db`,
      `up ${T1}`,
      "stop",
      "ps",
    ]);
    expect(result.code).toBe(2);
    expect(result.last).toBe("failed: nothing is serving");
    expect(t.recorded("current")).toBe(C1);
  });

  it("a first installation that does not come up is stopped, and nothing is serving", async () => {
    const t = world();
    t.behave({ docker: [fail(UP)] });
    const result = await t.run(["install"]);
    expect(steps(t.fake.calls()).slice(-4)).toEqual([`up ${T0}`, "logs", "stop", "ps"]);
    expect(result.code).toBe(2);
    expect(result.last).toBe("failed: nothing is serving");
    expect(t.recorded("current")).toBeUndefined();
  });

  it("a reported version other than the built commit counts as a failed switch", async () => {
    const t = world({ current: C1 });
    t.behave({ docker: [{ match: "health\\.ts --version$", build: T2, stdout: `0.1.0+${T0}` }] });
    const result = await t.run(["deploy"]);
    expect(steps(t.fake.calls()).slice(6)).toEqual([
      `up ${T2}`,
      `version ${T2}`,
      "logs",
      `checkout ${T1}`,
      `up ${T1}`,
      `version ${T1}`,
      "ps",
    ]);
    expect(result.code).toBe(1);
    expect(result.out).toContain(`0.1.0+${T0}`);
    expect(result.last).toBe(`failed: the previous version, ${T1}, is serving`);
    expect(t.recorded("current")).toBe(C1);
  });

  it("deploying the version that already serves keeps the previous one on record", async () => {
    const t = world({ current: C2, previous: C1 });
    const result = await t.run(["deploy"]);
    expect(result.code).toBe(0);
    expect(t.recorded("current")).toBe(C2);
    expect(t.recorded("previous")).toBe(C1);
  });

  it("deploying the version that already serves keeps the backup from before it, and makes no other", async () => {
    // That backup is the way back from this version. Made again now, it would hold the
    // database as this version left it, which the version before may not read.
    const t = world({ current: C2, previous: C1 });
    const marker = path.join(t.state, `pre-deploy-${T2}`);
    writeFileSync(marker, "");
    const again = await t.run(["deploy"]);
    expect(again.code).toBe(0);
    expect(again.last).toBe(`done: ${T2} is serving`);
    expect(steps(t.fake.calls()).filter((s) => /^(backup|restore) /.test(s))).toEqual([]);
    expect(existsSync(marker)).toBe(true);
    expect(again.out).toContain(`backups/pre-deploy-${T2}.db`);

    // When it does not come up, there is no older database to go back to either.
    const u = world({ current: C2, previous: C1 });
    writeFileSync(path.join(u.state, `pre-deploy-${T2}`), "");
    u.behave({ docker: [fail(UP)] });
    const down = await u.run(["deploy"]);
    expect(down.code).toBe(2);
    expect(steps(u.fake.calls()).filter((s) => /^(backup|restore) /.test(s))).toEqual([]);
    expect(existsSync(path.join(u.state, `pre-deploy-${T2}`))).toBe(true);
  });

  it("removes the images of versions it no longer needs, and only those it made", async () => {
    const t = world({ current: C1, previous: C0 });
    t.behave({ docker: [{ match: "^image ls", stdout: `${T0}\n${T1}\n${T2}\ndev\n<none>` }] });
    await t.run(["deploy"]);
    expect(steps(t.fake.calls()).filter((s) => s.startsWith("remove"))).toEqual([`remove relspot:${T0}`]);
  });

  it("uses the local Telegram server's file when the settings say local", async () => {
    const t = world({ current: C1, settings: { RELSPOT_TELEGRAM_SERVER: "local" } });
    t.behave({ docker: [fail("^image inspect relspot-tg-api:")] });
    const result = await t.run(["deploy"]);
    expect(result.code).toBe(0);
    expect(steps(t.fake.calls())).toEqual([
      "fetch",
      `checkout ${T2}`,
      `build ${T2}`,
      "build tg-api",
      // The doctor reaches Telegram through that server.
      "up tg-api",
      `doctor ${T2}`,
      `backup /data/backups/pre-deploy-${T2}.db`,
      "ps",
      `up ${T2}`,
      `version ${T2}`,
      "ps",
    ]);
    const overlay = path.join(repoRoot, "deploy/compose.local-telegram.yml");
    const composed = t.fake
      .calls()
      .filter((call) => call.argv[0] === "compose" && call.argv[1] !== "version");
    expect(composed.length).toBeGreaterThan(4);
    for (const call of composed) {
      expect(call.argv).toContain(overlay);
      expect(call.env.RELSPOT_TG_API_TAG).toMatch(/^[0-9a-f]{12}$/);
    }
    const tgBuild = t.fake.calls().find((call) => step(call) === "build tg-api");
    expect(tgBuild?.argv).toContain(`relspot-tg-api:${composed[0]?.env.RELSPOT_TG_API_TAG}`);
    expect(tgBuild?.argv[tgBuild.argv.length - 1]).toBe(path.join(repoRoot, "deploy/tg-api"));

    // Telegram's server is built once: an image that is there is used as it is.
    t.fake.forget();
    t.behave();
    await t.run(["deploy", C0]);
    expect(steps(t.fake.calls())).not.toContain("build tg-api");

    // With the cloud, or nothing said, the file is left out.
    const cloud = world({ current: C1, settings: { RELSPOT_TELEGRAM_SERVER: "cloud" } });
    await cloud.run(["deploy"]);
    expect(cloud.fake.calls().some((call) => call.argv.includes(overlay))).toBe(false);

    const odd = world({ current: C1, settings: { RELSPOT_TELEGRAM_SERVER: "MARKER-neither" } });
    const refused = await odd.run(["deploy"]);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("RELSPOT_TELEGRAM_SERVER");
    expect(refused.out).not.toContain("MARKER");
    expect(odd.fake.calls()).toEqual([]);
  });

  it("adds the compose file and the build flags its environment names", async () => {
    const t = world({ current: C1 });
    const override = path.join(t.dir, "more.yml");
    writeFileSync(override, "services: {}\n");
    await t.run(["deploy"], {
      RELSPOT_COMPOSE_OVERRIDE: override,
      RELSPOT_DOCKER_BUILD_FLAGS: "--network host --build-arg BASE_IMAGE=local-base",
    });
    const build = t.fake.calls().find((call) => call.argv[0] === "build");
    expect(build?.argv.slice(0, 5)).toEqual([
      "build",
      "--network",
      "host",
      "--build-arg",
      "BASE_IMAGE=local-base",
    ]);
    const up = t.fake.calls().find((call) => call.argv.join(" ").includes(UP));
    expect(up?.argv.slice(3, 7)).toEqual(["-f", path.join(repoRoot, "deploy/compose.yml"), "-f", override]);
  });

  it("refuses a second run while one is under way", async () => {
    const t = world({ current: C1 });
    const gate = path.join(t.dir, "let-the-build-end");
    t.behave({ docker: [{ match: "^build ", waitFor: gate }] });
    const first = t.run(["deploy"]);
    while (!t.fake.calls().some((call) => call.argv[0] === "build")) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const second = await t.run(["stop"]);
    expect(second.code).toBe(1);
    expect(second.out).toContain("another run");
    // Looking does not wait for the one that works.
    expect((await t.run(["status"])).code).toBe(0);
    writeFileSync(gate, "");
    expect((await first).code).toBe(0);
    expect(steps(t.fake.calls())).not.toContain("stop");
  });
});

describe("relspot.sh rollback", () => {
  it("asks the previous version's doctor, backs up, switches and swaps the two on record", async () => {
    const t = world({ current: C2, previous: C1 });
    const result = await t.run(["rollback"]);
    expect(steps(t.fake.calls())).toEqual([
      `checkout ${T1}`,
      `doctor ${T1}`,
      `backup /data/backups/pre-rollback-${T2}.db`,
      "ps",
      `up ${T1}`,
      `version ${T1}`,
      "ps",
    ]);
    expect(result.code).toBe(0);
    expect(result.last).toBe(`done: ${T1} is serving`);
    expect(t.recorded("current")).toBe(C1);
    expect(t.recorded("previous")).toBe(C2);
  });

  it("changes nothing when the previous version's doctor fails, and names the way back to an older database", async () => {
    const t = world({ current: C2, previous: C1 });
    writeFileSync(path.join(t.state, `pre-deploy-${T2}`), "");
    t.behave({ docker: [fail("doctor\\.ts")] });
    const result = await t.run(["rollback"]);
    expect(steps(t.fake.calls())).toEqual([`checkout ${T1}`, `doctor ${T1}`, `checkout ${T2}`]);
    expect(result.code).toBe(1);
    expect(result.out).toContain("rollback --restore-backup");
    expect(result.last).toBe(`failed: nothing was changed, ${T2} goes on as it was`);
    expect(t.recorded("current")).toBe(C2);
  });

  it("with --restore-backup goes back to the database as it was before the version it leaves", async () => {
    const t = world({ current: C2, previous: C1 });
    writeFileSync(path.join(t.state, `pre-deploy-${T2}`), "");
    const result = await t.run(["rollback", "--restore-backup"]);
    expect(steps(t.fake.calls())).toEqual([
      `checkout ${T1}`,
      "ps",
      "stop",
      // What was written since stays in a backup of its own.
      `backup /data/backups/pre-rollback-${T2}.db`,
      `restore /data/backups/pre-deploy-${T2}.db`,
      `up ${T1}`,
      `version ${T1}`,
      "ps",
    ]);
    expect(result.code).toBe(0);
    expect(result.out).toContain(`pre-rollback-${T2}.db`);
    expect(t.recorded("current")).toBe(C1);

    const none = world({ current: C2, previous: C1 });
    const refused = await none.run(["rollback", "--restore-backup"]);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain(`pre-deploy-${T2}.db`);
    expect(steps(none.fake.calls())).toEqual([]);
  });

  it("goes back to the version it left, and to its database, when the previous one does not come up", async () => {
    const t = world({ current: C2, previous: C1 });
    writeFileSync(path.join(t.state, `pre-deploy-${T2}`), "");
    t.behave({ docker: [fail(UP, { build: T1 })] });
    const result = await t.run(["rollback", "--restore-backup"]);
    expect(steps(t.fake.calls()).slice(5)).toEqual([
      `up ${T1}`,
      "logs",
      `checkout ${T2}`,
      "stop",
      `restore /data/backups/pre-rollback-${T2}.db`,
      `up ${T2}`,
      `version ${T2}`,
      "ps",
    ]);
    expect(result.code).toBe(1);
    expect(result.last).toBe(`failed: the previous version, ${T2}, is serving`);
    expect(t.recorded("current")).toBe(C2);
    expect(t.recorded("previous")).toBe(C1);
  });

  it("says so when no previous version is on record", async () => {
    const t = world({ current: C2 });
    const result = await t.run(["rollback"]);
    expect(result.code).toBe(1);
    expect(result.out).toContain("no previous version");
    expect(steps(t.fake.calls())).toEqual([]);
  });
});

describe("relspot.sh: the other commands", () => {
  it("status shows the versions on record, the containers, the bot's own report and the disk", async () => {
    const t = world({ current: C2, previous: C1 });
    t.behave({
      docker: [
        { match: "health\\.ts --status$", stdout: "version    0.1.0+222222222222\nheartbeat  3 seconds ago" },
      ],
    });
    const result = await t.run(["status"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain(`current   ${T2}`);
    expect(result.out).toContain(`previous  ${T1}`);
    expect(result.out).toContain("heartbeat  3 seconds ago");
    expect(result.out).toMatch(/Filesystem|Mounted on/);
    expect(steps(t.fake.calls())).toEqual(["ps", "status"]);

    // A bot that is not running is said, not an error of the command.
    t.behave({ docker: [fail("health\\.ts --status$")] });
    const down = await t.run(["status"]);
    expect(down.code).toBe(0);
    expect(down.out).toContain("the bot is not running");

    // A switch that was cut short is named.
    writeFileSync(path.join(t.state, "pending"), `${C0}\n`);
    expect((await t.run(["status"])).out).toContain(`did not finish switching to ${T0}`);

    const fresh = world();
    const nothing = await fresh.run(["status"]);
    expect(nothing.code).toBe(0);
    expect(nothing.out).toContain("nothing is installed yet");
  });

  it("doctor runs in the current image against the stack that serves, and ends as it does", async () => {
    const t = world({ current: C2 });
    expect((await t.run(["doctor", "--live"])).code).toBe(0);
    expect(steps(t.fake.calls())).toEqual([`doctor ${T2} --live`]);
    const doctor = t.fake.calls().find((call) => call.argv.join(" ").includes("doctor.ts"));
    expect(doctor?.argv).not.toContain("RELSPOT_RENDERER_URL=");

    t.behave({ docker: [fail("doctor\\.ts")] });
    expect((await t.run(["doctor"])).code).toBe(1);
  });

  it("backup makes one now and names it", async () => {
    const t = world({ current: C2 });
    const result = await t.run(["backup"]);
    expect(result.code).toBe(0);
    const [made] = steps(t.fake.calls());
    expect(made).toMatch(/^backup \/data\/backups\/manual-\d{8}T\d{6}Z\.db$/);
    expect(result.out).toContain((made as string).replace("backup /data/", ""));
  });

  it("restore stops the bot, puts the file in place and starts it", async () => {
    const t = world({ current: C2 });
    const inside = await t.run(["restore", path.join(t.data, "bot/backups/relspot-2026-12-29.db")]);
    expect(steps(t.fake.calls())).toEqual([
      "ps",
      "stop bot",
      "restore /data/backups/relspot-2026-12-29.db",
      `up ${T2}`,
      `version ${T2}`,
      "ps",
    ]);
    expect(inside.code).toBe(0);
    expect(inside.last).toBe(`done: ${T2} is serving`);

    // A file from elsewhere on the server is shown to the container, for reading only.
    t.fake.forget();
    const outside = path.join(t.dir, "from-elsewhere.db");
    writeFileSync(outside, "");
    await t.run(["restore", outside]);
    const restore = t.fake.calls().find((call) => call.argv.join(" ").includes("restore-now.ts"));
    expect(restore?.argv.join(" ")).toContain(`${t.dir}:/restore:ro`);
    expect(restore?.argv[restore.argv.length - 1]).toBe("/restore/from-elsewhere.db");

    // A file that is refused leaves the database, and the bot is started again on it.
    t.fake.forget();
    t.behave({ docker: [fail("restore-now\\.ts")] });
    const refused = await t.run(["restore", outside]);
    expect(steps(t.fake.calls())).toEqual([
      "ps",
      "stop bot",
      "restore /restore/from-elsewhere.db",
      `up ${T2}`,
      `version ${T2}`,
      "ps",
    ]);
    expect(refused.code).toBe(1);
    expect(refused.last).toBe(`failed: nothing was changed, ${T2} goes on as it was`);

    const none = await t.run(["restore"]);
    expect(none.code).toBe(1);
    expect(none.out).toContain("restore <file>");
    const missing = await t.run(["restore", path.join(t.dir, "no-such.db")]);
    expect(missing.code).toBe(1);
    expect(missing.out).toContain("no-such.db");
  });

  it("start brings the recorded version up, stop stops it, logs shows what it wrote", async () => {
    const t = world({ current: C2 });
    // The working tree is put at the version on record first.
    writeFileSync(path.join(t.fake.dir, "head"), C0);
    const started = await t.run(["start"]);
    expect(steps(t.fake.calls())).toEqual([`checkout ${T2}`, `up ${T2}`, `version ${T2}`, "ps"]);
    expect(started.last).toBe(`done: ${T2} is serving`);

    t.fake.forget();
    const stopped = await t.run(["stop"]);
    expect(steps(t.fake.calls())).toEqual(["stop", "ps"]);
    expect(stopped.code).toBe(0);
    expect(stopped.last).toBe("done: the stack is stopped");

    t.fake.forget();
    expect((await t.run(["logs", "bot"])).code).toBe(0);
    const logs = t.fake.calls().find((call) => step(call) === "logs");
    expect(logs?.argv.slice(-4)).toEqual(["logs", "--tail", "200", "bot"]);

    t.fake.forget();
    t.behave({ docker: [fail(UP)] });
    const dead = await t.run(["start"]);
    expect(dead.code).toBe(2);
    expect(dead.last).toBe("failed: nothing is serving");

    const fresh = world();
    const nothing = await fresh.run(["start"]);
    expect(nothing.code).toBe(1);
    expect(nothing.out).toContain("install");
  });

  it("telegram-logout stops the bot first and says what comes next", async () => {
    const t = world({ current: C2 });
    const result = await t.run(["telegram-logout"]);
    expect(steps(t.fake.calls())).toEqual(["stop bot", "logout"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("RELSPOT_TELEGRAM_SERVER=local");

    t.fake.forget();
    await t.run(["telegram-logout", "--local"]);
    expect(steps(t.fake.calls())).toEqual(["stop bot", "logout --local"]);

    t.fake.forget();
    t.behave({ docker: [fail("logout\\.ts")] });
    const refused = await t.run(["telegram-logout"]);
    expect(refused.code).toBe(2);
    expect(refused.out).toContain("relspot.sh start");
  });

  it("never prints a value from the settings file, in any command", async () => {
    const runs: [string[], Behavior?][] = [
      [["install"]],
      [["deploy"]],
      [["deploy"], { docker: [fail("doctor\\.ts")] }],
      [["deploy"], { docker: [fail(UP, { build: T2 })] }],
      [["deploy"], { docker: [fail(UP)] }],
      [["rollback"]],
      [["rollback", "--restore-backup"]],
      [["status"]],
      [["doctor", "--live"]],
      [["backup"]],
      [["restore", "/tmp/no-such-backup.db"]],
      [["start"]],
      [["stop"]],
      [["logs"]],
      [["telegram-logout"]],
      [["help"]],
    ];
    const t = world({ current: C1, previous: C0, settings: { RELSPOT_TELEGRAM_SERVER: "local" } });
    writeFileSync(path.join(t.state, `pre-deploy-${T1}`), "");
    let all = "";
    for (const [args, behavior] of runs) {
      t.behave(behavior);
      all += (await t.run(args)).out;
    }
    expect(all.length).toBeGreaterThan(500);
    for (const value of Object.values(SECRETS)) {
      expect(all).not.toContain(value);
      // Nor does a value ride on a command line, where every user of the server can read it.
      for (const call of t.fake.calls()) expect(call.argv.join(" ")).not.toContain(value);
    }
    expect(t.fake.calls().some((call) => / config( |$)/.test(call.argv.join(" ")))).toBe(false);
    // What the version that failed wrote is kept in a file, not shown.
    expect(all).not.toContain("MARKER");
  });
});
