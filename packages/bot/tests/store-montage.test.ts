import { readFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, onTestFinished } from "vitest";
import { SCHEMA_VERSION } from "../src/store/schema.ts";
import { type StepUsage, Store } from "../src/store/store.ts";
import { shapeOf } from "./helpers/old-schema.ts";
import { fixtures } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

function opened(file = ":memory:"): Store {
  const store = new Store(file);
  onTestFinished(() => store.close());
  return store;
}

/** A database as version 5 left it. */
async function version5(fill: (db: Database.Database) => void = () => undefined): Promise<string> {
  const file = path.join(await tempDir(), "relspot.db");
  const db = new Database(file);
  db.exec(readFileSync(path.join(fixtures, "schema-v5.sql"), "utf8"));
  db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', '5')").run();
  fill(db);
  db.close();
  return file;
}

const used = (extra: Partial<StepUsage> = {}): StepUsage => ({
  step: "understand",
  model: "claude-opus-5-6",
  servedModel: "claude-opus-5-6",
  inputTokens: 1000,
  outputTokens: 100,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  stopReason: "end_turn",
  ...extra,
});

describe("schema 6", () => {
  it("is the version a new database is written at", () => {
    expect(SCHEMA_VERSION).toBe(6);
    expect(opened().getMeta("schema_version")).toBe("6");
  });

  it("gives a database of version 5 the shape of a new one, and keeps what was in it", async () => {
    const old = await version5((db) => {
      db.prepare(
        `INSERT INTO jobs (id, owner_id, chat_id, state, editor_text, created_at, updated_at)
         VALUES (7, 2001, 2001, 'preview_ready', 'نص الخبر', 1000, 2000)`,
      ).run();
      db.prepare(
        `INSERT INTO claude_usage (job_id, at, step, model, served_model, input_tokens, output_tokens,
           cache_read_tokens, cache_write_tokens, stop_reason)
         VALUES (7, 5, 'understand', 'gemini-flash-latest', 'gemini-3.8-flash', 10, 20, 0, 0, 'STOP')`,
      ).run();
    });
    const store = opened(old);
    expect(store.getMeta("schema_version")).toBe("6");
    expect(store.getJob(7)).toMatchObject({ editorText: "نص الخبر", kind: "post" });
    expect(store.usageOf(7)).toMatchObject([{ model: "gemini-flash-latest", inputTokens: 10 }]);
    const fresh = path.join(await tempDir(), "fresh.db");
    opened(fresh);
    expect(shapeOf(old)).toEqual(shapeOf(fresh));
  });
});

