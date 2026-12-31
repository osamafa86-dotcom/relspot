import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../smoke/run.ts";

describe("the smoke run's commands", () => {
  it("gives a command its input and hands back what it printed and how it ended", async () => {
    const ran = await run("sh", ["-c", "cat; echo ' and out' >&2; exit 3"], { input: "in" });
    expect(ran.code).toBe(3);
    expect(ran.out).toBe("in and out\n");
  });

  it("judges a command that ended without reading its input by how it ended", async () => {
    // More than a pipe holds: the command is gone before the rest can be written.
    const ran = await run("true", [], { input: Buffer.alloc(4 * 1024 * 1024, "x") });
    expect(ran.code).toBe(0);
  });
});

describe("the smoke run's steps", () => {
  const script = readFileSync(path.resolve(import.meta.dirname, "../../scripts/stack-smoke.ts"), "utf8");
  const titles = [...script.matchAll(/^ {2}title\("([^"]+)"\);$/gm)].map((match) => match[1]);

  it("holds a sentence typed at a preview that approves the request, after a request is previewed", () => {
    expect(titles).toContain("A typed sentence approves the request");
    expect(titles.indexOf("A typed sentence approves the request")).toBe(
      titles.indexOf("A tiled iPhone picture sent as a file is previewed whole") + 1,
    );
  });

  it("gives the stand-in model the conversation's step, and types no button for that approval", () => {
    const from = script.indexOf('title("A typed sentence approves the request");');
    const step = script.slice(from, script.indexOf("\n  title(", from + 10));
    expect(step).toMatch(/s\.answer\("chat", /);
    expect(step).toMatch(/s\.text\(admin, /);
    expect(step).not.toMatch(/s\.press\(/);
  });
});
