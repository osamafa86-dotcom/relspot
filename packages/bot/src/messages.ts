import type { SubtitleLook } from "@relspot/core";
import type { AiPreset } from "./ai/routes.ts";
import type { AiStep } from "./ai/steps.ts";
import type { Misfit } from "./draft.ts";
import type { JobState } from "./job-states.ts";
import type { CutFault } from "./montage/story.ts";
import type { KitNotice, Lack } from "./outlets/answer.ts";
import type { OutletNotice } from "./outlets/checks.ts";
import type { BrandColor, OutletProfile } from "./outlets/profile.ts";
import type { OutletPart } from "./outlets/schemas.ts";
import type { TextProblem } from "./translation/checks.ts";

/**
 * Everything an editor or an admin reads, in one place. The button labels are fixed by the
 * design; the rest is wording.
 */

export const B = {
  /** Under a narration. */
  approveVoice: "اعتماد الصوت",
  noVoice: "بلا تعليق صوتي",
  readAsIs: "اقرأها كما هي واسمعني",
  voiceAgain: "حاول مرة أخرى",
  go: "تنفيذ",
  otherTemplate: "قالب آخر",
  newStyle: "نمط جديد",
  /** Takes a request to another of the team's pages. */
  outlet: "المنصة",
  /** A request of its own for every page. */
  allOutlets: "كل المنصات",
  saveStyle: "حفظ النمط كقالب",
  deleteTemplate: "حذف",
  cancel: "إلغاء",
  approve: "اعتماد",
  edit: "تعديل",
  retry: "إعادة المحاولة",
  allow: "سماح",
  deny: "رفض",
  reopen: "إعادة فتح",
  remove: "إزالة",
  back: "رجوع",
  /** Under a design in the making: gives the design up, and leaves the request as it was. */
  stopDesign: "إيقاف التصميم",
  /** Under the bot's question: takes the question back. */
  unask: "تراجع",
  /** Ends the gathering of a montage: what has come is what it is made of. */
  beginMontage: "ابدأ المونتاج",
  /** Several clips of one request: each in a video of its own, and no montage of them. */
  apart: "كل مقطع وحده",
  /** One of the stories a montage offers, counted from one. */
  story: (no: number): string => `القصة ${no}`,
  /** Under the preview of a montage that has other stories to offer. */
  otherStory: "قصة أخرى",
  /** Draws the same lines in the other look. */
  look: (look: SubtitleLook): string => `السبتايتل: ${LOOK_NAMES[look]}`,
  /** Links a group without a style of its own. */
  anyTemplate: "البوت يختار القالب",
  unlink: "إلغاء الربط",
  // ----- the pages the team publishes on
  newOutlet: "منصة جديدة",
  /** Goes on with a page that was left half done. */
  resumeOutlet: "أكمل المنصة",
  editOutlet: "تعديل الهوية",
  prepareOutlet: "جهّز الهوية",
  approveOutlet: "اعتماد المنصة",
  laterOutlet: "أكملها لاحقاً",
  cancelOutlet: "إلغاء المنصة",
  // ----- the glossary
  approveTerm: "اعتماد الكلمة",
  refuseTerm: "رفض الكلمة",
} as const;

const TEAM_TEMPLATE = "قالب الفريق";

/** Latin words and figures keep their own order inside an Arabic line. */
const ltr = (text: string): string => `\u2066${text}\u2069`;

/** Who a message about a user is about. */
export interface Person {
  telegramId: number;
  name: string;
  username: string | null;
}

