import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { ipaOf } from "../src/narration/pronounce.ts";
import { SCHEMA_VERSION } from "../src/store/schema.ts";
import { Store } from "../src/store/store.ts";
import { backToVersion7 } from "./helpers/old-schema.ts";
import { tempDir } from "./helpers/temp.ts";

describe("the dictionary", () => {
  it("begins with the names that were approved, each said as its marks say", () => {
    const names = new Store(":memory:").pronunciations();
    expect(names).toHaveLength(9);
    for (const { marked, ipa } of names) expect(ipaOf(marked)).toBe(ipa);
  });

  it("keeps one way of saying a name, whatever its spelling, and forgets it when told to", async () => {
    const file = path.join(await tempDir(), "bot.db");
    const store = new Store(file);
    store.setPronunciation({ name: "قباطيه", marked: "", ipa: "x", by: 7 }, 5);
    expect(store.pronunciations()).toHaveLength(9);
    expect(store.pronunciations().find(({ ipa }) => ipa === "x")).toMatchObject({ byUser: 7, at: 5 });
    expect(store.deletePronunciation("قباطية")).toBe(true);
    expect(store.deletePronunciation("قباطية")).toBe(false);
    store.close();
    // What came with the bot does not come back once it was deleted.
    expect(new Store(file).pronunciations()).toHaveLength(8);
  });
});

describe("the voices", () => {
  it("are one to a name, and another id asks for the consent anew", () => {
    const store = new Store(":memory:");
    const made = store.setVoice({ name: "مراسل جنين", voiceId: "abc", by: 1 }, 1);
    expect(made).toMatchObject({ name: "مراسل جنين", voiceId: "abc", agreed: false });
    expect(store.setVoiceAgreed(made.id, true)).toBe(true);
    expect(store.setVoice({ name: "مراسل جنين", voiceId: "abc", by: 1 }, 2).agreed).toBe(true);
    expect(store.setVoice({ name: "مراسل جنين", voiceId: "def", by: 1 }, 3)).toMatchObject({
      id: made.id,
      voiceId: "def",
      agreed: false,
    });
    expect(store.voices()).toHaveLength(1);
    expect(store.deleteVoice(made.id)).toBe(true);
    expect(store.voices()).toEqual([]);
  });
});

describe("a database of version 7", () => {
  it("is brought up with everything in it", async () => {
    const file = path.join(await tempDir(), "bot.db");
    new Store(file).close();
    const old = new Database(file);
    backToVersion7(old);
    old.close();
    const store = new Store(file);
    expect(store.getMeta("schema_version")).toBe(String(SCHEMA_VERSION));
    expect(store.pronunciations()).toHaveLength(9);
    expect(store.voices()).toEqual([]);
  });
});
