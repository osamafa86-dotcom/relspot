import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JobState } from "../src/job-states.ts";
import { SCHEMA_VERSION } from "../src/store/schema.ts";
import { type JobMediaRow, Store, StoreVersionError } from "../src/store/store.ts";
import { tempDir } from "./helpers/temp.ts";

/** The states a job goes through from its first message to its delivery. */
const TO_DELIVERED: JobState[] = [
  "understanding",
  "proposed",
  "preview_queued",
  "previewing",
  "preview_ready",
  "final_queued",
  "rendering_final",
  "delivering",
  "delivered",
];

const open: Store[] = [];
function memory(): Store {
  const store = new Store(":memory:");
  open.push(store);
  return store;
}
afterEach(() => {
  for (const store of open.splice(0)) store.close();
});

const media = (
  jobId: number,
  messageId: number,
  extra: Partial<JobMediaRow> = {},
): Omit<JobMediaRow, "mediaId"> & { chatId: number } => ({
  jobId,
  chatId: 7,
  messageId,
  kind: "image",
  fileId: `file-${messageId}`,
  file: null,
  fileName: null,
  mime: "image/jpeg",
  sentAsFile: false,
  width: 1280,
  height: 853,
  bytes: 1000,
  ...extra,
});

describe("Store: jobs", () => {
  it("numbers jobs from 1 and starts each at collecting", () => {
    const s = memory();
    const job = s.createJob({ ownerId: 7, chatId: 7, now: 1000 });
    expect(job).toMatchObject({
      id: 1,
      ownerId: 7,
      chatId: 7,
      state: "collecting",
      editorText: "",
      draft: null,
      specRev: 0,
      round: 1,
      mediaGroupId: null,
      pending: null,
      failure: null,
      createdAt: 1000,
      updatedAt: 1000,
      finishedAt: null,
      bytes: 0,
    });
    expect(s.createJob({ ownerId: 7, chatId: 7, mediaGroupId: "g1", now: 1001 })).toMatchObject({
      id: 2,
      mediaGroupId: "g1",
    });
    expect(s.getJob(2)?.id).toBe(2);
    expect(s.getJob(99)).toBeUndefined();
  });

  it("moves a job once: the same move again does nothing and logs nothing", () => {
    const s = memory();
    s.createJob({ ownerId: 7, chatId: 7, now: 1000 });
    expect(s.moveJob(1, "collecting", "understanding", { actor: "user:7", now: 1002 })).toBe(true);
    expect(s.moveJob(1, "collecting", "understanding", { actor: "user:7", now: 1003 })).toBe(false);
    expect(s.getJob(1)).toMatchObject({ state: "understanding", updatedAt: 1002 });
    expect(s.events(1).map((e) => [e.from, e.to, e.actor, e.at])).toEqual([
      [null, "collecting", "user:7", 1000],
      ["collecting", "understanding", "user:7", 1002],
    ]);
  });

  it("applies a patch with the move, in one step, and records the note and the data", () => {
    const s = memory();
    s.createJob({ ownerId: 7, chatId: 7, now: 1 });
    s.moveJob(1, "collecting", "understanding", { actor: "bot", now: 2 }, { editorText: "نص الخبر" });
    const moved = s.moveJob(
      1,
      ["editing", "understanding"],
      "proposed",
      { actor: "bot", note: "template news", data: { templateId: "news" }, now: 3 },
      { draft: { templateId: "news" }, specRev: 1, receiptMessageId: 55 },
    );
    expect(moved).toBe(true);
    expect(s.getJob(1)).toMatchObject({
      state: "proposed",
      editorText: "نص الخبر",
      draft: { templateId: "news" },
      specRev: 1,
      receiptMessageId: 55,
    });
    expect(s.events(1).at(-1)).toMatchObject({
      from: "understanding",
      to: "proposed",
      note: "template news",
      data: { templateId: "news" },
    });
    // A patch that did not apply leaves nothing behind.
    expect(s.moveJob(1, "collecting", "understanding", { actor: "x", now: 4 }, { editorText: "other" })).toBe(
      false,
    );
    expect(s.getJob(1)?.editorText).toBe("نص الخبر");
  });

  it("refuses a move the table does not allow", () => {
    const s = memory();
    s.createJob({ ownerId: 7, chatId: 7, now: 1 });
    s.moveJob(1, "collecting", "understanding", { actor: "bot", now: 2 });
    expect(() => s.moveJob(1, "understanding", "delivered", { actor: "x", now: 3 })).toThrow(
      /understanding.*delivered/,
    );
    expect(s.getJob(1)?.state).toBe("understanding");
  });

  it("sets the finish time on entering a finished state and clears it on leaving", () => {
    const s = memory();
    s.createJob({ ownerId: 7, chatId: 7, now: 1 });
    s.moveJob(1, "collecting", "cancelled", { actor: "user:7", now: 50 });
    expect(s.getJob(1)).toMatchObject({ state: "cancelled", finishedAt: 50 });
    s.moveJob(1, "cancelled", "preview_queued", { actor: "user:7", now: 60 });
    expect(s.getJob(1)).toMatchObject({ state: "preview_queued", finishedAt: null, queuedAt: 60 });
  });

  it("patches a job without moving it", () => {
    const s = memory();
    s.createJob({ ownerId: 7, chatId: 7, now: 1 });
    s.patchJob(
      1,
      {
        pending: { question: "أي مقاس؟" },
        failure: { stage: "preview", code: "overflow", detail: "x" },
        bytes: 42,
      },
      9,
    );
    expect(s.getJob(1)).toMatchObject({
      state: "collecting",
      pending: { question: "أي مقاس؟" },
      failure: { stage: "preview", code: "overflow", detail: "x" },
      bytes: 42,
      updatedAt: 9,
    });
    s.patchJob(1, { pending: null, failure: null }, 10);
    expect(s.getJob(1)).toMatchObject({ pending: null, failure: null });
    expect(s.events(1)).toHaveLength(1);
  });

  it("lists jobs newest first, by owner and by state", () => {
    const s = memory();
    s.createJob({ ownerId: 7, chatId: 7, now: 1 });
    s.createJob({ ownerId: 8, chatId: 8, now: 2 });
    s.createJob({ ownerId: 7, chatId: 7, now: 3 });
    s.moveJob(3, "collecting", "understanding", { actor: "bot", now: 4 });
    expect(s.listJobs({}).map((j) => j.id)).toEqual([3, 2, 1]);
    expect(s.listJobs({ ownerId: 7 }).map((j) => j.id)).toEqual([3, 1]);
    expect(s.listJobs({ states: ["collecting"] }).map((j) => j.id)).toEqual([2, 1]);
    expect(
      s.listJobs({ ownerId: 7, states: ["understanding", "collecting"], limit: 1 }).map((j) => j.id),
    ).toEqual([3]);
    expect(s.listJobs({ states: [] })).toEqual([]);
  });

  it("finds the chat's newest collecting job and the job of an album", () => {
    const s = memory();
    s.createJob({ ownerId: 7, chatId: 7, now: 1 });
    s.createJob({ ownerId: 7, chatId: 7, mediaGroupId: "g9", now: 2 });
    s.createJob({ ownerId: 8, chatId: 8, mediaGroupId: "g9", now: 3 });
    expect(s.findCollecting(7)?.id).toBe(2);
    expect(s.findByMediaGroup(7, "g9")?.id).toBe(2);
    expect(s.findByMediaGroup(8, "g9")?.id).toBe(3);
    expect(s.findByMediaGroup(7, "nope")).toBeUndefined();
    s.moveJob(2, "collecting", "understanding", { actor: "bot", now: 4 });
    expect(s.findCollecting(7)?.id).toBe(1);
    expect(s.findCollecting(99)).toBeUndefined();
  });
});

