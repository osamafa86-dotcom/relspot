import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { OWN_TEMPLATE_ID, parseManifest } from "@relspot/core";
import { describe, expect, it } from "vitest";
import {
  type CheckedDesign,
  checkDesign,
  type DesignFile,
  readTemplateFolder,
  removeTemplateFolder,
  type StoredFile,
  textFiles,
  writeTemplateFolder,
} from "../src/design-files.ts";
import { repoRoot } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

const LIMITS = { maxFiles: 12, maxBytes: 256 * 1024 };
const frame = path.join(repoRoot, "templates", "frame");
const read = (name: string): string => readFileSync(path.join(frame, name), "utf8");

/** The frame template as a designer would hand it in. */
const good = (): DesignFile[] => [
  { name: "template.json", content: read("template.json") },
  { name: "index.html", content: read("index.html") },
  { name: "style.css", content: read("style.css") },
];
const withFile = (file: DesignFile): DesignFile[] => [
  ...good().filter((other) => other.name !== file.name),
  file,
];
const withHtml = (change: (html: string) => string): DesignFile[] =>
  withFile({ name: "index.html", content: change(read("index.html")) });
const withManifest = (change: (manifest: Record<string, unknown>) => void): DesignFile[] => {
  const manifest = JSON.parse(read("template.json")) as Record<string, unknown>;
  change(manifest);
  return withFile({ name: "template.json", content: JSON.stringify(manifest) });
};

const check = (
  files: DesignFile[],
  fields: Record<string, string> = { caption: "سطر الطلب" },
): CheckedDesign => checkDesign(files, fields, LIMITS);
const problems = (checked: CheckedDesign): string[] => (checked.ok ? [] : checked.problems);
const text = (files: StoredFile[], name: string): string =>
  Buffer.from(files.find((file) => file.name === name)?.base64 ?? "", "base64").toString("utf8");

