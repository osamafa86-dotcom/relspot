import type { SubtitleLook } from "@relspot/core";
import { ClaudeError } from "../claude/client.ts";
import type { Logger } from "../log.ts";
import { bare as formsOf, oneSpelling } from "../outlets/names.ts";
import type { WishInput } from "./prompts.ts";
import type { RawWish } from "./schemas.ts";

/** What a request asks of language and subtitles, beside the post itself. */
export interface Asked {
  /** The languages it is wanted in, one request for each. None: no language is named. */
  languages: string[];
  subtitles: boolean;
  /** The look they name. None: the page's own, or the usual one. */
  look: SubtitleLook | null;
  /** The subtitles alone, on the clip as it is. */
  bare: boolean;
  /** There is something in the text to publish, beside what it asks. */
  material: boolean;
}

// All in the spelling of `oneSpelling`.

/** Languages by the words people ask for them with. */
const LANGUAGES: readonly (readonly [tag: string, words: RegExp])[] = [
  ["tr", /^(?:تركي|تركيه|التركي|التركيه|turkce|turkish)$/],
  ["en", /^(?:ا?ل?ا?ن[جقكغ]ل[يى]?زي(?:ه)?|english|ingilizce)$/],
  ["ar", /^(?:عربي|عربيه|العربي|العربيه|arapca|arabic)$/],
  ["fr", /^(?:ا?ل?فرنسي(?:ه)?|french|francais|fransizca)$/],
  ["de", /^(?:ا?ل?ا?لماني(?:ه)?|german|deutsch|almanca)$/],
  ["es", /^(?:ا?ل?ا?سباني(?:ه)?|spanish|espanol|ispanyolca)$/],
  ["ru", /^(?:ا?ل?روسي(?:ه)?|russian|rusca)$/],
  ["fa", /^(?:ا?ل?فارسي(?:ه)?|persian|farsi|farsca)$/],
  ["ur", /^(?:ا?ل?ا?رد[ويى](?:ه)?|urdu)$/],
  ["he", /^(?:ا?ل?عبري(?:ه)?|hebrew|ibranice)$/],
  ["id", /^(?:ا?ل?ا?ندونيسي(?:ه)?|indonesian)$/],
  ["ms", /^(?:ا?ل?ملايو(?:ي|يه)?|malay)$/],
  ["it", /^(?:ا?ل?ا?يطالي(?:ه)?|italian)$/],
  ["pt", /^(?:ا?ل?برتغالي(?:ه)?|portuguese)$/],
  ["nl", /^(?:ا?ل?هولندي(?:ه)?|dutch)$/],
  ["zh", /^(?:ا?ل?صيني(?:ه)?|chinese)$/],
  ["ku", /^(?:ا?ل?كردي(?:ه)?|kurdish)$/],
];
/** Arabic is the language of most texts: its name alone is the news' own word far too often. */
const COMMON = "ar";
const SUBTITLES = /سب ?ت[اي]*ت[يا]?ل|altyaz|subtitle|caption|\bsrt\b/;
const TRANSLATION = /(?:^| )[وفبل]?(?:ال)?(?:[يتنا]?ترجم|مترجم|ترجمو)|translat|cevir|tercum/;
/** «بالعربي» asks for a language; «العربية» may be a league. */
const IN_ARABIC = /(?:^| )(?:بالعربي|بالعربيه|للعربي|للعربيه)(?: |$)/;

const languagesIn = (spelled: string): string[] => {
  const words = spelled.split(" ").flatMap((word) => formsOf(word));
  return LANGUAGES.filter(([, names]) => words.some((word) => names.test(word))).map(([tag]) => tag);
};

/** Whether a text has a word of a language, of translation or of subtitles at all. */
export function speaksOfLanguages(text: string): boolean {
  const spelled = oneSpelling(text);
  return (
    SUBTITLES.test(spelled) ||
    TRANSLATION.test(spelled) ||
    IN_ARABIC.test(spelled) ||
    languagesIn(spelled).some((tag) => tag !== COMMON)
  );
}

/** A language tag as the program keeps it, where it names a language at all. */
export function languageTag(raw: string): string | undefined {
  try {
    const { language } = new Intl.Locale(raw.trim());
    const name = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" }).of(language);
    return name === undefined ? undefined : language;
  } catch {
    return undefined;
  }
}

/** What the words themselves leave no doubt of, for when the model cannot be asked. */
function plainly(text: string, media: WishInput["media"]): Asked | undefined {
  const spelled = oneSpelling(text);
  const subtitles = SUBTITLES.test(spelled) && (media === "clips" || media === "both");
  // «بالتركي» and «للتركية» are said to whoever makes the post.
  const named = languagesIn(spelled);
  const to = spelled
    .split(" ")
    .filter((word) => /^(?:و?[بل]ال|و?لل)/.test(word))
    .flatMap((word) => languagesIn(word));
  const languages = subtitles ? named : named.filter((tag) => to.includes(tag));
  if (!subtitles && languages.length === 0) return undefined;
  return { languages, subtitles, look: null, bare: false, material: true };
}

/**
 * What a text asks of language and subtitles. The program finds the words; whether they are a
 * request, or the news speaks of a people, the model says. Undefined: nothing is asked.
 */
export async function wishIn(
  text: string,
  {
    media,
    ask,
    log,
  }: {
    media: WishInput["media"];
    /** Asks the model. A ClaudeError says that it could not be asked. */
    ask(input: WishInput): Promise<RawWish>;
    log: Logger;
  },
): Promise<Asked | undefined> {
  if (!speaksOfLanguages(text)) return undefined;
  let raw: RawWish;
  try {
    raw = await ask({ text, media });
  } catch (error) {
    if (!(error instanceof ClaudeError)) throw error;
    log.warn("the model could not say what a request asks of language", { error });
    return plainly(text, media);
  }
  const subtitles = raw.subtitles && (media === "clips" || media === "both");
  const languages = [...new Set(raw.languages.flatMap((tag) => languageTag(tag) ?? []))];
  if (!subtitles && languages.length === 0) return undefined;
  return {
    languages,
    subtitles,
    look: subtitles && raw.look !== "" ? raw.look : null,
    bare: subtitles && raw.bare,
    material: raw.material,
  };
}