describe("Store: the queue", () => {
  function queued(s: Store, state: "preview_queued" | "final_queued", at: number): number {
    const job = s.createJob({ ownerId: 7, chatId: 7, now: at });
    s.moveJob(job.id, "collecting", "understanding", { actor: "bot", now: at });
    s.moveJob(job.id, "understanding", "proposed", { actor: "bot", now: at });
    s.moveJob(job.id, "proposed", "preview_queued", { actor: "bot", now: at });
    if (state === "final_queued") {
      s.moveJob(job.id, "preview_queued", "previewing", { actor: "bot", now: at });
      s.moveJob(job.id, "previewing", "preview_ready", { actor: "bot", now: at });
      s.moveJob(job.id, "preview_ready", "final_queued", { actor: "bot", now: at });
    }
    return job.id;
  }

  it("puts previews ahead of finals, and the oldest first within each", () => {
    const s = memory();
    expect(s.nextQueued()).toBeUndefined();
    const a = queued(s, "final_queued", 10);
    const b = queued(s, "preview_queued", 20);
    const c = queued(s, "preview_queued", 30);
    expect(s.getJob(a)?.queuedAt).toBe(10);
    expect(s.nextQueued()?.id).toBe(b);
    expect(s.queuedAhead(b)).toBe(0);
    expect(s.queuedAhead(c)).toBe(1);
    expect(s.queuedAhead(a)).toBe(2);
    s.moveJob(b, "preview_queued", "previewing", { actor: "queue", now: 40 });
    expect(s.nextQueued()?.id).toBe(c);
    expect(s.queuedAhead(a)).toBe(1);
  });

  it("keeps a job's place when it is put back with its old queue time", () => {
    const s = memory();
    const a = queued(s, "preview_queued", 10);
    const b = queued(s, "preview_queued", 20);
    s.moveJob(a, "preview_queued", "previewing", { actor: "queue", now: 30 });
    s.moveJob(a, "previewing", "preview_queued", { actor: "recovery", now: 99 }, { queuedAt: 10 });
    expect(s.nextQueued()?.id).toBe(a);
    expect(s.queuedAhead(b)).toBe(1);
  });
});

