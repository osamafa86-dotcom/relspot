/** The longest text Telegram takes in one message. */
const TELEGRAM_TEXT = 4096;

/** A long text as the messages Telegram takes: cut at a line or a word where one is near. */
export function pieces(text: string, most = TELEGRAM_TEXT): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > most) {
    let at = rest.lastIndexOf("\n", most);
    if (at < most / 2) at = rest.lastIndexOf(" ", most);
    if (at < most / 2) at = most;
    // Never between the two halves of one character.
    if (/[\uD800-\uDBFF]/.test(rest.charAt(at - 1))) at -= 1;
    out.push(rest.slice(0, at));
    rest = rest.slice(at).trimStart();
  }
  if (rest !== "") out.push(rest);
  return out;
}
