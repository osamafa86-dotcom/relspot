// Runs the whole stack the way a server does: the kit's own script, the real images, real
// Docker networks. Only Telegram and Claude are stand-ins, in this process. It writes the
// settings file with the kit's own script, installs, talks to the bot as an admin would,
// looks at what each container can reach, lets a deploy fail, changes a setting, backs up
// and stops. Nothing of a run leaves this machine, and no key is used.
// Run with: npm run stack-smoke
//
//   RELSPOT_DOCKER_BUILD_FLAGS   flags for docker build, as deploy/relspot.sh takes them
//   RELSPOT_SMOKE_LOGS           where a failed run leaves what the containers wrote
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { type Person, type Sent, type Standins, standins } from "../deploy/smoke/standins.ts";

const root = path.resolve(import.meta.dirname, "..");
const PROJECT = "relspot-smoke";
const TOKEN = "7000010:SMOKE-token-of-no-real-bot";
const admin: Person = { id: 1001, first_name: "ريم", username: "reem" };
const PHOTO = path.join(root, "examples/sample-job/input/photo.jpg");
const TILED = path.join(root, "packages/renderer/tests/fixtures/tiled.heic");
const KEY = "smoke-key-of-no-real-account";
const GRACE_S = 60;

const NEWS = `افتتحت بلدية المدينة اليوم خط المترو الجديد الذي يربط وسط المدينة بالمطار.
المصدر: المكتب الإعلامي للبلدية`;
const X_TEXT = "افتتاح خط المترو الجديد بين وسط المدينة والمطار.";

const draft = (templateId: string, sizes: string[], fields: { key: string; value: string }[]) => ({
  outcome: "proposal",
  question: null,
  language: "ar",
  templateId,
  sizes,
  fields,
  slideFields: [],
  placements: [],
});
const NEWS_DRAFT = draft(
  "news",
  ["1:1", "4:5"],
  [
    { key: "category", value: "محليات" },
    { key: "headline", value: "افتتاح خط المترو الجديد إلى المطار" },
    { key: "source", value: "المصدر: المكتب الإعلامي للبلدية" },
  ],
);
const FRAME_DRAFT = draft("frame", ["1:1"], []);

// ----- running things

const workspace = mkdtempSync(path.join(os.tmpdir(), "relspot-smoke-"));
const logs = process.env.RELSPOT_SMOKE_LOGS ?? path.join(workspace, "logs");
const checkout = path.join(workspace, "checkout");
const data = path.join(workspace, "data");
const settings = path.join(workspace, "settings.env");
mkdirSync(logs, { recursive: true });
mkdirSync(data);

const say = (line: string): void => console.log(line);
const fail = (why: string): never => {
  throw new Error(why);
};

interface Ran {
  code: number;
  out: string;
  seconds: number;
}

/** Runs a command without blocking this process: the stand-ins answer from it meanwhile. */
function run(
  command: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; echo?: boolean; input?: string } = {},
): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(command, args, { env: opts.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    const take = (chunk: Buffer): void => {
      out += chunk.toString("utf8");
      if (opts.echo) process.stdout.write(chunk.toString("utf8").replace(/^(?=.)/gm, "    │ "));
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, out, seconds: (Date.now() - started) / 1000 }));
    child.stdin.end(opts.input ?? "");
  });
}

/** A command that has to work. */
async function must(
  command: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  const ran = await run(command, args, opts);
  if (ran.code !== 0) fail(`${command} ${args.join(" ")} ended with ${ran.code}:\n${ran.out}`);
  return ran.out.trim();
}

const docker = (...args: string[]): Promise<string> => must("docker", args);
const git = (...args: string[]): Promise<string> =>
  must("git", ["-c", "user.name=stack-smoke", "-c", "user.email=stack-smoke@localhost", ...args]);

/**
 * The settings file, written the way a run channel writes it: what is no secret by name
 * and value, the token and the key through the environment, with the kit's own script.
 */
