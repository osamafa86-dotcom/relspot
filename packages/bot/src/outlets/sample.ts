import { type Piece, type SizeId, type TemplateManifest, takes } from "@relspot/core";
import type { OutletProfile } from "./profile.ts";

/** What stands on a sample: a made-up news item, by the keys the built-in templates call their fields. */
type Words = Record<string, string>;

const ARABIC: Words = {
  category: "محليات",
  headline: "افتتاح حديقة جديدة",
  highlight: "وسط المدينة",
  description: "تستقبل الحديقة زوارها يومياً من الصباح حتى منتصف الليل، والدخول مجاني.",
  source: "المصدر: البلدية",
  quote: "هذه الحديقة لكل أهل المدينة، وأبوابها مفتوحة للجميع.",
  speaker: "الاسم الكامل",
  role: "الصفة",
  caption: "افتتاح حديقة جديدة وسط المدينة",
  body: "تستقبل الحديقة زوارها يومياً من الصباح حتى منتصف الليل، والدخول مجاني.",
  label: "محليات",
};
const TURKISH: Words = {
  category: "Yerel",
  headline: "Yeni park açıldı",
  highlight: "Şehrin merkezinde",
  description: "Park her gün sabahtan gece yarısına kadar açık olacak, giriş ücretsiz.",
  source: "Kaynak: Belediye",
  quote: "Bu park şehrin bütün sakinlerinin, kapıları herkese açık.",
  speaker: "Ad Soyad",
  role: "Görevi",
  caption: "Şehrin merkezinde yeni bir park açıldı",
  body: "Park her gün sabahtan gece yarısına kadar açık olacak, giriş ücretsiz.",
  label: "Yerel",
};
const ENGLISH: Words = {
  category: "Local",
  headline: "A new park opens",
  highlight: "in the city centre",
  description: "The park is open every day from morning until midnight, and entry is free.",
  source: "Source: City council",
  quote: "This park belongs to everyone in the city, and its gates are open to all.",
  speaker: "Full name",
  role: "Position",
  caption: "A new park opens in the city centre",
  body: "The park is open every day from morning until midnight, and entry is free.",
  label: "Local",
};

/** The languages a sample is written in. Any other page's sample is in English. */
const WORDS: Record<string, Words> = { ar: ARABIC, tr: TURKISH, en: ENGLISH };
const SIZES = 2;

/** The template a page's sample is drawn in: the first of its own, else the one most posts are made in. */
export function sampleTemplate(
  profile: OutletProfile,
  templates: readonly TemplateManifest[],
): TemplateManifest | undefined {
  return [...profile.templates, "news"]
    .map((id) => templates.find((manifest) => manifest.id === id))
    .concat(templates[0])
    .find((manifest) => manifest !== undefined);
}

/**
 * One made-up post of a page, in the sizes its posts are made in: what an admin judges its
 * identity by. `mediaId` names the picture it is made over.
 */
export function samplePiece(
  profile: OutletProfile,
  manifest: TemplateManifest,
  usualSizes: readonly SizeId[],
  mediaId: string,
): Piece {
  const language = profile.language ?? "ar";
  const lang = Object.hasOwn(WORDS, language.slice(0, 2)) ? language : "en";
  const words = WORDS[lang.slice(0, 2)] as Words;
  const example = manifest.example?.fields ?? {};
  const fields: Piece["fields"] = {};
  for (const def of manifest.fields) {
    const text = words[def.key];
    const fits = def.type === "text" && text !== undefined && text.length <= def.maxChars;
    const value = fits ? text : example[def.key];
    if (value !== undefined && (fits || def.required)) fields[def.key] = value;
  }
  const wanted = (profile.sizes.length > 0 ? profile.sizes : usualSizes).filter((size) =>
    manifest.sizes.includes(size),
  );
  const media: Piece["media"] = {};
  for (const slot of manifest.media) {
    const places = Math.max(slot.min, slot.max > 0 ? 1 : 0);
    if (takes(slot, "image")) media[slot.slot] = Array.from({ length: places }, () => ({ mediaId }));
  }
  return {
    id: "sample",
    templateId: manifest.id,
    lang,
    fields,
    media,
    sizes: (wanted.length > 0 ? wanted : manifest.sizes).slice(0, SIZES),
  };
}
