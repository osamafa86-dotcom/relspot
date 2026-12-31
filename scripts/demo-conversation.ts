// Plays one whole conversation with the bot and writes down what was said and what was
// delivered. Everything is the real thing except Telegram, which lives in this process:
// the bot's handlers, the database, the render queue, and the renderer with the
// repository's templates and brand. Claude is the real one when a key is in the
// environment; without a key its answers are scripted. The transcript says which it was.
// Run with: npm run demo
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { loadRendererConfig } from "@relspot/renderer";
import sharp from "sharp";
import { createApp } from "../packages/bot/src/app.ts";
import { type ClaudePort, createClaude } from "../packages/bot/src/claude/client.ts";
import { systemClock } from "../packages/bot/src/clock.ts";
import { loadBotConfig } from "../packages/bot/src/config.ts";
import { createLogger } from "../packages/bot/src/log.ts";
import { B } from "../packages/bot/src/messages.ts";
import { createLocalRenderer } from "../packages/bot/src/renderer-port.ts";
import { Store } from "../packages/bot/src/store/store.ts";
import { FakeClaude } from "../packages/bot/tests/helpers/fake-claude.ts";
import { FakeTelegram, type FakeUser, type Sent } from "../packages/bot/tests/helpers/fake-telegram.ts";

const root = path.resolve(import.meta.dirname, "..");
const out = path.join(root, "examples/conversation/output");
const dataDir = path.join(out, "data");
const picture = path.join(root, "examples/sample-job/input/photo.jpg");

const admin: FakeUser = { id: 1001, first_name: "ريم", username: "reem" };
const editor: FakeUser = { id: 2001, first_name: "سلمى", username: "salma" };
const NAMES = new Map([
  [admin.id, "ريم (المسؤولة)"],
  [editor.id, "سلمى (المحرّرة)"],
]);

const NEWS = `افتتحت بلدية المدينة اليوم خط المترو الجديد الذي يربط وسط المدينة بالمطار.
يبلغ طول الخط 24 كيلومترًا ويضم 14 محطة، وتتوقع البلدية أن ينقل 300 ألف راكب يوميًا.
المصدر: المكتب الإعلامي للبلدية`;
const EDIT = "اجعل العنوان أقصر";
const ANSWER = "اختر ما تراه الأنسب من نص الخبر.";

/** What Claude would plausibly answer, for a run without a key. */
function scriptedClaude(): FakeClaude {
  const claude = new FakeClaude();
  claude.reply("understand", {
    outcome: "proposal",
    question: null,
    language: "ar",
    templateId: "news",
    sizes: [],
    fields: [
      { key: "category", value: "محليات" },
      { key: "headline", value: "افتتاح خط المترو الجديد إلى المطار" },
      { key: "highlight", value: "24 كيلومترًا و14 محطة" },
      { key: "description", value: "يربط الخط وسط المدينة بالمطار، ويُتوقع أن ينقل 300 ألف راكب يوميًا." },
      { key: "source", value: "المصدر: المكتب الإعلامي للبلدية" },
    ],
    slideFields: [],
    placements: [],
  });
  claude.reply("edit", (input) => ({
    ...input.current,
    fields: input.current.fields.map((field) =>
      field.key === "headline" ? { ...field, value: "مترو جديد إلى المطار" } : field,
    ),
  }));
  const texts: Record<string, string> = {
    x: "افتتاح خط المترو الجديد بين وسط المدينة والمطار: 24 كيلومترًا و14 محطة، و300 ألف راكب متوقع يوميًا.",
    instagram:
      "خط المترو الجديد بدأ العمل اليوم 🚇\nيربط وسط المدينة بالمطار على امتداد 24 كيلومترًا وعبر 14 محطة.\n\nالمصدر: المكتب الإعلامي للبلدية",
    facebook:
      "افتتحت البلدية اليوم خط المترو الجديد الذي يربط وسط المدينة بالمطار. طول الخط 24 كيلومترًا وفيه 14 محطة، ويُتوقع أن ينقل 300 ألف راكب يوميًا.",
    telegram:
      "افتتاح خط المترو الجديد إلى المطار\n\n• الطول: 24 كيلومترًا\n• المحطات: 14\n• الركاب المتوقعون: 300 ألف يوميًا\n\nالمصدر: المكتب الإعلامي للبلدية",
  };
  claude.reply("texts", (input) =>
    input.platforms.map((platform) => ({
      platform: platform.id,
      text: texts[platform.id] ?? "افتتاح خط المترو الجديد بين وسط المدينة والمطار.",
    })),
  );
  return claude;
}

