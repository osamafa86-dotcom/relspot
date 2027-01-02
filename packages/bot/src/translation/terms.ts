import { oneSpelling, outletsNamedIn } from "../outlets/names.ts";
import type { TermRow } from "../store/store.ts";

/** The words of the glossary a text has, in its order: as whole words, and of two that begin together the longer. */
export function termsIn<T extends Pick<TermRow, "id" | "source">>(text: string, terms: readonly T[]): T[] {
  const named = outletsNamedIn(
    text,
    terms.map(({ id, source }) => ({ id, name: source, aliases: [] })),
  );
  return named.flatMap((id) => terms.find((term) => term.id === id) ?? []);
}

/** Endings are written onto a word of this many letters. A shorter one is a word of its own. */
const TAKES_ENDINGS = 4;
/** What the last letter of a word becomes before an ending: «ekmek», «ekmeği». In the spelling of `oneSpelling`. */
const SOFTENED: Record<string, string> = { k: "g", p: "b", t: "d" };

/**
 * Whether a text has a word as the glossary wants it. Its last word may have an ending of its
 * language, as Turkish puts on it: «Belediyesi'nin», «Belediyesine».
 */
export function termUsed(text: string, target: string): boolean {
  // What Arabic writes onto the front of a word is known where outlets are looked for.
  if (/\p{Script=Arabic}/u.test(target)) return termsIn(text, [{ id: 1, source: target }]).length > 0;
  const wanted = oneSpelling(target).split(" ");
  const last = wanted.at(-1) ?? "";
  if (last === "") return true;
  const stems = [
    last,
    ...(SOFTENED[last.at(-1) ?? ""] ? [last.slice(0, -1) + SOFTENED[last.at(-1) ?? ""]] : []),
  ];
  const ends = (word: string): boolean =>
    word === last || (last.length >= TAKES_ENDINGS && stems.some((stem) => word.startsWith(stem)));
  const words = oneSpelling(text).split(" ");
  return words.some((_, at) =>
    wanted.every((word, i) => {
      const there = words[at + i];
      return there !== undefined && (i === wanted.length - 1 ? ends(there) : there === word);
    }),
  );
}