describe("Store: media", () => {
  it("records one media per Telegram message", () => {
    const s = memory();
    s.createJob({ ownerId: 7, chatId: 7, now: 1 });
    expect(s.addMedia(media(1, 50))).toBe(true);
    expect(s.addMedia(media(1, 50))).toBe(false);
    expect(s.listMedia(1)).toHaveLength(1);
    expect(s.listMedia(1)[0]).toMatchObject({
      jobId: 1,
      mediaId: "m1",
      kind: "image",
      fileId: "file-50",
      messageId: 50,
      file: null,
      mime: "image/jpeg",
      sentAsFile: false,
      width: 1280,
      height: 853,
      bytes: 1000,
    });
  });

  it("tells which job a Telegram message's media went to", () => {
    const s = memory();
    s.createJob({ ownerId: 7, chatId: 7, now: 1 });
    s.createJob({ ownerId: 7, chatId: 7, now: 2 });
    s.addMedia(media(2, 50));
    expect(s.jobOfMedia(7, 50)).toBe(2);
    expect(s.jobOfMedia(7, 51)).toBeUndefined();
    expect(s.jobOfMedia(8, 50)).toBeUndefined();
  });

  it("orders media by message, whatever the order of arrival", () => {
    const s = memory();
    s.createJob({ ownerId: 7, chatId: 7, now: 1 });
    for (const id of [12, 10, 11]) s.addMedia(media(1, id, { sentAsFile: id === 11 }));
    expect(s.listMedia(1).map((m) => [m.mediaId, m.messageId, m.sentAsFile])).toEqual([
      ["m1", 10, false],
      ["m2", 11, true],
      ["m3", 12, false],
    ]);
  });

  it("stores where a media's file landed and what was found in it", () => {
    const s = memory();
    s.createJob({ ownerId: 7, chatId: 7, now: 1 });
    s.addMedia(media(1, 10, { width: null, height: null, bytes: null }));
    s.addMedia(media(1, 11));
    s.setMediaFile(1, "m1", { file: "m1.jpg", width: 3000, height: 4000, bytes: 123456 });
    s.setMediaFile(1, "m2", { file: "m2.png" });
    expect(s.listMedia(1).map((m) => [m.file, m.width, m.height, m.bytes])).toEqual([
      ["m1.jpg", 3000, 4000, 123456],
      ["m2.png", 1280, 853, 1000],
    ]);
    expect(() => s.setMediaFile(1, "m9", { file: "x" })).toThrow(/m9/);
  });
});