// ----- the bot, as it runs in production, around a Telegram in this process

rmSync(out, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });

const rendererConfig = loadRendererConfig(process.env);
const tg = new FakeTelegram({ dir: dataDir });
const config = loadBotConfig(
  {
    ...process.env,
    // Never a real bot: nothing of this run reaches Telegram.
    RELSPOT_BOT_TOKEN: tg.token,
    RELSPOT_ADMIN_IDS: String(admin.id),
    RELSPOT_DATA_DIR: dataDir,
    RELSPOT_TG_API_ROOT: undefined,
    RELSPOT_TG_FILES_DIR: undefined,
  },
  { renderConcurrency: rendererConfig.concurrency },
);
const live = Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
const claude: ClaudePort = live
  ? createClaude({
      client: new Anthropic(),
      settings: config.claude,
      design: config.design,
      chat: config.chat,
    })
  : scriptedClaude();

const logLines: string[] = [];
const log = createLogger({
  secrets: [tg.token, process.env.ANTHROPIC_API_KEY ?? "", process.env.ANTHROPIC_AUTH_TOKEN ?? ""],
  write: (line) => logLines.push(line),
});
const store = new Store(path.join(dataDir, "relspot.db"));
const renderer = await createLocalRenderer(rendererConfig, { snapshotEdge: config.snapshotEdge });
const app = createApp({
  config,
  store,
  log,
  clock: systemClock,
  claude,
  renderer,
  botInfo: tg.botInfo,
  fetch: tg.fetch,
});
tg.attach(app.bot);
tg.open(admin);

// ----- the transcript

const transcript: string[] = [];
const quote = (text: string): string =>
  text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
const shape = async (file: string | undefined): Promise<string> => {
  if (file === undefined) return "";
  const { width, height } = await sharp(file).metadata();
  return ` (${width}×${height})`;
};

function user(from: FakeUser, what: string): void {
  transcript.push(`**${NAMES.get(from.id)}:**\n\n${what}`);
}

/** What each message of the bot looked like when it was last written down. */
const shown = new Map<string, string>();

