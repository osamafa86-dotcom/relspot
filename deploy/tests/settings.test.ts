import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const SCRIPT = path.join(repoRoot, "deploy/settings.sh");

/** The secrets as a run channel hands them over: its name, the name in the file, a made-up value. */
const SECRETS: [string, string, string][] = [
  ["RELSPOT_BOT_TOKEN", "RELSPOT_BOT_TOKEN", "7000005:MARKER-token_of-the-channel"],
  ["RELSPOT_ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY", "MARKER-claude-key-of-the-channel"],
  ["RELSPOT_GEMINI_API_KEY", "GEMINI_API_KEY", "MARKER-gemini-key-of-the-channel"],
  ["RELSPOT_OPENAI_API_KEY", "OPENAI_API_KEY", "MARKER-openai-key-of-the-channel"],
  ["RELSPOT_TELEGRAM_API_ID", "TELEGRAM_API_ID", "9988776655"],
  ["RELSPOT_TELEGRAM_API_HASH", "TELEGRAM_API_HASH", "MARKERhash0123456789abcdef"],
  ["RELSPOT_S3_ACCESS_KEY_ID", "RELSPOT_S3_ACCESS_KEY_ID", "MARKERACCESSKEYID"],
  ["RELSPOT_S3_SECRET_ACCESS_KEY", "RELSPOT_S3_SECRET_ACCESS_KEY", "MARKER/secret+of/the=channel"],
  ["RELSPOT_ELEVENLABS_API_KEY", "ELEVENLABS_API_KEY", "MARKER-voice-key-of-the-channel"],
  ["RELSPOT_GOOGLE_DRIVE_KEY", "GOOGLE_DRIVE_KEY", "MARKER-drive-key-of-the-channel"],
];
const CHANNEL = Object.fromEntries(SECRETS.map(([from, , value]) => [from, value]));

/** The only programs the script may start. Each is wrapped, and what it was given is kept. */
const PROGRAMS = ["mkdir", "mktemp", "chmod", "mv", "rm", "dirname", "id", "cat", "base64"];

const which = (name: string): string => {
  const found = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
  if (found === "") throw new Error(`${name} is not on this machine`);
  return found;
};
const BASH = which("bash");

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function world() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "relspot-settings-"));
  made.push(dir);
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const given = path.join(dir, "given.log");
  for (const name of PROGRAMS) {
    const wrapper = path.join(bin, name);
    writeFileSync(
      wrapper,
      `#!${BASH}\nprintf '%s\\n' "${name} $*" >>'${given}'\nexec '${which(name)}' "$@"\n`,
    );
    chmodSync(wrapper, 0o755);
  }
  const file = path.join(dir, "etc", "relspot.env");

  const run = (args: string[], env: Record<string, string> = {}, more: { file?: string | null } = {}) => {
    const named = more.file === undefined ? file : more.file;
    const child = spawn(BASH, [SCRIPT, ...args], {
      cwd: dir,
      // Nothing of this machine's environment, and no program but the wrapped ones.
      env: { PATH: bin, ...(named === null ? {} : { RELSPOT_ENV_FILE: named }), ...env },
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    return new Promise<{ code: number | null; out: string; last: string }>((resolve) =>
      child.on("exit", (code) => {
        const lines = out.split("\n").filter((line) => line.trim() !== "");
        resolve({ code, out, last: lines[lines.length - 1] ?? "" });
      }),
    );
  };

  const start = (text: string, mode = 0o600) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    chmodSync(file, mode);
  };
  const lines = (): string[] => readFileSync(file, "utf8").split("\n").slice(0, -1);
  const mode = (): string => (statSync(file).mode & 0o777).toString(8);
  const givenTo = (): string => (existsSync(given) ? readFileSync(given, "utf8") : "");

  return { dir, file, run, start, lines, mode, givenTo };
}

