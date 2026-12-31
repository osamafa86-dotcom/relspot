import { readFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { Seat } from "../src/places.ts";
import { SCHEMA_VERSION } from "../src/store/schema.ts";
import { type GroupRow, Store } from "../src/store/store.ts";
import { tempDir } from "./helpers/temp.ts";

const FIXTURES = path.join(import.meta.dirname, "fixtures");
const GROUP = -500;

const open: Store[] = [];
const opened = (file = ":memory:"): Store => {
  const store = new Store(file);
  open.push(store);
  return store;
};
afterEach(() => {
  for (const store of open.splice(0)) store.close();
});

const seat = (userId: number, threadId = 0, chatId = GROUP): Seat => ({ chatId, threadId, userId });
const link = (extra: Partial<GroupRow> = {}): GroupRow => ({
  chatId: GROUP,
  threadId: 0,
  templateId: "news",
  title: "أخبار",
  topic: null,
  linkedBy: 1001,
  linkedAt: 10,
  ...extra,
});
/** A database as version 4 left it. */
async function version4(fill: (db: Database.Database) => void = () => undefined): Promise<string> {
  const file = path.join(await tempDir(), "relspot.db");
  const db = new Database(file);
  db.exec(readFileSync(path.join(FIXTURES, "schema-v4.sql"), "utf8"));
  db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', '4')").run();
  fill(db);
  db.close();
  return file;
}
/** Every table with its columns, and every index. */
function shapeOf(file: string): Record<string, unknown> {
  const db = new Database(file, { readonly: true });
  const names = db
    .prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
    .all() as { type: string; name: string }[];
  const shape = Object.fromEntries(
    names.map(({ type, name }) => [
      `${type} ${name}`,
      type === "table"
        ? (db.pragma(`table_info(${name})`) as Record<string, unknown>[]).map((column) => [
            column.name,
            column.type,
            column.notnull,
            column.dflt_value,
            column.pk,
          ])
        : (db.pragma(`index_info(${name})`) as Record<string, unknown>[]).map((column) => column.name),
    ]),
  );
  db.close();
  return shape;
}

describe("schema 5", () => {
  it("is the version a new database is written at", () => {
    expect(SCHEMA_VERSION).toBe(5);
    expect(opened().getMeta("schema_version")).toBe("5");
  });

  it("brings a database of version 4 up with its jobs, its turns and what it waits for", async () => {
    const file = await version4((db) => {
      db.prepare(
        `INSERT INTO jobs (id, owner_id, chat_id, state, editor_text, created_at, updated_at)
         VALUES (7, 2001, 2001, 'preview_ready', 'نص الخبر', 1000, 2000)`,
      ).run();
      db.prepare("INSERT INTO chat_state (chat_id, kind, job_id) VALUES (2001, 'edit', 7)").run();
      db.prepare(
        `INSERT INTO chat_turns (chat_id, user_id, at, heard, said, reply, acts, usage)
         VALUES (2001, 2001, 5, 'text', 'مرحبا', 'أهلًا', '[]', '[]')`,
      ).run();
    });
    const store = opened(file);
    expect(store.getMeta("schema_version")).toBe("5");
    expect(store.getJob(7)).toMatchObject({ editorText: "نص الخبر", threadId: 0, replyTo: null });
    expect(store.awaiting(2001)).toEqual({ kind: "edit", jobId: 7 });
    expect(store.turns(2001, 5)).toMatchObject([{ said: "مرحبا", threadId: 0 }]);
    expect(store.groups()).toEqual([]);
  });

  it("gives an old database the shape of a new one", async () => {
    const old = await version4();
    opened(old);
    const fresh = path.join(await tempDir(), "fresh.db");
    opened(fresh);
    expect(shapeOf(old)).toEqual(shapeOf(fresh));
  });
});

describe("a seat: one person in one place", () => {
  it("gathers its own request, whatever others in the group gather", () => {
    const store = opened();
    const salem = store.createJob({ ownerId: 1, chatId: GROUP, now: 1 });
    const huda = store.createJob({ ownerId: 2, chatId: GROUP, now: 2 });
    const topic = store.createJob({ ownerId: 1, chatId: GROUP, threadId: 7, replyTo: 31, now: 3 });
    const alone = store.createJob({ ownerId: 1, chatId: 1, now: 4 });
    expect(topic).toMatchObject({ threadId: 7, replyTo: 31 });
    expect(alone).toMatchObject({ threadId: 0, replyTo: null });
    expect(store.findCollecting(seat(1))?.id).toBe(salem.id);
    expect(store.findCollecting(seat(2))?.id).toBe(huda.id);
    expect(store.findCollecting(seat(1, 7))?.id).toBe(topic.id);
    expect(store.findCollecting(1)?.id).toBe(alone.id);
    expect(store.findCollecting(seat(3))).toBeUndefined();
  });

  it("is waited for by itself", () => {
    const store = opened();
    store.setAwaiting(seat(1), { kind: "edit", jobId: 4 }, 100);
    store.setAwaiting(seat(2), { kind: "style", jobId: 5 }, 200);
    store.setAwaiting(seat(1, 7), { kind: "answer", jobId: 6 }, 300);
    store.setAwaiting(1, { kind: "name", jobId: 7 });
    expect(store.awaiting(seat(1))).toEqual({ kind: "edit", jobId: 4 });
    expect(store.awaiting(seat(2))).toEqual({ kind: "style", jobId: 5 });
    expect(store.awaiting(seat(1, 7))).toEqual({ kind: "answer", jobId: 6 });
    expect(store.awaiting(1)).toEqual({ kind: "name", jobId: 7 });
    store.setAwaiting(seat(1), null);
    expect(store.awaiting(seat(1))).toBeUndefined();
    expect(store.awaiting(seat(2))).toBeDefined();
  });

  it("is not waited for longer than it is asked", () => {
    const store = opened();
    store.setAwaiting(seat(1), { kind: "edit", jobId: 4 }, 100);
    expect(store.awaiting(seat(1), 100)).toBeDefined();
    expect(store.awaiting(seat(1), 101)).toBeUndefined();
    // Asked again, the time starts again.
    store.setAwaiting(seat(1), { kind: "edit", jobId: 4 }, 150);
    expect(store.awaiting(seat(1), 101)).toBeDefined();
  });

  it("everyone who is waited for about a request is let go at once", () => {
    const store = opened();
    store.setAwaiting(seat(1), { kind: "edit", jobId: 4 }, 1);
    store.setAwaiting(seat(2), { kind: "style", jobId: 4 }, 1);
    store.setAwaiting(seat(3), { kind: "edit", jobId: 5 }, 1);
    expect(store.isAwaited(4, "style")).toBe(true);
    expect(store.isAwaited(4, "name")).toBe(false);
    store.clearAwaiting(4, "style");
    expect(store.awaiting(seat(1))).toBeDefined();
    expect(store.awaiting(seat(2))).toBeUndefined();
    store.clearAwaiting(4);
    expect(store.awaiting(seat(1))).toBeUndefined();
    expect(store.awaiting(seat(3))).toBeDefined();
  });
});

describe("a place", () => {
  it("lists its own requests and remembers its own talk", () => {
    const store = opened();
    const a = store.createJob({ ownerId: 1, chatId: GROUP, now: 1 });
    const b = store.createJob({ ownerId: 2, chatId: GROUP, now: 2 });
    store.createJob({ ownerId: 1, chatId: GROUP, threadId: 7, now: 3 });
    store.createJob({ ownerId: 1, chatId: 1, now: 4 });
    expect(store.listJobs({ place: { chatId: GROUP, threadId: 0 } }).map((job) => job.id)).toEqual([
      b.id,
      a.id,
    ]);
    const turn = { at: 1, heard: "text" as const, reply: "", acts: [], usage: [] };
    store.addTurn({ ...turn, chatId: GROUP, userId: 1, said: "أول" });
    store.addTurn({ ...turn, chatId: GROUP, userId: 2, said: "ثانٍ" });
    store.addTurn({ ...turn, chatId: GROUP, threadId: 7, userId: 1, said: "في الموضوع" });
    const said = (place: Parameters<Store["turns"]>[0]): string[] =>
      store.turns(place, 9).map((kept) => kept.said);
    expect(said({ chatId: GROUP, threadId: 0 })).toEqual(["أول", "ثانٍ"]);
    expect(said({ chatId: GROUP, threadId: 7 })).toEqual(["في الموضوع"]);
    expect(said(1)).toEqual([]);
  });

  it("has its own link, else the group's, else none", () => {
    const store = opened();
    expect(store.groupOf({ chatId: GROUP, threadId: 7 })).toBeUndefined();
    store.linkGroup(link());
    store.linkGroup(link({ threadId: 7, templateId: "quote" }));
    store.linkGroup(link({ threadId: 8, templateId: null }));
    expect(store.groupOf({ chatId: GROUP, threadId: 0 })).toEqual(link());
    expect(store.groupOf({ chatId: GROUP, threadId: 7 })).toMatchObject({ threadId: 7, templateId: "quote" });
    expect(store.groupOf({ chatId: GROUP, threadId: 8 })).toMatchObject({ threadId: 8, templateId: null });
    expect(store.groupOf({ chatId: GROUP, threadId: 9 })).toMatchObject({ threadId: 0, templateId: "news" });
    expect(store.groupOf({ chatId: -501, threadId: 0 })).toBeUndefined();
  });

  it("is linked again to another style, renamed and unlinked", () => {
    const store = opened();
    store.linkGroup(link());
    store.linkGroup(link({ templateId: "frame", linkedAt: 20 }));
    store.linkGroup(link({ threadId: 7 }));
    store.linkGroup(link({ chatId: -501, title: "رياضة" }));
    expect(store.groups()).toHaveLength(3);
    expect(store.groupOf({ chatId: GROUP, threadId: 0 })).toMatchObject({ templateId: "frame" });
    store.renameGroup(GROUP, "عاجل");
    expect(store.groups().map((group) => group.title)).toEqual(["رياضة", "عاجل", "عاجل"]);
    expect(store.unlinkGroup({ chatId: GROUP, threadId: 7 })).toBe(true);
    expect(store.unlinkGroup({ chatId: GROUP, threadId: 7 })).toBe(false);
    store.linkGroup(link({ threadId: 7 }));
    expect(store.unlinkChat(GROUP)).toBe(2);
    expect(store.groups()).toMatchObject([{ chatId: -501 }]);
  });
});

describe("the people of a group", () => {
  it("have a name without being users of the bot", () => {
    const store = opened();
    expect(store.personName(2001)).toBeUndefined();
    store.sawPerson({ telegramId: 2001, name: "سالم", username: "salem" });
    expect(store.personName(2001)).toBe("سالم");
    expect(store.getUser(2001)).toBeUndefined();
    store.sawPerson({ telegramId: 2001, name: "سالم أ", username: null });
    expect(store.personName(2001)).toBe("سالم أ");
  });

  it("who are users keep one name, the last one seen", () => {
    const store = opened();
    store.sawPerson({ telegramId: 2001, name: "قديم", username: null });
    store.upsertUser({ telegramId: 2001, name: "سالم", username: null });
    expect(store.personName(2001)).toBe("سالم");
    store.sawPerson({ telegramId: 2001, name: "سالم أ", username: "salem" });
    expect(store.personName(2001)).toBe("سالم أ");
    expect(store.getUser(2001)).toMatchObject({ name: "سالم أ", username: "salem", status: "pending" });
  });
});

describe("a group that changed its number", () => {
  const NEW = -1009;

  it("takes its links, its requests, its waits and its talk along", () => {
    const store = opened();
    store.linkGroup(link());
    const ready = store.createJob({ ownerId: 1, chatId: GROUP, replyTo: 31, now: 1 });
    const done = store.createJob({ ownerId: 2, chatId: GROUP, replyTo: 32, now: 2 });
    const other = store.createJob({ ownerId: 1, chatId: 1, now: 3 });
    store.moveJob(done.id, "collecting", "cancelled", { actor: "test", now: 3 });
    store.patchJob(ready.id, { statusMessageId: 40, receiptMessageId: 41 }, 4);
    store.linkMessage(GROUP, 40, ready.id, "preview", 1);
    store.linkMessage(1, 40, other.id, "preview", 1);
    store.setAwaiting(seat(1), { kind: "edit", jobId: ready.id }, 5);
    store.addTurn({
      chatId: GROUP,
      userId: 1,
      at: 1,
      heard: "text",
      said: "مرحبا",
      reply: "",
      acts: [],
      usage: [],
    });

    expect(store.moveChat(GROUP, NEW)).toEqual([ready.id]);

    expect(store.groups()).toEqual([link({ chatId: NEW })]);
    // The messages of the old chat cannot be edited or replied to from the new one.
    expect(store.getJob(ready.id)).toMatchObject({
      chatId: NEW,
      replyTo: null,
      statusMessageId: null,
      receiptMessageId: null,
    });
    expect(store.getJob(done.id)).toMatchObject({ chatId: NEW, replyTo: null });
    expect(store.getJob(other.id)).toMatchObject({ chatId: 1 });
    expect(store.jobOfMessage(GROUP, 40)).toBeUndefined();
    expect(store.jobOfMessage(1, 40)?.jobId).toBe(other.id);
    expect(store.awaiting(seat(1, 0, NEW))).toEqual({ kind: "edit", jobId: ready.id });
    expect(store.turns({ chatId: NEW, threadId: 0 }, 5)).toHaveLength(1);

    // Telegram tells of the move twice.
    expect(store.moveChat(GROUP, NEW)).toEqual([]);
    expect(store.getJob(ready.id)?.chatId).toBe(NEW);
  });

  it("keeps what was already linked under the new number", () => {
    const store = opened();
    store.linkGroup(link());
    store.linkGroup(link({ chatId: NEW, templateId: "quote" }));
    store.moveChat(GROUP, NEW);
    expect(store.groups()).toMatchObject([{ chatId: NEW, templateId: "quote" }]);
  });
});