/** Writes down every message of the bot that is new or has changed since the last time. */
async function bot(): Promise<void> {
  await app.settled();
  for (const person of [admin, editor]) {
    for (const message of tg.to(person.id)) {
      const key = `${message.chatId}:${message.id}`;
      const looks = JSON.stringify([message.text, message.caption, message.buttons]);
      const before = shown.get(key);
      if (before === looks) continue;
      shown.set(key, looks);
      const lines: string[] = [];
      for (const file of message.files) lines.push(`> 📎 \`${file.name}\`${await shape(file.path)}`);
      const text = message.text ?? message.caption;
      if (text !== undefined) lines.push(quote(text));
      for (const row of message.buttons)
        lines.push(`> ${row.map((button) => `\`[${button.label}]\``).join(" ")}`);
      const how = before === undefined ? "" : " (عدّل رسالته)";
      transcript.push(`**البوت ← ${NAMES.get(person.id)}${how}:**\n\n${lines.join("\n>\n")}`);
    }
  }
}

const fail = (why: string): never => {
  throw new Error(why);
};
const job = () => store.getJob(1) ?? fail("the request was not recorded");
const carrier = (data: string): Sent =>
  tg.to(editor.id).findLast((message) => message.buttons.flat().some((button) => button.data === data)) ??
  fail(`no message carries the button ${data}; the job is "${job().state}"`);

// ----- the conversation

let failure: unknown;
try {
  await app.start();
  await bot();

  user(editor, "/start");
  await tg.text(editor, "/start");
  await bot();

  const notice = tg.to(admin.id).at(-1) ?? fail("the admin was not asked");
  user(admin, `تضغط \`[${B.allow}]\``);
  await tg.press(admin, notice, B.allow);
  await bot();

  user(editor, `📎 \`photo.jpg\` (ملف)${await shape(picture)}\n\n${quote(NEWS)}`);
  await tg.document(editor, { file: picture, name: "photo.jpg", mime: "image/jpeg", caption: NEWS });
  await bot();

  // The real Claude may ask before it proposes.
  for (let asked = 0; job().state === "asking" && asked < 2; asked++) {
    user(editor, quote(ANSWER));
    await tg.text(editor, ANSWER);
    await bot();
  }
  if (job().state !== "proposed") fail(`the request did not reach a proposal: it is "${job().state}"`);

  user(editor, `تضغط \`[${B.go}]\``);
  await tg.press(editor, carrier("j:1:go"), B.go);
  await bot();
  if (job().state !== "preview_ready") fail(`no preview came: the job is "${job().state}"`);

  const preview = carrier(`j:1:ok:${job().specRev}`);
  user(editor, `ترد على المعاينة:\n\n${quote(EDIT)}`);
  await tg.text(editor, EDIT, { replyTo: preview.id });
  await bot();
  if (job().state !== "preview_ready") fail(`the edit did not end in a preview: the job is "${job().state}"`);

  user(editor, `تضغط \`[${B.approve}]\``);
  await tg.press(editor, carrier(`j:1:ok:${job().specRev}`), B.approve);
  await bot();
  if (job().state !== "delivered") fail(`the files were not delivered: the job is "${job().state}"`);
} catch (error) {
  failure = error;
}

// ----- what is kept

const delivered: string[] = [];
for (const message of tg.to(editor.id).filter((sent) => sent.method === "sendDocument")) {
  for (const file of message.files) {
    if (file.path === undefined) continue;
    copyFileSync(file.path, path.join(out, file.name));
    delivered.push(`| \`${file.name}\` | ${(await shape(file.path)).replace(/[ ()]/g, "")} |`);
  }
}
const steps = store.events(1).map((event) => `\`${event.to}\` (${event.actor})`);
const usage = store.usageOf(1);
await app.stop();

writeFileSync(
  path.join(out, "transcript.md"),
  `${[
    "# محادثة كاملة مع البوت",
    [
      "كتبها `npm run demo`. البوت وقاعدة البيانات وطابور التصيير والمحرّك والقوالب والهوية هي الحقيقية؛ تيليجرام بديل يعيش داخل البرنامج، فلا شيء من هذه المحادثة خرج إلى الشبكة عبره.",
      live
        ? `Claude هنا هو الحقيقي (${[...new Set(usage.map((entry) => entry.servedModel ?? entry.model))].join("، ")}).`
        : "Claude هنا **إجابات مكتوبة مسبقًا**، لأن البيئة ليس فيها مفتاح. ضع `ANTHROPIC_API_KEY` في البيئة وأعد التشغيل لتلعب المحادثة مع Claude الحقيقي.",
    ].join("\n\n"),
    "---",
    ...transcript,
    "---",
    "## ما سُلّم",
    delivered.length === 0 ? "لا شيء." : ["| الملف | المقاس |", "| --- | --- |", ...delivered].join("\n"),
    "## مسار الطلب في قاعدة البيانات",
    steps.join(" ← "),
    ...(failure === undefined ? [] : ["## لم تكتمل المحادثة", `\`${String(failure)}\``]),
  ].join("\n\n")}\n`,
);
writeFileSync(path.join(out, "bot.log"), `${logLines.join("\n")}\n`);

if (failure !== undefined) {
  console.error(failure);
  console.error(
    `\nThe conversation did not finish. What was said is in ${path.relative(root, out)}/transcript.md`,
  );
  process.exit(1);
}
console.log(
  `${live ? "Claude: the real API" : "Claude: scripted answers (no key in the environment)"}\n` +
    `The transcript and ${delivered.length} delivered files are in ${path.relative(root, out)}/`,
);
process.exit(0);
