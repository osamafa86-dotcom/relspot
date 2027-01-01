/** Letters that are written in more than one way, as one; marks and punctuation as nothing. */
function plain(text: string): string {
  return digits(text)
    .normalize("NFKC")
    .toLowerCase()
    .replace(
      /[\u0610-\u061a\u064b-\u065f\u0670\u06d6-\u06ed\u0640\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g,
      "",
    )
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Arabic and Persian digits as the ones a program counts with. */
const digits = (text: string): string =>
  text
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) - 0x06f0));

/**
 * Whether the words stand in the material, in their order, whatever the punctuation and the
 * vowel marks. Where words were left out and the gap is marked, each part has to be there.
 */
export function saysIt(material: string, words: string): boolean {
  const said = ` ${plain(material)} `;
  const parts = words
    .split(/…|\.{3,}|\[…\]/)
    .map(plain)
    .filter((part) => part !== "");
  return parts.length > 0 && parts.every((part) => said.includes(` ${part} `));
}

const UNITS: Record<string, number> = {
  صفر: 0,
  واحد: 1,
  واحده: 1,
  احد: 1,
  احدي: 1,
  اثنان: 2,
  اثنين: 2,
  اثنتان: 2,
  اثنتين: 2,
  اثنا: 2,
  اثني: 2,
  اثنتا: 2,
  اثنتي: 2,
  ثلاث: 3,
  ثلاثه: 3,
  اربع: 4,
  اربعه: 4,
  خمس: 5,
  خمسه: 5,
  ست: 6,
  سته: 6,
  سبع: 7,
  سبعه: 7,
  ثماني: 8,
  ثمانيه: 8,
  ثمان: 8,
  تسع: 9,
  تسعه: 9,
  عشر: 10,
  عشره: 10,
};
const TENS: Record<string, number> = {
  عشر: 20,
  ثلاث: 30,
  اربع: 40,
  خمس: 50,
  ست: 60,
  سبع: 70,
  ثمان: 80,
  تسع: 90,
};
const TIMES: Record<string, number> = {
  الف: 1e3,
  الفا: 1e3,
  الاف: 1e3,
  مليون: 1e6,
  مليونا: 1e6,
  ملايين: 1e6,
  مليار: 1e9,
  مليارا: 1e9,
  مليارات: 1e9,
  thousand: 1e3,
  million: 1e6,
  billion: 1e9,
  bin: 1e3,
  milyon: 1e6,
  milyar: 1e9,
};
const TWICE: Record<string, number> = {
  الفان: 2e3,
  الفين: 2e3,
  مليونان: 2e6,
  مليونين: 2e6,
  ملياران: 2e9,
  مليارين: 2e9,
};

/** One word as a number: what it adds, or what it multiplies what came before it by. */
function wordOf(word: string): { add: number } | { times: number } | undefined {
  const unit = UNITS[word];
  if (unit !== undefined) return { add: unit };
  const ten = /^(.+?)(ون|ين)$/.exec(word);
  if (ten !== null && TENS[ten[1] as string] !== undefined) return { add: TENS[ten[1] as string] as number };
  const twice = TWICE[word];
  if (twice !== undefined) return { add: twice };
  const times = TIMES[word];
  if (times !== undefined) return { times };
  // A hundred is written مئة and مائة, by itself or as the end of what it counts.
  const hundred = /^(.*?)(ماي|مي)(ه|تان|تين|تا|تي)$/.exec(word);
  if (hundred !== null) {
    if (hundred[3] !== "ه") return hundred[1] === "" ? { add: 200 } : undefined;
    const count = hundred[1] === "" ? 1 : UNITS[hundred[1] as string];
    return count === undefined ? undefined : { add: count * 100 };
  }
  return undefined;
}

/** What a figure written in digits may mean: 1.200 is twelve hundred to some and a fraction to others. */
function readings(figure: string): number[] {
  const parts = figure.split(/[.,٬٫]/);
  const whole = Number(parts.join(""));
  if (parts.length === 1) return [whole];
  const fraction = Number(`${parts.slice(0, -1).join("")}.${parts.at(-1)}`);
  return parts.slice(1).every((part) => part.length === 3) ? [whole, fraction] : [fraction];
}

/** A number as a text gives it: what it comes to, the words it was made of, and its digits if it has any. */
interface Given {
  whole: number[];
  parts: number[];
  digits?: string;
}

/** Reads the numbers of a text: digits of any script, Arabic words, and one with the other. */
function given(text: string): Given[] {
  const all: Given[] = [];
  /** The one being read: what it has come to, and the part that may still be multiplied. */
  let run: { sums: { total: number; open: number }[]; parts: number[]; digits?: string } | undefined;
  const close = (): void => {
    if (run === undefined) return;
    const { sums, parts, digits } = run;
    all.push({
      whole: sums.map(({ total, open }) => total + open),
      parts,
      ...(digits === undefined ? {} : { digits }),
    });
    run = undefined;
  };
  const tokens = digits(text).match(/\d+(?:[.,٬٫]\d+)*|[\p{L}\p{M}\u0640]+|[^\s\p{L}\p{M}\d]/gu) ?? [];
  for (const token of tokens) {
    if (/^\d/.test(token)) {
      close();
      const values = readings(token);
      run = { sums: values.map((open) => ({ total: 0, open })), parts: values, digits: token };
      continue;
    }
    const word = plain(token);
    const bare = word.replace(/^(وال|ال|و|ب|ل)(?=..)/, "");
    const read = word === "" ? undefined : (wordOf(word) ?? (bare === word ? undefined : wordOf(bare)));
    if (read === undefined) {
      close();
      continue;
    }
    run ??= { sums: [{ total: 0, open: "times" in read ? 1 : 0 }], parts: [] };
    if ("times" in read) {
      run.sums = run.sums.map(({ total, open }) => ({ total: total + (open || 1) * read.times, open: 0 }));
    } else {
      run.sums = run.sums.map(({ total, open }) => ({ total, open: open + read.add }));
      run.parts.push(read.add);
    }
  }
  close();
  return all;
}

const exact = (value: number): number => Math.round(value * 1000) / 1000;

/** Every figure a text gives, with the smaller ones it is put together from. */
export const numbersIn = (text: string): number[] => [
  ...new Set(given(text).flatMap(({ whole, parts }) => [...whole, ...parts].map(exact))),
];

/** Words between marks of quotation, when there are enough of them to be a quote. */
const quoted = (text: string): string[] =>
  [...text.matchAll(/[«“"]([^«»“”"]+)[»”"]/g)]
    .map((match) => match[1] as string)
    .filter((words) => words.trim().split(/\s+/).length >= 3);

/** What of a text on the screen is not in the material: figures, and words given as someone's. */
export function unfounded(text: string, material: string): { figures: string[]; quotes: string[] } {
  const known = new Set(numbersIn(material));
  return {
    // Only digits are held to it: a word like "six" may be part of another.
    figures: given(text).flatMap(({ digits: shown, whole }) =>
      shown === undefined || whole.some((value) => known.has(exact(value))) ? [] : [shown],
    ),
    quotes: quoted(text).filter((words) => !saysIt(material, words)),
  };
}