describe("a request for a montage", () => {
  const sent = (jobId: number, messageId: number, kind: "image" | "video" | "audio" | "text") => ({
    jobId,
    chatId: 1,
    messageId,
    kind,
    fileId: `f${messageId}`,
    file: null,
    fileName: null,
    mime: null,
    sentAsFile: true,
    width: null,
    height: null,
    bytes: 10,
  });

  it("is told from a post, from the start or later", () => {
    const store = opened();
    expect(store.createJob({ ownerId: 1, chatId: 1, now: 1 }).kind).toBe("post");
    const job = store.createJob({ ownerId: 1, chatId: 1, now: 1, kind: "montage" });
    expect(job.kind).toBe("montage");
    store.patchJob(job.id, { kind: "post" }, 2);
    expect(store.getJob(job.id)?.kind).toBe("post");
  });

  it("keeps documents apart from the media, which are numbered without them", () => {
    const store = opened();
    const { id } = store.createJob({ ownerId: 1, chatId: 1, now: 1, kind: "montage" });
    store.addMedia(sent(id, 10, "video"));
    store.addMedia(sent(id, 11, "text"));
    store.addMedia(sent(id, 12, "audio"));
    expect(store.listMedia(id).map((m) => [m.mediaId, m.kind])).toEqual([
      ["m1", "video"],
      ["m2", "audio"],
    ]);
    expect(store.listDocuments(id)).toMatchObject([{ messageId: 11, fileId: "f11" }]);
    store.setMediaFile(id, "m2", { file: "m2.mp3" });
    expect(store.listMedia(id)[1]?.file).toBe("m2.mp3");
  });

  it("takes files from elsewhere in their order, each once, and remembers where they are", () => {
    const store = opened();
    const { id } = store.createJob({ ownerId: 1, chatId: 1, now: 1, kind: "montage" });
    const from = (name: string, kind: "video" | "text" = "video") => ({
      kind,
      fileName: name,
      mime: "video/mp4",
      bytes: 5,
      source: { drive: `id-${name}`, resourceKey: "0-k" },
    });
    expect(store.addSourced(id, [from("b.mp4"), from("a.mp4"), from("n.docx", "text")])).toBe(3);
    store.addMedia(sent(id, 3, "image"));
    expect(store.addSourced(id, [from("a.mp4"), from("c.mp4")])).toBe(1);
    expect(store.listMedia(id).map((m) => m.fileName)).toEqual(["b.mp4", "a.mp4", "c.mp4", null]);
    expect(store.listMedia(id)[0]?.source).toEqual({ drive: "id-b.mp4", resourceKey: "0-k" });
    expect(store.listMedia(id)[3]?.source).toBeUndefined();
    expect(store.listDocuments(id)).toMatchObject([{ fileName: "n.docx", source: { drive: "id-n.docx" } }]);
    // Another request of the same chat takes the same folder.
    const other = store.createJob({ ownerId: 1, chatId: 1, now: 1, kind: "montage" }).id;
    expect(store.addSourced(other, [from("a.mp4")])).toBe(1);
    expect(store.listMedia(id)).toHaveLength(4);
  });

  it("keeps what was seen in the footage and the stories until the media goes", () => {
    const store = opened();
    const { id } = store.createJob({ ownerId: 1, chatId: 1, now: 1, kind: "montage" });
    expect(store.footage(id)).toBeUndefined();
    store.setFootage(id, { log: { shots: [1] } }, 2);
    expect(store.footage(id)).toEqual({ log: { shots: [1] }, stories: null });
    store.setFootage(id, { stories: [{ title: "أ" }] }, 3);
    expect(store.footage(id)).toEqual({ log: { shots: [1] }, stories: [{ title: "أ" }] });
    store.setFootage(id, { log: { shots: [2] }, stories: null }, 4);
    expect(store.footage(id)).toEqual({ log: { shots: [2] }, stories: null });
    expect(() => store.setFootage(id + 1, { stories: [] }, 4)).toThrow(/log/);
    store.moveJob(id, "collecting", "cancelled", { actor: "bot", now: 5 });
    expect(store.dropMedia(id, 6)).toBe(true);
    expect(store.footage(id)).toBeUndefined();
  });
});

describe("what the models cost", () => {
  it("keeps who answered and what it cost with the request", () => {
    const store = opened();
    const job = store.createJob({ ownerId: 1, chatId: 1, now: 1 });
    store.addUsage(job.id, used({ provider: "claude", costUsd: 0.006 }), 5);
    store.addUsage(job.id, used(), 6);
    const [first, second] = store.usageOf(job.id);
    expect(first).toMatchObject({ provider: "claude", costUsd: 0.006 });
    expect(second?.provider).toBeUndefined();
    expect(second?.costUsd).toBeUndefined();
  });

  it("adds up the jobs' requests and the conversations' since a moment, by provider and model", () => {
    const store = opened();
    const job = store.createJob({ ownerId: 1, chatId: 1, now: 1 });
    store.addUsage(job.id, used({ provider: "claude", costUsd: 1 }), 50);
    store.addUsage(job.id, used({ provider: "claude", costUsd: 2 }), 150);
    store.addUsage(job.id, used({ provider: "claude", costUsd: 0.5, outputTokens: 7 }), 160);
    // From before the bot kept a cost.
    store.addUsage(job.id, used({ model: "gemini-flash-latest", servedModel: "gemini-3.8-flash" }), 170);
    store.addTurn({
      chatId: 1,
      userId: 1,
      at: 180,
      heard: "text",
      said: "s",
      reply: "r",
      acts: [],
      usage: [used({ step: "chat", provider: "gemini", model: "g", servedModel: "g", costUsd: 0.25 })],
    });
    const spent = store.usageSince(100);
    expect(spent).toHaveLength(3);
    expect(spent).toContainEqual(
      expect.objectContaining({ provider: "claude", requests: 2, costUsd: 2.5, outputTokens: 107 }),
    );
    expect(spent).toContainEqual(
      expect.objectContaining({ servedModel: "gemini-3.8-flash", requests: 1, costUsd: null }),
    );
    expect(spent).toContainEqual(expect.objectContaining({ provider: "gemini", requests: 1, costUsd: 0.25 }));
    expect(store.usageSince(1000)).toEqual([]);
  });
});
