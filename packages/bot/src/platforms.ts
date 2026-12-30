/** A place the team publishes to: its name for editors and how long a post may be there. */
export interface Platform {
  id: string;
  name: string;
  maxChars: number;
  /** The length of a post as the platform counts it. */
  count(text: string): number;
}

const URL = /https?:\/\/\S+/g;
/** X shortens every link to this many characters, whatever its length. */
const X_URL_LENGTH = 23;

function xWeight(codePoint: number): number {
  const light =
    codePoint <= 0x10ff ||
    (codePoint >= 0x2000 && codePoint <= 0x200d) ||
    (codePoint >= 0x2010 && codePoint <= 0x201f) ||
    (codePoint >= 0x2032 && codePoint <= 0x2037);
  return light ? 1 : 2;
}

/**
 * The length of a post as X counts it: a link counts 23, Latin, Arabic and other
 * light scripts count 1 per character, and everything else (emoji, CJK) counts 2.
 */
export function xLength(text: string): number {
  let total = 0;
  let rest = text.replace(URL, () => {
    total += X_URL_LENGTH;
    return "";
  });
  rest = rest.normalize("NFC");
  for (const char of rest) total += xWeight(char.codePointAt(0) ?? 0);
  return total;
}

/** UTF-16 units: what Instagram and Facebook count, and what one Telegram message is limited by. */
const units = (text: string): number => text.length;

export const PLATFORMS: Record<string, Platform> = {
  x: { id: "x", name: "إكس", maxChars: 280, count: xLength },
  instagram: { id: "instagram", name: "إنستغرام", maxChars: 2200, count: units },
  facebook: { id: "facebook", name: "فيسبوك", maxChars: 4096, count: units },
  telegram: { id: "telegram", name: "تيليجرام", maxChars: 4096, count: units },
};