describe("settings.sh", () => {
  it("writes a new file, closed to others, from the channel's secrets and the settings it is given", async () => {
    const w = world();
    const ran = await w.run(["RELSPOT_ADMIN_IDS=111,222", "RELSPOT_TIME_ZONE=Asia/Riyadh"], CHANNEL);

    expect(ran.out).not.toMatch(/not found|No such file/);
    expect(ran.code).toBe(0);
    expect(ran.last).toBe("done: the settings file is written");
    expect(w.mode()).toBe("600");
    expect(w.lines()).toEqual([
      "RELSPOT_ADMIN_IDS=111,222",
      "RELSPOT_TIME_ZONE=Asia/Riyadh",
      ...SECRETS.map(([, to, value]) => `${to}=${value}`),
    ]);
  });

  it("says which names it wrote and which secrets the file holds, and never a value", async () => {
    const w = world();
    const some = {
      RELSPOT_BOT_TOKEN: CHANNEL.RELSPOT_BOT_TOKEN,
      RELSPOT_GEMINI_API_KEY: CHANNEL.RELSPOT_GEMINI_API_KEY,
    };
    const ran = await w.run(
      ["RELSPOT_ADMIN_IDS=777000111222", "RELSPOT_AI_PROVIDER=gemini"],
      some as Record<string, string>,
    );

    expect(ran.code).toBe(0);
    expect(ran.out).toContain("set: RELSPOT_ADMIN_IDS RELSPOT_AI_PROVIDER");
    expect(ran.out).toContain("set from the environment: RELSPOT_BOT_TOKEN GEMINI_API_KEY");
    expect(ran.out).toContain("secrets in the file: RELSPOT_BOT_TOKEN GEMINI_API_KEY");
    expect(ran.out).toContain(
      "not in the file: ANTHROPIC_API_KEY OPENAI_API_KEY TELEGRAM_API_ID TELEGRAM_API_HASH RELSPOT_S3_ACCESS_KEY_ID RELSPOT_S3_SECRET_ACCESS_KEY ELEVENLABS_API_KEY GOOGLE_DRIVE_KEY",
    );
    for (const value of [...Object.values(some), "777000111222", "gemini"])
      expect(ran.out).not.toContain(value);
  });

  it("starts no program but a few that handle files, and hands none of them a value", async () => {
    const w = world();
    w.start("RELSPOT_BOT_TOKEN=an-older-token\n# a note\n");
    const ran = await w.run(["RELSPOT_ADMIN_IDS=777000111222"], CHANNEL);

    expect(ran.out).not.toMatch(/not found/);
    expect(ran.code).toBe(0);
    const given = w.givenTo();
    expect(given).toContain("mktemp ");
    for (const [, , value] of SECRETS) expect(given).not.toContain(value);
    expect(given).not.toContain("777000111222");
    expect(given).not.toContain("an-older-token");
  });

  it("keeps every other line, and replaces a setting where it stands", async () => {
    const w = world();
    w.start(
      [
        "# The settings of this installation.",
        "RELSPOT_BOT_TOKEN=an-older-token",
        "",
        "RELSPOT_TIME_ZONE=Europe/Berlin",
        "  RELSPOT_PLATFORMS = x,telegram",
        "# RELSPOT_RETENTION_DAYS=30",
        "RELSPOT_TIME_ZONE=Asia/Dubai",
        "",
      ].join("\n"),
    );
    const ran = await w.run(["RELSPOT_TIME_ZONE=Asia/Riyadh", "RELSPOT_RETENTION_DAYS=45"], {
      RELSPOT_BOT_TOKEN: CHANNEL.RELSPOT_BOT_TOKEN as string,
    });

    expect(ran.code).toBe(0);
    expect(w.lines()).toEqual([
      "# The settings of this installation.",
      `RELSPOT_BOT_TOKEN=${CHANNEL.RELSPOT_BOT_TOKEN}`,
      "",
      "RELSPOT_TIME_ZONE=Asia/Riyadh",
      "  RELSPOT_PLATFORMS = x,telegram",
      "# RELSPOT_RETENTION_DAYS=30",
      "RELSPOT_RETENTION_DAYS=45",
    ]);
  });

  it("leaves a secret in the file as it is when the channel does not hand it over", async () => {
    const w = world();
    w.start("RELSPOT_BOT_TOKEN=the-token-in-the-file\nANTHROPIC_API_KEY=the-key-in-the-file\n");
    const ran = await w.run(["RELSPOT_QUEUE_SLOTS=2"], { RELSPOT_ANTHROPIC_API_KEY: "" });

    expect(ran.code).toBe(0);
    expect(w.lines()).toEqual([
      "RELSPOT_BOT_TOKEN=the-token-in-the-file",
      "ANTHROPIC_API_KEY=the-key-in-the-file",
      "RELSPOT_QUEUE_SLOTS=2",
    ]);
    expect(ran.out).toContain("secrets in the file: RELSPOT_BOT_TOKEN ANTHROPIC_API_KEY");
    expect(ran.out).not.toContain("the-token-in-the-file");
  });

  it("takes a secret that was pasted with a line end or with blanks around it", async () => {
    const w = world();
    const ran = await w.run([], {
      RELSPOT_BOT_TOKEN: "7000005:MARKER-token_of-the-channel\n",
      RELSPOT_GEMINI_API_KEY: "  MARKER-gemini-key-of-the-channel\r\n",
      // Nothing but blanks is a secret that was not handed over.
      RELSPOT_ANTHROPIC_API_KEY: " \n",
    });

    expect(ran.code).toBe(0);
    expect(w.lines()).toEqual([
      "RELSPOT_BOT_TOKEN=7000005:MARKER-token_of-the-channel",
      "GEMINI_API_KEY=MARKER-gemini-key-of-the-channel",
    ]);
    expect(ran.out).toContain("set from the environment: RELSPOT_BOT_TOKEN GEMINI_API_KEY");

    const inside = await w.run([], { RELSPOT_BOT_TOKEN: "7000005:MARKER token" });
    expect(inside.code).toBe(1);
    expect(inside.out).toContain("RELSPOT_BOT_TOKEN");
    expect(inside.out).not.toContain("MARKER");
  });

  it("takes a setting out of the file when it is given no value, a secret too", async () => {
    const w = world();
    w.start("RELSPOT_RENDERER_CPUS=4\nGEMINI_API_KEY=a-key-no-longer-used\nRELSPOT_TIME_ZONE=Asia/Riyadh\n");
    const ran = await w.run(["RELSPOT_RENDERER_CPUS=", "GEMINI_API_KEY=", "RELSPOT_BOT_MEMORY="]);

    expect(ran.code).toBe(0);
    expect(w.lines()).toEqual(["RELSPOT_TIME_ZONE=Asia/Riyadh"]);
    expect(ran.out).toContain("taken out: RELSPOT_RENDERER_CPUS GEMINI_API_KEY");
    expect(ran.out).not.toContain("a-key-no-longer-used");
  });

  it("closes a file that others could read", async () => {
    const w = world();
    w.start("RELSPOT_TIME_ZONE=Asia/Riyadh\n", 0o644);
    expect(w.mode()).toBe("644");

    expect((await w.run(["RELSPOT_QUEUE_SLOTS=2"])).code).toBe(0);
    expect(w.mode()).toBe("600");
  });

  it("takes a setting whose name only resembles a secret's: a count of tokens is no token", async () => {
    const w = world();
    w.start("RELSPOT_TIME_ZONE=Asia/Riyadh\n");
    const ran = await w.run(["RELSPOT_DESIGN_MAX_TOKENS=48000", "RELSPOT_KEYFRAMES=12"]);

    expect(ran.code).toBe(0);
    expect(ran.out).toContain("set: RELSPOT_DESIGN_MAX_TOKENS RELSPOT_KEYFRAMES");
    expect(w.lines()).toEqual([
      "RELSPOT_TIME_ZONE=Asia/Riyadh",
      "RELSPOT_DESIGN_MAX_TOKENS=48000",
      "RELSPOT_KEYFRAMES=12",
    ]);
  });

  it("takes the conversation's and the voice's settings by name and value, and the voice key from the channel alone", async () => {
    const w = world();
    const plain = [
      "RELSPOT_CHAT=on",
      "RELSPOT_MODEL_CHAT=claude-opus-5-6",
      "RELSPOT_EFFORT_CHAT=medium",
      "RELSPOT_CHAT_ROUNDS=4",
      "RELSPOT_CHAT_MEMORY=12",
      "RELSPOT_CHAT_TIMEOUT_MS=60000",
      "RELSPOT_CHAT_WAIT_SECONDS=120",
      "RELSPOT_VOICE_MODEL=scribe_v3",
      "RELSPOT_VOICE_MAX_SECONDS=300",
      "RELSPOT_VOICE_TIMEOUT_MS=120000",
      "RELSPOT_SPEECH_MODEL=eleven_v4",
      "RELSPOT_SPEECH_MAX_CHARS=3000",
      "RELSPOT_SPEECH_TIMEOUT_MS=180000",
      "RELSPOT_ELEVENLABS_BASE_URL=https://api.elevenlabs.io",
    ];
    const key = CHANNEL.RELSPOT_ELEVENLABS_API_KEY as string;
    const ran = await w.run(plain, { RELSPOT_ELEVENLABS_API_KEY: key });

    expect(ran.code).toBe(0);
    expect(ran.out).toContain(`set: ${plain.map((line) => line.split("=")[0]).join(" ")}`);
    expect(ran.out).toContain("set from the environment: ELEVENLABS_API_KEY");
    expect(ran.out).toContain("secrets in the file: ELEVENLABS_API_KEY");
    expect(ran.out).not.toContain(key);
    expect(w.lines()).toEqual([...plain, `ELEVENLABS_API_KEY=${key}`]);
  });

  it("writes the key file of a Google service account in base64, and shows none of it", async () => {
    const w = world();
    const json = `{\n  "type": "service_account",\n  "private_key": "-----BEGIN PRIVATE KEY-----\\n${"MARKERkey+/".repeat(150)}\\n-----END PRIVATE KEY-----\\n"\n}`;
    const ran = await w.run([], { RELSPOT_GOOGLE_DRIVE_KEY: `${json}\n` });
    expect(ran.code).toBe(0);
    expect(w.lines()).toEqual([`GOOGLE_DRIVE_KEY=${Buffer.from(json).toString("base64")}`]);
    expect(ran.out).not.toContain("MARKER");
    expect(w.givenTo()).not.toMatch(/MARKER|service_account/);
  });

  it("refuses a secret on the command line, without repeating it, and changes nothing", async () => {
    const w = world();
    w.start("RELSPOT_TIME_ZONE=Asia/Riyadh\n");
    for (const name of [
      "RELSPOT_BOT_TOKEN",
      "ANTHROPIC_API_KEY",
      "RELSPOT_S3_SECRET_ACCESS_KEY",
      "RELSPOT_S3_ACCESS_KEY_ID",
      "TELEGRAM_API_ID",
      "TELEGRAM_API_HASH",
      "ELEVENLABS_API_KEY",
      // A name this script has never heard of is still taken for what it says it is.
      "SOME_SERVICE_PASSWORD",
      "ANTHROPIC_AUTH_TOKEN",
    ]) {
      const ran = await w.run(["RELSPOT_QUEUE_SLOTS=2", `${name}=MARKER-pasted-on-the-command-line`]);
      expect(ran.code).toBe(1);
      expect(ran.out).toContain(
        `${name} is a secret: it is taken from the environment, never from the command line`,
      );
      expect(ran.last).toBe("failed: the settings file is as it was");
      expect(ran.out).not.toContain("MARKER-pasted");
    }
    expect(w.lines()).toEqual(["RELSPOT_TIME_ZONE=Asia/Riyadh"]);
  });

  it("refuses what is not NAME=value by its place, and a value it does not write by its name", async () => {
    const w = world();
    w.start("RELSPOT_TIME_ZONE=Asia/Riyadh\n");
    const cases: [string[], Record<string, string>, string][] = [
      [["RELSPOT_QUEUE_SLOTS=2", "MARKER-a-bare-word"], {}, "argument 2 is not NAME=value"],
      [["marker_lower=1"], {}, "argument 1 does not start with the name of a setting"],
      [["RELSPOT_PLATFORMS=x telegram MARKER"], {}, "the value of RELSPOT_PLATFORMS holds a character"],
      [["RELSPOT_PLATFORMS=x#MARKER"], {}, "the value of RELSPOT_PLATFORMS holds a character"],
      [["RELSPOT_PLATFORMS='MARKER'"], {}, "the value of RELSPOT_PLATFORMS holds a character"],
      [["RELSPOT_PLATFORMS=$MARKER"], {}, "the value of RELSPOT_PLATFORMS holds a character"],
      [["RELSPOT_PLATFORMS=x\nMARKER=1"], {}, "the value of RELSPOT_PLATFORMS holds a character"],
      [
        ["RELSPOT_QUEUE_SLOTS=2"],
        { RELSPOT_BOT_TOKEN: "MARKER with a space" },
        "the value of RELSPOT_BOT_TOKEN holds a character",
      ],
    ];
    for (const [args, env, said] of cases) {
      const ran = await w.run(args, env);
      expect(ran.out).toContain(said);
      expect(ran.code).toBe(1);
      expect(ran.last).toBe("failed: the settings file is as it was");
      expect(ran.out).not.toContain("MARKER");
    }
    expect(w.lines()).toEqual(["RELSPOT_TIME_ZONE=Asia/Riyadh"]);
  });

  it("says so when it was given nothing to write, and makes no file", async () => {
    const w = world();
    const ran = await w.run([]);

    expect(ran.code).toBe(1);
    expect(ran.out).toContain(
      "there is nothing to write: no setting was named, and no secret is in the environment",
    );
    expect(existsSync(w.file)).toBe(false);
  });

  it("needs the whole path of the settings file", async () => {
    const w = world();
    const missing = await w.run(["RELSPOT_QUEUE_SLOTS=2"], {}, { file: null });
    expect(missing.code).toBe(1);
    expect(missing.out).toContain("RELSPOT_ENV_FILE (the settings file) must be set");

    const relative = await w.run(["RELSPOT_QUEUE_SLOTS=2"], {}, { file: "etc/relspot.env" });
    expect(relative.code).toBe(1);
    expect(relative.out).toContain("RELSPOT_ENV_FILE must be an absolute path");
    expect(existsSync(w.file)).toBe(false);
  });

  it("says what it does when asked", async () => {
    const w = world();
    const ran = await w.run(["--help"], {}, { file: null });

    expect(ran.code).toBe(0);
    expect(ran.out).toContain("usage: RELSPOT_ENV_FILE=<settings file> deploy/settings.sh [NAME=value ...]");
    for (const [from, to] of SECRETS) expect(ran.out).toMatch(new RegExp(`${from}\\s+${to}`));
  });
});
