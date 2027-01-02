import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { OWN_TEMPLATE_ID } from "@relspot/core";
import type { ClaudePort } from "../../src/claude/client.ts";
import type { Draft } from "../../src/claude/schemas.ts";
import { B } from "../../src/messages.ts";
import type { RendererPort } from "../../src/renderer-port.ts";
import type { StepUsage } from "../../src/store/store.ts";
import { makeApp } from "./app.ts";
import { FakeClaude } from "./fake-claude.ts";
import { last } from "./flow.ts";
import { photo } from "./paths.ts";

/** The sample request: a picture and the text of a piece of news, proposed in the news template. */
const NEWS = `افتتحت بلدية المدينة اليوم خط المترو الجديد الذي يربط وسط المدينة بالمطار.
يبلغ طول الخط 24 كيلومترًا ويضم 14 محطة، وتتوقع البلدية أن ينقل 300 ألف راكب يوميًا.
المصدر: المكتب الإعلامي للبلدية`;
const PROPOSAL: Draft = {
  outcome: "proposal",
  question: null,
  language: "ar",
  templateId: "news",
  sizes: [],
  fields: [
    { key: "category", value: "محليات" },
    { key: "headline", value: "افتتاح خط المترو الجديد" },
    { key: "highlight", value: "من وسط المدينة إلى المطار" },
    { key: "description", value: "24 كيلومترًا و14 محطة، و300 ألف راكب متوقع يوميًا." },
    { key: "source", value: "المكتب الإعلامي للبلدية" },
  ],
  slideFields: [],
  placements: [],
};
/** The new style, as an editor would ask for it. */
const STYLE =
  "نمط جديد هادئ: بطاقة كحلية داكنة في الثلث السفلي فوق الصورة، العنوان بخط عريض أبيض، وخط رفيع بلون الهوية فوق العنوان، والمصدر صغيراً في أسفل البطاقة.";

interface Asked {
  outcome: string;
  seconds: number;
  usage: StepUsage[];
}

const sum = (usage: StepUsage[], of: "inputTokens" | "outputTokens"): number =>
  usage.reduce((total, entry) => total + entry[of], 0);
const whole = (seconds: number): string => seconds.toFixed(0);

/**
 * The designer, asked as the bot asks it: a sample request gets a new style from `provider`,
 * the bot checks what it wrote and the renderer draws it in every size of the request, round
 * after round as the settings allow. Returns what each request took and what each check
 * found; throws the same, when no style that can be previewed came of it. The understanding
 * of the request is a fixed proposal: this is about the designer alone.
 */
export async function designsANewStyle(opts: {
  provider: ClaudePort;
  renderer: RendererPort;
  /** The model in use, for the report. */
  model: string;
  env?: Record<string, string>;
  /** A folder to keep what was designed in, to be looked at: the previews and the template's files. */
  keep?: string;
}): Promise<string> {
  const stand = new FakeClaude();
  stand.reply("understand", PROPOSAL);
  const asked: Asked[] = [];
  const ai: ClaudePort = {
    understand: (input) => stand.understand(input),
    edit: (input) => stand.edit(input),
    platformTexts: (input) => stand.platformTexts(input),
    chat: (input) => stand.chat(input),
    listen: (input) => stand.listen(input),
    footage: (input) => stand.footage(input),
    outletsMeant: (input) => stand.outletsMeant(input),
    outletProfile: (input) => stand.outletProfile(input),
    reading: (input) => stand.reading(input),
    story: (input) => stand.story(input),
    recut: (input) => stand.recut(input),
    wish: (input) => stand.wish(input),
    translate: (input) => stand.translate(input),
    translateSpeech: (input) => stand.translateSpeech(input),
    review: (input) => stand.review(input),
    lines: (input) => stand.lines(input),
    learn: (input) => stand.learn(input),
    async design(input, signal) {
      const started = performance.now();
      const seconds = (): number => (performance.now() - started) / 1000;
      try {
        const result = await opts.provider.design(input, signal);
        asked.push({ outcome: result.output.outcome, seconds: seconds(), usage: result.usage });
        return result;
      } catch (error) {
        const usage = (error as { usage?: StepUsage[] }).usage ?? [];
        const said = error instanceof Error ? error.message : String(error);
        asked.push({ outcome: `failed (${said})`, seconds: seconds(), usage });
        throw error;
      }
    },
  };
  const t = await makeApp({ port: opts.renderer, ai, ...(opts.env === undefined ? {} : { env: opts.env }) });
  const started = performance.now();

  await t.tg.photo(t.editor, { file: photo, caption: NEWS });
  await t.app.settled();
  await t.tg.press(t.editor, last(t), B.newStyle);
  await t.tg.text(t.editor, STYLE);
  await t.app.settled();

  // What the bot's check of each design found is in its log, design by design.
  const checks = t.logs
    .map((line) => JSON.parse(line) as { msg: string; problems?: string[] })
    .filter((entry) => entry.msg === "a design was checked")
    .map((entry) => entry.problems ?? []);
  let designs = 0;
  const lines = asked.map((request, index) => {
    const head = `  request ${index + 1}: ${request.outcome}, ${whole(request.seconds)} s, ${sum(request.usage, "inputTokens")} tokens in, ${sum(request.usage, "outputTokens")} out`;
    if (request.outcome !== "design") return head;
    const problems = checks[designs++];
    if (problems === undefined) return `${head}; it was not checked`;
    if (problems.length === 0) return `${head}; its check found nothing`;
    return `${head}; its check found:\n${problems.map((problem) => `    - ${problem.replaceAll("\n", "\n      ")}`).join("\n")}`;
  });
  const job = t.store.getJob(1);
  const sizes = t.config.defaultSizes.join(", ");
  const all = asked.flatMap((request) => request.usage);
  const totals = `${asked.length} requests, ${whole((performance.now() - started) / 1000)} s, ${sum(all, "inputTokens")} tokens in and ${sum(all, "outputTokens")} out`;
  const made = job?.state === "preview_ready" && (job.draft as Draft | null)?.templateId === OWN_TEMPLATE_ID;
  if (!made) {
    throw new Error(
      [
        `designer (${opts.model}): the designer made no style that can be previewed for ${sizes} in ${totals}`,
        ...lines,
        `  the request is in the state ${job?.state}, and the editor was told: ${last(t).text ?? last(t).caption ?? ""}`,
      ].join("\n"),
    );
  }
  if (opts.keep !== undefined) {
    const dir = path.join(opts.keep, opts.model.replace(/[^A-Za-z0-9._-]/g, "_"));
    await mkdir(path.join(dir, "template"), { recursive: true });
    const previews = t.tg
      .to(t.editor.id)
      .flatMap((message) => message.files)
      .filter((file) => file.path !== undefined);
    for (const file of previews) await copyFile(file.path as string, path.join(dir, `preview-${file.name}`));
    for (const file of t.store.ownTemplate(1) ?? []) {
      await writeFile(
        path.join(dir, "template", path.basename(file.name)),
        Buffer.from(file.base64, "base64"),
      );
    }
  }
  return [`designer (${opts.model}): a new style for ${sizes} in ${totals}`, ...lines].join("\n");
}