describe("what a designer writes", () => {
  it("passes when sound, with the id custom and the request's text as its example", () => {
    const checked = check(good());
    if (!checked.ok) throw new Error(checked.problems.join("; "));
    expect(checked.manifest.id).toBe(OWN_TEMPLATE_ID);
    expect(checked.manifest.example.fields).toEqual({ caption: "سطر الطلب" });
    expect(checked.files.map((file) => file.name).sort()).toEqual([
      "index.html",
      "style.css",
      "template.json",
    ]);
    // The stored description is the checked one, and loads as it is.
    expect(parseManifest(JSON.parse(text(checked.files, "template.json")))).toEqual(checked.manifest);
    expect(text(checked.files, "index.html")).toBe(read("index.html"));
  });

  it.each([
    ["../evil.css"],
    ["run.js"],
    ["a.png"],
    [".hidden.css"],
    ["sub/style.css"],
    ["STYLE.CSS"],
    ["template.json.bak"],
    ["index.htm"],
    ["-x.css"],
    [""],
  ])("refuses a file named %j", (name) => {
    const checked = check([...good(), { name, content: "a{}" }]);
    expect(problems(checked).join("\n")).toContain(JSON.stringify(name));
    expect(problems(checked).join("\n")).toMatch(/may not be written/);
  });

  it("takes pictures drawn as svg, and more than one style sheet", () => {
    const checked = check([
      ...good(),
      { name: "mark-2.svg", content: '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h4v4z"/></svg>' },
      { name: "extra.css", content: ".x{color:red}" },
    ]);
    expect(problems(checked)).toEqual([]);
  });

  it("refuses a script of its own, in html and in svg", () => {
    const inHtml = check(withHtml((html) => html.replace("</body>", "<script>alert(1)</script></body>")));
    expect(problems(inHtml).join("\n")).toMatch(/index\.html.*script/);
    const elsewhere = check(
      withHtml((html) => html.replace("</body>", '<script src="other.js" defer></script></body>')),
    );
    expect(problems(elsewhere).join("\n")).toMatch(/index\.html.*script/);
    const inSvg = check([...good(), { name: "mark.svg", content: "<svg><SCRIPT >x()</SCRIPT></svg>" }]);
    expect(problems(inSvg).join("\n")).toMatch(/mark\.svg.*script/);
  });

  it("allows the shared runtime once, and nothing inside its tag", () => {
    expect(problems(check(good()))).toEqual([]);
    const filled = check(
      withHtml((html) =>
        html.replace(
          '<script src="/shared/runtime.js" defer></script>',
          '<script src="/shared/runtime.js" defer>x()</script>',
        ),
      ),
    );
    expect(problems(filled).join("\n")).toMatch(/script/);
  });

  it("refuses a script that dresses up as the runtime's", () => {
    const RUNTIME = '<script src="/shared/runtime.js" defer></script>';
    const dressed = [
      // The runtime's address inside another attribute's value.
      `<script src="/template/a.css" data-x=" src='/shared/runtime.js'" defer></script>`,
      `<script src="data:text/javascript,x()" data-x=" src='/shared/runtime.js'" defer></script>`,
      // Two addresses: the browser takes the first.
      '<script src="/template/a.css" src="/shared/runtime.js" defer></script>',
      // The runtime with something more in its tag.
      '<script src="/shared/runtime.js" defer onload="x()"></script>',
      '<script src="/shared/runtime.js" defer type="module"></script>',
      '<script src="/shared/runtime.js?x" defer></script>',
    ];
    for (const tag of dressed) {
      const instead = check([
        ...withHtml((html) => html.replace(RUNTIME, tag)),
        { name: "a.css", content: "x()" },
      ]);
      expect(problems(instead).join("\n"), tag).toMatch(/index\.html: holds a <script> of its own/);
      const beside = check([
        ...withHtml((html) => html.replace("</body>", `${tag}</body>`)),
        { name: "a.css", content: "x()" },
      ]);
      expect(problems(beside).join("\n"), tag).toMatch(/index\.html: holds a <script> of its own/);
    }
    const twice = check(withHtml((html) => html.replace("</body>", `${RUNTIME}</body>`)));
    expect(problems(twice).join("\n")).toMatch(/index\.html: holds a <script> of its own/);
  });

  it("takes the runtime's line with its two attributes in either order and either quotes", () => {
    const RUNTIME = '<script src="/shared/runtime.js" defer></script>';
    for (const tag of [
      "<script src='/shared/runtime.js' defer></script>",
      '<script defer src="/shared/runtime.js"></script>',
      '<SCRIPT  src="/shared/runtime.js"  defer ></SCRIPT>',
    ]) {
      expect(problems(check(withHtml((html) => html.replace(RUNTIME, tag)))), tag).toEqual([]);
    }
  });

  it("holds the words of a description to a length a card and a later request can carry", () => {
    const long = (count: number): string => "ن".repeat(count);
    const named = check(withManifest((manifest) => Object.assign(manifest, { name: long(41) })));
    expect(problems(named).join("\n")).toMatch(/template\.json: name is 41 characters; the limit is 40/);
    const described = check(withManifest((manifest) => Object.assign(manifest, { description: long(301) })));
    expect(problems(described).join("\n")).toMatch(
      /template\.json: description is 301 characters; the limit is 300/,
    );
    const labelled = check(
      withManifest((manifest) => {
        const fields = manifest.fields as { key: string; label: string }[];
        (fields[0] as { label: string }).label = long(41);
      }),
    );
    expect(problems(labelled).join("\n")).toMatch(
      /template\.json: the label of the field "caption" is 41 characters; the limit is 40/,
    );
    const many = check(
      withManifest((manifest) => {
        const fields = manifest.fields as unknown[];
        for (let index = 0; index < 20; index++) {
          fields.push({ key: `extra${index}`, label: "حقل", required: false, type: "boolean" });
        }
      }),
    );
    expect(problems(many).join("\n")).toMatch(/template\.json: describes 2\d fields; the limit is 20/);
    // At the limits it passes.
    const atLimit = check(
      withManifest((manifest) => Object.assign(manifest, { name: long(40), description: long(300) })),
    );
    expect(problems(atLimit)).toEqual([]);
  });

  it("refuses an inline handler and a javascript: address", () => {
    const handler = check(withHtml((html) => html.replace("<body>", '<body onload="x()">')));
    expect(problems(handler).join("\n")).toMatch(/index\.html.*onload/);
    const address = check(
      withHtml((html) => html.replace("</body>", '<a href="JavaScript:x()">a</a></body>')),
    );
    expect(problems(address).join("\n")).toMatch(/index\.html.*javascript:/);
    const inSvg = check([...good(), { name: "mark.svg", content: '<svg onload = "x()"></svg>' }]);
    expect(problems(inSvg).join("\n")).toMatch(/mark\.svg.*onload/);
  });

  it.each([
    ['<iframe src="x.html"></iframe>', /iframe/],
    ['<object data="x.svg"></object>', /object/],
    ['<embed src="x.svg" />', /embed/],
    ['<meta http-equiv="refresh" content="0;url=http://example.com" />', /http-equiv/],
    ['<base href="http://example.com/" />', /base/],
    ['<img src="data:text/html;base64,AAAA" />', /data:text\/html/],
    ['<link rel="import" href="x.html" />', /<link>/],
  ])("refuses %s", (tag, named) => {
    const checked = check(withHtml((html) => html.replace("</body>", `${tag}</body>`)));
    expect(problems(checked).join("\n")).toMatch(named);
  });

  it("refuses more files or more bytes than the limits", () => {
    const many = check([
      ...good(),
      ...Array.from({ length: 10 }, (_, i) => ({ name: `s${i}.css`, content: "a{}" })),
    ]);
    expect(problems(many).join("\n")).toMatch(/13 files.*12/);
    const large = check(withFile({ name: "style.css", content: `/*${"x".repeat(300 * 1024)}*/` }));
    expect(problems(large).join("\n")).toMatch(/256 KB/);
  });

  it("refuses a description that is not valid, with the parser's words", () => {
    const checked = check(
      withManifest((manifest) => {
        (manifest.fields as Record<string, unknown>[])[0] = {
          key: "caption",
          label: "سطر",
          type: "text",
          required: false,
          maxChars: "many",
        };
      }),
    );
    expect(problems(checked).join("\n")).toMatch(/template\.json.*fields\.0\.maxChars/);
    const broken = check(withFile({ name: "template.json", content: "{" }));
    expect(problems(broken).join("\n")).toMatch(/template\.json is not JSON/);
    const list = check(withFile({ name: "template.json", content: "[]" }));
    expect(problems(list).join("\n")).toMatch(/template\.json/);
  });

  it("refuses a value that does not suit a field", () => {
    const required = check(
      withManifest((manifest) => {
        (manifest.fields as Record<string, unknown>[]).push({
          key: "headline",
          label: "العنوان",
          type: "text",
          required: true,
          maxChars: 60,
        });
      }),
    );
    expect(problems(required).join("\n")).toMatch(/headline/);
    const long = check(good(), { caption: "س".repeat(121) });
    expect(problems(long).join("\n")).toMatch(/caption.*121 characters/);
    const unknown = check(good(), { caption: "سطر", extra: "x" });
    expect(problems(unknown).join("\n")).toMatch(/extra/);
  });

  it.each([
    ['<link rel="stylesheet" href="/brand/brand.css" />'],
    ['<link rel="stylesheet" href="/shared/base.css" />'],
    ['<script src="/shared/runtime.js" defer></script>'],
  ])("refuses a page without the head line %s", (line) => {
    const checked = check(withHtml((html) => html.replace(line, "")));
    expect(problems(checked).join("\n")).toMatch(/index\.html.*<head>/);
  });

  it("refuses head lines in another order, and a runtime that is not deferred", () => {
    const swapped = check(
      withHtml((html) =>
        html
          .replace('<link rel="stylesheet" href="/brand/brand.css" />', "@@")
          .replace(
            '<link rel="stylesheet" href="/shared/base.css" />',
            '<link rel="stylesheet" href="/brand/brand.css" />',
          )
          .replace("@@", '<link rel="stylesheet" href="/shared/base.css" />'),
      ),
    );
    expect(problems(swapped).join("\n")).toMatch(/in this order/);
    const eager = check(
      withHtml((html) => html.replace('src="/shared/runtime.js" defer', 'src="/shared/runtime.js"')),
    );
    expect(problems(eager).join("\n")).toMatch(/defer/);
  });

  it("refuses two files of one name, and a design without its two main files", () => {
    const twice = check([...good(), { name: "style.css", content: "a{}" }]);
    expect(problems(twice).join("\n")).toMatch(/"style\.css" is written twice/);
    const noPage = check(good().filter((file) => file.name !== "index.html"));
    expect(problems(noPage).join("\n")).toMatch(/index\.html is missing/);
    const noDescription = check(good().filter((file) => file.name !== "template.json"));
    expect(problems(noDescription).join("\n")).toMatch(/template\.json is missing/);
  });

  it("names every problem at once", () => {
    const checked = check([
      ...withHtml((html) => html.replace("<body>", '<body onclick="x()">')),
      { name: "run.js", content: "x()" },
    ]);
    expect(problems(checked).length).toBeGreaterThanOrEqual(2);
  });

  it("keeps the files carried over from the template it started from", () => {
    const picture: StoredFile = { name: "texture.png", base64: Buffer.from([1, 2, 3]).toString("base64") };
    const checked = checkDesign(good(), { caption: "سطر" }, LIMITS, [picture]);
    if (!checked.ok) throw new Error(checked.problems.join("; "));
    expect(checked.files).toContainEqual(picture);
    // A carried file never replaces one the designer wrote, and is never a way around the names.
    const clash = checkDesign(good(), { caption: "سطر" }, LIMITS, [
      { name: "style.css", base64: Buffer.from("x").toString("base64") },
    ]);
    if (!clash.ok) throw new Error(clash.problems.join("; "));
    expect(text(clash.files, "style.css")).toBe(read("style.css"));
    const odd = checkDesign(good(), { caption: "سطر" }, LIMITS, [
      { name: "run.js", base64: "" },
      { name: "../x.png", base64: "" },
      { name: "preview.jpg", base64: "" },
    ]);
    if (!odd.ok) throw new Error(odd.problems.join("; "));
    expect(odd.files.map((file) => file.name).sort()).toEqual(["index.html", "style.css", "template.json"]);
  });
});

