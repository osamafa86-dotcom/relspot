import { numbersIn } from "../montage/facts.ts";
import { plainWord, wordsOf } from "./pronounce.ts";

/** So many words in a row are not heard: that is no slip of whoever wrote the sound out. */
const IN_A_ROW = 3;

/** Whether two words are the same but for how they were heard: most of their letters are. */
function alike(a: string, b: string): boolean {
  if (a === b) return true;
  const bare = (word: string): string => word.replace(/^(?:وال|بال|فال|كال|لل|ال|[وفبلك])(?=.{3})/, "");
  const [one, other] = [bare(a), bare(b)];
  const most = Math.max(one.length, other.length);
  if (most < 3) return one === other;
  return distance(one, other) <= Math.ceil(most / 3);
}

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(
        (row[j] as number) + 1,
        (next[j - 1] as number) + 1,
        (row[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    row = next;
  }
  return row[b.length] as number;
}

/** Whether a text is made of words of this material and no others, whatever their order. */
export function saysOnly(text: string, material: string): boolean {
  const own = new Set(wordsOf(material).map(({ plain }) => plain));
  return wordsOf(text).every(({ plain }) => own.has(plain));
}

export interface Heard {
  /** Stretches of the script that are not in the sound. */
  missing: string[];
  /** Numbers of the script that were not heard, as they are written there. */
  numbers: string[];
}

/**
 * Compares a sound, written out, with the script it was made from. It finds what was left
 * out and numbers that became others. It cannot tell a name that is said wrong: whoever
 * writes a sound out writes the name they expect.
 */
export function compareHeard(script: string, heard: string): Heard {
  const written = [...script.matchAll(/[\p{L}\p{M}\p{N}]+(?:[.,٫٬][\p{N}]+)*/gu)].map((match) => match[0]);
  const isNumber = (word: string): boolean => /\p{N}/u.test(word);
  const want = written.map(plainWord);
  const have = [...heard.matchAll(/[\p{L}\p{M}\p{N}]+/gu)].map((match) => plainWord(match[0]));
  // The longest run of words both have in the same order.
  const width = have.length + 1;
  const table = new Uint32Array((want.length + 1) * width);
  for (let i = want.length - 1; i >= 0; i--) {
    for (let j = have.length - 1; j >= 0; j--) {
      table[i * width + j] = alike(want[i] as string, have[j] as string)
        ? (table[(i + 1) * width + j + 1] as number) + 1
        : Math.max(table[(i + 1) * width + j] as number, table[i * width + j + 1] as number);
    }
  }
  const missing: string[] = [];
  let run: string[] = [];
  const close = (): void => {
    // A number is heard as words: it is looked for below, and breaks no run.
    if (run.filter((word) => !isNumber(word)).length >= IN_A_ROW) missing.push(run.join(" "));
    run = [];
  };
  let j = 0;
  for (let i = 0; i < want.length; i++) {
    while (
      j < have.length &&
      !alike(want[i] as string, have[j] as string) &&
      table[i * width + j + 1] === table[i * width + j]
    ) {
      j += 1;
    }
    if (j < have.length && alike(want[i] as string, have[j] as string)) {
      close();
      j += 1;
    } else run.push(written[i] as string);
  }
  close();

  const known = new Set(numbersIn(heard));
  const numbers = written.filter(
    (word) => isNumber(word) && !numbersIn(word).some((value) => known.has(value)),
  );
  return { missing, numbers: [...new Set(numbers)] };
}
