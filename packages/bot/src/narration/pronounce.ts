/** How a name is said: as it is written, and in the International Phonetic Alphabet. */
export interface Pronunciation {
  /** The name without vowel marks, as texts have it. */
  name: string;
  ipa: string;
}

const MARKS = "\\u0610-\\u061a\\u064b-\\u065f\\u0670\\u06d6-\\u06ed\\u0640";
const MARK = new RegExp(`[${MARKS}]`, "g");
const FATHA = "\u064e";
const DAMMA = "\u064f";
const KASRA = "\u0650";
const SHADDA = "\u0651";
const SUKUN = "\u0652";
const DAGGER = "\u0670";
const TANWIN: Record<string, string> = { "\u064b": "an", "\u064c": "un", "\u064d": "in" };
const SHORT: Record<string, string> = { [FATHA]: "a", [DAMMA]: "u", [KASRA]: "i" };

const CONSONANTS: Record<string, string> = {
  ب: "b",
  ت: "t",
  ث: "θ",
  ج: "ʒ",
  ح: "ħ",
  خ: "x",
  د: "d",
  ذ: "ð",
  ر: "r",
  ز: "z",
  س: "s",
  ش: "ʃ",
  ص: "sˤ",
  ض: "dˤ",
  ط: "tˤ",
  ظ: "ðˤ",
  ع: "ʕ",
  غ: "ɣ",
  ف: "f",
  ق: "q",
  ك: "k",
  ل: "l",
  م: "m",
  ن: "n",
  ه: "h",
  و: "w",
  ي: "j",
  ء: "ʔ",
  أ: "ʔ",
  إ: "ʔ",
  ؤ: "ʔ",
  ئ: "ʔ",
  پ: "p",
  چ: "tʃ",
  ڤ: "v",
  گ: "g",
};
/** The letters the ل of the article becomes one with. */
const SUN = "تثدذرزسشصضطظلن";

/** A name whose marks leave open how it is said. `at` is the letter that lacks one. */
export class MarksError extends Error {
  word: string;
  at: string;
  constructor(word: string, at: string) {
    super(`"${word}" does not say how ${at} is read`);
    this.name = "MarksError";
    this.word = word;
    this.at = at;
  }
}

export const withoutMarks = (text: string): string => text.replace(MARK, "");

interface Letter {
  letter: string;
  vowel?: string;
  /** "an", "un" or "in" at the end of a word. */
  tanwin?: string;
  doubled: boolean;
  still: boolean;
  long: boolean;
}

function lettersOf(word: string): Letter[] {
  const letters: Letter[] = [];
  for (const sign of word.normalize("NFC")) {
    const last = letters.at(-1);
    if (!new RegExp(`[${MARKS}]`).test(sign)) {
      letters.push({ letter: sign, doubled: false, still: false, long: false });
    } else if (last !== undefined) {
      if (SHORT[sign] !== undefined) last.vowel = SHORT[sign];
      else if (TANWIN[sign] !== undefined) last.tanwin = TANWIN[sign];
      else if (sign === SHADDA) last.doubled = true;
      else if (sign === SUKUN) last.still = true;
      else if (sign === DAGGER) {
        last.vowel = "a";
        last.long = true;
      }
    }
  }
  return letters;
}

interface Sound {
  sound: string;
  vowel: boolean;
  long?: boolean;
}

const LONG_OF: Record<string, string> = { ا: "a", ى: "a", و: "u", ي: "i" };