describe("Store: users", () => {
  it("creates a pending editor on first contact and keeps the name current", () => {
    const s = memory();
    const first = s.upsertUser({ telegramId: 5, name: "Lina", username: "lina" });
    expect(first).toEqual({
      created: true,
      user: { telegramId: 5, name: "Lina", username: "lina", role: "editor", status: "pending" },
    });
    const again = s.upsertUser({ telegramId: 5, name: "Lina K", username: null });
    expect(again).toEqual({
      created: false,
      user: { telegramId: 5, name: "Lina K", username: null, role: "editor", status: "pending" },
    });
    expect(s.getUser(5)?.name).toBe("Lina K");
    expect(s.getUser(6)).toBeUndefined();
  });

  it("creates an admin allowed, and makes a known user an admin when the settings say so", () => {
    const s = memory();
    expect(s.upsertUser({ telegramId: 1, name: "Boss", username: null, role: "admin" }).user).toMatchObject({
      role: "admin",
      status: "allowed",
    });
    s.upsertUser({ telegramId: 2, name: "Sam", username: null });
    s.setUserStatus(2, "denied", 1, 10);
    expect(s.upsertUser({ telegramId: 2, name: "Sam", username: null, role: "admin" }).user).toMatchObject({
      role: "admin",
      status: "allowed",
    });
  });

  it("changes a status once and lists users by status", () => {
    const s = memory();
    s.upsertUser({ telegramId: 1, name: "Boss", username: null, role: "admin" });
    s.upsertUser({ telegramId: 5, name: "Lina", username: null });
    s.upsertUser({ telegramId: 6, name: "Omar", username: null });
    expect(s.setUserStatus(5, "allowed", 1, 10)).toBe(true);
    expect(s.setUserStatus(5, "allowed", 1, 11)).toBe(false);
    expect(s.setUserStatus(404, "allowed", 1, 12)).toBe(false);
    expect(s.listUsers("allowed").map((u) => u.telegramId)).toEqual([1, 5]);
    expect(s.listUsers("pending").map((u) => u.telegramId)).toEqual([6]);
    expect(s.listUsers().map((u) => u.telegramId)).toEqual([1, 5, 6]);
  });
});

describe("Store: messages, usage, deliveries, chat state, meta", () => {
  it("links a Telegram message to its job, role and revision", () => {
    const s = memory();
    s.createJob({ ownerId: 7, chatId: 7, now: 1 });
    s.linkMessage(7, 100, 1, "receipt", 0);
    s.linkMessage(7, 101, 1, "preview", 1);
    s.linkMessage(7, 102, 1, "preview", 2);
    expect(s.jobOfMessage(7, 101)).toEqual({ jobId: 1, role: "preview", rev: 1 });
    expect(s.jobOfMessage(7, 999)).toBeUndefined();
    expect(s.jobOfMessage(8, 101)).toBeUndefined();
    expect(s.messagesOf(1, "preview")).toEqual([
      { messageId: 101, rev: 1 },
      { messageId: 102, rev: 2 },
    ]);
    s.linkMessage(7, 100, 1, "receipt", 3);
    expect(s.jobOfMessage(7, 100)).toEqual({ jobId: 1, role: "receipt", rev: 3 });
  });

  it("records what each Claude request used", () => {
    const s = memory();
    s.createJob({ ownerId: 7, chatId: 7, now: 1 });
    const usage = {
      step: "understand" as const,
      model: "claude-opus-5-6",
      servedModel: "claude-opus-5-6",
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadTokens: 1000,
      cacheWriteTokens: 0,
      stopReason: "end_turn",
    };
    s.addUsage(1, usage, 5);
    s.addUsage(1, { ...usage, step: "edit", stopReason: "refusal" }, 6);
    expect(s.usageOf(1)).toEqual([usage, { ...usage, step: "edit", stopReason: "refusal" }]);
    expect(s.usageOf(2)).toEqual([]);
  });

  it("remembers what was delivered, once per key and per round", () => {
    const s = memory();
    s.createJob({ ownerId: 7, chatId: 7, now: 1 });
    s.markDelivered(1, 1, "file:p1:9:16", 200, 5);
    s.markDelivered(1, 1, "file:p1:9:16", 201, 6);
    s.markDelivered(1, 1, "text:x", 202, 7);
    s.markDelivered(1, 2, "file:p1:9:16", 300, 8);
    expect(s.deliveredKeys(1, 1)).toEqual(["file:p1:9:16", "text:x"]);
    expect(s.deliveredKeys(1, 2)).toEqual(["file:p1:9:16"]);
    expect(s.deliveredKeys(1, 3)).toEqual([]);
  });

  it("remembers what a chat's next text is for", () => {
    const s = memory();
    expect(s.awaiting(7)).toBeUndefined();
    s.setAwaiting(7, { kind: "edit", jobId: 3 });
    expect(s.awaiting(7)).toEqual({ kind: "edit", jobId: 3 });
    s.setAwaiting(7, { kind: "answer", jobId: 4 });
    expect(s.awaiting(7)).toEqual({ kind: "answer", jobId: 4 });
    s.setAwaiting(7, null);
    expect(s.awaiting(7)).toBeUndefined();
  });

  it("keeps small named values", () => {
    const s = memory();
    expect(s.getMeta("admin_notified")).toBeUndefined();
    s.setMeta("admin_notified", "1");
    s.setMeta("admin_notified", "2");
    expect(s.getMeta("admin_notified")).toBe("2");
  });
});