/** Button labels and list lines stay readable whatever a user called themselves. */
const short = (name: string, max = 32): string => {
  const clean = name.replace(/\s+/g, " ").trim() || "بلا اسم";
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

/** A design in words. The first field is the template's main text: the words the design will carry. */
export interface Design {
  jobId: number;
  /** The page it is for, where there are several. */
  outlet?: string;
  template: string;
  sizes: string[];
  slides: number;
  /** How many of the slides are clips. */
  clips: number;
  /** `source`: what a text was translated from. */
  fields: { label: string; value: string; source?: string }[];
  /** The language its texts were translated into. */
  translated?: string;
  subtitles?: SubtitlesShown;
  /** What of the translation a person should check. */
  doubts?: string[];
  /** Nobody has read the translation against its original. */
  unreviewed?: boolean;
  /** Its template has a sound of its own, and the team has not given the bot one yet. */
  silent?: boolean;
}

/** The lines under the clips of a request, each with what is said while it stands. */
export interface SubtitlesShown {
  language: string;
  look: SubtitleLook;
  /** Those that are told of here. `clip`: the place of its clip, where there are several. */
  lines: { no: number; clip?: number; atSec: number; source: string; text: string }[];
  /** How many there are besides. */
  more: number;
}

/** So many of the things to check are told of in a message. */
const DOUBTS = 10;
/** What a person should check, line by line. */
function toCheck(doubts: readonly string[]): string[] {
  const told = doubts.slice(0, DOUBTS).map((doubt) => short(doubt, 200));
  const left = doubts.length - told.length;
  if (told.length < 2) return told.map((doubt) => `للتأكد: ${doubt}`);
  return ["للتأكد:", ...told.map((doubt) => `• ${doubt}`), ...(left > 0 ? [`• و${left} غيرها`] : [])];
}

/** A message of Telegram carries 4096. */
const MESSAGE_PART = 4000;
/** A text in parts of at most so many, each ending where a line or a word does when one can. */
function cutIn(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const head = text.slice(0, max);
  const end = Math.max(head.lastIndexOf("\n"), 0) || Math.max(head.lastIndexOf(" "), 0) || max;
  return [text.slice(0, end), ...cutIn(text.slice(end).trimStart(), max)];
}

const subtitlesInWords = ({ language, look, lines, more }: SubtitlesShown): string => {
  let clip = 0;
  return [
    `سبتايتل ${inLanguage(language)} · ${LOOK_NAMES[look]}`,
    ...lines.flatMap((line) => {
      const row = `${line.no}. ${playerTime(Math.floor(line.atSec))}`;
      const own = line.source === "" || line.source === line.text;
      const shown = own ? [`${row}  ${line.text}`] : [`${row}  ${line.source}`, `   ${line.text}`];
      if (line.clip === undefined || line.clip === clip) return shown;
      clip = line.clip;
      return [`المقطع ${clip}:`, ...shown];
    }),
    ...(more > 0 ? [`… و${count(more, LINES)} في الملف.`] : []),
  ].join("\n");
};

const described = (head: string[], design: Design): string => {
  const first = [...head, `المقاسات: ${design.sizes.join(" و ")}`];
  if (design.slides > 1) {
    const slides = design.slides === 2 ? "شريحتان" : `${design.slides} شرائح`;
    first.push(design.clips > 0 ? `${slides}، منها ${design.clips} فيديو` : slides);
  } else if (design.clips > 0) first.push("فيديو");
  if (design.translated !== undefined) first.push(`مترجم إلى ${languageName(design.translated)}`);
  const lines = design.fields.flatMap(({ label, value, source }, index) => [
    `${label}${index === 0 ? " على التصميم" : ""}: «${short(source ?? value, 280)}»`,
    ...(source === undefined ? [] : [`«${short(value, 280)}»`]),
  ]);
  const { subtitles, doubts = [], unreviewed = false } = design;
  const check = [...toCheck(doubts), ...(unreviewed ? [M.notReviewed] : [])];
  return [
    [first.join(" · "), ...lines].join("\n"),
    ...(subtitles === undefined ? [] : [subtitlesInWords(subtitles)]),
    ...(check.length === 0 ? [] : [check.join("\n")]),
    ...(design.silent === true ? [M.signatureMissing] : []),
  ].join("\n\n");
};

const guillemets = (words: string[]): string => words.map((word) => `«${word}»`).join("، ");
/** The page something is for, after what names it. Nothing while there is one page only. */
/** The page a group belongs to, before its style. */
const placeOutlet = (name: string | undefined): string =>
  name === undefined ? "" : `المنصة: «${short(name, 40)}». `;
const forOutlet = (name: string | undefined): string => (name === undefined ? "" : ` · ${short(name, 40)}`);
/** A language as an Arabic reader calls it. */
const languageName = (tag: string): string =>
  new Intl.DisplayNames(["ar"], { type: "language" }).of(tag) ?? tag;
/** «بالتركية» */
const inLanguage = (tag: string): string => `ب${languageName(tag)}`;

const ORDINALS = [
  "الأول",
  "الثاني",
  "الثالث",
  "الرابع",
  "الخامس",
  "السادس",
  "السابع",
  "الثامن",
  "التاسع",
  "العاشر",
];
/** A place in a line, counted from one. */
const ordinal = (place: number): string => ORDINALS[place - 1] ?? `رقم ${place}`;

const MB = 1024 ** 2;
const GB = 1024 ** 3;
/** A number of bytes as people read it. */
const size = (bytes: number): string =>
  bytes >= GB ? `${(bytes / GB).toFixed(1)} GB` : `${Math.round(bytes / MB)} MB`;

/** A number of files, as Arabic counts them. */
const fileCount = (n: number): string =>
  n === 1 ? "ملف واحد" : n === 2 ? "ملفان" : n <= 10 ? `${n} ملفات` : `${n} ملفاً`;

/** A number of things, as Arabic counts them: one, two, a few, many. */
const count = (n: number, [one, two, few, many]: readonly [string, string, string, string]): string =>
  n === 1 ? one : n === 2 ? two : n % 100 >= 3 && n % 100 <= 10 ? `${n} ${few}` : `${n} ${many}`;
const WORDS = ["كلمة واحدة", "كلمتان", "كلمات", "كلمة"] as const;
const CLIPS = ["مقطع واحد", "مقطعان", "مقاطع", "مقطعاً"] as const;
const PICTURES = ["صورة واحدة", "صورتان", "صور", "صورة"] as const;
const SOUNDS = ["ملف صوتي", "ملفان صوتيان", "ملفات صوتية", "ملفاً صوتياً"] as const;
const DOCUMENTS = ["مستند", "مستندان", "مستندات", "مستنداً"] as const;
const SHOTS = ["لقطة واحدة", "لقطتان", "لقطات", "لقطة"] as const;
const FONTS = ["خط واحد", "خطان", "خطوط", "خطاً"] as const;
const GROUPS = ["جروب واحد", "جروبان", "جروبات", "جروباً"] as const;
const LETTERS = ["حرف واحد", "حرفان", "أحرف", "حرفاً"] as const;
const SCENES = ["مشهد واحد", "مشهدان", "مشاهد", "مشهداً"] as const;
const LINES = ["سطر واحد", "سطران", "أسطر", "سطراً"] as const;

/** A moment of a video, or its length, as a player shows it: 1:04. */
const playerTime = (seconds: number): string => {
  const whole = Math.max(0, Math.round(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};
/** The names of files in a line; of many, the first ones and how many more there are. */
const nameList = (names: string[], most = 5): string =>
  [
    ...names.slice(0, most).map((name) => short(name, 48)),
    ...(names.length > most ? [`و${names.length - most} غيرها`] : []),
  ].join("، ");

/** What a montage has, kind by kind. */
const whatCame = (g: Gathered): string[] => [
  ...(g.clips > 0 ? [count(g.clips, CLIPS)] : []),
  ...(g.pictures > 0 ? [count(g.pictures, PICTURES)] : []),
  ...(g.sounds > 0 ? [count(g.sounds, SOUNDS)] : []),
  ...(g.documents > 0 ? [count(g.documents, DOCUMENTS)] : []),
  ...(g.text ? ["النص"] : []),
];

/** What a template has against a request, said of the template. */
const MISFITS: Record<Misfit, string> = {
  needs_picture: "يحتاج صورة أو مقطع فيديو مع النص",
  no_place_for_picture: "لا يأخذ صوراً",
  no_place_for_clip: "لا يأخذ مقاطع الفيديو",
  needs_subtitles: "مخصّص لمقاطع عليها ترجمة أو سبتايتل",
  no_subtitles: "لا يعرض السبتايتل",
};

/** The two looks of the subtitles, as the team knows them. */
export const LOOK_NAMES: Record<SubtitleLook, string> = { line: "شرطة الشعار", headline: "المانشيت" };

const COLOR_NAMES: Record<BrandColor, string> = {
  primary: "الأرضية الداكنة",
  onPrimary: "النص عليها",
  accent: "اللون المميز",
  onAccent: "النص عليه",
  background: "الأرضية الفاتحة",
  text: "النص عليها",
  muted: "النص الهادئ",
};
/** Colours a text stands on or is written in, named so that each is known without the others. */
const TEXT_COLORS: Record<BrandColor, string> = {
  ...COLOR_NAMES,
  onPrimary: "النص على الأرضية الداكنة",
  onAccent: "النص على اللون المميز",
  text: "النص على الأرضية الفاتحة",
};

/** How the parts of a page's identity are called where files and templates have names of their own. */
export interface IdentityNames {
  /** What the typefaces are called, by file. */
  families?: Record<string, string>;
  /** The templates' names, by id. */
  templates: Record<string, string>;
  /** The networks' names, by id. */
  networks: Record<string, string>;
}

/** What is set of a page's identity, a line for each part. */
function identityLines(profile: OutletProfile, names: IdentityNames): Map<OutletPart, string> {
  const { colors, fonts, logo } = profile;
  const lines = new Map<OutletPart, string>();
  const put = (part: OutletPart, name: string, value: string | undefined): void => {
    if (value !== undefined && value !== "") lines.set(part, `• ${name}: ${value}`);
  };
  const font = (of: string, face: OutletProfile["fonts"]["heading"]): string[] =>
    face === null
      ? []
      : [`${of} ${ltr(short(names.families?.[face.file] || "خط خاص", 40))} بوزن ${face.weight}`];
  /** Kept short; nothing stays nothing. */
  const brief = (text: string, max: number): string => (text === "" ? "" : short(text, max));
  const listed = (ids: readonly string[], of: Record<string, string>): string =>
    brief(ids.map((id) => of[id] ?? id).join("، "), 300);
  put("name", "الاسم", profile.name);
  put("aliases", "أسماء أخرى", brief(profile.aliases.join("، "), 300));
  put("language", "اللغة", profile.language === null ? undefined : `${languageName(profile.language)} دائماً`);
  put(
    "logo",
    "الشعار",
    logo === null ? undefined : logo.file === logo.fileOnDark ? "نسخة واحدة" : "نسختان: للفاتح وللداكن",
  );
  put(
    "colors",
    "الألوان",
    (Object.keys(COLOR_NAMES) as BrandColor[])
      .filter((name) => colors[name] !== undefined)
      .map((name) => `${COLOR_NAMES[name]} ${ltr(colors[name] ?? "")}`)
      .join("، "),
  );
  put("fonts", "الخط", [...font("العناوين", fonts.heading), ...font("النص", fonts.body)].join("، "));
  put("templates", "القوالب", listed(profile.templates, names.templates));
  put("sizes", "المقاسات", profile.sizes.join("، "));
  put("networks", "الشبكات", listed(profile.networks, names.networks));
  put(
    "headlineMax",
    "العنوان",
    profile.headlineMax === null ? undefined : `حتى ${count(profile.headlineMax, LETTERS)}`,
  );
  put("sourceRequired", "المصدر", profile.sourceRequired ? "يُذكر في كل منشور" : undefined);
  put("banned", "كلمات لا تُستعمل", brief(profile.banned.join("، "), 500));
  put(
    "maxVideoSec",
    "الفيديو",
    profile.maxVideoSec === null ? undefined : `حتى ${playerTime(profile.maxVideoSec)}`,
  );
  put("signature", "آخر كل منشور", profile.signature);
  put("hashtags", "الهاشتاقات", brief(profile.hashtags.join(" "), 300));
  put(
    "subtitles",
    "السبتايتل",
    profile.subtitleLook === null ? undefined : `شكل «${LOOK_NAMES[profile.subtitleLook]}»`,
  );
  put("style", "الأسلوب", brief(profile.style, 700));
  put("notes", "ملاحظات", brief(profile.notes, 700));
  return lines;
}

/** What has come for a montage so far. */
export interface Gathered {
  jobId: number;
  clips: number;
  pictures: number;
  sounds: number;
  documents: number;
  text: boolean;
  /** What begins it: the button alone, or the text as well. */
  waits: "button" | "text";
  inGroup?: boolean;
}

/** Where the reading of a montage's material stands. */
export type MontageStep =
  | { step: "fetching" | "hearing" | "looking"; done: number; total: number }
  /** `part`: how much of all the footage is read, from 0 to 1. */
  | { step: "scouting"; part: number }
  | { step: "telling" };

/** Where the writing out and the translating of what is said in a clip stand. */
export type SubtitleStep = { step: "hearing" | "translating"; done: number; total: number };

/** A montage's stories, with what they were told from. */
export interface StoriesShown {
  jobId: number;
  clips: number;
  pictures: number;
  sounds: number;
  /** How long the clips are together. */
  footageSec: number;
  shots: number;
  /** Shots something speaks against, and how many of them are of each kind. */
  weaker: { all: number; dark: number; blurred: number; shaky: number; repeated: number };
  /** What the editor should know of the material: files left out, speech nobody wrote out. */
  remarks: string[];
  /** The page it is for, where there are several. */
  outlet?: string;
  stories: { title: string; summary: string; seconds: number; scenes: number; shots: number[] }[];
}

const person = (p: Person): string =>
  [short(p.name, 64), p.username ? `@${p.username}` : null, String(p.telegramId)].filter(Boolean).join(" · ");

const numbered = (people: Person[]): string => people.map((p, i) => `${i + 1}. ${person(p)}`).join("\n");

/** A length of time as an editor would say it, rounded down to five seconds from ten on: "دقيقتين و25 ثانية". */
function span(seconds: number): string {
  const whole = Math.floor(seconds);
  const total = whole >= 10 ? whole - (whole % 5) : whole;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  const counted = (n: number, one: string, two: string, few: string, many: string): string =>
    n === 1 ? one : n === 2 ? two : n <= 10 ? `${n} ${few}` : `${n} ${many}`;
  const parts = [
    ...(minutes > 0 ? [counted(minutes, "دقيقة", "دقيقتين", "دقائق", "دقيقة")] : []),
    ...(rest > 0 ? [counted(rest, "ثانية واحدة", "ثانيتين", "ثوانٍ", "ثانية")] : []),
  ];
  return parts.join(" و");
}

export const M = {
  // ----- permissions
  notAllowed: "عذراً، هذا البوت خاص بفريق النشر. وصل طلبك إلى المسؤول، وسأخبرك عند السماح لك.",
  denied: "عذراً، لم يُسمح لك باستخدام هذا البوت.",
  welcome: "أهلاً بك. سُمح لك باستخدام البوت.\nأرسل صورة أو مقطع فيديو ومعه نص الخبر لنبدأ، أو /help للشرح.",
  adminsOnly: "هذا للمسؤولين فقط.",
  alreadyDecided: "سبق البتّ في هذا.",
  adminsStay: "المسؤولون يُحدَّدون في إعداد السيرفر ولا يُزالون من هنا.",
  accessRequest: (p: Person): string =>
    `طلب استخدام البوت\nالاسم: ${short(p.name, 64)}\nالمعرّف: ${p.username ? `@${p.username}` : "—"}\nالرقم: ${p.telegramId}`,
  accessClosed: (p: Person, decision: "allow" | "deny", by: string): string =>
    `${M.accessRequest(p)}\n\n${decision === "allow" ? `✓ ${B.allow}` : `✗ ${B.deny}`} — ${short(by, 64)}`,
  removeButton: (name: string): string => `${B.remove}: ${short(name)}`,
  removed: (name: string): string => `أُزيل ${short(name)}.`,
  users: (lists: { allowed: Person[]; denied: Person[]; pending: number; hidden: number }): string => {
    const parts = [
      lists.allowed.length > 0
        ? `المصرّح لهم (${lists.allowed.length}):\n${numbered(lists.allowed)}`
        : "لا محررين مصرّح لهم بعد.",
    ];
    if (lists.denied.length > 0) {
      parts.push(
        `المرفوضون (${lists.denied.length}) — إزالة أحدهم تتيح له طلب الإذن من جديد:\n${numbered(lists.denied)}`,
      );
    }
    if (lists.hidden > 0) parts.push(`وآخرون (${lists.hidden}) لا تتسع لهم الرسالة.`);
    if (lists.pending > 0) parts.push(`طلبات تنتظر قرارك: ${lists.pending} (تجدها أدناه).`);
    parts.push("المسؤولون يُحدَّدون في إعداد السيرفر.");
    return parts.join("\n\n");
  },

  // ----- receiving a request
  /** `inGroup`: a colleague can give the text too, by a reply. */
  /** `by`: who may give it. "reply": the sender hides, and only a reply shows what the text is for. */
  sendText: (jobId: number, by: "sender" | "anyone" | "reply" = "sender"): string =>
    `استلمت المادة للطلب #${jobId}. ${
      {
        sender: "أرسل نص الخبر الآن لأبدأ.",
        anyone: "أرسل نص الخبر الآن لأبدأ، أو ليردّ به أي زميل على هذه الرسالة.",
        reply: "ليردّ أحدكم على هذه الرسالة بنص الخبر لأبدأ.",
      }[by]
    }`,
  sendMedia: "لا مادة تنتظر نصاً. أرسل الصورة أو المقطع ومعه نص الخبر، أو أرسل المادة ثم النص بعدها.",
  tooMany: (max: number): string => `يتسع الطلب الواحد لـ ${max} مواد (صور أو مقاطع)، فلم تُضف هذه المادة.`,
  lateMedia: (jobId: number): string =>
    `وصلت هذه المادة بعد أن بدأ العمل على الطلب #${jobId}، فلم تُضف إليه. أرسلها مع نصها طلباً جديداً إن أردت.`,
  unsupportedKind:
    "هذا النوع من الملفات غير مدعوم. أرسل صورة (JPEG أو PNG أو WebP) أو مقطع فيديو (MP4 أو MOV)، مباشرةً أو كملف.",
  /**
   * Refused at once: Telegram hands a bot no file larger than this. A clip that came as a
   * file can come again as an ordinary video, which Telegram compresses.
   */
  fileTooBig: (limitMb: number, sent?: "clip" | "clipAsFile"): string => {
    const limit = `أكبر من ${limitMb} ميغابايت، وهو أقصى ما يسلّمه تيليجرام للبوت.`;
    if (sent === "clipAsFile") {
      return `هذا المقطع ${limit} أرسله كفيديو عادي لا كملف (تيليجرام يضغطه فيصغر)، أو أرسل مقطعاً أقصر.`;
    }
    if (sent === "clip") return `هذا المقطع ${limit} أرسل مقطعاً أقصر.`;
    return `هذا الملف ${limit} أرسل نسخة أصغر.`;
  },
  filesTooBig: (count: number, limitMb: number): string =>
    `تجاوزتُ ملفات في الألبوم أكبر من ${limitMb} ميغابايت (${count}): هذا أقصى ما يسلّمه تيليجرام للبوت.`,
  filesSkipped: (count: number): string => `تجاوزتُ ملفات ليست صوراً ولا مقاطع (${count}).`,

  // ----- gathering a montage
  gathering: (g: Gathered): string => {
    const came = whatCame(g);
    const answer = g.inGroup === true ? " ردًّا على هذه الرسالة" : "";
    const shown = g.clips + g.pictures > 0;
    const next =
      g.waits === "text" && shown && !g.text
        ? `أرسل نص الخبر${answer} لأبدأ، أو اضغط «${B.beginMontage}» من دون نص.`
        : came.length === 0
          ? `أرسل${answer} المقاطع والصور، ومعها إن شئت موسيقى أو مستند أو نص أو رابط مجلد على Google Drive، على دفعات كما تحب. وحين تكتمل اضغط «${B.beginMontage}».`
          : shown
            ? `أرسل الباقي${answer}، أو اضغط «${B.beginMontage}».`
            : `بقيت المادة المصورة: أرسل${answer} مقطعاً أو صورة على الأقل.`;
    return [`مونتاج #${g.jobId}${came.length === 0 ? "" : ` · وصل: ${came.join("، ")}`}`, next].join("\n");
  },
  /** Something else came long after the last of it: a montage does not wait for ever. */
  gatheringOver: (g: Gathered): string =>
    `لم يعد المونتاج #${g.jobId} ينتظر مواد: مرّ وقت طويل على آخر ما وصله. وصل: ${whatCame(g).join("، ")}. ليبدأ بها اضغط «${B.beginMontage}»، وما ترسله الآن طلب جديد.`,
  // ----- a narration, which comes before its montage
  /** `voices`: how many are saved. Zero: none can be chosen. */
  narrationWhose: (jobId: number, called: string, voices: number): string =>
    voices === 0
      ? `الطلب #${jobId}: طلبتَ تعليقاً صوتياً${called === "" ? "" : ` بصوت «${called}»`}، ولا صوت محفوظ على البوت بعد. يضيفه المسؤول بالأمر /voices. ويمكنك المتابعة من دون تعليق.`
      : called === ""
        ? `الطلب #${jobId}: بأي صوت أقرأ التعليق؟`
        : `الطلب #${jobId}: لا أعرف صوتاً باسم «${called}». اختر من الأصوات المحفوظة.`,
  narrationOff: (jobId: number): string =>
    `الطلب #${jobId}: التعليق الصوتي غير مفعّل على هذا البوت بعد. يمكنك المتابعة من دونه.`,
  narrationScript: (jobId: number, voice: string): string =>
    `الطلب #${jobId}: أرسل النص الذي أقرؤه بصوت ${voice}، رداً على هذه الرسالة.`,
  narrationLong: (jobId: number, chars: number, max: number): string =>
    `الطلب #${jobId}: النص ${chars} حرفاً، وأقصى ما أقرؤه ${max}. أرسل نصاً أقصر رداً على هذه الرسالة.`,
  narrationNames: (jobId: number, names: readonly string[]): string =>
    [
      `الطلب #${jobId}: ${names.length === 1 ? "اسم لا أعرف كيف يُنطق" : "أسماء لا أعرف كيف تُنطق"}، ولن أخمّن:`,
      names.map((name) => `• ${name}`).join("\n"),
      `اكتب ${names.length === 1 ? "الاسم مشكولاً" : "كل اسم مشكولاً في سطر"}، مثل: قَبَاطْيَة. أحفظه لكل الفريق، ولا أسأل عنه مرة أخرى.`,
    ].join("\n\n"),
  narrationMaking: (jobId: number, voice: string): string => `الطلب #${jobId} · أقرأ النص بصوت ${voice}…`,
  /** Under the sound. Telegram takes no more than 1024 characters there. */
  narrationCard: (n: {
    jobId: number;
    voice: string;
    agreed: boolean;
    /** Names of the text that the dictionary said how to read. */
    known: readonly string[];
    /** Names that are read as they are written. */
    asIs: readonly string[];
    /** What of the editor's text is not read. */
    left: readonly string[];
    missing: readonly string[];
    numbers: readonly string[];
    /** Nobody looked for hard names, or for words that are missing. */
    unread: boolean;
    unchecked: boolean;
  }): string => {
    const some = (words: readonly string[]): string =>
      words.length > 6 ? `${words.slice(0, 6).join("، ")} و${words.length - 6} غيرها` : words.join("، ");
    return [
      `التعليق الصوتي للطلب #${n.jobId} · صوت مولّد: ${n.voice}`,
      ...(n.agreed ? [] : ["⚠️ تجربة داخلية: صاحب الصوت لم يوافق على النشر بعد، فلا تنشرها."]),
      ...(n.left.length === 0
        ? []
        : [`⚠️ لم أقرأ من نصك: ${n.left.map((part) => `«${short(part, 90)}»`).join(" و")}`]),
      ...(n.missing.length === 0
        ? []
        : [`⚠️ لم أسمع هذه الكلمات في التسجيل: «${n.missing.join("» و«").slice(0, 160)}»`]),
      ...(n.numbers.length === 0 ? [] : [`⚠️ راجع نطق الأرقام: ${some(n.numbers)}`]),
      ...(n.known.length === 0 ? [] : [`أسماء من القاموس: ${some(n.known)}`]),
      ...(n.asIs.length === 0 ? [] : [`أسماء قُرئت كما هي: ${some(n.asIs)}`]),
      ...(n.unread ? ["لم أستطع فرز أسماء البلدات الآن: انتبه لنطقها."] : []),
      ...(n.unchecked ? ["لم أستطع مطابقة التسجيل مع النص: تأكد أنه كامل."] : []),
      "استمع إليه كاملاً: لا يبدأ المونتاج قبل اعتمادك.\nاسم نُطق خطأً؟ اكتبه مشكولاً، مثل: قَبَاطْيَة. ولتغيير النص ردّ هنا بالنص الجديد كاملاً.",
    ]
      .join("\n")
      .slice(0, 1024);
  },
  narrationApproved: (jobId: number, voice: string): string =>
    `التعليق الصوتي للطلب #${jobId} · صوت مولّد: ${voice}\nاعتُمد، وبدأ المونتاج.`,
  narrationOld: (jobId: number): string => `نسخة سابقة من التعليق الصوتي للطلب #${jobId}.`,
  narrationDeclined: (jobId: number): string => `الطلب #${jobId}: أكمل من دون تعليق صوتي.`,
  narrationFailed: (jobId: number, code: "auth" | "unavailable" | "refused"): string =>
    `الطلب #${jobId}: لم أستطع تسجيل التعليق الصوتي. ${
      code === "auth"
        ? "خدمة الصوت لا تسمح لمفتاح البوت بالقراءة: يفعّل المسؤول صلاحية Text to Speech للمفتاح في ElevenLabs."
        : code === "refused"
          ? "رفضت خدمة الصوت هذا الطلب: قد يكون الصوت حُذف من الحساب. يراجعه المسؤول بالأمر /voices."
          : "خدمة الصوت لا تجيب الآن. حاول بعد قليل."
    }`,
  /** Something more came while the sound waits to be heard. */
  narrationWaits: (jobId: number): string =>
    `أضفته إلى الطلب #${jobId}. يبدأ المونتاج بعد اعتماد التعليق الصوتي.`,
  narrationFirst: "التعليق الصوتي أولاً: استمع إليه واعتمده، أو اختر «بلا تعليق صوتي».",
  narrationStale: "هذا تسجيل قديم. استخدم أزرار أحدث تسجيل.",
  nameLacks: (name: string, letter: string): string =>
    `«${name}»: لم يتضح لي كيف يُنطق حرف «${letter}». ضع حركته، أو السكون إن كان ساكناً، وأعد إرسال الاسم.`,
  namesNotThere: (names: readonly string[]): string =>
    `لا أجد في النص: ${names.join("، ")}. اكتب الاسم كما ورد في النص، مع تشكيله.`,
  namesSaved: (names: readonly string[]): string => `حفظت للفريق كله نطق: ${names.join("، ")}.`,

  // ----- the dictionary and the voices
  /** `names`: each as it is written with its marks, or in the phonetic alphabet. `all`: how many there are. */
  dictionary: (names: readonly { name: string; marked: string; ipa: string }[], all: number): string =>
    [
      names.length === 0 ? "قاموس النطق فارغ." : `قاموس النطق · عدد الأسماء: ${all}`,
      ...(names.length === 0
        ? []
        : [
            names
              .map(({ name, marked, ipa }) => `• ${marked === "" ? `${name} = /${ipa}/` : marked}`)
              .join("\n"),
          ]),
      "للإضافة أو التصحيح: /names ثم الاسم مشكولاً، مثل: /names قَبَاطْيَة\nللحذف: /names حذف قباطية",
    ].join("\n\n"),
  nameHow: "اكتب الاسم مشكولاً بعد الأمر، مثل: /names قَبَاطْيَة",
  nameDeleted: (name: string): string => `حذفت «${name}» من قاموس النطق.`,
  nameUnknown: (name: string): string => `«${name}» ليس في قاموس النطق.`,
  voices: (voices: readonly { name: string; voiceId: string; agreed: boolean }[]): string =>
    [
      voices.length === 0
        ? "لا أصوات محفوظة بعد."
        : voices
            .map(
              ({ name, voiceId, agreed }) =>
                `• ${name} · ${voiceId}\n   ${agreed ? "صاحبه موافق على النشر" : "للتجربة الداخلية فقط: لا موافقة على النشر بعد"}`,
            )
            .join("\n"),
      "لإضافة صوت: /voices الاسم = رقم الصوت في ElevenLabs، مثل:\n/voices مراسل جنين = 21m00Tcm4TlvDq8ikWAM",
      "لا تضف صوت شخص إلا بموافقته. ولا تضغط «وافق على النشر» إلا بعد موافقة صريحة منه.",
    ].join("\n\n"),
  voiceAgrees: (name: string): string => `${name}: وافق على النشر`,
  voiceTakesBack: (name: string): string => `${name}: أوقف النشر`,
  voiceDelete: (name: string): string => `حذف ${name}`,
  voiceSaved: (name: string): string => `حفظت «${name}». يُطلب بعبارة: بصوت ${name}`,
  voiceHow: "اكتبها هكذا: /voices مراسل جنين = رقم الصوت في ElevenLabs",
  voicesPrivate: "الأصوات تُدار في محادثة المسؤول الخاصة مع البوت.",
  // ----- a template's signature
  signatures: (
    templates: readonly { name: string; sound?: number | undefined; ground?: number | undefined }[],
  ): string =>
    [
      ...templates.map(({ name, sound, ground }) =>
        [
          `بصمة «${name}»، وتدخل تلقائياً في كل ما يُصنع بهذا القالب:`,
          `• الصوت: ${sound === undefined ? "لم يُحفظ بعد" : `محفوظ (${sound.toFixed(1)} ث)`}`,
          `• الخلفية المتحركة حين لا تُرسل صورة ولا مقطع: ${ground === undefined ? "خلفية القالب الحمراء" : `محفوظة (${ground.toFixed(1)} ث)`}`,
        ].join("\n"),
      ),
      "لحفظ بصمة أو تغييرها: أرسل الآن ملف الصوت أو الفيديو، كملف حتى لا يضغطه تيليجرام. ما يصل خلال خمس دقائق أحفظه بصمة.",
    ].join("\n\n"),
  signatureShow: (kind: "sound" | "ground", name: string): string =>
    kind === "sound" ? `صوت «${name}»` : `خلفية «${name}»`,
  signatureDelete: (kind: "sound" | "ground"): string => (kind === "sound" ? "حذف الصوت" : "حذف الخلفية"),
  signatureSaved: (kind: "sound" | "ground", name: string, seconds: number): string =>
    kind === "sound"
      ? `حفظت صوت «${name}» (${seconds.toFixed(1)} ث). سيكون في كل «${name}» من الآن.`
      : `حفظت خلفية «${name}» (${seconds.toFixed(1)} ث). ستظهر في كل «${name}» نصه وحده بلا صورة ولا مقطع.`,
  signatureHow: "أرسل /signature ثم ملف الصوت أو الفيديو بعده، أو ردّ على الملف بهذا الأمر.",
  signatureWhose: (names: string[]): string =>
    names.length === 0
      ? "لا قالب على البوت له بصمة."
      : `اكتب بعد الأمر اسم القالب: ${names.map((name) => `/signature ${name}`).join("، ")}`,
  signaturePrivate: "البصمة تُدار في محادثة المسؤول الخاصة مع البوت.",
  signatureUnread: (kind: "sound" | "ground"): string =>
    kind === "sound"
      ? "تعذّرت قراءة ملف الصوت. أرسله من جديد بصيغة WAV أو MP3 أو M4A."
      : "تعذّرت قراءة الفيديو. أرسله من جديد كملف MP4.",
  signatureTooBig: (kind: "sound" | "ground", limitMb: number): string =>
    `${kind === "sound" ? "ملف الصوت" : "الفيديو"} أكبر من ${limitMb} ميغابايت، وهو أقصى ما أحفظه.`,
  signatureLength: (kind: "sound" | "ground", least: number, most: number): string =>
    `طول ${kind === "sound" ? "الصوت" : "الفيديو"} يجب أن يكون بين ${least} ثوانٍ و${most} ثانية.`,
  signatureMissing: "⚠️ بلا مؤثراته الصوتية الثابتة: لم تُحفظ على البوت بعد. يحفظها المسؤول بالأمر /signature.",
  /** With a video whose voice is for trials only. */
  internalTrial: (voice: string): string =>
    `⚠️ تجربة داخلية: «${voice}» لم يوافق صاحبه على النشر بعد. لا تنشر هذا الفيديو.`,
  readingDrive: (jobId: number): string => `مونتاج #${jobId} · أقرأ رابط Google Drive…`,
  montageEmpty: "أرسل مقطعاً أو صورة أولاً.",
  montageFull: (max: number): string => `يتسع المونتاج الواحد لـ ${max} ملفاً، فلم يُضف هذا الملف.`,
  montageHeavy: (limitMb: number): string =>
    `وصلت مواد هذا المونتاج إلى ${size(limitMb * MB)}، وهو أقصى ما يتسع له، فلم يُضف هذا الملف.`,
  montageOnly:
    "الملفات الصوتية والمستندات مكانها المونتاج: أرسل /montage ثم أرسلها مع المقاطع. وإن كان هذا نص خبر فأرسله نصاً في رسالة.",
  driveOff:
    "قراءة Google Drive غير مفعّلة على هذا البوت بعد، ويفعّلها المسؤول. أرسل الملفات هنا مباشرة بعد /montage.",
  /** `account`: whom a folder has to be shared with, when the bot reads Drive in a name of its own. */
  driveTrouble: (
    code: "not_shared" | "locked" | "auth" | "setup" | "unavailable",
    account: string | undefined,
  ): string => {
    switch (code) {
      case "not_shared":
        return account === undefined
          ? "لا أستطيع فتح رابط Google Drive. اجعله مفتوحاً لكل من لديه الرابط، ثم أرسله من جديد."
          : `لا أستطيع فتح رابط Google Drive. شاركه مع ${ltr(account)} (مشاهد)، ثم أرسله من جديد.`;
      case "locked":
        return "صاحب ملفات Google Drive منع تنزيلها. اسمح بالتنزيل من إعداد المشاركة، ثم أرسل الرابط من جديد.";
      case "auth":
      case "setup":
        return "إعداد Google Drive على السيرفر لا يعمل الآن، ويلزمه المسؤول. أرسل الملفات هنا مباشرة.";
      case "unavailable":
        return "لم يُجب Google Drive الآن. أرسل الرابط من جديد بعد قليل.";
    }
  },
  driveEmpty: "لا مقاطع ولا صور ولا أصوات في رابط Google Drive.",
  driveLeft: (left: number): string =>
    `في الرابط أكثر مما يتسع له المونتاج الواحد، فأخذت الأول فالأول بترتيب الأسماء وتركت ${left === 1 ? "ملفاً واحداً" : left === 2 ? "ملفين" : left <= 10 ? `${left} ملفات` : `${left} ملفاً`}.`,

  // ----- a montage: reading it, its stories, and its scenes
  montageStep: (jobId: number, at: MontageStep): string => {
    const far = (done: number, total: number): string => (total > 1 ? ` (${done} من ${total})` : "");
    const now = ((): string => {
      switch (at.step) {
        case "fetching":
          return `أجلب المواد${far(at.done, at.total)}`;
        case "scouting":
          return `أفرز اللقطات · ${Math.floor(Math.min(1, Math.max(0, at.part)) * 100)}٪`;
        case "hearing":
          return `أسمع ما يُقال${far(at.done, at.total)}`;
        case "looking":
          return `أشاهد اللقطات${far(at.done, at.total)}`;
        case "telling":
          return "أكتب القصص";
      }
    })();
    return `مونتاج #${jobId} · ${now}…`;
  },
  /** In place of the name of a file that came without one, by its kind and its place among them. */
  unnamedFile: (kind: "image" | "video" | "audio", place: number): string =>
    `${{ image: "الصورة", video: "المقطع", audio: "الملف الصوتي" }[kind]} ${place}`,
  /** Under the pictures of the shots. */
  sheets: (jobId: number): string => `لقطات المونتاج #${jobId} بأرقامها`,
  stories: (s: StoriesShown): string => {
    const came = [
      ...(s.clips > 0 ? [`${count(s.clips, CLIPS)} (${playerTime(s.footageSec)})`] : []),
      ...(s.pictures > 0 ? [count(s.pictures, PICTURES)] : []),
      ...(s.sounds > 0 ? [count(s.sounds, SOUNDS)] : []),
    ];
    const why = [
      ...(s.weaker.dark > 0 ? [`${s.weaker.dark} معتمة`] : []),
      ...(s.weaker.blurred > 0 ? [`${s.weaker.blurred} غير واضحة`] : []),
      ...(s.weaker.shaky > 0 ? [`${s.weaker.shaky} مهتزة`] : []),
      ...(s.weaker.repeated > 0 ? [`${s.weaker.repeated} مكررة`] : []),
    ];
    const shots = `${count(s.shots, SHOTS)}${s.weaker.all > 0 ? `، منها ${s.weaker.all} أضعف (${why.join("، ")})` : ""}`;
    return [
      [`مونتاج #${s.jobId}${forOutlet(s.outlet)}`, came.join("، "), shots].join(" · "),
      ...s.remarks,
      ...s.stories.map((story, index) =>
        [
          `${B.story(index + 1)}: ${short(story.title, 90)}`,
          `${playerTime(story.seconds)} · ${count(story.scenes, SCENES)} · اللقطات ${story.shots.slice(0, 40).join("، ")}${story.shots.length > 40 ? "…" : ""}`,
          ...(story.summary === "" ? [] : [short(story.summary, 300)]),
        ].join("\n"),
      ),
      s.stories.length > 1
        ? "اختر قصة، أو اكتب ما تريده ردًّا على هذه الرسالة: أقصر، أو تبدأ بلقطة معيّنة، أو بلا لقطة رقمها كذا."
        : "اكتب ما تريد تغييره ردًّا على هذه الرسالة، أو اضغط الزر لتعود القصة كما كُتبت.",
    ].join("\n\n");
  },
  /**
   * What a montage's preview shows, scene by scene, by the numbers a change can name them by.
   * `words`: how much of what is seen and written in each is told, in characters. `source`:
   * what its text was translated from.
   */
  scenes: (
    title: string,
    seconds: number,
    scenes: { no: number; atSec: number; shot: number; seen?: string; text?: string; source?: string }[],
    words = 70,
  ): string =>
    [
      `القصة: ${short(title, 90)} · ${playerTime(seconds)}`,
      ...scenes.map((scene) =>
        [
          scene.no,
          playerTime(scene.atSec),
          `لقطة ${scene.shot}`,
          ...(scene.seen === undefined || words === 0 ? [] : [short(scene.seen, words)]),
          ...(words === 0
            ? []
            : [scene.source, scene.text].flatMap((text) =>
                text === undefined ? [] : [`«${short(text, Math.min(60, words))}»`],
              )),
        ].join(" · "),
      ),
    ].join("\n"),
  /** The text of one scene, where a field of the template would be named. */
  sceneText: (no: number): string => `نص المشهد ${no}`,

  // ----- another language, and what is said in a clip under it
  subtitleStep: (jobId: number, { step, done, total }: SubtitleStep): string => {
    const far = total > 1 ? ` (${done} من ${total})` : "";
    return `الطلب #${jobId} · ${step === "hearing" ? "أسمع ما يُقال" : "أترجم ما قيل"}${far}…`;
  },
  /** One line of the subtitles, where a field of the template would be named. */
  lineText: (no: number): string => `السطر ${no}`,
  subtitlesText: "السبتايتل",
  /** To a clip that came with nothing but the wish for subtitles. */
  noSpeech: (jobId: number): string =>
    `الطلب #${jobId}: لا أسمع كلاماً في المقطع لأكتبه سبتايتل. أرسله مع نص الخبر لأصمّمه.`,
  /** Under the stories of a montage: what becomes of the one that is chosen. */
  storiesBecome: ({ languages = [], subtitles }: { languages?: string[]; subtitles: boolean }): string => {
    const names = languages.map(languageName).join(" و");
    if (names === "") return "سيُكتب على القصة التي تختارها سبتايتل لما يُقال فيها.";
    return `القصة التي تختارها تُترجم إلى ${names}${subtitles ? "، ومعها سبتايتل لما يُقال فيها" : ""}.`;
  },
  storyWorking: (jobId: number, story: number): string => `المونتاج #${jobId} · أجهّز القصة ${story}…`,
  noSpeechInMaterial: (jobId: number): string =>
    `المونتاج #${jobId}: لا أسمع كلاماً في المادة، فأجهّزه بلا سبتايتل.`,
  noSpeechInVideo: "لا أحد يتكلم في المشاهد التي بقيت في الفيديو، فهو بلا سبتايتل.",
  unheardInVideo: (names: string[]): string =>
    `لم يُكتب ما يُقال في: ${nameList(names)}. لا سبتايتل على كلامها.`,
  noSpeechGoesOn: "لا أسمع كلاماً في المقطع، فجهّزته بلا سبتايتل.",
  noEars: (jobId: number): string =>
    `الطلب #${jobId}: كتابة الكلام المنطوق غير مفعّلة على السيرفر. تحتاج مفتاح Gemini أو ElevenLabs، وإضافته عند المسؤول.`,
  clipUnheard: (jobId: number): string =>
    `الطلب #${jobId}: تعذّر سماع ما يُقال في المقطع كاملاً. حاول مرة أخرى.`,
  badTranslation: (jobId: number): string => `الطلب #${jobId}: تعذّرت ترجمة النص. حاول مرة أخرى.`,
  notReviewed: "لم يراجع أحد هذه الترجمة على أصلها. اقرأها قبل الاعتماد.",
  /** The same of words that were translated by themselves. */
  textNotReviewed: "لم يراجع أحد هذه الترجمة على أصلها. اقرأها قبل النشر.",
  /** Below words that were translated by themselves: what a person should look at. */
  textChecks: (language: string, doubts: string[]): string =>
    [`عن الترجمة ${inLanguage(language)}`, ...toCheck(doubts)].join("\n"),
  // ----- the glossary
  noTerms: "القاموس فارغ. لإضافة كلمة اكتب مثلاً: أضف للقاموس بالتركية: الاسم = مقابله.",
  /** The approved words, language by language, in as many messages as they need. */
  termsList: (terms: { source: string; target: string; language: string }[]): string[] => {
    const languages = [...new Set(terms.map(({ language }) => language))];
    const all = languages.map((language) =>
      [
        `القاموس · ${languageName(language)}`,
        ...terms
          .filter((term) => term.language === language)
          .map(({ source, target }) => `${source} = ${target}`),
      ].join("\n"),
    );
    return cutIn(all.join("\n\n"), MESSAGE_PART);
  },
  termsWaiting: (waiting: number, shown: number): string =>
    `ينتظر قرارك ${count(waiting, WORDS)}. هذه أول ${shown}، وتظهر البقية حين تكتب /terms مرة أخرى.`,
  /** To an admin: a word somebody gave, or one that a correction of a request taught. `instead`: what it would replace. */
  termAsked: (term: {
    source: string;
    target: string;
    language: string;
    by?: string;
    jobId?: number;
    instead?: string;
  }): string =>
    [
      `كلمة للقاموس · ${languageName(term.language)}`,
      `«${term.source}» = «${term.target}»`,
      term.jobId === undefined ? `اقترحها: ${short(term.by ?? "")}` : `من تصحيح ترجمة الطلب #${term.jobId}`,
      ...(term.instead === undefined ? [] : [`تحل محل: «${term.instead}»`]),
    ].join("\n"),
  termApproved: (term: { source: string; target: string; language: string }): string =>
    `في القاموس · ${languageName(term.language)}\n«${term.source}» = «${term.target}»`,
  termRefused: (term: { source: string; target: string; language: string }): string =>
    `رُفضت · ${languageName(term.language)}\n«${term.source}» = «${term.target}»`,
  /** In place of a question another admin has answered. */
  termGone: "لم تعد هذه الكلمة تنتظر قراراً.",
  linesMissing: (lines: number): string =>
    `بلا ترجمة: ${count(lines, LINES)}، مكانها «…». اكتب ما يقابلها برقم السطر.`,
  /** What the program has against a translation, for whoever approves it. `source`: the original. */
  translationDoubt: (source: string, problem: TextProblem): string => {
    const of = `«${short(source, 60)}»`;
    switch (problem.code) {
      case "empty":
        return `بلا ترجمة: ${of}`;
      case "figure":
        return `الرقم ${ltr(problem.figure)} في ${of} لا يظهر في الترجمة.`;
      case "term":
        return `«${problem.source}» في القاموس ${ltr(problem.target)}، ولم تُكتب كذلك في ترجمة ${of}.`;
      case "script":
        return `بقيت «${problem.word}» دون ترجمة.`;
      case "not_said":
        return `قد لا يطابق المكتوب ما قيل: ${of}`;
      case "banned":
        return `كلمات لا تستعملها هذه المنصة في ترجمة ${of}: ${guillemets(problem.words)}.`;
      case "long":
        return `أطول من مكانه: ترجمة ${of}.`;
    }
  },
  /** Under the file with every line, where a message had no room for them. */
  linesFile: (jobId: number): string =>
    `كل سطور السبتايتل للطلب #${jobId} مع أصلها. لتصحيح سطر اكتب رقمه ونصه: «السطر 14: …».`,
  srtCaption: (jobId: number, language: string, clip?: number): string =>
    `ملف السبتايتل SRT ${inLanguage(language)}${clip === undefined ? "" : ` · المقطع ${clip}`} · الطلب #${jobId}`,
  /** The posts in the language they were written in first, in as many messages as they take. */
  postsRead: (language: string, posts: string[], doubts: string[]): string[] => {
    const head = `للاطلاع لا للنشر: ما تقوله النصوص السابقة ${inLanguage(language)}`;
    const check = toCheck(doubts);
    const messages: string[] = [];
    for (const part of [head, ...posts, check.join("\n")].flatMap((text) => cutIn(text, MESSAGE_PART))) {
      const last = messages.at(-1);
      if (part === "") continue;
      if (last === undefined || last.length + part.length + 2 > MESSAGE_PART) messages.push(part);
      else messages[messages.length - 1] = `${last}\n\n${part}`;
    }
    return messages;
  },
  /** The same for a request with subtitles, beside one that was approved without. */
  noRoomForSubtitles: "لا تتوفر الآن مساحة على الخادم لنسخة بالسبتايتل. اطلبها بعد انتهاء الطلبات الجارية.",
  /** A request for one more language could not be made. */
  noRoomForLanguage: (language: string): string =>
    `لا تتوفر الآن مساحة على الخادم لنسخة من هذا الطلب ${inLanguage(language)}. اطلبها بعد انتهاء الطلبات الجارية.`,
  nothingToShow: (jobId: number): string =>
    `المونتاج #${jobId}: لم أستطع قراءة أي مقطع أو صورة مما أرسلت. تأكد أن الملفات تعمل عندك وأرسلها من جديد.`,
  unreadFiles: (names: string[]): string => `لم أستطع قراءة: ${nameList(names)}. القصص من الباقي.`,
  leftUnread: (minutes: number, names: string[]): string =>
    `أقرأ حتى ${count(minutes, ["دقيقة واحدة", "دقيقتين", "دقائق", "دقيقة"])} من المقاطع في المونتاج الواحد، فتركت: ${nameList(names)}.`,
  unheard: (names: string[]): string => `لم يُكتب ما يُقال في: ${nameList(names)}. القصص لا تعتمد على كلامها.`,
  documentsCut: (names: string[]): string => `قرأت أول النص فقط من: ${nameList(names)}.`,
  /** To a look asked for while there is no video to give it to. */
  chooseStoryFirst: (jobId: number): string => `اختر قصة للمونتاج #${jobId} أولاً، ثم نغيّر شكلها.`,
  /** A change that cannot be made, twice over, for a reason the editor can do something about. */
  recutRefused: (
    jobId: number,
    { why, shots = 0, maxSec = 0 }: { why: CutFault; shots?: number; maxSec?: number },
  ): string =>
    `المونتاج #${jobId}: ${
      {
        no_shot: `التعديل يحتاج لقطة غير موجودة. اللقطات مرقّمة على الصور من 1 إلى ${shots}: اكتب رقم اللقطة التي تريدها.`,
        too_long: `الفيديو بهذا التعديل أطول من ${playerTime(maxSec)}، وهو أقصى طول له. اطلب معه حذف مشهد أو تقصيره.`,
        nothing_left: "التعديل لا يبقي شيئاً يُعرض: يلزم مشهد واحد على الأقل من ثلاث ثوانٍ.",
        no_room:
          "لا تتوفر الآن مساحة كافية على الخادم لفيديو بهذا الطول. اطلبه أقصر، أو أعد الطلب بعد انتهاء الطلبات الجارية.",
      }[why]
    } الفيديو باقٍ كما هو.`,
  /** Above a preview: part of a change had no ground in the material, or no room. */
  recutPartly: "تركت جزءاً من المطلوب: نص لا يسنده شيء في المادة، أو لا يتسع له وقت المشهد.",
  /** Above a preview: the video is not as long as the editor asked for. */
  otherLength: (sec: number, askedSec: number): string =>
    `طول الفيديو الآن ${playerTime(sec)}، والطول المطلوب ${playerTime(askedSec)}.`,
  /** The video a montage makes does not fit in one file. */
  cutTooLong: (limitMb: number, maxSec?: number): string =>
    `الفيديو أطول من أن يتسع في ملف تحت ${limitMb} ميغابايت، وهو أقصى ما يرسله البوت عبر تيليجرام. ${
      maxSec !== undefined && maxSec >= 1
        ? `اطلب قصة لا تزيد على ${span(maxSec)} ردًّا على هذه الرسالة.`
        : "اطلب قصة أقصر ردًّا على هذه الرسالة."
    }`,

  // ----- understanding and the proposal
  receiptWorking: (jobId: number, outlet?: string): string =>
    `استلمت الطلب #${jobId}${forOutlet(outlet)}. أعمل عليه…`,
  /** Asked before the work begins: nothing in the request says which of the pages it is for. */
  whichOutlet: (jobId: number, inGroup: boolean): string =>
    `الطلب #${jobId}: لأي منصة؟\n${inGroup ? "اضغطوا اسمها، أو ردّوا على هذه الرسالة به." : "اضغط اسمها، أو اكتبه لي."}`,
  /** An answer to that which names none of them. */
  outletNotNamed: (jobId: number, names: string[]): string =>
    `الطلب #${jobId}: لم أعرف المنصة من هذا. المنصات عندي: ${guillemets(names)}.`,
  chooseOutlet: (jobId: number): string => `الطلب #${jobId}: لأي منصة؟ يُعاد بهويتها.`,
  outletGone: "هذه المنصة لم تعد موجودة.",
  /** A request for one more page could not be made. */
  noRoomForOutlet: (name: string): string =>
    `لا تتوفر الآن مساحة على الخادم لنسخة «${short(name, 40)}» من هذا الطلب. اطلبها بعد انتهاء الطلبات الجارية.`,
  /** What is proposed, before anything is rendered. */
  proposal: (design: Design): string =>
    described(
      [`استلمت الطلب #${design.jobId}${forOutlet(design.outlet)}`, `القالب المقترح: «${design.template}»`],
      design,
    ),
  /** The same, as a record of what a preview shows. */
  summary: (design: Design): string =>
    described([`الطلب #${design.jobId}${forOutlet(design.outlet)}`, `القالب: «${design.template}»`], design),
  question: (jobId: number, question: string, inGroup = false): string =>
    `الطلب #${jobId} · سؤال قبل أن أبدأ:\n${short(question, 1000)}\n\n${
      inGroup ? "أجيبوا بالرد على هذه الرسالة." : "أرسل الجواب في رسالة."
    }`,
  chooseTemplate: (jobId: number): string => `الطلب #${jobId} · اختر القالب:`,
  cancelled: (jobId: number): string => `أُلغي الطلب #${jobId}.`,
  /** Said before what follows when an admin acted on a colleague's request. */
  byAdmin: "بطلب من أحد المشرفين:",
  /** The same in a group, where anyone can act on a colleague's request. */
  byMember: (name: string): string => `بطلب من ${short(name, 64)}:`,
  /** In place of a name that is not known. */
  someone: "أحد الأعضاء",
  /** Who writes when an administrator of a group hides who they are. */
  hiddenAdmin: "مشرف الجروب",
  /** Asks one person of a group for their words: by a reply, which is told from talk for sure. */
  toPerson: (name: string, text: string): string => `${name}، ردًّا على هذه الرسالة: ${text}`,
  stale: "هذا الزر لم يعد صالحاً.",
  notYours: "هذا الطلب لزميل آخر.",
  // `ai` is the name of the provider in use: "Claude" unless the settings name another.
  claudeRefused: (jobId: number, ai = "Claude"): string =>
    `الطلب #${jobId}: اعتذر ${ai} عن معالجة هذا النص. عدّل صياغته وأرسله مع الصورة من جديد.`,
  montageRefused: (jobId: number, ai = "Claude"): string =>
    `المونتاج #${jobId}: اعتذر ${ai} عن العمل على هذه المادة. غيّر النص أو المقاطع وأرسلها من جديد.`,
  claudeUnavailable: (jobId: number, ai = "Claude"): string =>
    `الطلب #${jobId}: تعذّر الوصول إلى ${ai} الآن. حاول بعد قليل.`,
  /**
   * A provider is out of order: its credit is used up, its key refused, or it cannot be
   * reached. `instead`: who does its work meanwhile, when someone does.
   */
  adminProvider: (
    why: "auth" | "credit" | "unavailable" | "refused" | "bad_output",
    name: string,
    instead?: string,
  ): string => {
    const wrong =
      why === "credit"
        ? `نفد رصيد ${name}`
        : why === "auth"
          ? `مفتاح ${name} مرفوض (غير صالح أو بلا صلاحية)`
          : `تعذّر الوصول إلى ${name}`;
    const then =
      instead !== undefined
        ? `الطلبات تُنفَّذ الآن عند ${instead}، ولا يتوقف شيء.`
        : "الطلبات متوقفة حتى يُعالَج ذلك.";
    return `تنبيه للمسؤولين: ${wrong}. ${then}`;
  },
  // ----- who does the steps, and what they cost
  aiStep: (step: AiStep): string =>
    ({
      understand: "فهم الطلب",
      edit: "التعديل بالكلام",
      texts: "نصوص الشبكات",
      design: "التصميم الجديد",
      chat: "المحادثة",
      listen: "سماع الكلام",
      footage: "وصف اللقطات",
      story: "كتابة القصص",
      recut: "تعديل المونتاج",
      translate: "الترجمة",
      review: "مراجعة الترجمة",
    })[step],
  aiPreset: (preset: AiPreset | undefined, chosen: boolean): string => {
    const name =
      preset === undefined
        ? "كما في إعداد السيرفر"
        : { cheap: "الأوفر", balanced: "المتوازن", strong: "الأقوى" }[preset];
    return chosen ? `✓ ${name}` : name;
  },
  aiChosen: "تم. يسري من الطلب القادم.",
  aiCard: (card: {
    preset: AiPreset | undefined;
    doers: { name: string; model: string; steps: AiStep[]; price?: { input: number; output: number } }[];
    fallback?: { name: string; model: string };
    today: { usd: number; unpriced: number };
    month: { usd: number; unpriced: number };
  }): string => {
    const dollars = (usd: number): string => `$${usd.toFixed(2)}`;
    const spent = (label: string, { usd, unpriced }: { usd: number; unpriced: number }): string =>
      `${label}: ${ltr(dollars(usd))}${unpriced > 0 ? ` (عدا ${unpriced} من الأسئلة بلا سعر معروف)` : ""}`;
    return [
      `من يشغّل الذكاء: ${M.aiPreset(card.preset, false)}`,
      ...card.doers.map((doer) => {
        const price =
          doer.price === undefined
            ? "سعره غير معروف"
            : `لكل مليون: ${ltr(dollars(doer.price.input))} قراءة، ${ltr(dollars(doer.price.output))} كتابة`;
        return `${doer.name} · ${ltr(doer.model)}\n${price}\n${doer.steps.map(M.aiStep).join("، ")}`;
      }),
      card.fallback === undefined
        ? "لا بديل إن تعطّل: أضف مفتاح مزوّد آخر ليحلّ مكانه."
        : `إن تعطّل: ${card.fallback.name} · ${ltr(card.fallback.model)}`,
      `الكلفة\n${spent("اليوم", card.today)}\n${spent("هذا الشهر", card.month)}`,
    ].join("\n\n");
  },
  /** `index` counts the request's files from one, in the order they were sent. */
  mediaProblem(
    code: "corrupt" | "unsupported" | "too_large",
    index: number,
    kind: "image" | "video" = "image",
  ): string {
    if (kind === "video") {
      switch (code) {
        case "corrupt":
          return `تعذّرت قراءة المقطع رقم ${index}: الملف تالف أو غير مكتمل. أرسله من جديد مع النص.`;
        case "unsupported":
          return `المقطع رقم ${index} بصيغة غير مدعومة. أرسله بصيغة MP4 أو MOV مع النص.`;
        case "too_large":
          return `المقطع رقم ${index} أكبر مما يُعالَج. أرسل نسخة أقصر أو بأبعاد أصغر مع النص.`;
      }
    }
    switch (code) {
      case "corrupt":
        return `تعذّرت قراءة الصورة رقم ${index}: الملف تالف أو غير مكتمل. أرسلها من جديد مع النص.`;
      case "unsupported":
        return `الصورة رقم ${index} بصيغة غير مدعومة. أرسلها بصيغة JPEG أو PNG أو WebP مع النص.`;
      case "too_large":
        return `الصورة رقم ${index} أكبر مما يُعالَج. أرسل نسخة بأبعاد أصغر مع النص.`;
    }
  },
  tooBig: (jobId: number): string =>
    `الطلب #${jobId}: أحد الملفات أكبر مما يتيحه تيليجرام للتنزيل. أرسل نسخة أصغر مع النص.`,
  failed: {
    download: (jobId: number): string => `الطلب #${jobId}: تعذّر تنزيل الملفات من تيليجرام.`,
    drive: (jobId: number): string => `المونتاج #${jobId}: تعذّر جلب الملفات من Google Drive الآن.`,
    understanding: (jobId: number): string => `الطلب #${jobId}: تعذّر تجهيز الاقتراح.`,
    preview: (jobId: number): string => `الطلب #${jobId}: تعذّر تجهيز المعاينة.`,
    edit: (jobId: number): string =>
      `الطلب #${jobId}: تعذّر تطبيق التعديل، والتصميم باقٍ كما هو. أعد صياغة التعديل وأرسله.`,
    final: (jobId: number): string => `الطلب #${jobId}: تعذّر الإخراج النهائي.`,
    delivery: (jobId: number): string =>
      `الطلب #${jobId}: تعذّر إكمال إرسال الملفات. ما وصل منها سليم، والزر يرسل الباقي.`,
  },

  // ----- the disk
  noRoom:
    "لا تتوفر الآن مساحة كافية لهذا الطلب على الخادم. أعد إرساله بعد انتهاء الطلبات الجارية، وإن تكرر فأخبر المسؤول.",
  diskFull: "مساحة التخزين على الخادم شبه ممتلئة، فلا أستطيع استلام طلبات جديدة الآن. أُبلغ المسؤولون.",
  diskFullAdmins: (freeBytes: number, minFreeBytes: number): string =>
    `تنبيه: المساحة الحرة على قرص البيانات ${size(freeBytes)}، وهي دون الحد الأدنى ${size(minFreeBytes)}. توقّف استلام الطلبات الجديدة إلى أن تتوفر مساحة.`,

  // ----- the commands
  /** What Telegram's menu says beside each command. */
  commands: {
    start: "بدء الاستخدام",
    help: "شرح الاستخدام",
    montage: "فيديو واحد من عدة مقاطع وصور",
    names: "قاموس نطق أسماء البلدات",
    voices: "أصوات التعليق الصوتي",
    signature: "بصمة «عاجل»: صوته وخلفيته",
    templates: "القوالب المتاحة",
    status: "الطلبات الجارية",
    history: "آخر طلباتي",
    placeHistory: "آخر الطلبات هنا",
    cancel: "إلغاء طلب جارٍ",
    link: "ربط الجروب بنمط (لمشرفي البوت)",
    groups: "الجروبات المربوطة",
    users: "المصرّح لهم",
    ai: "من يشغّل الذكاء وكلفته",
    deltemplate: "حذف قالب من قوالب الفريق",
    outlets: "المنصات وهوياتها",
    terms: "قاموس الترجمة",
  },
  /**
   * Under a template's picture. Telegram takes a caption of 1024 characters. A template
   * the team saved is marked as the team's.
   */
  templateCaption: (name: string, description: string, team = false): string => {
    const mark = team ? `\n${TEAM_TEMPLATE}` : "";
    const room = 1024 - mark.length;
    const caption = `«${name}» — ${description}`;
    return `${caption.length > room ? `${caption.slice(0, room - 1)}…` : caption}${mark}`;
  },
  teamTemplate: TEAM_TEMPLATE,
  typeTemplateName: (jobId: number): string =>
    `اكتب اسماً لقالب الطلب #${jobId} في رسالة (حتى 40 حرفاً). يظهر به لكل الفريق في قائمة القوالب.`,
  templateSaved: (name: string): string =>
    `حُفظ القالب «${name}». صار متاحاً لكل الفريق: في زر «قالب آخر» وفي /templates.`,
  templateNameEmpty: "الاسم فارغ. اكتب اسماً للقالب في رسالة.",
  templateNameLong: (max: number): string => `الاسم أطول من ${max} حرفاً. اكتب اسماً أقصر.`,
  templateNameTaken: (name: string): string => `يوجد قالب باسم «${short(name, 40)}». اكتب اسماً آخر.`,
  noStyleToSave: (jobId: number): string => `لم يعد في الطلب #${jobId} نمط ينتظر الحفظ.`,
  // ----- /deltemplate
  noTeamTemplates: "لا قوالب محفوظة للفريق.",
  chooseTemplateToDelete: "أيّ قالب من قوالب الفريق تريد حذفه؟",
  confirmDeleteTemplate: (name: string): string => `حذف القالب «${name}»؟`,
  templateDeleted: (name: string): string => `حُذف القالب «${name}». لم يعد متاحاً لأحد.`,
  templateInUse: (name: string, jobs: number): string =>
    `القالب «${name}» مستخدم في ${jobs === 1 ? "طلب واحد لم ينتهِ" : `${jobs} طلبات لم تنتهِ`} (العدد: ${jobs}). احذفه بعد انتهائها.`,
  /** In /history, in place of the name of a template that no longer exists. */
  templateGone: "قالب محذوف",
  /** To a press of [إعادة فتح] on a request whose template was deleted since. */
  reopenTemplateGone: "حُذف القالب الذي صُنع به هذا الطلب، فلا يمكن فتحه من جديد. أرسله طلباً جديداً.",
  /** In /history, the template of a request made in a style of its own. */
  ownStyle: "نمط خاص",
  templateSaveFailed: (jobId: number): string =>
    `الطلب #${jobId}: تعذّر حفظ النمط كقالب. حاول مرة أخرى بالزر نفسه.`,
  noTemplates: "لا قوالب متاحة الآن.",
  /** Where a job stands, in a list. Worded for whoever reads the list: the owner or an admin. */
  state: {
    collecting: "أستلم المواد",
    understanding: "أقرأ الطلب",
    asking: "بانتظار الإجابة عن سؤال",
    proposed: "بانتظار القرار على المقترح",
    preview_queued: "ينتظر دوره للمعاينة",
    previewing: "أجهّز المعاينة",
    preview_ready: "المعاينة جاهزة بانتظار الاعتماد",
    editing: "أطبّق التعديل",
    designing: "يُصمَّم",
    final_queued: "ينتظر دوره للإخراج النهائي",
    rendering_final: "الإخراج النهائي",
    delivering: "أرسل الملفات",
    delivered: "سُلّم",
    failed: "تعذّر",
    cancelled: "أُلغي",
    expired: "انتهت مهلته",
  } satisfies Record<JobState, string>,
  noRunning: "لا طلبات جارية الآن.",
  statusHead: "الطلبات الجارية:",
  /**
   * `place` counts from one among the jobs waiting for a render; `owner` is given in an admin's
   * list and in a group's, and `group` where the list is not that group's own.
   */
  statusLine: (line: {
    jobId: number;
    state: JobState;
    place?: number;
    owner?: string;
    group?: string;
  }): string =>
    [
      `#${line.jobId}`,
      ...(line.owner === undefined ? [] : [short(line.owner)]),
      ...(line.group === undefined ? [] : [M.inGroup(line.group)]),
      M.state[line.state],
      ...(line.place === undefined ? [] : [`${ordinal(line.place)} في الطابور`]),
    ].join(" · "),
  /** Beside a request in a private list: the group it is made in. */
  inGroup: (title: string): string => `جروب «${short(title)}»`,
  /** In place of the name of a group that is not linked any more. */
  groupGone: "لم يعد مربوطًا",
  andMore: (hidden: number): string => `… و${hidden} أخرى`,
  noHistory: "لا طلبات سابقة بعد.",
  historyHead: "آخر طلباتك:",
  placeHistoryHead: "آخر الطلبات هنا:",
  historyLine: (line: {
    jobId: number;
    state: JobState;
    date: string;
    template?: string;
    owner?: string;
    group?: string;
  }): string =>
    [
      `#${line.jobId}`,
      ...(line.owner === undefined ? [] : [short(line.owner)]),
      ...(line.group === undefined ? [] : [M.inGroup(line.group)]),
      line.template === undefined ? "—" : `«${line.template}»`,
      M.state[line.state],
      line.date,
    ].join(" · "),
  reopenButton: (jobId: number): string => `${B.reopen} #${jobId}`,
  cancelButton: (jobId: number): string => `${B.cancel} #${jobId}`,
  chooseCancel: "أيّ طلب تريد إلغاءه؟",
  nothingToCancel: "لا طلب جارٍ لإلغائه.",
  mediaGone: "حُذفت مواد هذا الطلب بعد انتهاء مدة حفظها، فلا يمكن فتحه من جديد. أرسله طلباً جديداً.",

  // ----- the permanent archive: a job whose media is no longer on the disk is fetched from it
  fetching: (jobId: number): string => `الطلب #${jobId} · أجلب مواده من الأرشيف…`,
  fetched: (jobId: number): string => `الطلب #${jobId} · عادت مواده من الأرشيف.`,
  fetchFailed: (jobId: number): string =>
    `الطلب #${jobId}: تعذّر جلب مواده من الأرشيف الآن. حاول مرة أخرى بعد قليل.`,
  fetchNoRoom: (jobId: number): string =>
    `الطلب #${jobId}: لا تتسع مساحة التخزين الآن لمواده. حاول لاحقاً، أو أخبر المشرف.`,

  // ----- the finals
  finalWorking: (jobId: number): string => `الطلب #${jobId} · اعتُمد · أجهّز الملفات النهائية…`,
  /** `ahead` counts the jobs that will be rendered before this one. */
  finalQueued: (jobId: number, ahead: number): string =>
    ahead > 0
      ? `الطلب #${jobId} · اعتُمد · في قائمة الانتظار · قبله ${ahead}`
      : `الطلب #${jobId} · اعتُمد · في قائمة الانتظار · دوره التالي`,
  /**
   * How far the finals have come. Without `part`, `done` files of `total` are finished; with
   * it (0 to 1), the file in hand is named and how far it has come: a clip takes long.
   */
  finalProgress: (jobId: number, done: number, total: number, part?: number): string =>
    part === undefined
      ? `الطلب #${jobId} · الإخراج النهائي ${done}/${total}`
      : `الطلب #${jobId} · الإخراج النهائي ${Math.min(done + 1, total)}/${total} · ${Math.floor(Math.min(1, Math.max(0, part)) * 100)}٪`,
  /** A final clip was held under what Telegram lets a bot send. */
  fileLimited: (limitMb: number): string =>
    `ملاحظة: ضُغط الفيديو ليبقى تحت ${limitMb} ميغابايت، وهو أقصى ما يرسله البوت عبر تيليجرام، فجودته أقل مما يتيحه الأصل. يُرفع هذا الحد بتشغيل خادم Bot API محلي على السيرفر.`,
  /** No file under the limit can hold the clip at a quality worth sending. */
  /**
   * No file under the limit can hold the clip at a quality worth sending. `maxSec` is the
   * longest clip the limit takes, where the renderer said it.
   */
  clipTooLong: (jobId: number, limitMb: number, maxSec?: number): string =>
    `الطلب #${jobId}: المقطع أطول من أن يُخرَج في ملف تحت ${limitMb} ميغابايت، وهو أقصى ما يرسله البوت عبر تيليجرام. ${
      maxSec !== undefined && maxSec >= 1
        ? `أرسل مقطعاً لا يزيد طوله على ${span(maxSec)} مع النص.`
        : "أرسل مقطعاً أقصر مع النص."
    }`,
  delivering: (jobId: number): string => `الطلب #${jobId} · أرسل الملفات…`,
  delivered: (
    jobId: number,
    files: number,
    { approvedBy, outlet }: { approvedBy?: string | undefined; outlet?: string | undefined } = {},
  ): string =>
    [
      `✅ الطلب #${jobId}${forOutlet(outlet)}`,
      `سُلّم: ${fileCount(files)}`,
      ...(approvedBy === undefined ? [] : [`اعتمده: ${short(approvedBy, 64)}`]),
    ].join(" · "),
  /** Under one delivered file. `slide` counts from one, and is given for albums only. */
  fileCaption: (
    jobId: number,
    size: string,
    { slide, outlet }: { slide?: number; outlet?: string | undefined } = {},
  ): string => `#${jobId} · ${size}${slide === undefined ? "" : ` · شريحة ${slide}`}${forOutlet(outlet)}`,
  /** The button under a platform's text: where it goes and how long it is there. */
  platformButton: (name: string, count: number, max: number, outlet?: string): string =>
    `${name} · ${count > max ? "⚠️ " : ""}${count}/${max}${forOutlet(outlet)}`,
  textsWorking: (jobId: number): string => `الطلب #${jobId} · أكتب نصوص الشبكات…`,
  textsFailed: (jobId: number): string => `الطلب #${jobId}: الملفات وصلت، لكن تعذّرت كتابة نصوص الشبكات كلها.`,
  /** Below the posts: words the page never uses stayed in them after a second writing. */
  postsBanned: (jobId: number, words: string[]): string =>
    `⚠️ الطلب #${jobId}: في نصوص الشبكات كلمات لا تستعملها هذه المنصة: ${guillemets(words)}. عدّلها قبل النشر.`,

  // ----- the preview and edits
  previewWorking: (jobId: number): string => `الطلب #${jobId} · أجهّز المعاينة…`,
  /**
   * While the moving preview of a clip is made, `part` from 0 to 1. `shown`: the design's
   * stills are in the chat already, below this. `clip` of `clips` when there are several.
   */
  previewProgress: (
    jobId: number,
    part: number,
    at: { shown: boolean; clip?: number; clips?: number },
  ): string => {
    const which = at.clip === undefined || at.clips === undefined ? "" : ` ${at.clip}/${at.clips}`;
    const far = `${Math.floor(Math.min(1, Math.max(0, part)) * 100)}٪`;
    return at.shown
      ? [
          `الطلب #${jobId} · التصميم جاهز بالأسفل، وأجهّز الفيديو${which} · ${far}`,
          "تريد تعديلًا؟ اكتبه الآن ردًّا على الصورة، دون انتظار الفيديو.",
        ].join("\n")
      : `الطلب #${jobId} · أجهّز الفيديو${which} · ${far}`;
  },
  /** `ahead` counts the jobs that will be rendered before this one. */
  previewQueued: (jobId: number, ahead: number): string =>
    ahead > 0
      ? `الطلب #${jobId} في قائمة الانتظار · قبله ${ahead}`
      : `الطلب #${jobId} في قائمة الانتظار · دوره التالي`,
  preview: (jobId: number, notes: string[], outlet?: string): string =>
    [`معاينة سريعة · الطلب #${jobId}${forOutlet(outlet)}`, ...notes].join("\n"),
  /** Above a preview: what the design has against what its page holds to. */
  outletNotice: (notice: OutletNotice): string => {
    switch (notice.code) {
      case "banned":
        return `⚠️ كلمات لا تستعملها هذه المنصة ما زالت في النص: ${guillemets(notice.words)}.`;
      case "long":
        return `⚠️ العنوان ${count(notice.chars, LETTERS)}، وحدّ هذه المنصة ${notice.max}.`;
      case "source":
        return "⚠️ لا مصدر على التصميم، وهذه المنصة تشترط ذكره. اكتب لي المصدر لأضيفه.";
      case "length":
        return `⚠️ مدة الفيديو ${playerTime(notice.sec)}، وحدّ هذه المنصة ${playerTime(notice.max)}.`;
      case "translated":
        return `النص مترجم إلى ${languageName(notice.language)}. راجع الترجمة قبل الاعتماد.`;
    }
  },
  // ----- adding and changing a page
  /** The list of /outlets. */
  outlets: (names: string[]): string =>
    [
      names.length === 1 ? "منصة واحدة:" : `المنصات (${names.length}):`,
      ...names.map((name) => `• ${name}`),
      "اضغط على منصة لترى هويتها أو تعدّلها أو تحذفها.",
    ].join("\n"),
  /** What is known of one page. */
  outletDetails: (profile: OutletProfile, names: IdentityNames): string => {
    const lines = [...identityLines(profile, names).values()];
    return [
      `منصة «${profile.name}»`,
      ...lines,
      ...(lines.length > 1 ? [] : ["ما عدا ذلك كما يعمل البوت للجميع: هويته وقوالبه ولغته."]),
    ].join("\n");
  },
  /** `groups`: how many groups and topics belong to the page. */
  confirmDeleteOutlet: (name: string, groups: number): string =>
    [
      `حذف المنصة «${name}»؟ الطلبات التي بدأت بها تكمل بهويتها.`,
      ...(groups > 0 ? [`مربوط بها ${count(groups, GROUPS)}: سيُسأل فيها عن المنصة عند كل طلب.`] : []),
    ].join("\n"),
  outletDeleted: (name: string): string => `حُذفت المنصة «${name}».`,
  lastOutlet: "هذه المنصة الوحيدة، فلا تُحذف. أضف غيرها أولاً.",
  /** The session is open. `name` is the page that is changed; without it the page is new. */
  outletOpened: (name?: string): string =>
    name === undefined
      ? [
          "منصة جديدة. ابعث لي هنا ما عندك منها، بأي ترتيب:",
          "• الشعار، والأفضل ملف PNG بخلفية شفافة أو SVG",
          "• ملف الخط (TTF أو OTF) إن كان لها خط خاص",
          "• من 5 إلى 10 صور لمنشورات سابقة: أقرأ منها الألوان وطريقة الكتابة",
          "• بالكلام: اسمها وألوانها ولغتها، وكل ما تلتزم به أو لا تنشره",
          "ثم أجهّز لك عيّنة بهويتها لتعتمدها أو تعدّلها. وإن جاءك خبر في الأثناء فاضغط «أكملها لاحقاً» ثم ابعثه.",
        ].join("\n")
      : `تعديل منصة «${name}». اكتب لي ما تريد تغييره، أو ابعث شعاراً أو خطاً جديداً. ما لا تذكره يبقى كما هو.`,
  /** What has come so far, in place of the one before it. */
  outletGathered: (has: { pictures: number; fonts: string[]; documents: number; words: boolean }): string =>
    [
      `وصلني: ${[
        ...(has.pictures > 0 ? [count(has.pictures, PICTURES)] : []),
        ...(has.fonts.length > 0 ? [`${count(has.fonts.length, FONTS)} (${nameList(has.fonts)})`] : []),
        ...(has.documents > 0 ? [count(has.documents, DOCUMENTS)] : []),
        ...(has.words ? ["كلامك عنها"] : []),
      ].join("، ")}.`,
      "ابعث ما بقي، أو اضغط «جهّز الهوية».",
    ].join("\n"),
  outletEmpty: "لم يصلني شيء عن المنصة بعد. ابعث شعارها أو صوراً من منشوراتها، أو اكتب لي عنها.",
  outletWorking: "أقرأ ما أرسلته وأجهّز عيّنة بهوية المنصة…",
  /** Between what the admin said and what was read off the files. */
  outletInferred: "استنتجته من الملفات، راجعه:",
  /** What was understood of a page, beside its sample. `said` names the parts the admin stated. */
  outletCard: (
    card: {
      profile: OutletProfile;
      nameless: boolean;
      said: OutletPart[];
      notices: string[];
      lacks: string[];
      remarks: string[];
      change: boolean;
    },
    names: IdentityNames,
  ): string => {
    const lines = identityLines(card.profile, names);
    if (card.nameless) lines.delete("name");
    const mine = [...lines].filter(([part]) => card.said.includes(part)).map(([, line]) => line);
    const read = [...lines].filter(([part]) => !card.said.includes(part)).map(([, line]) => line);
    const before = card.change ? "بقية الهوية كما هي الآن:" : M.outletInferred;
    const parts = [
      card.nameless ? "هوية المنصة" : `هوية «${card.profile.name}»`,
      ...(mine.length > 0 ? [`قلتَه لي:\n${mine.join("\n")}`] : []),
      ...(read.length > 0 ? [`${before}\n${read.join("\n")}`] : []),
      ...(card.notices.length > 0 ? [card.notices.join("\n")] : []),
      ...(card.remarks.length > 0 ? [card.remarks.map((remark) => `❔ ${remark}`).join("\n")] : []),
      card.lacks.length > 0
        ? card.lacks.join("\n")
        : "لتغيير أي شيء اكتبه لي، أو ابعث الملف ردّاً على هذه الرسالة، وأعيد العيّنة. وإن أعجبتك اعتمدها.",
    ];
    const text = parts.join("\n\n");
    return text.length > 4000 ? `${text.slice(0, 3999)}…` : text;
  },
  /** Why a page cannot be added yet. */
  outletLacks: (lack: Lack): string => {
    switch (lack) {
      case "name":
        return "ينقص اسم المنصة: اكتبه لي.";
      case "taken":
        return "يوجد منصة أخرى بهذا الاسم. اكتب لي اسماً مختلفاً، أو ألغِ وعدّل تلك.";
      case "logo":
        return "ينقص الشعار وحده في صورة: ابعثه ملفاً، والأفضل PNG بخلفية شفافة أو SVG.";
    }
  },
  outletKitNotice: (notice: KitNotice): string => {
    const named = (name: string | null): string => (name === null ? "" : ` «${short(name, 48)}»`);
    switch (notice.code) {
      case "logo_solid":
        return "⚠️ الشعار بلا خلفية شفافة، فتظهر خلفيته على التصميم. الأفضل ملف PNG شفاف أو SVG.";
      case "logo_small":
        return `⚠️ الشعار صغير (${ltr(`${notice.width}×${notice.height}`)}) فقد لا يكون حاداً. ابعث نسخة أكبر إن وُجدت.`;
      case "logo_white":
        return "الشعار داكن، فصنعتُ منه نسخة بيضاء للتصاميم الداكنة. إن كان له نسخة فاتحة خاصة فابعثها.";
      case "logo_black":
        return "الشعار فاتح، فصنعتُ منه نسخة سوداء للأرضيات الفاتحة. إن كان له نسخة داكنة خاصة فابعثها.";
      case "logo_dark":
        return "⚠️ الشعار داكن وقد لا يظهر على التصاميم الداكنة. ابعث نسخة فاتحة منه إن وُجدت.";
      case "font_broken":
        return `⚠️ الملف${named(notice.name)} ليس خطاً أستطيع قراءته، فلم أستعمله. ابعثه TTF أو OTF.`;
      case "font_lacks": {
        const letters = { arabic: "العربية", latin: "اللاتينية", turkish: "التركية" }[notice.letters];
        return `⚠️ الخط «${short(notice.family, 40)}» بلا حروف ${letters}: أرسمها بخط الهوية الأساسية. إن كان له ملف بها فابعثه.`;
      }
      case "picture_broken":
        return `⚠️ صورة${named(notice.name)} لم أستطع فتحها، فلم أستعملها.`;
      case "file_lost":
        return `⚠️ لم أستطع جلب الملف${named(notice.name)} من تيليجرام، فلم أستعمله. ابعثه مرة أخرى.`;
      case "colors":
        return `عدّلتُ ما لا يُقرأ فوق لونه: ${notice.names.map((name) => TEXT_COLORS[name]).join("، ")}.`;
      case "alias_taken":
        return `⚠️ أسماء تخص منصة أخرى، فلم أضفها: ${guillemets(notice.names.map((name) => short(name, 40)))}.`;
    }
  },
  outletFileUnknown:
    "لا أقرأ هذا النوع في هوية المنصة. ابعث صوراً (شعار أو لقطات من منشوراتها) أو ملف خط TTF أو OTF أو نصاً. وإن كان طلباً عادياً فاضغط «أكملها لاحقاً» أولاً ثم ابعثه.",
  outletAside:
    "حفظتُ ما وصلني من المنصة. ما تبعثه الآن طلبات عادية، وتكمل المنصة بالزر أو من /outlets متى شئت.",
  outletNoLinks: "لا أفتح الروابط في هوية المنصة: ابعث الملفات أو صوراً من المنشورات هنا.",
  outletFileTooBig: (limitMb: number): string => `هذا الملف أكبر من ${limitMb} ميغابايت. ابعث نسخة أصغر منه.`,
  outletFull: (max: number): string =>
    `وصل عدد الملفات إلى ${max}، وهذا يكفي لقراءة الهوية. اضغط «جهّز الهوية».`,
  outletNotDrawn: "لم أستطع رسم العيّنة الآن. كل ما أرسلته محفوظ: اضغط «إعادة المحاولة».",
  outletModelDown: (ai = "Claude"): string => `لم يُجب ${ai} الآن. كل ما أرسلته محفوظ: اضغط «إعادة المحاولة».`,
  /** To a word that approves while there is no sample to approve. */
  outletNoSample: "لا عيّنة جاهزة لاعتمادها بعد.",
  outletCancelled: "أُلغيت، ولم يتغيّر شيء في المنصات.",
  outletAdded: (name: string): string =>
    `✅ أُضيفت المنصة «${name}». من الآن سمِّها في الطلب («لـ${name}») فيُعمل بهويتها، أو اربط بها جروباً بـ /link.`,
  outletChanged: (name: string): string =>
    `✅ عُدّلت هوية «${name}». الطلبات الجديدة بها، وما بدأ قبلها يكمل بالهوية السابقة.`,
  /** To an admin who begins a page while another is not finished. */
  outletUnfinished: (name?: string): string =>
    `عندك ${name === undefined ? "منصة جديدة لم تكتمل" : `تعديل لم يكتمل على «${short(name, 40)}»`}. أكمله أو ألغه أولاً.`,
  /** Under the moving preview of a clip. `slide` counts from one, and is given for albums only. */
  previewClip: (jobId: number, slide?: number): string =>
    [
      `معاينة الحركة · الطلب #${jobId}${slide === undefined ? "" : ` · شريحة ${slide}`}`,
      "الملفات النهائية بكل المقاسات تصل بعد الاعتماد.",
    ].join("\n"),
  /** Under one picture of several. `slide` counts from one, and is given for albums only. */
  pictureLabel: (size: string, slide?: number): string =>
    slide === undefined ? size : `${size} · شريحة ${slide}`,
  sendAsFile: "للحصول على أعلى جودة أرسلها كملف",
  lowResFile: "الصورة أصغر من المقاس المنشور، فقد تبدو أقل حدّة.",
  shortened: "اختُصر النص ليتسع في التصميم.",
  overflow: (label: string, size: string): string =>
    `«${label}» أطول من أن يتسع في مقاس ${size}. اختصره أو احذف المقاس، بالرد على هذه الرسالة.`,
  missingGlyphs: (label: string, characters: string[]): string =>
    `في «${label}» أحرف لا يرسمها خط الهوية: ${characters.join(" ")}. عدّل النص بالرد على هذه الرسالة.`,
  typeEdit: (jobId: number): string => `اكتب التعديل المطلوب على الطلب #${jobId} في رسالة.`,
  editWorking: (jobId: number): string => `الطلب #${jobId} · أطبّق التعديل…`,
  editQuestion: (jobId: number, question: string): string => `الطلب #${jobId}: ${short(question, 1000)}`,
  editNoChange: (jobId: number): string =>
    `الطلب #${jobId}: لم يغيّر هذا التعديل شيئاً في التصميم. أعد صياغته وأرسله.`,
  editRefused: (jobId: number, ai = "Claude"): string =>
    `الطلب #${jobId}: اعتذر ${ai} عن تطبيق هذا التعديل، والتصميم باقٍ كما هو. أعد صياغته وأرسله.`,
  typeStyle: (jobId: number): string =>
    `صِف النمط الجديد للطلب #${jobId} في رسالة، أو أرسل صورة مرجعية تريد تصميماً على غرارها (ومعها وصف إن شئت).`,
  /** Under the working line, when a picture was taken as the reference. */
  styleFromPicture: "أخذت الصورة مرجعاً للنمط، وليست طلباً جديداً.",
  styleNeedsPicture: "المرجع صورة لا مقطع فيديو. أرسل صورة، أو صِف النمط المطلوب بالكلمات.",
  referenceUnreadable: "تعذّرت قراءة هذه الصورة. أرسل صورة أخرى، أو صِف النمط المطلوب بالكلمات.",
  referenceTooBig: (limitMb: number): string =>
    `هذه الصورة أكبر من ${limitMb} ميغابايت. أرسل نسخة أصغر، أو صِف النمط المطلوب بالكلمات.`,
  /** The answer to a button of a request that is being designed. */
  designingNow: "التصميم جارٍ… انتظر المعاينة.",
  designWorking: (jobId: number): string => `الطلب #${jobId} · أصمّم المطلوب… قد يستغرق ذلك بضع دقائق.`,
  /** `round` counts the corrections from one. */
  designRound: (jobId: number, round: number, rounds: number): string =>
    `الطلب #${jobId} · أراجع التصميم وأصحّحه (${round} من ${rounds})…`,
  /** Names the button that asks again: a message without it would begin nothing. */
  designFailed: (jobId: number, kind: "style" | "change"): string =>
    `الطلب #${jobId}: لم أصل إلى تصميم سليم لهذا الطلب، والتصميم باقٍ كما هو. اضغط [${
      kind === "style" ? B.newStyle : B.edit
    }] وصِف المطلوب بطريقة أخرى.`,
  designStopped: (jobId: number): string => `الطلب #${jobId}: أوقفتُ التصميم، والتصميم باقٍ كما هو.`,
  /** The question for a new style waited its time out. */
  styleAskOver: (jobId: number): string =>
    `انتهى انتظار وصف النمط الجديد للطلب #${jobId}. اضغط [${B.newStyle}] إن أردته.`,
  designCannot: (jobId: number, reason: string): string =>
    `الطلب #${jobId}: ${short(reason, 600)}\nالتصميم باقٍ كما هو.`,
  /** What the designer says it made, above the preview that shows it. */
  designNote: (note: string): string => short(note, 300),
  stalePreview: "هذه معاينة قديمة. استخدم أزرار أحدث معاينة.",
  busyEditing: (jobId: number): string =>
    `ما زلت أطبّق التعديل السابق على الطلب #${jobId}. أرسل تعديلك بعد وصول المعاينة.`,
  busyDesigning: (jobId: number): string => `ما زلت أصمّم الطلب #${jobId}. أرسل تعديلك بعد وصول المعاينة.`,
  stillWorking: (jobId: number): string => `ما زلت أعمل على الطلب #${jobId}. أرسل تعديلك بعد وصول الاقتراح.`,
  tooLate: (jobId: number): string =>
    `الطلب #${jobId} في الإخراج النهائي. بعد وصول الملفات يمكنك إعادة فتحه من /history.`,
  finished: (jobId: number): string => `الطلب #${jobId} منتهٍ. لإعادة فتحه استخدم /history.`,

  // ----- general
  /** Before the help, when the bot can be talked to. */
  helpTalk:
    "اكتب لي كما تكتب لزميل وسأفهم وأنفّذ: «اعتمد»، «غيّر العنوان إلى…»، «اعمل من هذا النص اقتباساً ونفّذه»، أو اسألني عن طلباتك والقوالب.",
  help: [
    "أرسل صورة أو مقطع فيديو (أو ألبوماً حتى عشر مواد) ومعه نص الخبر. أقترح قالباً ومقاسات، ثم أعرض معاينة، وبعد اعتمادك أرسل النسخة النهائية ملفات مع نص المنشور لكل شبكة.",
    "• مونتاج: أرسل مقطعين أو أكثر في ألبوم مع النص، أو رابط مجلد على Google Drive، أو اكتب /montage وأرسل المواد على دفعات. أفرز اللقطات وأقترح عليك قصصاً تختار منها، ثم أخرجها فيديو واحداً.\n• تعليق صوتي: اكتب مع المواد «بصوت مراسل جنين» ثم النص. أرسل لك الصوت وحده أولاً، ولا يبدأ المونتاج قبل اعتماده. ويظهر على الفيديو «صوت مولّد».\n• التعديل بالكلام العادي: ردّ على المعاينة بما تريد تغييره.\n• ترجمة: اكتب «بالتركي» أو «بالإنجليزي» مع المادة ونصها العربي، أو اكتب «ترجم للتركية:» ثم النص لتصلك الترجمة وحدها.\n• سبتايتل: أرسل المقطع ومعه «سبتايتل تركي» (أو عربي أو إنجليزي). لتصحيح سطر ردّ برقمه: «السطر 3: …».\n• نمط جديد: اضغط «نمط جديد» ثم صف النمط بالكلام أو أرسل صورة مرجعية. وبعد التسليم يمكنك حفظه قالباً للفريق كله.\n• للحصول على أعلى جودة أرسل الصورة أو المقطع كملف. وإن رُفض المقطع لكبر حجمه فأرسله كفيديو عادي: تيليجرام يضغطه.",
    "/montage — فيديو واحد من عدة مقاطع وصور\n/templates — القوالب المتاحة\n/names — قاموس نطق أسماء البلدات\n/terms — قاموس الترجمة\n/status — طلباتك الجارية\n/history — آخر طلباتك\n/cancel — إلغاء طلب جارٍ\n/voices — أصوات التعليق الصوتي (للمسؤولين)\n/signature — بصمة «عاجل» الصوتية (للمسؤولين)\n/users — المصرّح لهم (للمسؤولين)\n/deltemplate — حذف قالب من قوالب الفريق (للمسؤولين)\n/outlets — المنصات وهوياتها (للمسؤولين)",
  ].join("\n\n"),
  /** Under the help, for a team with more than one page. */
  helpOutlets: (names: string[]): string =>
    `أعمل لأكثر من منصة: ${guillemets(names)}. سمِّ المنصة في نص الطلب («لـ${names[0]}: …») فأعمله بهويتها، أو «لكل المنصات» فأعمل لكل منها طلباً. وإن لم تسمِّها سألتك.`,
  unexpected: "حدث خطأ غير متوقع. حاول مرة أخرى، وإن تكرر فأخبر المسؤول.",

  // ----- the conversation
  /** The model could not be asked, and the message was nothing the bot takes without it. */
  chatDown:
    "تعذّر عليّ قراءة رسالتك الآن. أعد كتابتها بعد قليل، أو استخدم الأزرار والأوامر (/help): أرسل الصورة أو المقطع ومعه نص الخبر.",
  // ----- voice messages
  voiceOff: "الرسائل الصوتية غير مفعّلة على هذا البوت بعد. اكتب لي ما تريده نصاً.",
  /** `maxSeconds` is the longest voice message the bot takes. */
  voiceTooLong: (maxSeconds: number): string =>
    `الرسالة الصوتية أطول من ${span(maxSeconds)}، وهو أقصى ما أسمعه. أرسل رسالة أقصر أو اكتب ما تريده.`,
  voiceEmpty: "لم أسمع كلاماً في الرسالة الصوتية. أعد تسجيلها بصوت أوضح أو اكتب ما تريده.",
  /** The service did not answer, or is busy: the same message may be heard a little later. */
  voiceFailed: "تعذّر عليّ سماع الرسالة الصوتية الآن. أعد إرسالها بعد قليل أو اكتب ما تريده.",
  /** The service refuses the bot's key: sending the message again would change nothing. */
  voiceDown: "الرسائل الصوتية متوقفة الآن لخلل في إعداد الخدمة، وقد نُبّه المسؤول. اكتب لي ما تريده نصاً.",
  /** The service would not take this sound. */
  voiceRefused: "لم تقبل خدمة التفريغ هذه الرسالة الصوتية. أعد تسجيلها، وإن تكرر ذلك فاكتب ما تريده نصاً.",
  /** What was heard, shown before anything is done with it: a mishearing is seen at once. */
  heard: (text: string): string => `🎤 ${text}`,
  adminVoiceAuth:
    "تنبيه للمسؤولين: مفتاح خدمة تفريغ الصوت (ElevenLabs) مرفوض (غير صالح أو بلا صلاحية Speech to Text). الرسائل الصوتية متوقفة حتى يُصحَّح في إعداد السيرفر.",
  /** `said` is the service's own account of why, in its words. */
  adminVoiceRefused: (said: string): string =>
    `تنبيه للمسؤولين: خدمة تفريغ الصوت (ElevenLabs) ترفض الرسائل الصوتية واحدة بعد أخرى (${said}). راجع إعداد الخدمة على السيرفر: النموذج RELSPOT_VOICE_MODEL ورصيد الاشتراك، ثم شغّل الفحص doctor --live.`,
  /** A turn ended before everything asked for was done. */
  chatCut: "لم أُكمل كل ما طلبته. انظر الرسائل أعلاه لترى أين وصل الطلب، ثم اكتب لي ما تريده.",
  /** More messages wait in the chat than the bot keeps. */
  chatBusy: "وصلتني رسائل كثيرة دفعة واحدة. انتظر ردّي على ما سبق، ثم أعد إرسال هذه الرسالة.",

  // ----- groups
  /**
   * `current` is the style the place is linked to now, and `outlet` its page. `outlets`: there
   * are several pages to choose from as well.
   */
  groupChoose: (at: { topic: boolean; current?: string; outlets?: boolean; outlet?: string }): string =>
    [
      at.outlets === true
        ? `اختاروا منصة ${at.topic ? "هذا الموضوع" : "هذا الجروب"} ثم نمطه: كل ما يُرسل فيه مع نص يُصمَّم بهوية المنصة وبهذا النمط.`
        : at.topic
          ? "اختاروا نمط هذا الموضوع: كل ما يُرسل فيه مع نص يُصمَّم بهذا النمط."
          : "اختاروا نمط هذا الجروب: كل ما يُرسل فيه مع نص يُصمَّم بهذا النمط.",
      ...(at.outlet === undefined ? [] : [`المنصة الآن: «${short(at.outlet, 40)}».`]),
      ...(at.current === undefined ? [] : [`النمط الآن: «${at.current}».`]),
      "الاختيار لمشرفي البوت. ولمشاهدة القوالب بالصور اكتبوا /templates للبوت في محادثة خاصة.",
    ].join("\n"),
  /** In place of a style's name, where the bot chooses for each request. */
  anyStyle: "يختاره البوت لكل طلب",
  groupLinked: (at: { topic: boolean; style: string; outlet?: string; username: string }): string =>
    [
      `✅ ${at.topic ? "هذا الموضوع مربوط" : "الجروب مربوط"}. ${placeOutlet(at.outlet)}النمط: «${at.style}».`,
      M.groupUse(at.username),
    ].join("\n\n"),
  /** How a linked group works with the bot. */
  groupUse: (username: string): string =>
    [
      "أرسلوا الفيديو أو الصور أو التصميم ومعه النص، وتنزل المعاينة هنا ردًّا عليه. للتعديل ردّوا على المعاينة بما تريدون تغييره، وللاعتماد اضغطوا «اعتماد» أو اكتبوه ردًّا عليها.",
      `لأي كلام آخر معي ردّوا على رسالة لي، أو اكتبوا @${username}. ما عدا ذلك لا أقرؤه.`,
    ].join("\n\n"),
  /** /help in a group. */
  groupHelp: (at: { style: string; outlet?: string; username: string }): string =>
    [
      `${placeOutlet(at.outlet)}النمط هنا: «${at.style}».`,
      M.groupUse(at.username),
      "/montage — فيديو واحد من عدة مقاطع وصور\n/templates — القوالب المتاحة\n/names — قاموس نطق أسماء البلدات\n/terms — قاموس الترجمة\n/status — الطلبات الجارية هنا\n/history — آخر الطلبات هنا\n/cancel — إلغاء طلب من طلباتك هنا\n/link — تغيير المنصة أو النمط، أو إلغاء الربط (لمشرفي البوت)",
    ].join("\n\n"),
  groupMakeAdmin:
    "⚠️ اجعلوني مشرفًا (Admin) في الجروب: من دون ذلك لا يُريني تيليجرام الصور والمقاطع والنصوص التي تُرسل فيه.",
  groupPublic: "⚠️ هذا الجروب عام: كل من يدخله يستطيع أن يطلب ويعدّل ويعتمد.",
  groupSeesAll: "✅ صرت مشرفًا في الجروب، فتصلني الصور والمقاطع والنصوص التي تُرسل فيه.",
  groupNeedsAdmin: "أهلًا. أعمل في الجروب بعد أن يربطه أحد مشرفي البوت بنمط: يكتب هنا /link.",
  /**
   * `follows`: the style of the whole group, which a topic without its own link goes back to.
   * `cancelled`: the requests that were in hand and are called off with the link.
   */
  groupUnlinked: (at: { follows?: string; cancelled?: number[] } = {}): string =>
    [
      at.follows === undefined
        ? "أُلغي الربط. لا أعمل هنا حتى يكتب أحد مشرفي البوت /link."
        : `أُلغي ربط هذا الموضوع، فصار نمطه نمط الجروب: «${at.follows}».`,
      ...(at.cancelled === undefined || at.cancelled.length === 0
        ? []
        : [`وأُلغي معه ما لم يكتمل من الطلبات: ${at.cancelled.map((id) => `#${id}`).join("، ")}.`]),
    ].join("\n"),
  /** The material does not fit the style the group is linked to. */
  groupStyleMisfit: (jobId: number, style: string, why: Misfit): string =>
    `الطلب #${jobId}: نمط هذا الجروب «${style}» ${MISFITS[why]}، فلم أصمّم الطلب. أرسلوه حيث النمط المناسب، أو يغيّر أحد مشرفي البوت نمط الجروب بـ /link.`,
  groupStyleGone: (jobId: number): string =>
    `الطلب #${jobId}: حُذف القالب الذي رُبط به هذا الجروب. يختار أحد مشرفي البوت نمطاً آخر بـ /link، ثم اضغطوا إعادة المحاولة.`,
  /** To a press of a button in a group that is not linked, or no longer. */
  groupNotLinked: "هذا الجروب غير مربوط بالبوت.",
  linkInGroup: "اكتب /link داخل الجروب نفسه (أو داخل الموضوع)، لا هنا.",
  /** An administrator who hides who they are writes as the group. */
  linkNotAnonymous:
    "تكتب هنا كمشرف مخفي، فلا أعرف من أنت. أوقف «البقاء مجهولًا» في صلاحياتك في الجروب، ثم اكتب /link.",
  privateOnly: "هذا الأمر في المحادثة الخاصة مع البوت.",
  noGroups:
    "لا جروبات مربوطة بعد. أضف البوت إلى الجروب واجعله مشرفًا فيه، ثم اختر النمط من الأزرار التي يعرضها، أو اكتب هناك /link.",
  groups: (linked: { title: string; style: string; outlet?: string }[]): string =>
    [
      "الجروبات المربوطة:",
      ...linked.map(
        (g) =>
          `• ${short(g.title, 64)} — ${g.outlet === undefined ? "" : `منصة «${short(g.outlet, 40)}» — `}«${g.style}»`,
      ),
    ].join("\n"),
  unlinkButton: (title: string): string => `${B.unlink}: ${short(title)}`,
  topicNumber: (threadId: number): string => `موضوع ${threadId}`,

  // ----- after a restart
  /** To the owner of a job whose work a restart cut off. */
  resumed: (jobId: number): string => `عاد البوت إلى العمل بعد توقف قصير، ويكمل الطلب #${jobId} من حيث توقف.`,
  /** To each admin, once the bot listens. */
  started: (version: string): string => `✅ البوت يعمل الآن · الإصدار ${version}`,
  /** What the readiness check sends each admin, to see that the bot can reach them. */
  doctorHello: (version: string): string => `🩺 فحص الجاهزية: البوت يستطيع مراسلتك · الإصدار ${version}`,
};