describe("a template's folder", () => {
  const stored = (): StoredFile[] => {
    const checked = check(good());
    if (!checked.ok) throw new Error(checked.problems.join("; "));
    return checked.files;
  };

  it("is replaced in one move, and read back as it was written", async () => {
    const dir = path.join(await tempDir(), OWN_TEMPLATE_ID);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "old.css"), "a{}");
    const files = stored();
    await writeTemplateFolder(dir, files);
    expect(readdirSync(dir).sort()).toEqual(["index.html", "style.css", "template.json"]);
    expect(readdirSync(path.dirname(dir))).toEqual([OWN_TEMPLATE_ID]);
    const back = await readTemplateFolder(dir);
    expect(back.sort((a, b) => a.name.localeCompare(b.name))).toEqual(
      files.sort((a, b) => a.name.localeCompare(b.name)),
    );
  });

  it("is read without its preview", async () => {
    const files = await readTemplateFolder(frame);
    expect(files.map((file) => file.name).sort()).toEqual(["index.html", "style.css", "template.json"]);
    expect(textFiles(files).find((file) => file.name === "index.html")?.content).toBe(read("index.html"));
  });

  it("gives the designer its text files only", () => {
    const files: StoredFile[] = [
      ...stored(),
      { name: "texture.png", base64: "AQID" },
      { name: "mark.svg", base64: Buffer.from("<svg/>").toString("base64") },
    ];
    expect(
      textFiles(files)
        .map((file) => file.name)
        .sort(),
    ).toEqual(["index.html", "mark.svg", "style.css", "template.json"]);
  });

  it("is written under another id and name, changing the description only", async () => {
    const dir = path.join(await tempDir(), "team-7");
    await writeTemplateFolder(dir, stored(), { id: "team-7", name: "عاجل أحمر" });
    const manifest = parseManifest(JSON.parse(await readFile(path.join(dir, "template.json"), "utf8")));
    expect([manifest.id, manifest.name]).toEqual(["team-7", "عاجل أحمر"]);
    expect(manifest.example.fields).toEqual({ caption: "سطر الطلب" });
    expect(await readFile(path.join(dir, "index.html"), "utf8")).toBe(read("index.html"));
    // Under another id alone, the name stays.
    await writeTemplateFolder(dir, stored(), { id: "team-7" });
    expect(JSON.parse(await readFile(path.join(dir, "template.json"), "utf8")).name).toBe("إطار");
  });

  it("refuses to write a file outside the folder", async () => {
    const dir = path.join(await tempDir(), OWN_TEMPLATE_ID);
    await expect(writeTemplateFolder(dir, [{ name: "../x.css", base64: "" }])).rejects.toThrow(/x\.css/);
    expect(existsSync(dir)).toBe(false);
    expect(readdirSync(path.dirname(dir))).toEqual([]);
  });

  it("is removed whole, and removing what is not there is no error", async () => {
    const dir = path.join(await tempDir(), OWN_TEMPLATE_ID);
    await writeTemplateFolder(dir, stored());
    await removeTemplateFolder(dir);
    expect(existsSync(dir)).toBe(false);
    await removeTemplateFolder(dir);
  });
});
