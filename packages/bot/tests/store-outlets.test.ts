import { readFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, onTestFinished } from "vitest";
import { outletProfileSchema, plainProfile } from "../src/outlets/profile.ts";
import { SCHEMA_VERSION } from "../src/store/schema.ts";
import { Store } from "../src/store/store.ts";
import { makeApp } from "./helpers/app.ts";
import { backToVersion6, shapeOf } from "./helpers/old-schema.ts";
import { addNorth, addSouth, northFiles, northProfile } from "./helpers/outlets.ts";
import { fixtures } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

function opened(file = ":memory:"): Store {
  const store = new Store(file);
  onTestFinished(() => store.close());
  return store;
}

const builtin = (store: Store) =>
  store.addOutlet({ profile: plainProfile("البوت"), files: {}, builtin: true, by: null }, 1);

describe("schema 7", () => {
  it("is the version a new database is written at", () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(7);
    expect(opened().getMeta("schema_version")).toBe(String(SCHEMA_VERSION));
  });

  it("gives a database of version 6 the shape of a new one, and keeps what was in it", async () => {
    const old = path.join(await tempDir(), "relspot.db");
    const db = new Database(old);
    db.exec(readFileSync(path.join(fixtures, "schema-v6.sql"), "utf8"));
    db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', '6')").run();
    db.prepare(
      `INSERT INTO jobs (id, owner_id, chat_id, state, editor_text, created_at, updated_at)
       VALUES (7, 2001, 2001, 'preview_ready', 'نص الخبر', 1000, 2000)`,
    ).run();
    db.prepare(
      `INSERT INTO groups (chat_id, thread_id, template_id, title, linked_by, linked_at)
       VALUES (-5, 0, 'news', 'أخبار', 1, 1)`,
    ).run();
    db.close();
    const store = opened(old);
    expect(store.getMeta("schema_version")).toBe(String(SCHEMA_VERSION));
    expect(store.getJob(7)).toMatchObject({ editorText: "نص الخبر", outletId: null, outletVersion: null });
    expect(store.groups()).toMatchObject([{ templateId: "news" }]);
    expect(store.outlets()).toEqual([]);
    const fresh = path.join(await tempDir(), "fresh.db");
    opened(fresh);
    expect(shapeOf(old)).toEqual(shapeOf(fresh));
  });

  it("is undone by the helper that writes a database of version 6", async () => {
    const file = path.join(await tempDir(), "relspot.db");
    new Store(file).close();
    const raw = new Database(file);
    backToVersion6(raw);
    raw.close();
    const bare = path.join(await tempDir(), "bare.db");
    const db = new Database(bare);
    db.exec(readFileSync(path.join(fixtures, "schema-v6.sql"), "utf8"));
    db.close();
    expect(shapeOf(file)).toEqual(shapeOf(bare));
  });
});

describe("an outlet's profile", () => {
  it("leaves out what is not set", () => {
    expect(outletProfileSchema.parse({ name: " الشمال " })).toEqual(plainProfile("الشمال"));
    expect(plainProfile("x")).toMatchObject({
      sizes: [],
      networks: [],
      headlineMax: null,
      sourceRequired: false,
    });
  });

  it.each([
    [{ name: "" }],
    [{ name: "x", colors: { accent: "red" } }],
    [{ name: "x", colors: { shade: "#111111" } }],
    [{ name: "x", sizes: ["2:1"] }],
    [{ name: "x", networks: ["myspace"] }],
    [{ name: "x", hashtags: ["بلا وسم"] }],
    [{ name: "x", logo: { file: "../logo.png", fileOnDark: "logo.png" } }],
    [{ name: "x", anything: 1 }],
  ])("refuses what cannot be used: %j", (profile) => {
    expect(outletProfileSchema.safeParse(profile).success).toBe(false);
  });
});

