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
import { B } from "../../packages/bot/src/messages.ts";
import { SCHEMA_VERSION } from "../../packages/bot/src/store/schema.ts";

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

    expect(taken).toHaveLength(10);
    expect(taken).toContain("RELSPOT_ELEVENLABS_API_KEY");
    expect(taken).toContain("RELSPOT_OPENAI_API_KEY");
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
      [...runbook.matchAll(/\b((?:RELSPOT|TELEGRAM|ANTHROPIC|GEMINI|ELEVENLABS)_[A-Z0-9_]+)\b/g)].map(
        (m) => m[1],
      ),
    );

    expect(named.size).toBeGreaterThan(20);
    expect([...named].filter((name) => !known.has(name as string))).toEqual([]);
  });

  it("has a section on the conversation: what it needs, how the voice key gets there, and a trial list", () => {
    const from = runbook.indexOf("\n## 13. المحادثة الحرة والرسائل الصوتية\n");
    expect(from).toBeGreaterThan(0);
    const section = runbook.slice(from + 1, runbook.indexOf("\n## 14. ", from));
    // Every setting of the conversation and of voice is named with its default.
    const defaults: Record<string, string> = {
      RELSPOT_CHAT: "on",
      RELSPOT_MODEL_CHAT: "claude-opus-5-6",
      RELSPOT_EFFORT_CHAT: "medium",
      RELSPOT_CHAT_ROUNDS: "4",
      RELSPOT_CHAT_MEMORY: "12",
      RELSPOT_CHAT_TIMEOUT_MS: "60000",
      RELSPOT_CHAT_WAIT_SECONDS: "120",
      RELSPOT_VOICE_MODEL: "scribe_v3",
      RELSPOT_VOICE_MAX_SECONDS: "300",
      RELSPOT_VOICE_TIMEOUT_MS: "120000",
      RELSPOT_SPEECH_MODEL: "eleven_v4",
      RELSPOT_SPEECH_MAX_CHARS: "3000",
      RELSPOT_SPEECH_TIMEOUT_MS: "180000",
      RELSPOT_ELEVENLABS_BASE_URL: "https://api.elevenlabs.io",
    };
    for (const [name, value] of Object.entries(defaults)) {
      const row = section.split("\n").find((line) => line.startsWith(`| \`${name}\``));
      expect(row, name).toBeDefined();
      expect(row, name).toContain(`\`${value}\``);
    }
    // The key is a secret of the channel, written by settings.sh and tried by the doctor.
    expect(section).toContain("RELSPOT_ELEVENLABS_API_KEY");
    expect(section).toContain("ELEVENLABS_API_KEY");
    expect(section).toContain("doctor --live");
    expect(section).toMatch(/^ok {3}conversation {2}/m);
    expect(section).toMatch(/^ok {3}voice live {4}/m);
    // Turning the conversation off is one setting.
    expect(section).toContain("RELSPOT_CHAT=off");

    // What it says is what the code does. The provider is asked again only after an action
    // was turned away, and the conversation's time is one time for all tries of one asking.
    for (const text of [section, read("README.md")]) {
      expect(text).not.toContain("بعد كل دفعة أفعال");
      expect(text).not.toContain("بعد كل ما طلب تنفيذه");
    }
    expect(section).toMatch(/يُسأل مرة أخرى فقط حين يُرفض فعل/);
    expect(read("deploy/env.example")).toMatch(
      /again only when\s+#?\s*an action it asked for was turned away/,
    );
    expect(section).toMatch(/`RELSPOT_CHAT_TIMEOUT_MS`[^\n]*بكل محاولاته/);
    // This version changes the shape of the database: going back costs what came after it,
    // and turning the conversation off, which costs nothing, is named before it.
    expect(section).toContain(`الإصدار ${SCHEMA_VERSION}`);
    expect(section).toContain("rollback --restore-backup");
    expect(section.indexOf("RELSPOT_CHAT=off")).toBeLessThan(section.indexOf("rollback --restore-backup"));
    // An approval written as a reply to an older preview, and a turn that was cut.
    expect(section).toContain("ردًّا على معاينة قديمة");
    expect(section).toContain("حين استلم البوت رسالته");
    // The log has a line for each turn; trouble has lines of its own.
    for (const line of [
      "a turn of a conversation",
      "the conversation's model could not be asked",
      "the conversation's model answered with nothing",
      "a voice message could not be heard",
    ]) {
      expect(section, line).toContain(`\`${line}\``);
    }
    // The live check names a sound the service will not take, and the admins hear of
    // refusals that go on.
    expect(section).toContain("the voice service refused the sound");
    expect(section).toMatch(/ثلاث رسائل متتالية/);

    const trial = section.slice(section.indexOf("**قائمة التجربة**"));
    const rows = trial.split("\n").filter((line) => /^\| \d+ +\|/.test(line));
    expect(rows.length).toBeGreaterThanOrEqual(10);
    // Typed sentences, a voice message, and what must not happen.
    expect(trial).toMatch(/رسالة صوتية/);
    expect(trial).toMatch(/اعتمد/);
    expect(trial).toMatch(/زميل/);
  });

  it("has a section on groups: what the owner does, step by step, and what is done there", () => {
    const from = runbook.indexOf("\n## 14. الجروبات\n");
    expect(from).toBeGreaterThan(0);
    const section = runbook.slice(from + 1, runbook.indexOf("\n## 15. ", from));
    // The steps, in their order: BotFather's permission, the bot in the group, its style, a trial.
    const steps = section.slice(section.indexOf("**خطوات المالك**"));
    const order = ["/setjoingroups", "مشرف", "اضغط النمط", "صورة ومعها"];
    const at = order.map((step) => steps.indexOf(step));
    expect(at.every((index) => index > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    for (const command of ["/link", "/groups", "/status", "/history", "/cancel", "/templates", "/help"]) {
      expect(section, command).toContain(`\`${command}\``);
    }
    // A topic of a group may have a style of its own; the names the bot answers to are a setting.
    expect(section).toMatch(/موضوع/);
    expect(section).toMatch(/^\| `RELSPOT_GROUP_NAMES` +\|.*`يا بوت`/m);
    // Who may use it, and what nobody sees.
    expect(section).toMatch(/العضوية/);
    expect(section).toMatch(/المحادثة الخاصة/);
    // The doctor's line, and the log's.
    expect(section).toMatch(/^ok {3}groups {2}/m);
    for (const line of [
      "a group was linked",
      "the bot is out of a group",
      "the requests of a group went to its new number",
      "a group could not be told something",
    ]) {
      expect(section, line).toContain(`\`${line}\``);
      const source = ["groups", "engine"].map((name) => read(`packages/bot/src/${name}.ts`)).join("\n");
      expect(source, line).toContain(`"${line}"`);
    }
    // This version changes the shape of the database: what going back costs is said here.
    expect(section).toContain(`الإصدار ${SCHEMA_VERSION}`);
    expect(section).toContain("rollback --restore-backup");
    const trial = section.slice(section.indexOf("**قائمة التجربة**"));
    expect(trial.split("\n").filter((line) => /^\| \d+ +\|/.test(line)).length).toBeGreaterThanOrEqual(10);
  });

  it("has a section on montages: what they are made of, who hears them, Drive step by step, and a trial list", () => {
    const from = runbook.indexOf("\n## 18. المونتاج\n");
    expect(from).toBeGreaterThan(0);
    const section = runbook.slice(from + 1);
    // Every limit is named with its default, and the settings file has the same.
    const example = read("deploy/env.example");
    for (const [name, value] of Object.entries({
      RELSPOT_MONTAGE_MAX_FILES: "60",
      RELSPOT_MONTAGE_MAX_MB: "6000",
      RELSPOT_MONTAGE_MAX_FOOTAGE_MINUTES: "60",
      RELSPOT_MONTAGE_AI_TIMEOUT_MS: "600000",
    })) {
      const row = section.split("\n").find((line) => line.startsWith(`| \`${name}\``));
      expect(row, name).toContain(`\`${value}\``);
      expect(example).toContain(`# ${name}=${value}\n`);
      expect(read("README.md"), name).toContain(`\`${name}\``);
    }
    // The length of a video has no limit unless the team sets one: both say so.
    expect(section).toMatch(/^\| `RELSPOT_MONTAGE_MAX_SECONDS` .*\| بلا حدّ +\|$/m);
    expect(section).toContain("**طول الفيديو.**");
    expect(example).toContain("# RELSPOT_MONTAGE_MAX_SECONDS=\n");
    // Drive: an account of its own that can only read, its key a secret of the channel, and
    // the folder shared with its address, in that order.
    const steps = section.slice(section.indexOf("**خطوات Google Drive**"));
    const order = ["Google Drive API", "Service Account", "JSON", "RELSPOT_GOOGLE_DRIVE_KEY", "شارك المجلد"];
    const at = order.map((step) => steps.indexOf(step));
    expect(at.every((index) => index > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(section).toMatch(/^ok {3}montage {2}/m);
    expect(section).toMatch(/^ok {3}drive {2}/m);
    for (const line of [
      "the material of a montage was scouted",
      "speech could not be written out",
      "some shots were not looked at",
      "stories were sent back",
      "a story was not offered",
    ]) {
      expect(section, line).toContain(`\`${line}\``);
      expect(read("packages/bot/src/montage/stage.ts"), line).toContain(`"${line}"`);
    }
    const trial = section.slice(section.indexOf("**قائمة التجربة**"));
    expect(trial.split("\n").filter((line) => /^\| \d+ +\|/.test(line)).length).toBeGreaterThanOrEqual(8);
  });

  it("has a section on the team's pages: how one is added, how the bot knows which, and a trial list", () => {
    const from = runbook.indexOf("\n## 19. منصات الفريق");
    expect(from).toBeGreaterThan(0);
    const section = runbook.slice(from + 1);
    expect(section).toContain("`/outlets`");
    expect(section).toContain("`/link`");
    // Every button it names is one that the bot has, under that very name.
    const buttons = new Set<string>(Object.values(B).filter((label) => typeof label === "string"));
    const named = [...section.matchAll(/`\[([^\]]+)\]`/g)].map((m) => m[1] as string);
    expect(named.length).toBeGreaterThan(5);
    for (const button of named) expect(buttons, button).toContain(button);
    // Every line of the log that it explains is one that the bot writes.
    const source = ["actions", "which", "workshop"]
      .map((name) => read(`packages/bot/src/outlets/${name}.ts`))
      .join("\n");
    const log = section.slice(section.indexOf("**ما في السجل**"), section.indexOf("**قائمة التجربة**"));
    const lines = [...log.matchAll(/`([a-z][^`]+)`/g)].map((m) => m[1] as string);
    expect(lines.length).toBeGreaterThanOrEqual(6);
    for (const line of lines) expect(source, line).toContain(`"${line}"`);
    // This version changes the shape of the database: what going back costs is said here.
    expect(section).toContain(`الإصدار ${SCHEMA_VERSION}`);
    expect(section).toContain("rollback --restore-backup");
    const trial = section.slice(section.indexOf("**قائمة التجربة**"));
    expect(trial.split("\n").filter((line) => /^\| \d+ +\|/.test(line)).length).toBeGreaterThanOrEqual(10);
  });

  it("numbers its sections in order, and refers to none that is not there", () => {
    const numbers = [...runbook.matchAll(/^## (\d+)\. /gm)].map((m) => Number(m[1]));
    expect(numbers).toEqual(numbers.map((_, index) => index + 1));
    expect(numbers.length).toBe(19);
    const referred = [...runbook.matchAll(/القسم (\d+)/g)].map((m) => Number(m[1]));
    for (const number of referred) expect(numbers).toContain(number);
    // The run channel's task and the shared machine moved down by one, and what names them with them.
    expect(runbook).toMatch(/^## 15\. تجربة أولى على جهاز مشترك$/m);
    expect(runbook).toMatch(/^## 16\. مهمة قناة التشغيل$/m);
    expect(runbook).toContain("نص مهمة التثبيت في القسم 16");
    expect(runbook).toContain("بمهمة القسم 16 (`settings.sh`");
    expect(runbook).toContain("تجربة أولى على جهاز مشترك بأسقف (القسم 15)");
    expect(runbook).toContain("في سير العمل هناك (القسم 16)");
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
