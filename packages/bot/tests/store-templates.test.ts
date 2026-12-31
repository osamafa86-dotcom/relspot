import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { StoredFile } from "../src/design-files.ts";
import { SCHEMA_VERSION } from "../src/store/schema.ts";
import { Store, type TeamTemplateRow } from "../src/store/store.ts";
import { tempDir } from "./helpers/temp.ts";

const open: Store[] = [];
function memory(): Store {
  const store = new Store(":memory:");
  open.push(store);
  return store;
}
afterEach(() => {
  for (const store of open.splice(0)) store.close();
});

const base64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");
const FILES: StoredFile[] = [
  { name: "template.json", base64: base64('{"id":"custom"}') },
  { name: "index.html", base64: base64("<!doctype html><title>عنوان</title>") },
];
const OTHER: StoredFile[] = [{ name: "index.html", base64: base64("<p>ثانٍ</p>") }];

const team = (id: string, extra: Partial<TeamTemplateRow> = {}): TeamTemplateRow => ({
  id,
  name: "أخبار عاجلة",
  files: FILES,
  jobId: 1,
  savedBy: 5,
  savedAt: 100,
  ...extra,
});

/** A job of this store with a draft naming the template, moved along to `proposed`. */
function proposed(store: Store, templateId: string): number {
  const { id } = store.createJob({ ownerId: 5, chatId: 5, now: 1 });
  store.moveJob(id, "collecting", "understanding", { actor: "bot", now: 2 });
  store.moveJob(id, "understanding", "proposed", { actor: "bot", now: 3 }, { draft: { templateId } });
  return id;
}

describe("schema 3", () => {
  it("is the version a new database is written at", () => {
    expect(SCHEMA_VERSION).toBe(3);
    expect(memory().getMeta("schema_version")).toBe("3");
  });

  it("brings a database of version 2 up with its jobs intact", async () => {
    const file = path.join(await tempDir(), "relspot.db");
    const before = new Store(file);
    const job = before.createJob({ ownerId: 5, chatId: 7, now: 1 });
    before.moveJob(job.id, "collecting", "understanding", { actor: "bot", now: 2 }, { editorText: "نص" });
    before.setAwaiting(7, { kind: "edit", jobId: job.id });
    before.close();

    // The file as version 2 left it: neither the saved templates nor a job's own.
    const raw = new Database(file);
    raw.exec("DROP TABLE templates; DROP TABLE job_templates;");
    raw.prepare("UPDATE meta SET value = '2' WHERE key = 'schema_version'").run();
    raw.close();

    const store = new Store(file);
    open.push(store);
    expect(store.getMeta("schema_version")).toBe("3");
    expect(store.getJob(job.id)).toMatchObject({ state: "understanding", editorText: "نص", ownerId: 5 });
    expect(store.events(job.id)).toHaveLength(2);
    expect(store.awaiting(7)).toEqual({ kind: "edit", jobId: job.id });
    // And it holds what version 3 added.
    expect(store.ownTemplate(job.id)).toBeUndefined();
    store.patchJob(job.id, { ownTemplate: FILES }, 3);
    expect(store.ownTemplate(job.id)).toEqual(FILES);
    expect(store.saveTeamTemplate(team("team-1"))).toBe(true);
    expect(store.createJob({ ownerId: 5, chatId: 7, now: 4 }).id).toBe(job.id + 1);
  });
});

describe("a job's own template", () => {
  it("is not there until one is written", () => {
    const store = memory();
    const { id } = store.createJob({ ownerId: 5, chatId: 5, now: 1 });
    expect(store.ownTemplate(id)).toBeUndefined();
    expect(store.ownTemplate(999)).toBeUndefined();
  });

  it("is written with the move that carries it, and only when the job moves", () => {
    const store = memory();
    const id = proposed(store, "news");
    const moved = store.moveJob(
      id,
      "proposed",
      "preview_queued",
      { actor: "bot", now: 4 },
      { ownTemplate: FILES, specRev: 2 },
    );
    expect(moved).toBe(true);
    expect(store.ownTemplate(id)).toEqual(FILES);
    expect(store.getJob(id)).toMatchObject({ state: "preview_queued", specRev: 2 });

    // Someone got there first: the move is refused and the template stays as it was.
    const late = store.moveJob(
      id,
      "proposed",
      "preview_queued",
      { actor: "bot", now: 5 },
      { ownTemplate: OTHER },
    );
    expect(late).toBe(false);
    expect(store.ownTemplate(id)).toEqual(FILES);
  });

  it("is replaced and cleared by a patch, and left alone by a patch that does not name it", () => {
    const store = memory();
    const id = proposed(store, "news");
    store.patchJob(id, { ownTemplate: FILES }, 4);
    expect(store.ownTemplate(id)).toEqual(FILES);
    store.patchJob(id, { ownTemplate: OTHER, bytes: 12 }, 5);
    expect(store.ownTemplate(id)).toEqual(OTHER);
    expect(store.getJob(id)).toMatchObject({ bytes: 12, updatedAt: 5 });
    store.patchJob(id, { bytes: 13 }, 6);
    expect(store.ownTemplate(id)).toEqual(OTHER);
    store.patchJob(id, { ownTemplate: null }, 7);
    expect(store.ownTemplate(id)).toBeUndefined();
    expect(store.getJob(id)).toMatchObject({ bytes: 13, updatedAt: 7 });
  });

  it("is cleared by a move too, and belongs to its own job", () => {
    const store = memory();
    const first = proposed(store, "custom");
    const second = proposed(store, "custom");
    store.patchJob(first, { ownTemplate: FILES }, 4);
    store.patchJob(second, { ownTemplate: OTHER }, 4);
    store.moveJob(first, "proposed", "cancelled", { actor: "user:5", now: 5 }, { ownTemplate: null });
    expect(store.ownTemplate(first)).toBeUndefined();
    expect(store.ownTemplate(second)).toEqual(OTHER);
  });

  it("is not carried in the job's row", () => {
    const store = memory();
    const id = proposed(store, "custom");
    store.patchJob(id, { ownTemplate: FILES }, 4);
    expect(Object.keys(store.getJob(id) ?? {})).not.toContain("ownTemplate");
    expect(JSON.stringify(store.getJob(id))).not.toContain(FILES[1]?.base64);
  });

  it("survives the file being closed and opened", async () => {
    const file = path.join(await tempDir(), "relspot.db");
    const first = new Store(file);
    const id = proposed(first, "custom");
    first.patchJob(id, { ownTemplate: FILES }, 4);
    first.close();
    const second = new Store(file);
    open.push(second);
    expect(second.ownTemplate(id)).toEqual(FILES);
  });
});