describe("Store: on disk", () => {
  it("keeps everything across a close and a reopen, creating its folder", async () => {
    const file = path.join(await tempDir(), "nested", "relspot.db");
    const first = new Store(file);
    first.upsertUser({ telegramId: 5, name: "Lina", username: null });
    const job = first.createJob({ ownerId: 5, chatId: 5, now: 1 });
    first.addMedia(media(job.id, 10, { chatId: 5 } as Partial<JobMediaRow>));
    first.moveJob(job.id, "collecting", "understanding", { actor: "bot", now: 2 }, { editorText: "نص" });
    first.close();

    const second = new Store(file);
    open.push(second);
    expect(second.getUser(5)?.name).toBe("Lina");
    expect(second.getJob(job.id)).toMatchObject({ state: "understanding", editorText: "نص" });
    expect(second.listMedia(job.id)).toHaveLength(1);
    expect(second.events(job.id)).toHaveLength(2);
    expect(second.createJob({ ownerId: 5, chatId: 5, now: 3 }).id).toBe(job.id + 1);
  });

  it("records its schema version and opens an existing file again without complaint", async () => {
    const file = path.join(await tempDir(), "relspot.db");
    new Store(file).close();
    const again = new Store(file);
    open.push(again);
    expect(again.getMeta("schema_version")).toBe(String(SCHEMA_VERSION));
  });

  it("lists the delivered jobs that are not in the archive, and marks one only in the round it was archived in", () => {
    const store = memory();
    /** A job delivered at this time. */
    const delivered = (at: number): number => {
      const { id } = store.createJob({ ownerId: 5, chatId: 5, now: at });
      let from: JobState = "collecting";
      for (const to of TO_DELIVERED) {
        store.moveJob(id, from, to, { actor: "test", now: at });
        from = to;
      }
      return id;
    };
    const later = delivered(2000);
    const earlier = delivered(1000);
    const cancelled = store.createJob({ ownerId: 5, chatId: 5, now: 1 }).id;
    store.moveJob(cancelled, "collecting", "cancelled", { actor: "test", now: 1 });
    expect(store.getJob(later)?.archivedAt).toBeNull();
    // The longest delivered first; a job that was never delivered has nothing to archive.
    expect(store.unarchived().map((job) => job.id)).toEqual([earlier, later]);

    // Archived in another round than the job is in now: the files are not those of its last delivery.
    expect(store.markArchived(earlier, 2, 3000)).toBe(false);
    expect(store.markArchived(earlier, 1, 3000)).toBe(true);
    expect(store.getJob(earlier)).toMatchObject({ archivedAt: 3000, updatedAt: 1000 });
    expect(store.markArchived(earlier, 1, 4000)).toBe(false);
    expect(store.unarchived().map((job) => job.id)).toEqual([later]);

    // Opened again in the meantime: it is not marked, and not listed until it is delivered anew.
    store.moveJob(later, "delivered", "preview_queued", { actor: "test", now: 5000 }, { round: 2 });
    expect(store.markArchived(later, 1, 5000)).toBe(false);
    expect(store.unarchived()).toEqual([]);

    // A job whose media is gone cannot be archived any more.
    const gone = delivered(6000);
    store.dropMedia(gone, 7000);
    expect(store.unarchived()).toEqual([]);
  });

  it("puts a job's media back on record", () => {
    const store = memory();
    const { id } = store.createJob({ ownerId: 5, chatId: 5, now: 1000 });
    store.moveJob(id, "collecting", "cancelled", { actor: "test", now: 1000 });
    expect(store.restoreMedia(id, 500, 2000)).toBe(false);
    store.dropMedia(id, 2000);
    expect(store.restoreMedia(id, 500, 3000)).toBe(true);
    expect(store.getJob(id)).toMatchObject({ mediaDeletedAt: null, bytes: 500, updatedAt: 3000 });
    expect(store.finishedWithMedia().map((job) => job.id)).toEqual([id]);
  });

  it("refuses a database written by a newer version, and names both versions", async () => {
    const file = path.join(await tempDir(), "relspot.db");
    const newer = new Store(file);
    newer.setMeta("schema_version", String(SCHEMA_VERSION + 1));
    newer.close();
    let error: unknown;
    try {
      open.push(new Store(file));
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(StoreVersionError);
    expect((error as Error).message).toContain(`version ${SCHEMA_VERSION + 1}`);
    expect((error as Error).message).toContain(`up to ${SCHEMA_VERSION}`);
    // Refused, not touched: the newer version still finds its database as it left it.
    const still = new Store(file, { version: SCHEMA_VERSION + 1 });
    open.push(still);
    expect(still.getMeta("schema_version")).toBe(String(SCHEMA_VERSION + 1));
  });

  it("brings an older database up through the migrations, with its rows intact", async () => {
    const file = path.join(await tempDir(), "relspot.db");
    const old = new Store(file, { version: 1 });
    old.upsertUser({ telegramId: 5, name: "سلمى", username: "salma" });
    old.close();

    const migrations = {
      1: "ALTER TABLE users ADD COLUMN note TEXT",
      2: "CREATE TABLE extra (id INTEGER PRIMARY KEY); UPDATE users SET note = 'kept'",
    };
    const store = new Store(file, { version: 3, migrations });
    open.push(store);
    expect(store.getMeta("schema_version")).toBe("3");
    expect(store.getUser(5)).toMatchObject({ name: "سلمى", username: "salma" });
    store.close();
    open.pop();

    // The migrations ran once: opening again finds nothing left to do.
    const again = new Store(file, { version: 3, migrations });
    open.push(again);
    expect(again.getMeta("schema_version")).toBe("3");
  });

  it("leaves the database as it was when a migration fails", async () => {
    const file = path.join(await tempDir(), "relspot.db");
    const old = new Store(file, { version: 1 });
    old.upsertUser({ telegramId: 5, name: "سلمى", username: null });
    old.close();

    const broken = { 1: "ALTER TABLE users ADD COLUMN note TEXT", 2: "THIS IS NOT SQL" };
    expect(() => new Store(file, { version: 3, migrations: broken })).toThrow();
    // No step is kept without the others: the first one's column is not there either.
    const good = { 1: "ALTER TABLE users ADD COLUMN note TEXT", 2: "CREATE TABLE extra (id INTEGER)" };
    const store = new Store(file, { version: 3, migrations: good });
    open.push(store);
    expect(store.getMeta("schema_version")).toBe("3");
    expect(store.getUser(5)?.name).toBe("سلمى");
  });

  it("names the version it has no way up from", async () => {
    const file = path.join(await tempDir(), "relspot.db");
    new Store(file, { version: 1 }).close();
    expect(() => new Store(file, { version: 3, migrations: { 2: "SELECT 1" } })).toThrow(StoreVersionError);
    expect(() => new Store(file, { version: 3, migrations: { 2: "SELECT 1" } })).toThrow(/version 1/);
  });
});
