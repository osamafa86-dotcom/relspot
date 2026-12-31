import { countGraphemes } from "./fields.ts";

/** Words that lead the one after them: a line begins with one, and does not end on one. */
const LEADING = new Set(
  [
    "في من إلى الى على عن عند مع بعد قبل خلال بين حتى أن إن أنّ إنّ ثم أو كما منذ ضد نحو حول دون تحت فوق أمام وسط رغم لا لم لن قد",
    "a an the in of to for on at by and or with from after before over under into as is are was were",
    "ve veya ya bir bu şu o en ama",
  ].flatMap((words) => words.split(" ")),
);
const leads = (word: string | undefined): boolean => LEADING.has((word ?? "").toLowerCase());

/** How good a place to cut each sign makes: more than half a text's balance, or all of it. */
const pauseAfter = (word: string): number =>
  /[:؛;.!?؟–—|]$/u.test(word) ? 1 : /[،,]$/u.test(word) ? 0.6 : 0;

/**
 * Cuts a text in two at a space: its beginning, and a last phrase of at most `maxChars`
 * characters to set apart from it. Of the possible places it takes the one that leaves the
 * two parts nearest in length, and prefers one where the text pauses or a joining word
 * begins. Nothing is added, dropped or moved. Undefined for a text that cannot be cut.
 */
export function splitPhrase(text: string, maxChars: number): { lead: string; phrase: string } | undefined {
  const words = text.trim().split(/\s+/);
  let best: { cost: number; lead: string; phrase: string } | undefined;
  for (let at = 1; at < words.length; at++) {
    const lead = words.slice(0, at).join(" ");
    const phrase = words.slice(at).join(" ");
    const [before, after] = [countGraphemes(lead), countGraphemes(phrase)];
    if (after > maxChars) continue;
    const cost =
      Math.abs(before - after) / (before + after) -
      (leads(words[at]) ? 0.5 : 0) -
      pauseAfter(words[at - 1] ?? "") +
      (leads(words[at - 1]) ? 0.6 : 0) +
      (/\p{L}/u.test(phrase) && /\p{L}/u.test(lead) ? 0 : 1);
    if (!best || cost < best.cost - 1e-9) best = { cost, lead, phrase };
  }
  return best && { lead: best.lead, phrase: best.phrase };
}