/** The sounds of one word. `joined`: another word of the name follows, so a closing ة is a t. */
function soundsOf(word: string, joined: boolean): Sound[] {
  const letters = lettersOf(word);
  const sounds: Sound[] = [];
  const say = (sound: string, times = 1): void => {
    for (let i = 0; i < times; i++) sounds.push({ sound, vowel: false });
  };
  const sing = (sound: string, long = false): void => void sounds.push({ sound, vowel: true, long });
  const missing = (index: number): never => {
    throw new MarksError(withoutMarks(word), letters[index]?.letter ?? "");
  };

  let from = 0;
  const [first, second] = letters;
  if (first?.letter === "ا" && second?.letter === "ل" && letters.length > 3 && second.vowel === undefined) {
    // The article. Before some letters its ل is not said, and the letter is said twice.
    const next = letters[2] as Letter;
    sing("a");
    if (SUN.includes(next.letter) && next.letter !== "ل") next.doubled = true;
    else if (!next.doubled) say("l");
    from = 2;
  }

  for (let i = from; i < letters.length; i++) {
    const now = letters[i] as Letter;
    const next = letters[i + 1];
    const end = i === letters.length - 1;
    const before = sounds.at(-1);
    if (now.letter === "ة") {
      if (before?.vowel !== true) sing("a");
      if (joined) say("t");
      continue;
    }
    if (now.letter === "آ") {
      if (i > 0) say("ʔ");
      sing("a", true);
      continue;
    }
    if (now.letter === "ا" || now.letter === "ى") {
      // At the beginning it only carries a vowel; anywhere else it makes the one before it long.
      if (i === from && before === undefined) {
        if (now.vowel === undefined) missing(i);
        sing(now.vowel as string);
      } else if (before?.vowel && before.sound === "a") before.long = true;
      else if (before?.vowel) missing(i);
      else sing("a", true);
      continue;
    }
    const long = LONG_OF[now.letter];
    if (
      long !== undefined &&
      before?.vowel === true &&
      before.sound === long &&
      !before.long &&
      now.vowel === undefined &&
      !now.doubled &&
      !now.still
    ) {
      before.long = true;
      continue;
    }
    const sound = CONSONANTS[now.letter];
    if (sound === undefined) throw new MarksError(withoutMarks(word), now.letter);
    say(sound, now.doubled ? 2 : 1);
    if (now.tanwin !== undefined) {
      sing(now.tanwin.charAt(0));
      say("n");
      continue;
    }
    if (now.vowel !== undefined) {
      sing(now.vowel, now.long);
      continue;
    }
    // A letter without a mark: what follows it may say how it is read, and else it has to be written.
    if (now.still || end) continue;
    if (next?.letter === "ا" || next?.letter === "ى" || next?.letter === "ة" || next?.letter === "آ")
      continue;
    if (now.doubled) missing(i);
    const open = before?.vowel === true;
    const carried = next?.vowel !== undefined || next?.doubled || /[اىآ]/.test(letters[i + 2]?.letter ?? "");
    if (!open || !carried) missing(i);
  }

  // A long vowel that ends a word is said short.
  const last = sounds.at(-1);
  if (last?.vowel && last.long) last.long = false;
  return sounds;
}

/** Joins the sounds, with the mark of stress before the syllable that carries it. */
function stressed(sounds: readonly Sound[]): string {
  const vowels = sounds.flatMap((sound, index) => (sound.vowel ? [index] : []));
  const text = sounds.map(({ sound, long }) => sound + (long ? "ː" : ""));
  if (vowels.length < 2) return text.join("");
  /** Of the consonants between two vowels the last one opens the second syllable. */
  const opens = (at: number): number => {
    const vowel = vowels[at] as number;
    return vowel > 0 && sounds[vowel - 1]?.vowel === false ? vowel - 1 : vowel;
  };
  const closing = (at: number): number =>
    (at === vowels.length - 1 ? sounds.length : opens(at + 1)) - (vowels[at] as number) - 1;
  const long = (at: number): boolean => sounds[vowels[at] as number]?.long === true;
  const end = vowels.length - 1;
  let on = end - 1;
  if ((long(end) && closing(end) > 0) || closing(end) > 1) on = end;
  else if (!long(end - 1) && closing(end - 1) === 0 && end >= 2) on = end - 2;
  const at = opens(on);
  return [...text.slice(0, at), "ˈ", ...text.slice(at)].join("");
}

/**
 * A name written with its vowel marks, in the phonetic alphabet. The same marks always give
 * the same sounds. Throws a MarksError where the marks leave the reading open.
 */
export function ipaOf(marked: string): string {
  const words = marked.trim().split(/[\s\-–]+/);
  return words.map((word, index) => stressed(soundsOf(word, index < words.length - 1))).join(" ");
}

// ----- finding names in a text

/** A word as it is compared: without marks, and with one spelling for letters that have several. */
export const plainWord = (word: string): string =>
  withoutMarks(word.normalize("NFKC"))
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه");

/** A word of a text, and where it stands there. */
interface Word {
  text: string;
  plain: string;
  from: number;
  to: number;
}

export const wordsOf = (text: string): Word[] =>
  [...text.matchAll(/[\p{L}\p{M}\p{N}\u0640]+/gu)].map((match) => ({
    text: match[0],
    plain: plainWord(match[0]),
    from: match.index,
    to: match.index + match[0].length,
  }));

/** A name in one spelling: what it is found by. */
export const plainName = (name: string): string =>
  wordsOf(name)
    .map(({ plain }) => plain)
    .join(" ");

/** What Arabic writes as one with the word after it, and how that is said. */
const JOINED: readonly (readonly [string, string])[] = [
  ["", ""],
  ["و", "wa"],
  ["ف", "fa"],
  ["ب", "bi"],
  ["ل", "li"],
  ["ك", "ka"],
  ["وب", "wabi"],
  ["ول", "wali"],
  ["وك", "waka"],
  ["فب", "fabi"],
  ["فل", "fali"],
];

