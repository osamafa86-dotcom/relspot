import { readdirSync } from "node:fs";
import path from "node:path";
import { loadRendererConfig } from "@relspot/renderer";
import { describe, expect, it, onTestFinished } from "vitest";
import { createLocalRenderer } from "../src/renderer-port.ts";
import { FakeClaude } from "./helpers/fake-claude.ts";
import { designsANewStyle } from "./helpers/live-designer.ts";
import { tempDir } from "./helpers/temp.ts";

// The case the live checks run against a real provider, here against stand-ins: what it
// takes for it to pass, what it reports, and that it fails by name.
describe("the live check of the designer, with the real renderer", () => {
  const renderer = async () => {
    const port = await createLocalRenderer(loadRendererConfig({}));
    onTestFinished(() => port.close());
    return port;
  };

  it("passes for a provider whose design the renderer draws in every size, and reports each request", {
    timeout: 240_000,
  }, async () => {
    // The stand-in writes the example it was shown, and keeps it when it sees its check.
    const keep = await tempDir();
    const report = await designsANewStyle({
      provider: new FakeClaude(),
      renderer: await renderer(),
      model: "a-stand-in",
      keep,
    });
    // What was designed is kept to be looked at: the previews and the template's files.
    expect(readdirSync(path.join(keep, "a-stand-in")).sort()).toEqual([
      "preview-p1-1x1.jpg",
      "preview-p1-9x16.jpg",
      "template",
    ]);
    expect(readdirSync(path.join(keep, "a-stand-in", "template")).sort()).toEqual([
      "index.html",
      "style.css",
      "template.json",
    ]);
    const lines = report.split("\n");
    expect(lines[0]).toMatch(
      /^designer \(a-stand-in\): a new style for 9:16, 1:1 in 2 requests, \d+ s, 200 tokens in and 40 out$/,
    );
    expect(lines[1]).toMatch(
      /^ {2}request 1: design, \d+ s, 100 tokens in, 20 out; its check found nothing$/,
    );
    expect(lines[2]).toMatch(/^ {2}request 2: keep, \d+ s, 100 tokens in, 20 out$/);
    expect(lines).toHaveLength(3);
  });

  it("fails, with what each check found, for a provider whose design never passes", {
    timeout: 240_000,
  }, async () => {
    const provider = new FakeClaude();
    const broken = { outcome: "design" as const, files: [], fields: [], note: "" };
    provider.reply("design", broken, broken, broken, broken);
    const failed = designsANewStyle({ provider, renderer: await renderer(), model: "a-stand-in" });
    await expect(failed).rejects.toThrow(/the designer made no style that can be previewed/);
    await expect(failed).rejects.toThrow(
      /request 4: design, \d+ s, 100 tokens in, 20 out; its check found:\n {4}- /,
    );
  });
});