describe("the team's saved templates", () => {
  it("saves one once, reads it back and lists the oldest first", () => {
    const store = memory();
    expect(store.teamTemplates()).toEqual([]);
    expect(store.saveTeamTemplate(team("team-7", { savedAt: 200 }))).toBe(true);
    expect(store.saveTeamTemplate(team("team-3", { name: "اقتباس", jobId: null, savedAt: 100 }))).toBe(true);
    expect(store.teamTemplate("team-7")).toEqual(team("team-7", { savedAt: 200 }));
    expect(store.teamTemplate("team-3")).toEqual(
      team("team-3", { name: "اقتباس", jobId: null, savedAt: 100 }),
    );
    expect(store.teamTemplate("team-9")).toBeUndefined();
    expect(store.teamTemplates().map((t) => t.id)).toEqual(["team-3", "team-7"]);
  });

  it("refuses a second save of one id and keeps the first", () => {
    const store = memory();
    expect(store.saveTeamTemplate(team("team-7"))).toBe(true);
    expect(store.saveTeamTemplate(team("team-7", { name: "آخر", files: OTHER }))).toBe(false);
    expect(store.teamTemplate("team-7")).toMatchObject({ name: "أخبار عاجلة", files: FILES });
    expect(store.teamTemplates()).toHaveLength(1);
  });

  it("deletes one, and says whether there was one to delete", () => {
    const store = memory();
    store.saveTeamTemplate(team("team-7"));
    expect(store.deleteTeamTemplate("team-7")).toBe(true);
    expect(store.deleteTeamTemplate("team-7")).toBe(false);
    expect(store.teamTemplates()).toEqual([]);
    // The id is free again.
    expect(store.saveTeamTemplate(team("team-7"))).toBe(true);
  });

  it("counts the unfinished jobs whose draft names a template", () => {
    const store = memory();
    const waiting = proposed(store, "team-7");
    proposed(store, "team-7");
    proposed(store, "news");
    // No draft yet: it names nothing.
    store.createJob({ ownerId: 5, chatId: 5, now: 1 });
    expect(store.jobsUsingTemplate("team-7")).toBe(2);
    expect(store.jobsUsingTemplate("news")).toBe(1);
    expect(store.jobsUsingTemplate("team-9")).toBe(0);

    // A finished job no longer needs its template.
    store.moveJob(waiting, "proposed", "cancelled", { actor: "user:5", now: 9 });
    expect(store.jobsUsingTemplate("team-7")).toBe(1);
  });

  it("does not count a delivered job", () => {
    const store = memory();
    const id = proposed(store, "team-7");
    const path: [string, string][] = [
      ["proposed", "preview_queued"],
      ["preview_queued", "previewing"],
      ["previewing", "preview_ready"],
      ["preview_ready", "final_queued"],
      ["final_queued", "rendering_final"],
      ["rendering_final", "delivering"],
      ["delivering", "delivered"],
    ];
    for (const [from, to] of path) {
      expect(store.moveJob(id, from as never, to as never, { actor: "bot", now: 10 })).toBe(true);
    }
    expect(store.jobsUsingTemplate("team-7")).toBe(0);
  });
});

describe("what a chat's next message is for", () => {
  it("keeps the two kinds a style brings", () => {
    const store = memory();
    store.setAwaiting(7, { kind: "style", jobId: 3 });
    expect(store.awaiting(7)).toEqual({ kind: "style", jobId: 3 });
    store.setAwaiting(7, { kind: "name", jobId: 4 });
    expect(store.awaiting(7)).toEqual({ kind: "name", jobId: 4 });
    store.setAwaiting(7, null);
    expect(store.awaiting(7)).toBeUndefined();
  });
});
