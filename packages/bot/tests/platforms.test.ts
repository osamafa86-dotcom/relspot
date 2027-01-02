import { describe, expect, it } from "vitest";
import { PLATFORMS, xLength } from "../src/platforms.ts";

describe("platforms", () => {
  it("lists the four default platforms with their names and limits", () => {
    expect(Object.values(PLATFORMS).map((p) => [p.id, p.name, p.maxChars])).toEqual([
      ["x", "إكس", 280],
      ["instagram", "إنستغرام", 2200],
      ["facebook", "فيسبوك", 4096],
      ["telegram", "تيليجرام", 4096],
    ]);
  });

  it("counts an X post the way X does", () => {
    expect(xLength("خبر عاجل")).toBe(8);
    expect(xLength("abc")).toBe(3);
    expect(xLength("a https://example.com/a/very/long/path?x=1 b")).toBe(2 + 23 + 2);
    expect(xLength("http://t.co")).toBe(23);
    expect(xLength("ok 🙂")).toBe(5);
    expect(xLength("日本")).toBe(4);
    expect(xLength("")).toBe(0);
    expect(PLATFORMS.x?.count("خبر عاجل")).toBe(8);
  });

  it("counts the other platforms in UTF-16 units, as one Telegram message does", () => {
    expect(PLATFORMS.instagram?.count("ab")).toBe(2);
    expect(PLATFORMS.telegram?.count("ok 🙂")).toBe(5);
    expect(PLATFORMS.facebook?.count("خبر")).toBe(3);
  });
});
