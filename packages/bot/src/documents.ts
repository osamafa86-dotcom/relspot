import { inflateRawSync } from "node:zlib";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
/** More than any article. What is larger is not one. */
export const MOST_BYTES = 40_000_000;

/** A file whose words the bot can read: plain text, or a Word document. */
export const isDocument = (name: string, mime = ""): boolean =>
  /\.(txt|docx|md)$/i.test(name) || mime === "text/plain" || mime === DOCX;

const clean = (text: string): string =>
  text
    .replace(/^\ufeff/, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

/** One file out of a zip, by the list at the zip's end. */
function unzipped(zip: Buffer, name: string): Buffer | undefined {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > zip.length) return undefined;
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  for (let i = 0; i < count && at + 46 <= zip.length; i++) {
    if (zip.readUInt32LE(at) !== 0x02014b50) return undefined;
    const nameLength = zip.readUInt16LE(at + 28);
    const found = zip.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    if (found === name) {
      const packed = zip.readUInt16LE(at + 10);
      const size = zip.readUInt32LE(at + 20);
      const local = zip.readUInt32LE(at + 42);
      if (local + 30 > zip.length) return undefined;
      const from = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(from, from + size);
      if (packed === 0) return data;
      return packed === 8 ? inflateRawSync(data, { maxOutputLength: MOST_BYTES }) : undefined;
    }
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return undefined;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const entity = (whole: string, name: string): string => {
  if (!name.startsWith("#")) return ENTITIES[name] ?? whole;
  const code = name[1] === "x" ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
};

/** The words of Word's own file: its text runs, with a line for each paragraph and break. */
function wordsOf(xml: string): string {
  let text = "";
  for (const [, tag, run] of xml.matchAll(/<(w:br|w:tab|\/w:p)\b[^>]*>|<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)) {
    if (run !== undefined) text += run.replace(/&(#x?[0-9a-fA-F]+|\w+);/g, entity);
    else text += tag === "w:tab" ? "\t" : "\n";
  }
  return text;
}

function plainText(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // What is not UTF-8 on an Arabic desk was saved by an old Notepad.
    return new TextDecoder("windows-1256").decode(bytes);
  }
}

/** The text of a document, or undefined when it cannot be read as one. */
export function textOfDocument(bytes: Buffer, name: string, mime = ""): string | undefined {
  if (bytes.length > MOST_BYTES) return undefined;
  if (!/\.docx$/i.test(name) && mime !== DOCX) return clean(plainText(bytes));
  try {
    const xml = unzipped(bytes, "word/document.xml");
    return xml === undefined ? undefined : clean(wordsOf(xml.toString("utf8")));
  } catch {
    return undefined;
  }
}
