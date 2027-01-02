import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { isDocument, textOfDocument } from "../src/documents.ts";

/** A zip with these entries, as Word writes one. */
export function zip(entries: Record<string, string | Buffer>): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let at = 0;
  for (const [name, content] of Object.entries(entries)) {
    const data = deflateRawSync(content);
    const size = Buffer.byteLength(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(Buffer.byteLength(name), 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(size, 24);
    entry.writeUInt16LE(Buffer.byteLength(name), 28);
    entry.writeUInt32LE(at, 42);
    parts.push(local, Buffer.from(name), data);
    central.push(entry, Buffer.from(name));
    at += 30 + Buffer.byteLength(name) + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, directory, end]);
}

describe("the text of a document", () => {
  it("reads Word's paragraphs, tabs and line breaks, and what its marks stand for", () => {
    const xml = `<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>العنوان &amp; النص</w:t></w:r></w:p>
      <w:p><w:r><w:t xml:space="preserve">قال </w:t></w:r><w:del><w:r><w:delText>محذوف</w:delText></w:r></w:del><w:r><w:t>«عدنا»</w:t><w:br/><w:t>اليوم&#33;</w:t></w:r></w:p></w:body></w:document>`;
    expect(textOfDocument(zip({ "[Content_Types].xml": "<x/>", "word/document.xml": xml }), "خبر.docx")).toBe(
      "العنوان & النص\nقال «عدنا»\nاليوم!",
    );
  });

  it("reads plain text however it was saved", () => {
    expect(textOfDocument(Buffer.from("\ufeffنص\r\nثان"), "a.txt")).toBe("نص\nثان");
    expect(
      textOfDocument(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("نص", "utf16le")]), "a.txt"),
    ).toBe("نص");
    // The old Arabic page of Windows.
    expect(textOfDocument(Buffer.from([0xe3, 0xd1, 0xcd, 0xc8, 0xc7]), "a.txt")).toBe("مرحبا");
  });

  it("refuses what is no document, and one that would fill the memory", () => {
    expect(textOfDocument(Buffer.from("PK not a zip"), "a.docx")).toBeUndefined();
    expect(textOfDocument(zip({ "word/other.xml": "<x/>" }), "a.docx")).toBeUndefined();
    expect(
      textOfDocument(zip({ "word/document.xml": Buffer.alloc(60_000_000, "a") }), "a.docx"),
    ).toBeUndefined();
  });

  it("knows a document by its name or its kind", () => {
    expect(isDocument("a.docx")).toBe(true);
    expect(isDocument("a.TXT")).toBe(true);
    expect(isDocument("a", "text/plain")).toBe(true);
    expect(isDocument("a.pdf")).toBe(false);
    expect(isDocument("a.html", "text/html")).toBe(false);
  });
});