describe("outlets in the store", () => {
  it("are listed the built-in first, then by name", () => {
    const store = opened();
    addNorth(store);
    addSouth(store);
    builtin(store);
    expect(store.outlets().map((one) => one.profile.name)).toEqual(["البوت", "الجنوب", "الشمال بوست"]);
    expect(store.outlets()[0]).toMatchObject({ builtin: true, version: 1, files: {}, deletedAt: null });
  });

  it("keep every version a request may have begun with, and share the files that stayed", () => {
    const store = opened();
    const first = addNorth(store);
    const second = store.changeOutlet(
      first.id,
      {
        profile: northProfile({ colors: { accent: "#123456" } }),
        files: {
          "logo.png": Buffer.from("a new logo"),
          "logo-on-dark.png": first.files["logo-on-dark.png"] as string,
        },
        by: 1001,
      },
      2000,
    );
    expect(second).toMatchObject({ id: first.id, version: 2 });
    expect(store.outlet(first.id)?.profile.colors).toEqual({ accent: "#123456" });
    expect(store.outlet(first.id, 1)).toEqual(first);
    const bytes = (version: number, name: string) =>
      store.outletFile(store.outlet(first.id, version)?.files[name] ?? "")?.toString();
    expect([bytes(1, "logo.png"), bytes(2, "logo.png")]).toEqual(["the north's logo", "a new logo"]);
    expect(bytes(2, "logo-on-dark.png")).toBe("the north's logo on dark");
    expect(second.files["logo-on-dark.png"]).toBe(first.files["logo-on-dark.png"]);
  });

  it("go from the list when deleted, stay for what was begun, and never all go", () => {
    const store = opened();
    const north = addNorth(store);
    expect(store.deleteOutlet(north.id, 5)).toBe(false);
    const south = addSouth(store);
    expect(store.deleteOutlet(north.id, 5)).toBe(true);
    expect(store.deleteOutlet(north.id, 6)).toBe(false);
    expect(store.outlets().map((one) => one.id)).toEqual([south.id]);
    expect(store.outlet(north.id)).toMatchObject({ deletedAt: 5, files: { "logo.png": expect.any(String) } });
  });

  it("refuse a profile that names a file they were not given", () => {
    const store = opened();
    const { "logo-on-dark.png": _, ...files } = northFiles();
    expect(() => store.addOutlet({ profile: northProfile(), files, by: 1 }, 1)).toThrow(/logo-on-dark\.png/);
    expect(store.outlets()).toEqual([]);
  });

  it("are what a request and a group are of", () => {
    const store = opened();
    const north = addNorth(store);
    const job = store.createJob({ ownerId: 1, chatId: 1, now: 1 });
    expect(job).toMatchObject({ outletId: null, outletVersion: null });
    store.patchJob(job.id, { outletId: north.id, outletVersion: 1 }, 2);
    expect(store.getJob(job.id)).toMatchObject({ outletId: north.id, outletVersion: 1 });
    const group = {
      chatId: -5,
      threadId: 0,
      templateId: null,
      title: "g",
      topic: null,
      linkedBy: 1,
      linkedAt: 1,
    };
    store.linkGroup({ ...group, outletId: north.id });
    expect(store.groupOf({ chatId: -5, threadId: 3 })?.outletId).toBe(north.id);
    store.linkGroup(group);
    expect(store.groupOf({ chatId: -5, threadId: 0 })?.outletId).toBeUndefined();
  });
});

describe("the built-in identity", () => {
  it("is an outlet, made once, with the name its file gives", async () => {
    const t = await makeApp();
    const name = JSON.parse(readFileSync(path.join(t.renderer.brandDir, "brand.json"), "utf8")).name;
    const [only, ...others] = t.store.outlets();
    expect(others).toEqual([]);
    expect(only).toMatchObject({ builtin: true, files: {}, profile: plainProfile(name) });
    t.store.changeOutlet(only?.id ?? 0, { profile: plainProfile("اسم آخر"), files: {}, by: 1 }, 5);
    t.store.ensureBuiltinOutlet(name, 6);
    expect(t.store.outlets().map((one) => one.profile.name)).toEqual(["اسم آخر"]);
    addNorth(t.store);
    t.store.deleteOutlet(only?.id ?? 0, 7);
    t.store.ensureBuiltinOutlet(name, 8);
    expect(t.store.outlets().map((one) => one.builtin)).toEqual([false]);
  });
});
