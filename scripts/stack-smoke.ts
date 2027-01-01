// Runs the whole stack the way a server does: the kit's own script, the real images, real
// Docker networks. Only Telegram and Claude are stand-ins, in this process. It writes the
// settings file with the kit's own script, installs, talks to the bot as an admin would,
// has a style designed and saves it for the team, adds a page with an identity of its own,
// looks at what each container can reach,
// lets a deploy fail, changes a setting, backs up and stops. Nothing of a run leaves this machine, and no key is used.
// Run with: npm run stack-smoke
//
//   RELSPOT_DOCKER_BUILD_FLAGS   flags for docker build, as deploy/relspot.sh takes them
//   RELSPOT_SMOKE_LOGS           where a failed run leaves what the containers wrote
import {
  appendFileSync,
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
import sharp from "sharp";
import { type Ran, run } from "../deploy/smoke/run.ts";
import {
  type ClaudeRequest,
  type Group,
  type Person,
  type Sent,
  type Standins,
  standins,
} from "../deploy/smoke/standins.ts";
import { SCHEMA_VERSION as SCHEMA_NOW } from "../packages/bot/src/store/schema.ts";

const root = path.resolve(import.meta.dirname, "..");
const PROJECT = "relspot-smoke";
const TOKEN = "7000010:SMOKE-token-of-no-real-bot";
const admin: Person = { id: 1001, first_name: "ريم", username: "reem" };
const PHOTO = path.join(root, "examples/sample-job/input/photo.jpg");
const TILED = path.join(root, "packages/renderer/tests/fixtures/tiled.heic");
/** One second of footage with sound, 320 by 180. */
const CLIP = path.join(root, "packages/bot/tests/fixtures/tiny.mp4");
const KEY = "smoke-key-of-no-real-account";
const GRACE_S = 60;
/** How long a switch may wait for healthy containers in this run. */
const SWITCH_S = 300;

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
/** A group of the team, and two of its members. */
const GROUP: Group = { id: -1001234500001, title: "أخبار المدينة" };
const reporter: Person = { id: 7101, first_name: "سالم" };
const colleague: Person = { id: 7102, first_name: "هدى" };
const FRAME_DRAFT = draft("frame", ["1:1"], []);

/** What the editor types at a preview, and what the stand-in model says back. */
const SENTENCE = "اعتمد هذا التصميم";
const APPROVED = "اعتمدته. الملفات النهائية في الطريق إليك.";
/**
 * An answer that is not a conversation's answer. The bot then handles a typed message by
 * its place alone, as it did before it could be talked to: a description after [نمط جديد]
 * is that style's description, a name after [حفظ النمط كقالب] is the template's name.
 */
const OUT_OF_SHAPE = {};

/** The state the bot gave the model with a message: the JSON under its heading. */
function stateIn(request: ClaudeRequest): { requests?: { id: number; can: string[] }[] } {
  const content = (request.body.messages as { content: { text?: string }[] }[])[0]?.content ?? [];
  const text = content.map((block) => block.text ?? "").join("\n");
  const from = text.indexOf("## The state\n\n");
  const to = text.indexOf("\n\n## The conversation so far");
  if (from < 0 || to < 0) return {};
  return JSON.parse(text.slice(from + "## The state\n\n".length, to)) as ReturnType<typeof stateIn>;
}

/** The stand-in model reads the state as a model would: it approves the request that can be approved. */
function approves(request: ClaudeRequest): unknown {
  const ready = (stateIn(request).requests ?? []).filter((entry) => entry.can.includes("approve"));
  const [only] = ready;
  if (ready.length !== 1 || only === undefined) {
    return { reply: `${ready.length} requests can be approved`, actions: [] };
  }
  return {
    reply: APPROVED,
    actions: [
      { do: "approve", jobId: only.id, text: null, templateId: null, outlets: [], languages: [], look: null },
    ],
  };
}
const ONE_NEWS_DRAFT = draft("news", ["1:1"], NEWS_DRAFT.fields);

/** A page an admin adds: its dark ground is a blue that nothing of the team's own brand has. */
const PAGE = "الشمال بوست";
const PAGE_BLUE = "#1428DC";
const PAGE_IDENTITY = {
  ...{ name: PAGE, aliases: ["الشمال"], language: "ar" },
  ...{ primary: PAGE_BLUE, onPrimary: "#FFFFFF", accent: "#F2C200", onAccent: "#111111" },
  ...{ background: "#FFFFFF", text: "#111111", muted: "#555555" },
  // The first file the admin sends is its logo.
  ...{ logo: "f1", logoOnDark: "", headingFont: "", headingWeight: 0, bodyFont: "", bodyWeight: 0 },
  ...{ templates: [], sizes: ["1:1"], networks: [], headlineMax: 0, sourceRequired: false, banned: [] },
  ...{ maxVideoSec: 0, notes: "", style: "", hashtags: [], signature: "", subtitles: "" },
  ...{ said: ["name", "language"], remarks: [] },
};
const PAGE_LOGO = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="360"><rect x="40" y="40" width="280" height="280" rx="60" fill="#F2C200"/><rect x="380" y="120" width="460" height="120" fill="#F2C200"/></svg>`;
const QUOTE_DRAFT = draft(
  "quote",
  ["1:1"],
  [
    { key: "quote", value: "المدينة تستحق نقلاً عاماً يليق بأهلها" },
    { key: "speaker", value: "رئيس البلدية" },
  ],
);

/** What marks the style the stand-in designs: a frame in a colour no template of the team has. */
const FRAME_OF_THE_STYLE = `
/* stack-smoke: the mark of the designed style */
body::after {
  content: "";
  position: absolute;
  inset: 0;
  box-sizing: border-box;
  border: 28px solid #ff00ff;
  z-index: 9999;
}
`;
/**
 * The stand-in designer's answers: the news template as it is, with that frame around it,
 * and then, shown how the renderer drew it, that it stays as it is.
 */
const designer = (request: { nth: number }) =>
  request.nth === 0
    ? designed()
    : { outcome: "keep", files: [], changes: [], fields: [], note: "", reason: null };
const designed = () => ({
  outcome: "design",
  files: ["template.json", "index.html", "style.css"].map((name) => {
    const content = readFileSync(path.join(root, "templates/news", name), "utf8");
    return { name, content: name === "style.css" ? `${content}${FRAME_OF_THE_STYLE}` : content };
  }),
  changes: [],
  fields: NEWS_DRAFT.fields,
  note: "إطار ملوّن حول الصورة.",
  reason: null,
});
const STYLE_NAME = "إطار فوشيا";

/** What the editor writes for a montage, and what they ask for at its preview. */
const MONTAGE_TEXT = "افتتاح خط المترو الجديد: من ورشة العمل إلى أول رحلة.";
const SHORTER = "احذف المشهد الأول واجعله دقيقة";
/** The shots a request names, as the log of the footage writes them: number, seconds, or a picture. */
function shotsIn(request: ClaudeRequest): { no: number; from: number; to: number }[] {
  const content = (request.body.messages as { content: { text?: string }[] }[])[0]?.content ?? [];
  const text = content.map((block) => block.text ?? "").join("\n");
  return [...text.matchAll(/^- (\d+) \| \S+ \| (?:([\d.]+)–([\d.]+) s|picture)/gm)].map((match) => ({
    no: Number(match[1]),
    from: Number(match[2] ?? 0),
    to: Number(match[3] ?? 2),
  }));
}
/** The stand-in model sees every shot, and tells them as they come: one video, in a square. */
const seesShots = (request: ClaudeRequest): unknown => ({
  shots: shotsIn(request).map(({ no }) => ({
    shot: no,
    seen: `لقطة رقم ${no}`,
    use: "usable",
    whole: false,
    focus: [{ picture: 1, x: 0.5, y: 0.5 }],
  })),
});
const storyOf = (shots: { no: number; from: number; to: number }[], title: string): unknown => ({
  title,
  summary: `${shots.length} مشاهد من المادة كلها.`,
  language: "ar",
  templateId: "news",
  sizes: ["1:1"],
  fields: NEWS_DRAFT.fields,
  scenes: shots.map(({ no, from, to }, index) => ({
    shot: no,
    fromSec: from,
    toSec: Math.min(to, from + 2),
    speed: 1,
    whole: false,
    join: index === 1 ? "dissolve" : "cut",
    sound: "full",
    voice: { file: "", fromSec: 0 },
    text: { kind: "none", text: "", detail: "" },
  })),
  music: { file: "", fromSec: 0, level: 0 },
});
const tellsStories = (request: ClaudeRequest): unknown => {
  const shots = shotsIn(request);
  return {
    question: "",
    askedSec: 0,
    stories: [storyOf(shots, "كما جرت"), storyOf([...shots].reverse(), "من النهاية")],
  };
};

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
      RELSPOT_SWITCH_TIMEOUT_S: String(SWITCH_S),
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

/** Changes one file of the clone. A change that finds nothing to change is a smoke out of date. */
function edit(file: string, change: (text: string) => string): void {
  const at = path.join(checkout, file);
  const before = readFileSync(at, "utf8");
  const after = change(before);
  if (after === before) fail(`the smoke found nothing to change in ${file}`);
  writeFileSync(at, after);
}

/** A database one version further: the number, and the step that takes a database there. */
function newerDatabase(): void {
  edit("packages/bot/src/store/schema.ts", (text) =>
    text
      .replace(
        /export const SCHEMA_VERSION = (\d+);/,
        (_, n: string) => `export const SCHEMA_VERSION = ${Number(n) + 1};`,
      )
      .replace(
        /(export const MIGRATIONS: Record<number, string> = \{\n)/,
        (_, head: string) => `${head}  ${SCHEMA_NOW}: "ALTER TABLE jobs ADD COLUMN smoke TEXT;",\n`,
      ),
  );
}

/** A new version of the bot in the clone: `base` with what `change` did to its files. */
async function version(
  base: string,
  what: string,
  change: () => void,
): Promise<{ commit: string; tag: string }> {
  await git("-C", checkout, "checkout", "--quiet", "--detach", base);
  change();
  await git("-C", checkout, "commit", "--quiet", "--all", "-m", what);
  const commit = await git("-C", checkout, "rev-parse", "HEAD");
  const tag = commit.slice(0, 12);
  if ((await run("docker", ["image", "inspect", `relspot:${tag}`])).code !== 0) built.push(tag);
  // As on a server: the clone is at the version that serves, and the kit's own checkout
  // is what writes the files of the new one.
  await git("-C", checkout, "checkout", "--quiet", "--detach", base);
  return { commit, tag };
}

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

const withButton =
  (prefix: string, chatId = admin.id) =>
  (message: Sent) =>
    message.chatId === chatId && message.buttons.flat().some((button) => button.data.startsWith(prefix));
const buttonLabel = (message: Sent, prefix: string): string =>
  message.buttons.flat().find((button) => button.data.startsWith(prefix))?.label ??
  fail(`no button ${prefix}`);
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

/**
 * What the renderer's own ffprobe reads of a clip that is piped to it: its picture track and
 * its sound track. Only a file whose index comes first (faststart) can be read from a pipe.
 */
async function probed(container: string, clip: Buffer): Promise<string> {
  const ran = await run(
    "docker",
    [
      "exec",
      "-i",
      container,
      "ffprobe",
      "-v",
      "error",
      "-show_entries",
      "stream=codec_type,codec_name,profile,pix_fmt,width,height,sample_rate,channels",
      "-of",
      "json",
      "-i",
      "pipe:0",
    ],
    { input: clip },
  );
  if (ran.code !== 0) fail(`ffprobe could not read the clip from a pipe:\n${ran.out}`);
  const { streams } = JSON.parse(ran.out) as { streams: Record<string, string | number>[] };
  const v = streams.find((stream) => stream.codec_type === "video");
  const a = streams.find((stream) => stream.codec_type === "audio");
  return [
    `${v?.codec_name} ${v?.profile} ${v?.pix_fmt} ${v?.width}x${v?.height}`,
    a === undefined ? "no sound" : `${a.codec_name} ${a.sample_rate} Hz ${a.channels} ch`,
  ].join(", ");
}

/** How long a clip lasts, in seconds, as the renderer's own ffprobe reads it. */
async function lasts(container: string, clip: Buffer): Promise<number> {
  const entries = ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", "-i", "pipe:0"];
  const ran = await run("docker", ["exec", "-i", container, "ffprobe", ...entries], { input: clip });
  const seconds = Number(ran.out.trim());
  if (ran.code !== 0 || !(seconds > 0)) fail(`ffprobe read no length of the clip:\n${ran.out}`);
  return seconds;
}

/** Four seconds of footage with sound, 1280 by 720: two pictures that have nothing in common. */
async function footage(container: string): Promise<string> {
  const made = [
    "ffmpeg -v error",
    "-f lavfi -i testsrc2=s=1280x720:r=25:d=2 -f lavfi -i mandelbrot=s=1280x720:r=25",
    "-f lavfi -i sine=f=300:d=4",
    "-filter_complex '[1:v]trim=duration=2[b];[0:v][b]concat=n=2:v=1[v]' -map '[v]' -map 2:a",
    "-c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac",
    "-movflags frag_keyframe+empty_moov -f mp4 pipe:1 | base64 -w0",
  ].join(" ");
  const file = path.join(workspace, "footage.mp4");
  writeFileSync(file, Buffer.from(await docker("exec", container, "sh", "-c", made), "base64"));
  return file;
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

/** The share of a picture that has the colour of the designed style's frame. */
async function frameShare(picture: Buffer): Promise<number> {
  const { data: raw, info } = await sharp(picture)
    .resize(96, 96, { fit: "fill" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let count = 0;
  for (let i = 0; i < raw.length; i += info.channels) {
    if ((raw[i] ?? 0) > 180 && (raw[i + 1] ?? 0) < 110 && (raw[i + 2] ?? 0) > 180) count += 1;
  }
  return count / (raw.length / info.channels);
}
/** A frame of 28 in 1080 is a twelfth of the picture; half of that is no accident. */
const FRAMED = 0.04;
const percent = (share: number): string => `${(share * 100).toFixed(1)}%`;

/** The number of the bot's newest message: what it sends from here on has a higher one. */
const newest = (s: Standins): number =>
  Math.max(0, ...s.sent.filter((message) => message.chatId === admin.id).map((message) => message.id));
/** The first message the bot sent the admin after that one. */
const nextAfter = (s: Standins, after: number, what: string, timeoutMs = 120_000): Promise<Sent> =>
  s.until(
    what,
    (sent) => sent.find((message) => message.chatId === admin.id && message.id > after),
    timeoutMs,
  );

// ----- the run

let s: Standins | undefined;
const built: string[] = [];

/** The bot that runs answers a command. */
async function answers(s: Standins, what: string): Promise<void> {
  const mark = s.sent.length;
  s.text(admin, "/help");
  await s.until(what, (sent) => (s.sent.length > mark ? sent : undefined), 120_000);
}

/** The line of status that names the database's version. */
const databaseLine = (status: Ran): string =>
  status.out.split("\n").find((line) => line.includes("schema version")) ??
  "no line names the database's version";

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
  s.answer("chat", OUT_OF_SHAPE);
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

  title("A typed sentence approves the request");
  s.answer("chat", approves);
  const typed = s.sent.length;
  s.text(admin, SENTENCE);
  const approvedFile = await s.until(
    "the final file of the request that a sentence approved",
    (sent) =>
      sent
        .slice(typed)
        .flatMap((m) => m.files)
        .find((file) => file.kind === "document"),
    300_000,
  );
  const whole = await sharp(approvedFile.bytes).metadata();
  const approvedShape = `${approvedFile.name} ${whole.format} ${whole.width}x${whole.height}`;
  if (approvedShape !== "relspot-2-p1-1x1.jpg jpeg 2160x2160") fail(`the final file is: ${approvedShape}`);
  ok(`"${SENTENCE}" was typed, no button was pressed, and the final file came: ${approvedShape}`);
  await s.waitFor("the model's own words", (m) => m.chatId === admin.id && m.text === APPROVED, 120_000);
  const turns = s.asked.filter((request) => request.step === "chat");
  if (turns.length !== 1) fail(`the model was asked ${turns.length} times about one sentence`);
  const given = JSON.stringify(turns[0]?.body.messages);
  if (!given.includes(SENTENCE)) fail("the model was not given the sentence that was typed");
  ok(
    "the model was asked once, with the sentence and the chat's state, and its reply came after the approval",
  );
  // From here on the stand-in model answers nothing a conversation can use.
  s.answer("chat", OUT_OF_SHAPE);

  title("A clip with a caption comes back moving, then as a video file");
  s.answer("understand", FRAME_DRAFT);
  s.video(admin, CLIP, { seconds: 1, width: 320, height: 180, caption: "انشر هذا المقطع كما هو" });
  const clip = await toPreview(s, 3);
  const moving = s.sent.filter((m) => m.chatId === admin.id && m.method === "sendVideo");
  const small = moving.at(-1)?.files[0] ?? fail("request 3 reached its preview without a moving preview");
  const renderer = await containerOf("renderer");
  ok(`a still, then a moving preview: ${small.name}, ${await probed(renderer, small.bytes)}`);
  s.press(admin, clip.carrier.id, buttonOf(clip.carrier, "j:3:ok:"));
  const video = await s.until(
    "the final video file",
    (sent) =>
      sent
        .flatMap((m) => m.files)
        .find((file) => file.kind === "document" && file.name === "relspot-3-p1-1x1.mp4"),
    600_000,
  );
  const read = await probed(renderer, video.bytes);
  if (read !== "h264 High yuv420p 1080x1080, aac 48000 Hz 2 ch") fail(`the final video is: ${read}`);
  ok(`sent as a document: ${video.name}, ${read}`);

  title("A new style is designed, drawn by the renderer, delivered and saved for the team");
  const newsShare = Math.max(...(await Promise.all(news.previews.map(frameShare))));
  if (newsShare > 0.005)
    fail(`a preview of the news template already has the frame's colour: ${percent(newsShare)}`);
  s.answer("understand", ONE_NEWS_DRAFT);
  s.answer("design", designer);
  s.photo(admin, PHOTO, NEWS);
  const styled = await s.waitFor("the proposal of request 4", withButton("j:4:style"), 120_000);
  let since = newest(s);
  s.press(admin, styled.id, "j:4:style");
  await nextAfter(s, since, "the question about the style");
  since = newest(s);
  s.text(admin, "إطار ملوّن حول الصورة");
  const designedPreview = await s.waitFor(
    "the preview of the designed style",
    withButton("j:4:ok:"),
    600_000,
  );
  // One request writes the design; the second is shown its check, and keeps it.
  const asked = s.asked.filter((request) => request.step === "design");
  if (asked.length !== 2) fail(`the designer was asked ${asked.length} times, not twice`);
  if (!JSON.stringify(asked[1]?.body).includes("found nothing")) {
    fail("the designer's second request does not say that the check of its design found nothing");
  }
  const stylePreviews = s.sent
    .filter((message) => message.id > since)
    .flatMap((message) => message.files)
    .filter((file) => file.kind === "photo")
    .map((file) => file.bytes);
  if (stylePreviews.length === 0) fail("the designed style reached its preview without a picture");
  for (const preview of stylePreviews) {
    const share = await frameShare(preview);
    if (share < FRAMED)
      fail(`the preview was not drawn in the designed style: ${percent(share)} of it is the frame`);
  }
  ok(`designed, checked clean by the renderer and kept: the frame is in ${stylePreviews.length} preview`);

  s.press(admin, designedPreview.id, buttonOf(designedPreview, "j:4:ok:"));
  const styledFinal = await s.until(
    "the final file of the designed style",
    (sent) =>
      sent
        .flatMap((m) => m.files)
        .find((file) => file.kind === "document" && file.name === "relspot-4-p1-1x1.jpg"),
    300_000,
  );
  const finalShare = await frameShare(styledFinal.bytes);
  if (finalShare < FRAMED) fail(`the final file is not in the designed style: ${percent(finalShare)}`);
  const delivery = await s.waitFor(
    "the delivery with the button that saves the style",
    withButton("j:4:save"),
    120_000,
  );
  ok(
    `delivered in its own style (${percent(finalShare)} frame), with [${buttonLabel(delivery, "j:4:save")}]`,
  );

  since = newest(s);
  s.press(admin, delivery.id, "j:4:save");
  await nextAfter(s, since, "the question about the template's name");
  s.text(admin, STYLE_NAME);
  await s.waitFor(
    "word that the template was saved",
    (m) => m.chatId === admin.id && (m.text ?? "").includes(`«${STYLE_NAME}»`) && m.id > delivery.id,
    120_000,
  );
  // The bot laid the template out in the data folder; the renderer reads it from there.
  const laidOut = await docker(
    "exec",
    await containerOf("renderer"),
    "cat",
    "/data/templates/team-4/template.json",
  );
  const manifest = JSON.parse(laidOut) as { id?: string; name?: string };
  if (manifest.id !== "team-4" || manifest.name !== STYLE_NAME) {
    fail(`the saved template's folder describes ${manifest.id} «${manifest.name}»`);
  }
  since = newest(s);
  s.text(admin, "/templates");
  const shown = await s.until(
    "the saved template among /templates",
    (sent) => sent.find((m) => m.id > since && (m.caption ?? "").includes(`«${STYLE_NAME}»`)),
    300_000,
  );
  if (!(shown.caption ?? "").includes("قالب الفريق"))
    fail(`/templates does not mark it as the team's: ${shown.caption}`);
  const picture = shown.files[0]?.bytes ?? fail("the saved template is listed without its picture");
  const pictureShare = await frameShare(picture);
  if (pictureShare < FRAMED)
    fail(`the saved template's picture is not of its style: ${percent(pictureShare)}`);
  ok(
    `saved as «${STYLE_NAME}» (team-4): laid out in the data folder, and its picture was drawn by the renderer`,
  );

  s.answer("understand", draft("team-4", ["1:1"], NEWS_DRAFT.fields));
  s.photo(admin, PHOTO, NEWS);
  const reused = await toPreview(s, 5);
  for (const preview of reused.previews) {
    const share = await frameShare(preview);
    if (share < FRAMED) fail(`a request in the saved template was not drawn with it: ${percent(share)}`);
  }
  ok("a second request was proposed in the saved template and previewed with it");

  title("A group with a style: a member's news comes back there, and another member approves it");
  s.added(admin, GROUP);
  const inGroup = (m: Sent): boolean => m.chatId === GROUP.id;
  const offer = await s.waitFor(
    "the styles offered in the group",
    withButton("g:0:set:news", GROUP.id),
    60_000,
  );
  // An edit changes the message where it stands, so what it said is kept apart.
  const offered = offer.text;
  s.press(admin, offer.id, "g:0:set:news", GROUP);
  await s.waitFor(
    "word that the group is linked",
    (m) => inGroup(m) && m.id === offer.id && m.text !== offered,
  );
  ok("an admin of the bot added it to a group and linked the group to the news template");
  s.answer("understand", ONE_NEWS_DRAFT);
  // Neither of the two is a user of the bot: in a linked group being a member is enough.
  const material = s.photo(reporter, PHOTO, NEWS, GROUP);
  const groupPreview = await s.waitFor(
    "the preview in the group, without a button pressed",
    withButton("j:6:ok:", GROUP.id),
    300_000,
  );
  if (groupPreview.replyTo !== material) {
    fail(`the preview answers message ${groupPreview.replyTo}, and the picture is message ${material}`);
  }
  ok("a member sent a picture with its text, and the preview came as a reply to it");
  s.answer("chat", approves);
  const groupMark = s.sent.length;
  s.text(colleague, `@relspot_standin_bot ${SENTENCE}`, { chat: GROUP });
  const groupFile = await s.until(
    "the final file in the group",
    (sent) => sent.slice(groupMark).find((m) => m.files.some((file) => file.kind === "document")),
    300_000,
  );
  if (!inGroup(groupFile)) fail(`the final file went to chat ${groupFile.chatId}`);
  await s.waitFor("the model's own words in the group", (m) => inGroup(m) && m.text === APPROVED, 120_000);
  const strays = s.sent.filter((m) => m.chatId === reporter.id || m.chatId === colleague.id);
  if (strays.length > 0) fail(`${strays.length} messages went to a member's private chat`);
  ok(
    `another member approved it in words, and the final file came to the group: ${groupFile.files[0]?.name}`,
  );
  s.answer("chat", OUT_OF_SHAPE);

  title("Clips and a picture become one edited video, and words change it");
  s.answer("footage", seesShots);
  s.answer("story", tellsStories);
  const long = await footage(renderer);
  since = newest(s);
  s.text(admin, "/montage");
  await nextAfter(s, since, "the card that gathers a montage");
  s.video(admin, long, { seconds: 4, width: 1280, height: 720 });
  s.video(admin, CLIP, { seconds: 1, width: 320, height: 180 });
  s.photo(admin, PHOTO);
  s.text(admin, MONTAGE_TEXT);
  const gathered = await s.waitFor(
    "the card with everything that was sent",
    (m) => withButton("j:7:begin")(m) && /مقطعان/.test(m.text ?? "") && /صورة/.test(m.text ?? ""),
    120_000,
  );
  ok("/montage gathered two clips, a picture and a text into request 7");
  s.press(admin, gathered.id, "j:7:begin");
  const stories = await s.waitFor("the stories of the montage", withButton("j:7:story:1"), 300_000);
  const sheets = s.sent.filter(
    (m) => m.chatId === admin.id && m.id > since && m.files.some((file) => file.kind === "photo"),
  );
  if (sheets.length === 0) fail("the stories came without the pictures of the numbered shots");
  const telling = s.asked.find((request) => request.step === "story") ?? fail("no story was asked for");
  const shots = shotsIn(telling);
  // Two pictures in the long clip, the short clip, and the photo.
  if (shots.length !== 4) fail(`the footage was read as ${shots.length} shots, not four`);
  if (!JSON.stringify(telling.body.messages).includes(MONTAGE_TEXT)) fail("the editor's text was not told");
  ok(`the footage was read as ${shots.length} shots, and ${stories.buttons[0]?.length} stories were offered`);

  since = newest(s);
  s.press(admin, stories.id, "j:7:story:1");
  const cut = await s.waitFor("the preview of the montage", withButton("j:7:ok:"), 600_000);
  const movingCut = (after: number): Buffer =>
    s?.sent.filter((m) => m.chatId === admin.id && m.id > after && m.method === "sendVideo").at(-1)?.files[0]
      ?.bytes ?? fail("the montage reached its preview without a moving preview");
  const firstCut = await lasts(renderer, movingCut(since));
  ok(`the first story was put together: a moving preview of ${firstCut.toFixed(1)} s`);
  // By its place, as the stand-in model holds no conversation here: a reply to the preview.
  s.answer("recut", () => ({
    outcome: "story",
    question: "",
    designerBrief: "",
    note: "حذفت المشهد الأول.",
    // Longer than this material goes: it is asked for once more, then made as it is.
    askedSec: 60,
    story: storyOf(shots.slice(1), "كما جرت"),
  }));
  since = newest(s);
  s.text(admin, SHORTER, { replyTo: cut.id });
  const changedCut = await s.until(
    "the preview of the changed montage",
    (sent) => sent.find((m) => m.id > since && withButton("j:7:ok:")(m)),
    600_000,
  );
  const secondCut = await lasts(renderer, movingCut(since));
  ok(`"${SHORTER}" was written, and the new preview lasts ${secondCut.toFixed(1)} s`);
  const recuts = s.asked.filter((request) => request.step === "recut").length;
  if (recuts !== 2) fail(`a video far from the length that was asked for was asked for ${recuts} times`);
  if (!s.sent.some((m) => m.id > since && /والطول المطلوب 1:00/.test(m.text ?? "")))
    fail("nothing says that the video is not as long as was asked for");
  ok("a minute was asked for, which the material does not fill: the bot says how long it came out");
  s.press(admin, changedCut.id, buttonOf(changedCut, "j:7:ok:"));
  const montage = await s.until(
    "the final file of the montage",
    (sent) =>
      sent
        .flatMap((m) => m.files)
        .find((file) => file.kind === "document" && file.name === "relspot-7-p1-1x1.mp4"),
    600_000,
  );
  const montageRead = await probed(renderer, montage.bytes);
  if (montageRead !== "h264 High yuv420p 1080x1080, aac 48000 Hz 2 ch") {
    fail(`the final video of the montage is: ${montageRead}`);
  }
  const finalCut = await lasts(renderer, montage.bytes);
  if (Math.abs(finalCut - secondCut) > 0.2) {
    fail(`the final video lasts ${finalCut} s, and the preview that was approved ${secondCut} s`);
  }
  ok(`sent as a document: ${montage.name}, ${montageRead}, ${finalCut.toFixed(1)} s`);

  title("A page with an identity of its own is added from the chat, and a post is made for both pages");
  s.text(admin, "/outlets");
  const pages = await s.waitFor("the list of the team's pages", withButton("o:new"));
  s.press(admin, pages.id, "o:new");
  await s.waitFor("what to send for a new page", (m) => m.id > pages.id && withButton("o:cancel")(m));
  const logo = path.join(workspace, "logo.png");
  await sharp(Buffer.from(PAGE_LOGO)).png().toFile(logo);
  s.document(admin, logo, { name: "logo.png", mime: "image/png" });
  s.text(admin, `اسمها ${PAGE}، وكل ما فيها بالعربية`);
  const received = await s.waitFor("a card of what came for the page", withButton("o:prepare"), 120_000);
  s.answer("outlet", PAGE_IDENTITY);
  const beforeSample = s.sent.length;
  s.press(admin, received.id, "o:prepare");
  const sample = await s.waitFor("the sample of the page", withButton("o:ok:"), 300_000);
  const [drawn] = s.sent.slice(beforeSample).flatMap((m) => m.files);
  if (drawn === undefined) return fail("the sample of the page has no picture");
  if (!(sample.text ?? "").includes(PAGE)) fail(`what was understood of the page: ${sample.text}`);
  s.press(admin, sample.id, buttonOf(sample, "o:ok:"));
  await s.waitFor(
    "word that the page is kept",
    (m) => m.chatId === admin.id && m.id >= sample.id && (m.text ?? "").includes("أُضيفت المنصة"),
  );
  ok(`its logo and a sentence became a sample of ${drawn.bytes.length >> 10} KB, and the page was approved`);

  s.answer("outlets", { outlets: [1, 2] });
  s.answer("understand", QUOTE_DRAFT);
  s.photo(admin, PHOTO, `للصفحتين: ${NEWS}`);
  const ours = await toPreview(s, 8);
  const theirs = await toPreview(s, 9);
  const blueOf = async ({ previews }: { previews: Buffer[] }): Promise<number> =>
    (await colours(previews[0] as Buffer)).blue;
  const [inOurs, inTheirs] = [await blueOf(ours), await blueOf(theirs)];
  if (inTheirs < 0.2 || inOurs > 0.05) {
    fail(`the page's blue takes ${percent(inTheirs)} of its own post and ${percent(inOurs)} of the other`);
  }
  ok(
    `one message became two requests: ${percent(inTheirs)} of the new page's post is its blue, ${percent(inOurs)} of the other's`,
  );

  title("What each container can reach");
  const bot = await containerOf("bot");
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
  // The doctor reads what phase 5 added: the designer's model, and the template that was saved.
  for (const line of [
    /^ok +designer +\S+, up to \d+ rounds? of correction/m,
    /^ok +team templates +1 saved, laid out in \S+$/m,
    /^ok +montage +up to 60 files, .* is not heard/m,
  ]) {
    if (!line.test(checked.out)) fail(`the doctor has no line like ${line}:\n${checked.out}`);
  }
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

  title("An update that changes the program serves");
  // Files that differ between two versions are written anew by the checkout, under the
  // script's own closed umask. The image must not mind.
  const second = await version(commit, "A version with changed programs", () => {
    for (const file of [
      "packages/bot/src/main.ts",
      "packages/bot/src/doctor.ts",
      "packages/bot/src/health.ts",
      "packages/renderer/src/serve.ts",
    ]) {
      edit(file, (text) => `${text}\n// stack-smoke: another version\n`);
    }
  });
  const update = await relspot("deploy", second.commit);
  if (update.code !== 0) fail(`the update ended with ${update.code}`);
  if (lastLine(update) !== `done: ${second.tag} is serving`)
    fail(`the update's last line: ${lastLine(update)}`);
  await s.waitFor(
    "word that the new version started",
    (m) => m.chatId === admin.id && (m.text ?? "").includes(`+${second.tag}`),
  );
  await answers(s, "an answer from the new version");
  const after = await relspot("status");
  for (const line of [`current   ${second.tag}`, `previous  ${build}`, `+${second.tag}`]) {
    if (!after.out.includes(line)) fail(`after the update, status does not show "${line}"`);
  }
  if (!existsSync(path.join(data, "deploy", `pre-deploy-${second.tag}`))) {
    fail("the update did not record the backup it made before the switch");
  }
  ok(
    `${second.tag} serves in ${update.seconds.toFixed(0)} s, ${build} is the one before, and the bot answers`,
  );

  title("A version that does not start: the one before serves again, on its own database");
  // This one takes the database one version further and then ends at its start, again
  // and again. The version before cannot read that database.
  const broken = await version(second.commit, "A version that does not start", () => {
    newerDatabase();
    edit("packages/bot/src/app.ts", (text) =>
      text.replace(
        /\n {4}async start\(\) \{\n/,
        '\n    async start() {\n      if (Date.now() > 0) throw new Error("stack-smoke: this version does not start");\n',
      ),
    );
  });
  const failed = await relspot("deploy", broken.commit);
  if (failed.code !== 1) fail(`the deploy of a version that does not start ended with ${failed.code}, not 1`);
  const wentBack = `failed: the previous version, ${second.tag}, is serving, on the database as it was before the switch`;
  if (lastLine(failed) !== wentBack) fail(`its last line: ${lastLine(failed)}`);
  // A switch that waits out its whole time on a container that keeps restarting would
  // take that time twice here: once for this version, once for the one before.
  if (failed.seconds >= SWITCH_S) {
    fail(`it took ${failed.seconds.toFixed(0)} s to see two versions that do not start`);
  }
  const kept = path.join(data, "deploy", `failed-${broken.tag}.log`);
  if (!existsSync(kept) || !readFileSync(kept, "utf8").includes("this version does not start")) {
    fail(`what the version that failed wrote is not in ${kept}`);
  }
  await answers(s, "an answer from the version that went on");
  const back = await relspot("status");
  for (const line of [`current   ${second.tag}`, `+${second.tag}`, `schema version ${SCHEMA_NOW}`]) {
    if (!back.out.includes(line))
      fail(`after the way back, status does not show "${line}": ${databaseLine(back)}`);
  }
  ok(
    `exit 1 in ${failed.seconds.toFixed(0)} s, ${second.tag} serves on the database of before, and the bot answers`,
  );

  title("rollback across a change of the database");
  const newer = await version(second.commit, "A version with a newer database", newerDatabase);
  const forward = await relspot("deploy", newer.commit);
  if (forward.code !== 0) fail(`the deploy of the newer database ended with ${forward.code}`);
  await s.waitFor(
    "word that the version with the newer database started",
    (m) => m.chatId === admin.id && (m.text ?? "").includes(`+${newer.tag}`),
  );
  const moved = await relspot("status");
  if (!moved.out.includes(`schema version ${SCHEMA_NOW + 1}`)) {
    fail(`the database was not taken a version further: ${databaseLine(moved)}`);
  }
  const plain = await relspot("rollback");
  if (plain.code !== 1) fail(`a rollback onto a database it cannot read ended with ${plain.code}, not 1`);
  if (lastLine(plain) !== `failed: nothing was changed, ${newer.tag} goes on as it was`) {
    fail(`its last line: ${lastLine(plain)}`);
  }
  for (const word of [
    `at version ${SCHEMA_NOW + 1}`,
    `reads up to ${SCHEMA_NOW}`,
    "rollback --restore-backup",
  ]) {
    if (!plain.out.includes(word)) fail(`the refused rollback does not say "${word}"`);
  }
  await answers(s, "an answer from the version the rollback left");
  const withBackup = await relspot("rollback", "--restore-backup");
  if (withBackup.code !== 0) fail(`rollback --restore-backup ended with ${withBackup.code}`);
  if (lastLine(withBackup) !== `done: ${second.tag} is serving`) {
    fail(`its last line: ${lastLine(withBackup)}`);
  }
  if (!withBackup.out.includes(`pre-rollback-${newer.tag}.db`)) {
    fail("the rollback does not name the backup of what was written since");
  }
  await answers(s, "an answer after the rollback");
  const older = await relspot("status");
  for (const line of [`current   ${second.tag}`, `previous  ${newer.tag}`, `schema version ${SCHEMA_NOW}`]) {
    if (!older.out.includes(line))
      fail(`after the rollback, status does not show "${line}": ${databaseLine(older)}`);
  }
  ok(
    `refused by the doctor with the reason; with the backup, ${second.tag} serves on the database of before`,
  );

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
    const templates = db.prepare("SELECT name FROM templates").all().map((row) => row.name);
    const groups = db.prepare("SELECT chat_id AS id FROM groups").all().map((row) => row.id);
    const pages = db.prepare("SELECT count(*) AS n FROM outlets").get().n;
    db.close();
    for (const side of ["-wal", "-shm"]) rmSync(file + side, { force: true });
    console.log(JSON.stringify({ names, version, jobs, templates, groups, pages }));`;
  const found = JSON.parse(
    await docker(
      "run",
      "--rm",
      "--network",
      "none",
      "-v",
      `${data}/bot:/data`,
      `relspot:${second.tag}`,
      "node",
      "--input-type=module",
      "-e",
      look,
    ),
  ) as {
    names: string[];
    version: string;
    jobs: number;
    templates: string[];
    groups: number[];
    pages: number;
  };
  // The nine requests above, the style that was saved, the group that was linked, and both pages.
  const complete =
    found.names.length === 1 &&
    found.jobs === 9 &&
    found.pages === 2 &&
    found.templates.join() === STYLE_NAME &&
    found.groups.join() === String(GROUP.id);
  if (!complete) {
    fail(`the backup holds: ${JSON.stringify(found)}`);
  }
  ok(
    `${found.names[0]} is a whole database (schema version ${found.version}) with the nine requests, the template the team saved, the group that was linked and both pages`,
  );

  const status = await relspot("status");
  if (status.code !== 0) fail(`status ended with ${status.code}`);
  for (const line of [`current   ${second.tag}`, `+${second.tag}`, found.names[0] ?? "the backup"]) {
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
  "\nstack-smoke passed: the stack installs, serves, has a style designed and saves it as a template,\n" +
    "refuses a bad deploy, takes a changed setting, updates,\n" +
    "goes back from a version that does not start and across a change of the database, backs up and stops.",
);
process.exit(0);
