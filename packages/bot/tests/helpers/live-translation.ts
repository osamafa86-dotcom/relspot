import type { SubtitleLook } from "@relspot/core";
import type { ClaudePort } from "../../src/claude/client.ts";
import type { TermRow } from "../../src/store/store.ts";
import { spokenOf } from "../../src/translation/cues.ts";
import type { WishInput } from "../../src/translation/prompts.ts";
import { type Translated, Translator } from "../../src/translation/translator.ts";
import type { Unit } from "../../src/translation/units.ts";
import { type Asked, wishIn } from "../../src/translation/wish.ts";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

type Wanted = Partial<Asked> | undefined;
/** Made-up requests, each with what it asks of language and subtitles. Undefined: nothing. */
const REQUESTS: [string, WishInput["media"], Wanted][] = [
  ["اعملها بالتركي\nافتتحت البلدية الحديقة العامة اليوم.", "pictures", { languages: ["tr"], material: true }],
  ["بدي نسخة تركية ونسخة انجليزية: تأجيل الامتحانات إلى الأحد.", "pictures", { languages: ["en", "tr"] }],
  ["ترجم للإنجليزية: أعلنت البلدية فتح الجسر صباح الغد.", "none", { languages: ["en"], material: true }],
  ["سبتايتل تركي", "clips", { languages: ["tr"], subtitles: true, material: false }],
  ["حط ترجمة انجليزية على كلام المتحدث", "clips", { languages: ["en"], subtitles: true }],
  ["سبتايتل عربي بشكل المانشيت", "clips", { languages: ["ar"], subtitles: true, look: "headline" }],
  ["بس سبتايتل بالتركي بدون قالب", "clips", { languages: ["tr"], subtitles: true, bare: true }],
  ["Türkçe altyazı lütfen", "clips", { languages: ["tr"], subtitles: true }],
  ["الوزير التركي يزور العاصمة غداً ويلتقي نظيره.", "pictures", undefined],
  ["صدور الترجمة الإنجليزية لرواية جديدة عن البحر.", "pictures", undefined],
  ["دورة مجانية في اللغة التركية تبدأ الأسبوع القادم في المركز الثقافي.", "pictures", undefined],
  ["وصل الوفد الفرنسي إلى المدينة بعد تأخير دام ساعتين.", "clips", undefined],
];
/** The editor sees on the card what was understood, so one may be wrong, and no more. */
const WRONG_ALLOWED = 1;

const saidOf = (asked: Wanted): string => (asked === undefined ? "nothing" : JSON.stringify(asked));

/** A real model says what a dozen texts ask of language and subtitles. */
export async function knowsWhatIsAsked(provider: Pick<ClaudePort, "wish">): Promise<string> {
  const lines = await Promise.all(
    REQUESTS.map(async ([text, media, wanted]) => {
      const found = await wishIn(text, {
        media,
        log: quiet,
        ask: async (input) => (await provider.wish(input)).output,
      });
      if (found !== undefined) found.languages.sort();
      const right =
        wanted === undefined || found === undefined
          ? found === wanted
          : Object.entries(wanted).every(
              ([key, value]) => JSON.stringify(found[key as keyof Asked]) === JSON.stringify(value),
            );
      return {
        right,
        line: `  ${right ? "right" : "WRONG"}: ${saidOf(found)} for «${text.replace("\n", " / ")}», asked for ${saidOf(wanted)}`,
      };
    }),
  );
  const report = lines.map(({ line }) => line).join("\n");
  const wrong = lines.filter(({ right }) => !right).length;
  if (wrong > WRONG_ALLOWED) throw new Error(`${wrong} of ${lines.length} are wrong:\n${report}`);
  return `what a text asks of language, ${lines.length - wrong} of ${lines.length} right\n${report}`;
}

type Translating = Pick<ClaudePort, "translate" | "translateSpeech" | "review">;
const translatorOf = (provider: Translating): Translator =>
  new Translator({
    translate: async (input, signal) => (await provider.translate(input, signal)).output,
    speech: async (input, signal) => (await provider.translateSpeech(input, signal)).output,
    review: async (input, signal) => (await provider.review(input, signal)).output,
    log: quiet,
  });