/** The ways a name can begin in a text: the letters of its first word, and what is said before it. */
function beginnings(first: string): { plain: string; said: string }[] {
  return JOINED.map(([letters, said]) => ({
    // للزبابدة: the ا of the article is not written after ل.
    plain: letters.endsWith("ل") && first.startsWith("ال") ? letters + first.slice(1) : letters + first,
    said,
  }));
}

/** A name that stands in a text. */
export interface Found {
  name: string;
  from: number;
  to: number;
  /** What is said before the name as one word with it: "wa", "bi". */
  before: string;
}

/** Every place a name stands at, the longer name where two begin at the same word. */
export function findNames(text: string, names: readonly string[]): Found[] {
  const words = wordsOf(text);
  const wanted = names
    .map((name) => ({ name, parts: wordsOf(name).map(({ plain }) => plain) }))
    .filter(({ parts }) => parts.length > 0)
    .sort((a, b) => b.parts.length - a.parts.length);
  const found: Found[] = [];
  for (let at = 0; at < words.length; at++) {
    for (const { name, parts } of wanted) {
      const [first, ...rest] = parts as [string, ...string[]];
      const begins = beginnings(first).find(({ plain }) => plain === words[at]?.plain);
      if (begins === undefined || !rest.every((part, index) => words[at + 1 + index]?.plain === part)) {
        continue;
      }
      found.push({
        name,
        from: (words[at] as Word).from,
        to: (words[at + rest.length] as Word).to,
        before: begins.said,
      });
      at += rest.length;
      break;
    }
  }
  return found;
}

/** A piece of the text that is spoken, and the piece of the script it stands for. */
export interface Piece {
  written: string;
  spoken: string;
}

/** The script with the names of the dictionary as they are said, piece by piece. */
export function spokenPieces(script: string, dictionary: readonly Pronunciation[]): Piece[] {
  const byName = new Map(dictionary.map((entry) => [entry.name, entry]));
  const pieces: Piece[] = [];
  let at = 0;
  // A slash opens the phonetic alphabet: one that the script has of its own must not.
  const plain = (text: string): void => {
    if (text !== "") pieces.push({ written: text, spoken: text.replaceAll("/", " ") });
  };
  for (const { name, from, to, before } of findNames(script, [...byName.keys()])) {
    const { ipa } = byName.get(name) as Pronunciation;
    plain(script.slice(at, from));
    // After و or ب the a of the article is not said: wazzabaabda.
    const joined = before !== "" && plainWord(name).startsWith("ال") ? ipa.replace(/^ˈ?a/, "") : ipa;
    pieces.push({ written: script.slice(from, to), spoken: `/${before}${joined}/` });
    at = to;
  }
  plain(script.slice(at));
  return pieces;
}

// ----- what a person writes to say how a name is said

/** What the phonetic alphabet may hold here: letters, marks of it, and spaces between words. */
const IPA = /^(?:[a-zæçðøħŋœɐ-ʯˈˌːˑʰ-ʸˠ-ˤθβχ.\s]|[\u0300-\u036f])+$/;

export type Told = { name: string; marked: string; ipa: string } | { name: string; lacks: string };

/**
 * Reads how names are said: each with its vowel marks, one under the other or with commas
 * between them, or as "name = /ipa/". Undefined when the text is anything else.
 */
export function toldNames(text: string): Told[] | undefined {
  const parts = text
    .split(/[\n،,؛;]+/)
    .map((part) => part.replace(/^[\s\-•.]+|[\s.]+$/g, ""))
    .filter((part) => part !== "");
  if (parts.length === 0) return undefined;
  const told: Told[] = [];
  for (const part of parts) {
    const [left = "", right] = part.split(/\s*[=:＝]\s*/, 2);
    const said = (right ?? left).trim();
    const sounds = /^\/([^/]+)\/$/.exec(said)?.[1]?.trim();
    if (sounds !== undefined) {
      const name = withoutMarks(left).trim();
      if (right === undefined || name === "" || !IPA.test(sounds)) return undefined;
      told.push({ name, marked: "", ipa: sounds });
      continue;
    }
    const name = withoutMarks(right === undefined ? said : left).trim();
    // A name is a few Arabic words, and somebody took the trouble of marking them.
    if (said === withoutMarks(said) || !/^[\p{Script=Arabic}\p{M}\s\-–]+$/u.test(said)) return undefined;
    if (wordsOf(name).length > 4 || name.length > 60) return undefined;
    try {
      told.push({ name, marked: said, ipa: ipaOf(said) });
    } catch (error) {
      if (!(error instanceof MarksError)) throw error;
      told.push({ name, lacks: error.at });
    }
  }
  return told;
}
