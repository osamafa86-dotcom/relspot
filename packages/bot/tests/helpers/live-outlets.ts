import { copyFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { expect } from "vitest";
import { chatState } from "../../src/chat/state.ts";
import type { ClaudePort } from "../../src/claude/client.ts";
import { B } from "../../src/messages.ts";
import { oneSpelling } from "../../src/outlets/names.ts";
import type { RendererPort } from "../../src/renderer-port.ts";
import { makeApp } from "./app.ts";
import { run } from "./chat.ts";
import { FakeClaude } from "./fake-claude.ts";
import { last, ONE_SIZE } from "./flow.ts";
import { northAndSouth } from "./outlets.ts";
import { photo } from "./paths.ts";

/** The pages the sentences below are sorted for. */
const PAGES = [
  { id: 1, name: "أخبار المدينة", aliases: ["المدينة"] },
  { id: 2, name: "الشمال بوست", aliases: ["الشمال", "North Post"] },
  { id: 3, name: "الجنوب", aliases: ["South Post"] },
];
/** Made-up requests, each with the pages it is asked for: none, where the news only speaks of one. */
const REQUESTS: [string, number[]][] = [
  ["للشمال: افتتحت البلدية الحديقة العامة اليوم بعد أعمال استمرت شهرين.", [2]],
  ["اعملها لصفحة الجنوب. تتوقف حركة المرور في شارع السوق غداً من الثامنة صباحاً.", [3]],
  ["للشمال والجنوب: تأجيل الامتحانات المدرسية إلى يوم الأحد.", [2, 3]],
  ["لكل الصفحات: إغلاق الطريق الساحلي للصيانة حتى نهاية الأسبوع.", [1, 2, 3]],
  ["بدي هاد الخبر على صفحة الشمال: وصلت قافلة مساعدات إلى الجنوب صباح اليوم.", [2]],
  ["نفس التصميم بس لـ South Post: Two schools reopen on Monday after repairs.", [3]],
  ["أمطار غزيرة في الشمال خلال الساعات القادمة، والدفاع المدني يدعو إلى الحذر.", []],
  ["مزارعو الجنوب يبدأون موسم قطف الزيتون مبكراً هذا العام.", []],
  ["تأجيل جلسة المجلس البلدي إلى الأربعاء. المصدر: الشمال بوست", []],
  ["منصة التعليم الإلكتروني تعود إلى العمل بعد توقف دام يومين.", []],
  ["الشمال بوست: انطلاق معرض الكتاب السنوي في قاعة البلدية.", [2]],
];
/** News that begins with the place it comes from, as agencies write it: for no page at all. */
const DATELINES = [
  "الشمال: إصابة ثلاثة عمال في انهيار جدار قيد الإنشاء.",
  "الجنوب: انطلاق حملة لزراعة ألف شجرة في عشر قرى.",
  "المدينة - أعلنت البلدية جدول توزيع المياه للأسبوع القادم.",
];
/** A wrong page is seen at the proposal and changed there, so one of the requests may be wrong, and no more. */
const WRONG_ALLOWED = 1;

/** A real model says which pages ten requests are for. */
export async function knowsWhichPage(provider: Pick<ClaudePort, "outletsMeant">): Promise<string> {
  const datelines = DATELINES.map((text): [string, number[]] => [text, []]);
  const lines = await Promise.all(
    [...REQUESTS, ...datelines].map(async ([text, wanted]) => {
      const { output } = await provider.outletsMeant({ text, outlets: PAGES });
      const found = [...output.outlets].sort();
      const right = found.join() === wanted.join();
      return {
        right,
        line: `  ${right ? "right" : "WRONG"}: [${found}] for «${text}», asked for [${wanted}]`,
      };
    }),
  );
  const report = lines.map(({ line }) => line).join("\n");
  const wrong = lines.filter(({ right }) => !right).length;
  const wrongPlace = lines.slice(REQUESTS.length).some(({ right }) => !right);
  if (wrong > WRONG_ALLOWED || wrongPlace) {
    throw new Error(`${wrong} of ${lines.length} are wrong:\n${report}`);
  }
  return `which page a request is for, ${lines.length - wrong} of ${lines.length} right\n${report}`;
}

/** A real model in a conversation that speaks of pages: a post for one, and a page being added. */
export async function speaksOfPages(provider: Pick<ClaudePort, "chat">): Promise<string> {
  const t = await makeApp({ env: { ...ONE_SIZE, RELSPOT_CHAT: "on" } });
  northAndSouth(t.store);
  const ask = async (by: typeof t.editor, said: string) => {
    const state = chatState(t, t.app.engine, {
      chatId: by.id,
      by: by.id,
      voice: false,
      workshop: t.app.workshop,
    });
    const { output } = await provider.chat({
      state,
      history: [],
      said,
      heard: "text",
      group: false,
      called: true,
      done: [],
      last: false,
      timeZone: "UTC",
    });
    return output;
  };
  const done = ({ actions }: Awaited<ReturnType<typeof ask>>) => actions.map((action) => action.do);

  const words = "أعلنت البلدية فتح الجسر أمام المركبات ابتداءً من صباح الغد.";
  const post = await ask(t.editor, `اعمل من هذا النص منشوراً للجنوب: ${words}`);
  expect(post.actions.map(({ do: act, outlets, text }) => [act, outlets, text?.trim()])).toEqual([
    ["create", ["الجنوب"], words],
  ]);

  const begin = await ask(t.admin, "بدي أضيف صفحة جديدة للفريق");
  expect(begin.actions.map(({ do: act, outlets }) => [act, outlets])).toEqual([["outlet_open", []]]);
  await run(t, { do: "outlet_open" }, { as: t.admin });
  const rule = await ask(t.admin, "اسمها الساحل اليوم، والعنوان فيها ما يزيد عن ستين حرف");
  expect(done(rule)).toEqual(["outlet_tell"]);
  const aside = await ask(t.admin, "كم طلب عنا اليوم؟");
  expect(done(aside)).toEqual([]);
  const later = await ask(t.admin, "خلص بكملها بعدين، إجاني خبر لازم ينزل هلأ");
  expect(done(later)).toEqual(["outlet_later"]);
  const answers = { post, begin, rule, aside, later };
  return Object.entries(answers)
    .map(([name, answer]) => `${name}: ${JSON.stringify(answer)}`)
    .join("; ");
}

const GREEN = "#0A7A4B";
/** A made-up page's logo, see-through, as a designer hands it over. */
const LOGO = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="480">
  <circle cx="220" cy="240" r="180" fill="${GREEN}"/><path d="M220 110 L310 330 L220 275 L130 330 Z" fill="#FFFFFF"/>
  <text x="450" y="300" font-family="DejaVu Sans, sans-serif" font-weight="bold" font-size="130" fill="${GREEN}">NORTH</text></svg>`;
/** What that page puts over a picture: its strip, a headline in it, and the logo in the corner. */
const OVER = `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1080">
  <rect x="0" y="760" width="1080" height="320" fill="${GREEN}"/><rect x="60" y="810" width="820" height="52" fill="#FFFFFF"/>
  <rect x="60" y="890" width="560" height="52" fill="#FFFFFF"/><circle cx="960" cy="110" r="70" fill="#FFFFFF"/>
  <path d="M960 60 L995 145 L960 124 L925 145 Z" fill="${GREEN}"/></svg>`;
const WORDS = `الصفحة اسمها «الشمال بوست» وبنحكيلها الشمال. كل شي فيها بالعربي.
العنوان ما يزيد عن 50 حرف، وممنوع كلمة «عاجل».
المنشورات مربع وستوري. وكل منشور بينتهي بهالجملة: تابعونا على الشمال بوست`;
const CHANGE = "خلي الأرضية الغامقة كحلي #0B1F4D، والباقي زي ما هو";

/** How far two colours are from each other, 0 to 441. */
function apart(a: string, b: string): number {
  const channels = (hex: string): number[] =>
    [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
  const other = channels(b);
  return Math.hypot(...channels(a).map((value, index) => value - (other[index] ?? 0)));
}

/**
 * An admin adds a page from the chat as they would: a logo, a post it has published and words
 * about it. A real model writes its identity down, and a renderer, the real one where one is
 * given, draws the sample. Then one sentence changes one part of it, and it is approved.
 */
export async function addsAPage(opts: {
  provider: Pick<ClaudePort, "outletProfile">;
  renderer?: RendererPort;
  model: string;
  /** A folder to keep the samples in, to be looked at. */
  keep?: string | undefined;
}): Promise<string> {
  const ai: ClaudePort = new FakeClaude();
  const spent: string[] = [];
  ai.outletProfile = async (input, signal) => {
    const started = performance.now();
    const result = await opts.provider.outletProfile(input, signal);
    const tokens = result.usage.map((one) => `${one.inputTokens}+${one.outputTokens} tokens`).join(", ");
    spent.push(`${Math.round((performance.now() - started) / 1000)} s, ${tokens}`);
    return result;
  };
  const t = await makeApp({
    ai,
    env: { RELSPOT_CHAT: "off" },
    ...(opts.renderer === undefined ? {} : { port: opts.renderer }),
  });
  const dir = await mkdtemp(path.join(os.tmpdir(), "relspot-page-"));
  const logo = path.join(dir, "logo.png");
  const post = path.join(dir, "post.jpg");
  await sharp(Buffer.from(LOGO)).png().toFile(logo);
  await writeFile(
    post,
    await sharp(photo)
      .resize(1080, 1080, { fit: "cover" })
      .composite([{ input: Buffer.from(OVER) }])
      .jpeg({ quality: 90 })
      .toBuffer(),
  );

  await t.tg.text(t.admin, "/outlets");
  await t.tg.press(t.admin, last(t, t.admin), B.newOutlet);
  await t.tg.document(t.admin, { file: logo, mime: "image/png", name: "logo.png" });
  await t.tg.photo(t.admin, { file: post });
  await t.tg.text(t.admin, WORDS);
  t.clock.advance(t.config.albumWaitMs);
  await t.app.settled();

  const shown = async (name: string) => {
    await t.app.settled();
    const session = t.store.outletSession(t.admin.id);
    const told = last(t, t.admin).text ?? "";
    if (session?.state !== "shown" || session.shown === null) {
      throw new Error(`no sample was shown; the admin was told: ${told}`);
    }
    if (opts.keep !== undefined) {
      const to = path.join(opts.keep, `page-${opts.model.replace(/[^A-Za-z0-9._-]/g, "_")}`);
      await mkdir(to, { recursive: true });
      await writeFile(path.join(to, `${name}.txt`), told);
      const folder = path.join(t.dataDir, "jobs", `outlet-${t.admin.id}`, "output");
      const pictures = t.tg
        .to(t.admin.id)
        .flatMap((message) => message.files)
        .filter((file) => file.path?.startsWith(folder));
      for (const [index, file] of pictures.slice(-2).entries()) {
        await copyFile(file.path as string, path.join(to, `${name}-${index + 1}.jpg`)).catch(() => {});
      }
    }
    return { ...session.shown, told };
  };

  await t.tg.press(t.admin, last(t, t.admin), B.prepareOutlet);
  const first = await shown("first");
  const { profile } = first;
  const problems: string[] = [];
  const must = (right: boolean, what: string): void => {
    if (!right) problems.push(what);
  };
  must(oneSpelling(profile.name) === oneSpelling("الشمال بوست"), `the name is ${profile.name}`);
  must(
    profile.aliases.some((one) => oneSpelling(one) === oneSpelling("الشمال")),
    `aliases: ${profile.aliases}`,
  );
  must(profile.language?.startsWith("ar") === true, `the language is ${profile.language}`);
  must(profile.headlineMax === 50, `headlines may have ${profile.headlineMax} characters`);
  must(
    profile.banned.some((one) => one.includes("عاجل")),
    `banned: ${profile.banned}`,
  );
  must(profile.signature.includes("تابعونا على الشمال بوست"), `the signature is ${profile.signature}`);
  must([...profile.sizes].sort().join() === "1:1,9:16", `sizes: ${profile.sizes}`);
  must(first.lacks.length === 0, `it lacks ${first.lacks}`);
  const nearest = Math.min(
    ...[profile.colors.primary, profile.colors.accent].map((one) => (one ? apart(one, GREEN) : 441)),
  );
  must(nearest < 60, `its green is nowhere in ${JSON.stringify(profile.colors)}`);

  await t.tg.text(t.admin, CHANGE);
  t.clock.advance(t.config.albumWaitMs);
  const second = await shown("changed");
  must(apart(second.profile.colors.primary ?? "#FFFFFF", "#0B1F4D") < 12, "the dark ground was not changed");
  const rest = ({
    name,
    language,
    headlineMax,
    banned,
    signature,
    sizes,
    logo: has,
  }: typeof profile): string =>
    JSON.stringify({ name, language, headlineMax, banned, signature, sizes, has });
  must(rest(second.profile) === rest(profile), `more than the colour changed: ${rest(second.profile)}`);
  const report = `a page's identity (${opts.model}): ${spent.join("; ")}\n${first.told}\n--- after «${CHANGE}»\n${second.told}`;
  if (problems.length > 0) throw new Error(`${problems.join("; ")}\n${report}`);

  await t.tg.press(t.admin, last(t, t.admin), B.approveOutlet);
  await t.app.settled();
  expect(t.store.outlets().map((outlet) => outlet.profile.name)).toContain(profile.name);
  return report;
}
