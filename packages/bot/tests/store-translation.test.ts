import { readFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, onTestFinished } from "vitest";
import { outletProfileSchema } from "../src/outlets/profile.ts";
import { SCHEMA_VERSION } from "../src/store/schema.ts";
import { Store, type Wish } from "../src/store/store.ts";
import { backToVersion7, backToVersion8, shapeOf } from "./helpers/old-schema.ts";
import { fixtures } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

function opened(file = ":memory:"): Store {
  const store = new Store(file);
  onTestFinished(() => store.close());
  return store;
}

describe("the schema", () => {
  it("is the version a new database is written at", () => {
    expect(SCHEMA_VERSION).toBe(10);
    expect(opened().getMeta("schema_version")).toBe(String(SCHEMA_VERSION));
  });

  it("gives a database of version 7 the shape of a new one, and keeps what was in it", async () => {
    const old = path.join(await tempDir(), "relspot.db");
    const db = new Database(old);
    db.exec(readFileSync(path.join(fixtures, "schema-v7.sql"), "utf8"));
    db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', '7')").run();
    db.prepare(
      `INSERT INTO jobs (id, owner_id, chat_id, state, editor_text, outlet_id, created_at, updated_at)
       VALUES (7, 2001, 2001, 'preview_ready', 'نص الخبر', 3, 1000, 2000)`,
    ).run();
    db.close();
    const store = opened(old);
    expect(store.getMeta("schema_version")).toBe(String(SCHEMA_VERSION));
    expect(store.getJob(7)).toMatchObject({ editorText: "نص الخبر", outletId: 3, wish: null });
    expect(store.terms()).toEqual([]);
    const fresh = path.join(await tempDir(), "fresh.db");
    opened(fresh);
    expect(shapeOf(old)).toEqual(shapeOf(fresh));
  });

  it("adds to a database of version 8, and leaves the voices and names of it as they are", async () => {
    const file = path.join(await tempDir(), "relspot.db");
    const before = new Store(file);
    before.setVoice({ name: "مراسل الشمال", voiceId: "abc", by: 1 }, 1);
    before.deletePronunciation("قباطية");
    before.close();
    const raw = new Database(file);
    backToVersion8(raw);
    raw.close();
    const store = opened(file);
    expect(store.getMeta("schema_version")).toBe(String(SCHEMA_VERSION));
    expect(store.terms()).toEqual([]);
    expect(store.voices()).toMatchObject([{ name: "مراسل الشمال" }]);
    expect(store.pronunciations()).toHaveLength(8);
    const fresh = path.join(await tempDir(), "fresh.db");
    opened(fresh);
    expect(shapeOf(file)).toEqual(shapeOf(fresh));
  });

  it("is undone by the helper that writes a database of version 7", async () => {
    const file = path.join(await tempDir(), "relspot.db");
    new Store(file).close();
    const raw = new Database(file);
    backToVersion7(raw);
    raw.close();
    const bare = path.join(await tempDir(), "bare.db");
    const db = new Database(bare);
    db.exec(readFileSync(path.join(fixtures, "schema-v7.sql"), "utf8"));
    db.close();
    expect(shapeOf(file)).toEqual(shapeOf(bare));
  });
});

describe("what a request asks of language and subtitles", () => {
  const asked: Wish = { language: "tr", subtitles: true, look: "headline", bare: false, material: true };

  it("is not known until someone looked, and is kept on the request", () => {
    const store = opened();
    const job = store.createJob({ ownerId: 1, chatId: 1, now: 1 });
    expect(job.wish).toBeNull();
    store.patchJob(job.id, { wish: asked }, 2);
    expect(store.getJob(job.id)?.wish).toEqual(asked);
  });

  it("goes with a copy of the request no further than its text", () => {
    const store = opened();
    const job = store.createJob({ ownerId: 1, chatId: 1, now: 1 });
    store.patchJob(job.id, { wish: asked, editorText: "نص" }, 2);
    // Whoever asks for the copy says what it is to be.
    expect(store.copyRequest(job.id, 3)).toMatchObject({ editorText: "نص", wish: null });
  });
});

describe("the glossary", () => {
  const term = { source: "بلدية التل", language: "tr", target: "Tel Belediyesi", byId: 1, jobId: null };

  it("keeps what an admin adds as approved, and what an editor adds as proposed", () => {
    const store = opened();
    const one = store.addTerm({ ...term, status: "approved" }, 10);
    const two = store.addTerm(
      { ...term, language: "en", target: "Tel Municipality", status: "proposed" },
      11,
    );
    expect(one).toEqual({ id: one.id, ...term, status: "approved", createdAt: 10 });
    expect(store.terms()).toEqual([one, two]);
    expect(store.terms({ status: "approved" })).toEqual([one]);
    expect(store.terms({ language: "en" })).toEqual([two]);
    expect(store.term(two.id)).toEqual(two);
  });

  it("has one approved word for each in a language, however it is spelled: the newest", () => {
    const store = opened();
    store.addTerm({ ...term, status: "approved" }, 10);
    const other = store.addTerm(
      { ...term, source: "بلديّةُ  التلّ", target: "Tel Belediye Başkanlığı", status: "proposed" },
      11,
    );
    // Only proposed, it takes nobody's place.
    expect(store.terms({ status: "approved" })).toMatchObject([{ target: "Tel Belediyesi" }]);
    expect(store.approveTerm(other.id)).toBe(true);
    expect(store.terms()).toEqual([{ ...other, status: "approved" }]);
    // In another language the same word stands beside it.
    store.addTerm({ ...term, language: "en", target: "Tel Municipality", status: "approved" }, 12);
    expect(store.terms()).toHaveLength(2);
  });

  it("does not propose what is approved already, or waits already", () => {
    const store = opened();
    const one = store.addTerm({ ...term, status: "approved" }, 10);
    expect(store.addTerm({ ...term, status: "proposed" }, 11)).toEqual(one);
    const waits = store.addTerm({ ...term, target: "Tel Belediye", status: "proposed" }, 12);
    expect(store.addTerm({ ...term, target: "Tel Belediye", status: "proposed" }, 13)).toEqual(waits);
    expect(store.terms()).toHaveLength(2);
  });

  it("says whether there was anything to approve or remove", () => {
    const store = opened();
    const one = store.addTerm({ ...term, status: "proposed" }, 10);
    expect(store.approveTerm(one.id)).toBe(true);
    expect(store.approveTerm(one.id)).toBe(false);
    expect(store.removeTerm(one.id)).toBe(true);
    expect(store.removeTerm(one.id)).toBe(false);
    expect(store.approveTerm(one.id)).toBe(false);
  });
});

describe("a page's look for its subtitles", () => {
  it("is not set for a profile written before there was one", () => {
    expect(outletProfileSchema.parse({ name: "الشمال" }).subtitleLook).toBeNull();
    expect(outletProfileSchema.parse({ name: "الشمال", subtitleLook: "headline" }).subtitleLook).toBe(
      "headline",
    );
  });
});
