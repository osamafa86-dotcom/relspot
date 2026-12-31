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