async function configure(lines: string[], secrets: Record<string, string> = {}): Promise<void> {
  const names = [...lines.map((line) => line.replace(/=.+$/, "=…")), ...Object.keys(secrets)];
  say(`\n  $ settings.sh ${names.join(" ")}`);
  const ran = await run("bash", [path.join(checkout, "deploy/settings.sh"), ...lines], {
    echo: true,
    env: { PATH: process.env.PATH, RELSPOT_ENV_FILE: settings, ...secrets },
  });
  appendFileSync(
    path.join(logs, "relspot.sh.log"),
    `$ settings.sh ${names.join(" ")}\n${ran.out}\n[${ran.code}]\n\n`,
  );
  if (ran.code !== 0) fail(`settings.sh ended with ${ran.code}`);
  for (const value of [
    TOKEN,
    KEY,
    ...lines.map((line) => line.replace(/^[^=]+=/, "")).filter((v) => v.length > 3),
  ]) {
    if (ran.out.includes(value)) fail("settings.sh printed a value of the settings file");
  }
  const mode = (statSync(settings).mode & 0o777).toString(8);
  if (mode !== "600") fail(`the settings file is left with mode ${mode}`);
}

/** The kit's script, as an operator runs it on a server. */
async function relspot(...args: string[]): Promise<Ran> {
  say(`\n  $ relspot.sh ${args.join(" ")}`);
  const ran = await run("bash", [path.join(checkout, "deploy/relspot.sh"), ...args], {
    echo: true,
    env: {
      ...process.env,
      RELSPOT_ENV_FILE: settings,
      RELSPOT_DATA_DIR: data,
      RELSPOT_COMPOSE_OVERRIDE: path.join(checkout, "deploy/smoke/compose.smoke.yml"),
      RELSPOT_SWITCH_TIMEOUT_S: "300",
      COMPOSE_PROJECT_NAME: PROJECT,
    },
  });
  appendFileSync(
    path.join(logs, "relspot.sh.log"),
    `$ relspot.sh ${args.join(" ")}\n${ran.out}\n[${ran.code}]\n\n`,
  );
  if (ran.out.includes(TOKEN) || ran.out.includes(KEY)) {
    fail(`relspot.sh ${args[0]} printed a value of the settings file`);
  }
  return ran;
}

const lastLine = (ran: Ran): string => ran.out.trimEnd().split("\n").at(-1) ?? "";

