/**
 * One spelling for the many a name is written in: without vowel marks, tatweel and
 * punctuation, the forms of alef, yeh and teh marbuta made one, Latin letters small and
 * without their accents, digits as 0 to 9, and single spaces.
 */
export function oneSpelling(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[\p{M}\p{Cf}ـ]/gu, "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/ٱ/g, "ا")
    .replace(/[ىی]/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/ک/g, "ك")
    .replace(/ı/g, "i")
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x6f0))
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** What an Arabic word may be once the little words written onto its front are taken off. */
export function bare(word: string): string[] {
  const forms = [word];
  for (const form of /^[وف]./u.test(word) ? [word, word.slice(1)] : [word]) {
    forms.push(form);
    if (/^[بلك]./u.test(form)) forms.push(form.slice(1));
    // «للقدس» is «ل» and «القدس», and many write it «لقدس».
    if (/^لل./u.test(form)) forms.push(`ال${form.slice(2)}`);
    if (/^ل./u.test(form)) forms.push(`ال${form.slice(1)}`);
  }
  return forms;
}

/**
 * The outlets a text names by one of their names, as whole words and however they are spelled:
 * each once, in the text's order. Where two names begin at one word the longer one is meant.
 * That a text names an outlet does not say that the work is for it: a news item may speak of
 * a city a page is named after.
 */
export function outletsNamedIn(
  text: string,
  outlets: readonly { id: number; name: string; aliases: readonly string[] }[],
): number[] {
  const words = oneSpelling(text).split(" ");
  const names = outlets
    .flatMap(({ id, name, aliases }) =>
      [name, ...aliases].map((one) => ({ id, words: oneSpelling(one).split(" ") })),
    )
    .filter((name) => name.words.join("") !== "")
    .sort((a, b) => b.words.length - a.words.length || b.words.join("").length - a.words.join("").length);
  const found: number[] = [];
  for (let at = 0; at < words.length; ) {
    const begins = bare(words[at] ?? "");
    const name = names.find(
      ({ words: [first, ...rest] }) =>
        begins.includes(first as string) && rest.every((word, i) => words[at + 1 + i] === word),
    );
    if (name !== undefined && !found.includes(name.id)) found.push(name.id);
    at += name?.words.length ?? 1;
  }
  return found;
}