/** A made-up piece of news, as it stands on a design, with what usually goes wrong in it. */
const NEWS: Unit[] = [
  { id: "field:category", what: "التصنيف", text: "محليات", maxChars: 24 },
  { id: "field:headline", what: "العنوان", text: "لم يُغلق الجسر رغم", maxChars: 60 },
  {
    id: "field:highlight",
    what: "تتمة العنوان",
    text: "إصابة 3 عمال",
    maxChars: 50,
    continues: "field:headline",
  },
  {
    id: "field:description",
    what: "الوصف",
    text: "نفت بلدية التل الأخضر إغلاق جسر الوادي، وقالت إن 1500 مركبة عبرته أمس حتى الساعة 8:30 مساءً.",
    maxChars: 160,
  },
  { id: "field:source", what: "المصدر", text: "المكتب الإعلامي للبلدية", maxChars: 60 },
];
const glossary = (language: string, target: string): TermRow[] => [
  {
    id: 1,
    source: "بلدية التل الأخضر",
    language,
    target,
    status: "approved",
    byId: 1,
    jobId: null,
    createdAt: 1,
  },
];

/**
 * A real model translates the texts of a post into two languages, and reads them against the
 * original. What can be counted has to be right; whether it reads well is for whoever reads
 * the report.
 */
export async function translatesAPost(provider: Translating): Promise<string> {
  const translator = translatorOf(provider);
  const into = async (to: string, council: string): Promise<string> => {
    const started = performance.now();
    const done: Translated = await translator.texts({
      from: "ar",
      to,
      units: NEWS,
      context: NEWS.map(({ text }) => text).join("\n"),
      terms: glossary(to, council),
      banned: [],
    });
    const report = [
      `into ${to}, ${((performance.now() - started) / 1000).toFixed(0)} s:`,
      ...NEWS.map(({ id, text }) => `  ${text}\n    ${done.texts.get(id) ?? "—"}`),
      `  doubts: ${done.doubts.join(" | ") || "none"}`,
    ].join("\n");
    if (done.problems.length > 0) throw new Error(`${JSON.stringify(done.problems)}\n${report}`);
    if (!done.reviewed) throw new Error(`nobody read it against the original\n${report}`);
    return report;
  };
  const reports = await Promise.all([
    into("tr", "Yeşiltepe Belediyesi"),
    into("en", "Green Hill Municipality"),
  ]);
  return reports.join("\n");
}

/** A made-up talk, as a speech service writes it out: a dialect, few commas, a sentence cut in two. */
const TALK: [speaker: string, fromSec: number, toSec: number, text: string][] = [
  ["speaker_0", 0.2, 3.4, "أنا كمال حداد رئيس بلدية التل الأخضر"],
  ["speaker_0", 3.9, 9.6, "هاد الطريق اللي واقفين عليه بناه أبوي مع أهل القرية سنة 1974"],
  ["speaker_0", 9.7, 15.8, "وإحنا اليوم جايين نرجع نفتحه بعد ما ضل مسكر أكتر من 12 سنة قدام المزارعين"],
  ["speaker_1", 16.6, 18.9, "وقديش كلف المشروع"],
  [
    "speaker_0",
    19.4,
    25.9,
    "ما كلفنا ولا قرش من الموازنة. الناس هي اللي اشتغلت بإيديها وكل بيت قدم اللي بقدر عليه",
  ],
  ["speaker_0", 26.7, 30.2, "وهاد الإشي ما بنساه طول عمري"],
];

/** A real model makes the lines of a made-up clip, in both looks and two languages. */
export async function subtitlesAClip(provider: Translating): Promise<string> {
  const translator = translatorOf(provider);
  const spoken = spokenOf(TALK.map(([speaker, fromSec, toSec, text]) => ({ speaker, fromSec, toSec, text })));
  const into = async (to: string, look: SubtitleLook, council: string): Promise<string> => {
    const started = performance.now();
    const done = await translator.speech({ from: "ar", to, look, spoken, terms: glossary(to, council) });
    const report = [
      `a clip into ${to}, look ${look}, ${((performance.now() - started) / 1000).toFixed(0)} s:`,
      ...done.lines.map(
        ({ fromSec, source, text, key, speaker }, i) =>
          `  ${i + 1}. ${fromSec.toFixed(1)} ${source}\n     ${text}${key === undefined ? "" : ` [${key}]`}${speaker === undefined ? "" : ` (${speaker})`}`,
      ),
      `  doubts: ${done.doubts.join(" | ") || "none"}`,
    ].join("\n");
    if (done.problems.length > 0) throw new Error(`${JSON.stringify(done.problems)}\n${report}`);
    if (!done.reviewed) throw new Error(`nobody read it against what is said\n${report}`);
    if (!done.lines.some(({ speaker, text }) => `${speaker} ${text}`.includes("Haddad"))) {
      throw new Error(`nobody is named\n${report}`);
    }
    return report;
  };
  const reports = await Promise.all([
    into("tr", "line", "Yeşiltepe Belediyesi"),
    into("tr", "headline", "Yeşiltepe Belediyesi"),
    into("en", "line", "Green Hill Municipality"),
  ]);
  return reports.join("\n");
}