const containers = async (...filters: string[]): Promise<string[]> =>
  (await docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJECT}`, ...filters))
    .split("\n")
    .filter(Boolean);

const containerOf = async (service: string): Promise<string> =>
  (await containers("--filter", `label=com.docker.compose.service=${service}`))[0] ??
  fail(`no container of the service ${service}`);

/** What a fetch from inside a container comes to: "reached <status>" or "unreachable <why>". */
async function reach(container: string, url: string): Promise<string> {
  const script =
    "fetch(process.argv[1], { signal: AbortSignal.timeout(5000) }).then(" +
    "(r) => console.log('reached ' + r.status), " +
    "(e) => console.log('unreachable ' + (e.cause?.code ?? e.name)))";
  return docker("exec", container, "node", "-e", script, url);
}

let step = 0;
const title = (what: string): void => say(`\n${++step}. ${what}`);
const ok = (what: string): void => say(`  ✓ ${what}`);

// ----- the conversation

const withButton = (prefix: string) => (message: Sent) =>
  message.chatId === admin.id && message.buttons.flat().some((button) => button.data.startsWith(prefix));
const buttonOf = (message: Sent, prefix: string): string =>
  message.buttons.flat().find((button) => button.data.startsWith(prefix))?.data ??
  fail(`no button ${prefix}`);

/** From a request to its preview: the proposal, [ابدأ], and the pictures that come back. */
async function toPreview(s: Standins, job: number): Promise<{ carrier: Sent; previews: Buffer[] }> {
  const proposal = await s.waitFor(`the proposal of request ${job}`, withButton(`j:${job}:go`), 120_000);
  const before = s.sent.length;
  s.press(admin, proposal.id, `j:${job}:go`);
  const carrier = await s.waitFor(`the preview of request ${job}`, withButton(`j:${job}:ok:`), 300_000);
  const previews = s.sent
    .slice(before)
    .flatMap((message) => message.files)
    .filter((file) => file.kind === "photo")
    .map((file) => file.bytes);
  if (previews.length === 0) fail(`request ${job} reached its preview without a picture`);
  return { carrier, previews };
}

/** The share of a picture that each of the four quarters' colours takes. */
async function colours(picture: Buffer): Promise<Record<"red" | "green" | "blue" | "yellow", number>> {
  const { data: raw, info } = await sharp(picture)
    .resize(96, 96, { fit: "fill" })
    .removeAlpha()
    .raw()
    .toBuffer({
      resolveWithObject: true,
    });
  const count = { red: 0, green: 0, blue: 0, yellow: 0 };
  for (let i = 0; i < raw.length; i += info.channels) {
    const [r, g, b] = [raw[i] ?? 0, raw[i + 1] ?? 0, raw[i + 2] ?? 0];
    if (r > 150 && g > 150 && b < 110) count.yellow += 1;
    else if (r > 150 && g < 110 && b < 110) count.red += 1;
    else if (g > 110 && r < 110 && b < 110) count.green += 1;
    else if (b > 150 && r < 110 && g < 110) count.blue += 1;
  }
  const pixels = raw.length / info.channels;
  return {
    red: count.red / pixels,
    green: count.green / pixels,
    blue: count.blue / pixels,
    yellow: count.yellow / pixels,
  };
}

// ----- the run

let s: Standins | undefined;
const built: string[] = [];

async function main(): Promise<void> {
  title("A place to install into");
  await docker("version", "--format", "{{.Server.Version}}");
  if ((await docker("ps", "-aq", "--filter", "label=com.docker.compose.project=relspot")) !== "") {
    fail("an installation of the bot is on this machine: the smoke does not run beside one");
  }
  await cleanContainers();

  // A clone of the repository as it stands here, changes that are not committed included.
  // The kit checks versions out in it, never in the working tree it was started from.
  await git("clone", "--quiet", "--no-hardlinks", root, checkout);
  const inClone = ["--git-dir", path.join(checkout, ".git")];
  await git(...inClone, "--work-tree", root, "add", "-A");
  if ((await run("git", [...inClone, "diff", "--cached", "--quiet"])).code !== 0) {
    await git(...inClone, "--work-tree", checkout, "commit", "--quiet", "-m", "The working tree");
  }
  await git("-C", checkout, "reset", "--quiet", "--hard", "HEAD");
  const commit = await git("-C", checkout, "rev-parse", "HEAD");
  const build = commit.slice(0, 12);
  ok(`a clone at ${build}`);

  s = await standins({ token: TOKEN, host: "0.0.0.0" });
  const standin = `http://standins:${s.port}`;
  ok(`stand-ins for Telegram and Claude on port ${s.port}`);
  await configure(
    [
      `RELSPOT_ADMIN_IDS=${admin.id}`,
      "RELSPOT_TIME_ZONE=Asia/Riyadh",
      `ANTHROPIC_BASE_URL=${standin}`,
      `RELSPOT_TG_API_ROOT=${standin}`,
      "RELSPOT_PLATFORMS=x,telegram",
      `RELSPOT_STOP_GRACE=${GRACE_S}s`,
    ],
    { RELSPOT_BOT_TOKEN: TOKEN, RELSPOT_ANTHROPIC_API_KEY: KEY },
  );
  ok("the settings file was written by settings.sh, closed to others, and no value was printed");

  title("relspot.sh install");
  for (const tag of [build]) {
    if ((await run("docker", ["image", "inspect", `relspot:${tag}`])).code !== 0) built.push(tag);
  }
  const install = await relspot("install");
  if (install.code !== 0) fail(`install ended with ${install.code}`);
  if (lastLine(install) !== `done: ${build} is serving`) fail(`install's last line: ${lastLine(install)}`);
  const hello = await s.waitFor(
    "word that it started",
    (m) => m.chatId === admin.id && (m.text ?? "").includes(`+${build}`),
  );
  ok(`the admin was told: ${hello.text}`);

  title("A picture with a caption becomes final files");
  s.answer("understand", NEWS_DRAFT);
  s.answer("texts", {
    texts: [
      { platform: "x", text: X_TEXT },
      { platform: "telegram", text: X_TEXT },
    ],
  });
  s.photo(admin, PHOTO, NEWS);
  const news = await toPreview(s, 1);
  ok(`a proposal, then ${news.previews.length} preview pictures`);
  s.press(admin, news.carrier.id, buttonOf(news.carrier, "j:1:ok:"));
  const finals = await s.until(
    "the two final files",
    (sent) => {
      const files = sent.flatMap((m) => m.files).filter((file) => file.kind === "document");
      return files.length >= 2 ? files : undefined;
    },
    300_000,
  );
  const shapes: string[] = [];
  for (const file of finals) {
    const { width, height, format } = await sharp(file.bytes).metadata();
    shapes.push(`${file.name} ${format} ${width}x${height}`);
  }
  const expected = ["relspot-1-p1-1x1.jpg jpeg 2160x2160", "relspot-1-p1-4x5.jpg jpeg 2160x2700"];
  if (shapes.sort().join(", ") !== expected.join(", ")) fail(`the final files are: ${shapes.join(", ")}`);
  ok(`sent as documents: ${shapes.join(", ")}`);
  await s.waitFor("the text for X", (m) => m.chatId === admin.id && (m.text ?? "").includes(X_TEXT), 120_000);
  ok("the platforms' texts came with them");

  title("A tiled iPhone picture sent as a file is previewed whole");
  s.answer("understand", FRAME_DRAFT);
  s.document(admin, TILED, { name: "IMG_0001.HEIC", mime: "image/heic", caption: "انشر هذه الصورة كما هي" });
  const framed = await toPreview(s, 2);
  for (const preview of framed.previews) {
    const share = await colours(preview);
    const seen = Object.entries(share).map(([name, part]) => `${name} ${Math.round(part * 100)}%`);
    if (Object.values(share).some((part) => part < 0.08)) {
      fail(`a quarter of the picture is missing from the preview: ${seen.join(", ")}`);
    }
    ok(`all four quarters are in the preview: ${seen.join(", ")}`);
  }

  title("What each container can reach");
  const bot = await containerOf("bot");
  const renderer = await containerOf("renderer");
  const fromBot = await reach(bot, `${standin}/health`);
  if (fromBot !== "reached 200") fail(`the bot and the stand-in: ${fromBot}`);
  ok("the bot reaches the stand-in");
  const address = (await docker("exec", bot, "getent", "hosts", "standins")).split(/\s+/)[0] ?? "";
  for (const url of [
    `http://${address}:${s.port}/health`,
    "http://1.1.1.1/",
    "https://registry.npmjs.org/",
  ]) {
    const from = await reach(renderer, url);
    if (!from.startsWith("unreachable")) fail(`the renderer and ${url}: ${from}`);
    ok(`the renderer and ${url}: ${from}`);
  }

  title("A deploy the doctor refuses changes nothing");
  await git("-C", checkout, "commit", "--quiet", "--allow-empty", "-m", "Another version");
  const next = await git("-C", checkout, "rev-parse", "HEAD");
  if ((await run("docker", ["image", "inspect", `relspot:${next.slice(0, 12)}`])).code !== 0) {
    built.push(next.slice(0, 12));
  }
  const running = await containers("--filter", "status=running");
  await configure(["RELSPOT_DEFAULT_SIZES=3:7"]);
  const refused = await relspot("deploy", next);
  await configure(["RELSPOT_DEFAULT_SIZES="]);
  if (refused.code !== 1) fail(`the deploy ended with ${refused.code}, not 1`);
  const unchanged = `failed: nothing was changed, ${build} goes on as it was`;
  if (lastLine(refused) !== unchanged) fail(`the deploy's last line: ${lastLine(refused)}`);
  if (!refused.out.includes("RELSPOT_DEFAULT_SIZES")) fail("the doctor did not name the setting it refused");
  if ((await git("-C", checkout, "rev-parse", "HEAD")) !== commit) fail("the clone was not put back");
  const still = await containers("--filter", "status=running");
  if (still.sort().join() !== running.sort().join()) fail("the containers are not the ones that ran before");
  const mark = s.sent.length;
  s.text(admin, "/help");
  await s.until("an answer to /help", (sent) => (s && s.sent.length > mark ? sent : undefined), 60_000);
  ok("exit 1, the same containers, and the bot answers");

  title("A changed setting is checked by the doctor, and applies with start");
  const botBefore = await containerOf("bot");
  const rendererBefore = await containerOf("renderer");
  await configure(["RELSPOT_PLATFORMS=x"]);
  const checked = await relspot("doctor");
  if (checked.code !== 0) fail(`doctor ended with ${checked.code}`);
  const started = (m: Sent): boolean => m.chatId === admin.id && (m.text ?? "").includes(`+${build}`);
  const told = s.sent.filter(started).length;
  const again = await relspot("start");
  if (again.code !== 0) fail(`start ended with ${again.code}`);
  if (lastLine(again) !== `done: ${build} is serving`) fail(`start's last line: ${lastLine(again)}`);
  const botAfter = await containerOf("bot");
  if (botAfter === botBefore) fail("the bot was not started anew on the changed settings");
  if ((await docker("exec", botAfter, "printenv", "RELSPOT_PLATFORMS")) !== "x") {
    fail("the bot that runs does not have the changed setting");
  }
  if ((await containerOf("renderer")) !== rendererBefore) {
    fail("the renderer was started anew for a setting of the bot's");
  }
  await s.until(
    "word that it started again",
    (sent) => (sent.filter(started).length > told ? true : undefined),
    120_000,
  );
  ok("the bot runs anew with the setting, the renderer went on as it was, and the admin was told");

  title("backup, status, stop");
  const backup = await relspot("backup");
  if (backup.code !== 0) fail(`backup ended with ${backup.code}`);
  const look = `
    import { readdirSync, rmSync } from "node:fs";
    import Database from "better-sqlite3";
    import { databaseVersion } from "/app/packages/bot/src/backups.ts";
    const names = readdirSync("/data/backups").filter((name) => /^manual-.*\\.db$/.test(name));
    const file = "/data/backups/" + names[0];
    const version = databaseVersion(file);
    const db = new Database(file, { readonly: true });
    const jobs = db.prepare("SELECT count(*) AS n FROM jobs").get().n;
    db.close();
    for (const side of ["-wal", "-shm"]) rmSync(file + side, { force: true });
    console.log(JSON.stringify({ names, version, jobs }));`;
  const found = JSON.parse(
    await docker(
      "run",
      "--rm",
      "--network",
      "none",
      "-v",
      `${data}/bot:/data`,
      `relspot:${build}`,
      "node",
      "--input-type=module",
      "-e",
      look,
    ),
  ) as { names: string[]; version: string; jobs: number };
  if (found.names.length !== 1 || found.jobs !== 2) fail(`the backup holds: ${JSON.stringify(found)}`);
  ok(`${found.names[0]} is a whole database (schema version ${found.version}) with both requests`);

  const status = await relspot("status");
  if (status.code !== 0) fail(`status ended with ${status.code}`);
  for (const line of [`current   ${build}`, `+${build}`, found.names[0] ?? "the backup"]) {
    if (!status.out.includes(line)) fail(`status does not show "${line}"`);
  }
  ok("status shows the build, the bot's own report and the backup");

  for (const id of await containers()) {
    const wrote = (await run("docker", ["logs", id])).out;
    if (wrote.includes(TOKEN) || wrote.includes(KEY)) fail("a container wrote a value of the settings file");
  }
  ok("no value of the settings file was printed, by the script or by a container");

  const stop = await relspot("stop");
  if (stop.code !== 0) fail(`stop ended with ${stop.code}`);
  if (stop.seconds >= GRACE_S) fail(`stop took ${stop.seconds} s: the grace period is ${GRACE_S} s`);
  const ended: string[] = [];
  for (const id of await containers()) {
    const state = await docker("inspect", "--format", "{{.Name}} {{.State.Status}} {{.State.ExitCode}}", id);
    // 0 is a program that heard the signal and ended itself; 137 is one that was killed.
    if (!/ exited 0$/.test(state)) fail(`after stop: ${state}`);
    ended.push(state.replace(/^\//, ""));
  }
  if (ended.length !== 2) fail(`after stop there are ${ended.length} containers, not 2`);
  ok(`both containers ended by themselves, in ${stop.seconds.toFixed(1)} s: ${ended.join(", ")}`);
}

// ----- what a run leaves

async function keepLogs(): Promise<void> {
  for (const id of await containers().catch(() => [])) {
    const name = (await run("docker", ["inspect", "--format", "{{.Name}}", id])).out
      .trim()
      .replace(/^\//, "");
    writeFileSync(
      path.join(logs, `${name || id}.log`),
      (await run("docker", ["logs", "--tail", "2000", id])).out,
    );
  }
  if (s) {
    const said = s.sent.map(
      (m) =>
        `${m.method} → ${m.chatId}: ${m.text ?? m.caption ?? ""} [${m.files.map((f) => f.name).join(", ")}]`,
    );
    writeFileSync(path.join(logs, "messages.log"), `${said.join("\n")}\n`);
  }
}

async function cleanContainers(): Promise<void> {
  const ids = await containers().catch(() => []);
  if (ids.length > 0) await run("docker", ["rm", "-f", ...ids]);
  const networks = (
    await run("docker", ["network", "ls", "-q", "--filter", `label=com.docker.compose.project=${PROJECT}`])
  ).out
    .split("\n")
    .filter(Boolean);
  if (networks.length > 0) await run("docker", ["network", "rm", ...networks]);
}

async function cleanUp(keep: boolean): Promise<void> {
  await s?.close();
  await cleanContainers();
  // What the containers wrote belongs to their user: a container takes it away.
  const image = (await run("docker", ["image", "ls", "-q", "relspot"])).out.split("\n").filter(Boolean)[0];
  if (image !== undefined) {
    await run("docker", [
      "run",
      "--rm",
      "--network",
      "none",
      "--user",
      "0:0",
      "-v",
      `${workspace}:/w`,
      image,
      "rm",
      "-rf",
      "/w/data",
    ]);
  }
  for (const tag of built) await run("docker", ["image", "rm", `relspot:${tag}`]);
  if (keep) {
    rmSync(checkout, { recursive: true, force: true });
    rmSync(settings, { force: true });
  } else {
    rmSync(workspace, { recursive: true, force: true });
  }
}

let failure: unknown;
try {
  await main();
} catch (error) {
  failure = error;
  await keepLogs().catch(() => {});
}
await cleanUp(failure !== undefined && logs.startsWith(workspace)).catch((error: unknown) =>
  console.error(error),
);
if (failure !== undefined) {
  console.error(`\n${failure instanceof Error ? failure.message : String(failure)}`);
  console.error(`\nstack-smoke failed at step ${step}. What the containers wrote is in ${logs}`);
  process.exit(1);
}
say(
  "\nstack-smoke passed: the stack installs, serves, refuses a bad deploy, takes a changed setting, backs up and stops.",
);
process.exit(0);
