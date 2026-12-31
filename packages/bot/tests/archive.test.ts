import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, onTestFinished } from "vitest";
import { jobDir } from "../src/job-files.ts";
import { B, M } from "../src/messages.ts";
import { estimateJobBytes } from "../src/storage.ts";
import { SCHEMA_VERSION } from "../src/store/schema.ts";
import { Store } from "../src/store/store.ts";
import type { TestApp } from "./helpers/app.ts";
import { FakeArchive } from "./helpers/fake-archive.ts";
import { datas, delivered, last, ONE_SIZE } from "./helpers/flow.ts";
import { photo } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FIXTURES = path.resolve(import.meta.dirname, "fixtures");

const inputDir = (t: TestApp, jobId = 1): string => path.join(jobDir(t.dataDir, jobId), "input");
/** The files of a folder: name and bytes. */
const filesIn = (dir: string): [string, Buffer][] =>
  readdirSync(dir)
    .sort()
    .map((name) => [name, readFileSync(path.join(dir, name))]);

/** Starts the app, waits for its first round, and stops it when the test ends. */
async function started(t: TestApp): Promise<void> {
  await t.app.start();
  await t.app.settled();
  onTestFinished(() => t.app.stop());
}

/** The list of the editor's requests, as /history shows it now. */
async function history(t: TestApp) {
  await t.tg.text(t.editor, "/history");
  await t.app.settled();
  return last(t);
}

/** A delivered job whose media the retention has removed: it was archived first. */
async function archivedAndGone(archive: FakeArchive) {
  const t = await delivered({ env: ONE_SIZE, archive });
  const inputs = filesIn(inputDir(t));
  t.clock.advance(31 * DAY);
  await started(t);
  expect(t.store.getJob(1)?.mediaDeletedAt).toBe(t.clock.now());
  expect(existsSync(inputDir(t))).toBe(false);
  return { ...t, inputs };
}

describe("the permanent archive", () => {
  it("listens while the archive is still taking what it is owed", async () => {
    const archive = new FakeArchive();
    const t = await delivered({ env: ONE_SIZE, archive });
    // The day's backup is owed, and the storage takes its time over it.
    const release = archive.hold();
    onTestFinished(async () => {
      release();
      await t.app.stop();
    });
    const start = t.app.start();
    const state = await Promise.race([
      start.then(() => "listening"),
      new Promise((resolve) => setTimeout(resolve, 1500, "still waiting for the archive")),
    ]);
    expect(state).toBe("listening");
    expect(archive.keys("backups/")).toEqual([]);

    // The round goes on beside the bot, and ends when the storage answers.
    release();
    await start;
    await t.app.settled();
    expect(archive.keys("backups/")).toHaveLength(1);
  });

  it("archives a delivered job's inputs and finals, each round's finals under its own name", async () => {
    const archive = new FakeArchive();
    const t = await delivered({ env: ONE_SIZE, archive });
    const inputs = filesIn(inputDir(t));
    expect(inputs.length).toBe(1);
    const final = readFileSync(path.join(jobDir(t.dataDir, 1), "output/final/p1-1x1.jpg"));

    expect(archive.keys()).toEqual([
      "jobs/1/final/round-1/relspot-1-p1-1x1.jpg",
      ...inputs.map(([name]) => `jobs/1/input/${name}`),
    ]);
    for (const [name, bytes] of inputs) expect(archive.objects.get(`jobs/1/input/${name}`)).toEqual(bytes);
    expect(archive.objects.get("jobs/1/final/round-1/relspot-1-p1-1x1.jpg")).toEqual(final);
    expect(t.store.getJob(1)?.archivedAt).toBe(t.clock.now());

    // A second round: its finals go beside the first round's, and the inputs are not sent again.
    const puts = archive.calls.filter((call) => call.op === "put").length;
    t.clock.advance(HOUR);
    await t.tg.press(t.editor, await history(t), M.reopenButton(1));
    await t.app.settled();
    await t.tg.press(t.editor, last(t), B.approve);
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "delivered", round: 2, archivedAt: t.clock.now() });
    expect(archive.keys("jobs/1/final/")).toEqual([
      "jobs/1/final/round-1/relspot-1-p1-1x1.jpg",
      "jobs/1/final/round-2/relspot-1-p1-1x1.jpg",
    ]);
    expect(archive.calls.filter((call) => call.op === "put").length).toBe(puts + 1);
  });

  it("repeats a failed archive at the next sweep, and then marks the job", async () => {
    const archive = new FakeArchive();
    archive.down = true;
    const t = await delivered({ env: ONE_SIZE, archive });
    expect(t.store.getJob(1)).toMatchObject({ state: "delivered", archivedAt: null });
    expect(archive.keys()).toEqual([]);
    expect(t.logs.join("\n")).toContain("a job could not be archived");
    // The editor has the files all the same, and is told nothing of the archive.
    expect(t.tg.to(t.editor.id).some((message) => message.method === "sendDocument")).toBe(true);

    await started(t);
    expect(t.store.getJob(1)?.archivedAt).toBeNull();
    archive.down = false;
    t.clock.advance(HOUR);
    await t.app.settled();
    expect(t.store.getJob(1)?.archivedAt).toBe(t.clock.now());
    expect(archive.keys("jobs/1/")).toHaveLength(2);
  });

  it("keeps the media of a job that is not archived past its retention", async () => {
    const archive = new FakeArchive();
    archive.down = true;
    const t = await delivered({ env: ONE_SIZE, archive });
    // A job that was never delivered is not waited for: there is nothing of it to archive.
    const { id: cancelled } = t.store.createJob({
      ownerId: t.editor.id,
      chatId: t.editor.id,
      now: t.clock.now(),
    });
    t.store.moveJob(cancelled, "collecting", "cancelled", { actor: "test", now: t.clock.now() });

    t.clock.advance(31 * DAY);
    await started(t);
    expect(t.store.getJob(1)?.mediaDeletedAt).toBeNull();
    expect(existsSync(inputDir(t))).toBe(true);
    expect(t.store.getJob(cancelled)?.mediaDeletedAt).toBe(t.clock.now());

    // Once it is in the archive, the same round lets it go.
    archive.down = false;
    t.clock.advance(HOUR);
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ archivedAt: t.clock.now(), mediaDeletedAt: t.clock.now() });
    expect(existsSync(inputDir(t))).toBe(false);
  });

  it("still makes room under disk pressure, and says that the job was not archived", async () => {
    const archive = new FakeArchive();
    archive.down = true;
    const t = await delivered({ env: { ...ONE_SIZE, RELSPOT_DISK_BUDGET_PCT: "100" }, archive });
    const used = t.store.getJob(1)?.bytes ?? 0;
    const announced = t.store.listMedia(1)[0]?.bytes ?? 0;
    const estimate = estimateJobBytes({ inputBytes: announced, pictures: 1, sizes: ["1:1"], imageScale: 2 });
    t.disk.totalBytes = used + estimate - 1;
    t.disk.freeBytes = t.disk.totalBytes;

    await t.tg.photo(t.editor, { file: photo, caption: "خبر ثانٍ" });
    await t.app.settled();
    expect(t.store.getJob(2)?.state).toBe("proposed");
    expect(t.store.getJob(1)).toMatchObject({ mediaDeletedAt: t.clock.now(), archivedAt: null });
    const warning = t.logs.find((line) => line.includes("media removed before it was archived"));
    expect(warning).toContain('"jobId":1');
    // Its files are in no archive: it cannot be opened again.
    expect(datas(await history(t))).not.toContain("j:1:reopen");
  });

  it("opens an archived job again after its media is gone: the files come back and a preview follows", async () => {
    const archive = new FakeArchive();
    const t = await archivedAndGone(archive);
    const list = await history(t);
    expect(datas(list)).toContain("j:1:reopen");

    await t.tg.press(t.editor, list, M.reopenButton(1));
    await t.app.settled();
    expect(t.tg.calls("sendMessage").map((call) => call.text)).toContain(M.fetching(1));
    expect(filesIn(inputDir(t))).toEqual(t.inputs);
    const job = t.store.getJob(1);
    expect(job).toMatchObject({ state: "preview_ready", round: 2, mediaDeletedAt: null });
    expect(job?.bytes).toBeGreaterThan(0);
    const preview = last(t);
    expect(preview.method).toBe("sendPhoto");
    expect(datas(preview)).toContain(`j:1:ok:${job?.specRev}`);
    // The notice does not go on saying that it is fetching.
    expect(t.tg.to(t.editor.id).map((message) => message.text)).toContain(M.fetched(1));
    expect(t.tg.to(t.editor.id).map((message) => message.text)).not.toContain(M.fetching(1));
  });

  it("tells the editor when the files cannot be fetched, and can be asked again", async () => {
    const archive = new FakeArchive();
    const t = await archivedAndGone(archive);
    archive.failNext("get");
    await t.tg.press(t.editor, await history(t), M.reopenButton(1));
    await t.app.settled();

    const failed = last(t);
    expect(failed.text).toBe(M.fetchFailed(1));
    expect(failed.buttons).toEqual([[{ label: B.reopen, data: "j:1:reopen" }]]);
    expect(t.store.getJob(1)).toMatchObject({ state: "delivered", round: 1, bytes: 0 });
    expect(t.store.getJob(1)?.mediaDeletedAt).not.toBeNull();
    expect(existsSync(inputDir(t))).toBe(false);
    // Nothing of the half-done fetch is left in the job's folder.
    expect(readdirSync(jobDir(t.dataDir, 1))).toEqual(["job.json"]);
    expect(t.logs.join("\n")).toContain("a job's files could not be fetched");

    await t.tg.press(t.editor, failed, B.reopen);
    await t.app.settled();
    expect(filesIn(inputDir(t))).toEqual(t.inputs);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", round: 2, mediaDeletedAt: null });
    expect(last(t).method).toBe("sendPhoto");
  });

  it("refuses to fetch when the budget has no room, and says so", async () => {
    const archive = new FakeArchive();
    const t = await archivedAndGone(archive);
    t.disk.totalBytes = 1000;
    t.disk.freeBytes = 1000;
    const list = await history(t);
    await t.tg.press(t.editor, list, M.reopenButton(1));
    await t.app.settled();

    expect(last(t).text).toBe(M.fetchNoRoom(1));
    expect(archive.calls.filter((call) => call.op === "get")).toEqual([]);
    expect(existsSync(inputDir(t))).toBe(false);
    expect(t.store.getJob(1)).toMatchObject({ state: "delivered", round: 1 });
    expect(t.store.getJob(1)?.mediaDeletedAt).not.toBeNull();
  });

  it("answers a second press while the files are on their way, and fetches once", async () => {
    const archive = new FakeArchive();
    const t = await archivedAndGone(archive);
    const list = await history(t);
    const release = archive.hold();
    await t.tg.press(t.editor, list, M.reopenButton(1));
    expect(await t.tg.pressData(t.editor, list.id, "j:1:reopen")).toBe(M.fetching(1));
    expect(t.store.getJob(1)).toMatchObject({ state: "delivered", round: 1 });
    release();
    await t.app.settled();
    expect(archive.calls.filter((call) => call.op === "get").length).toBe(t.inputs.length);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", round: 2 });
  });

  it("says that the media is gone when the job is in no archive", async () => {
    const archive = new FakeArchive();
    const t = await delivered({ env: ONE_SIZE, archive });
    t.store.patchJob(1, { mediaDeletedAt: t.clock.now(), bytes: 0, archivedAt: null }, t.clock.now());
    const list = await history(t);
    expect(await t.tg.pressData(t.editor, list.id, "j:1:reopen")).toBe(M.mediaGone);
  });

  it("puts the daily backup in the archive", async () => {
    const archive = new FakeArchive();
    const t = await delivered({ env: ONE_SIZE, archive });
    await started(t);
    const [name] = readdirSync(path.join(t.dataDir, "backups"));
    expect(name).toMatch(/^relspot-\d{4}-\d{2}-\d{2}\.db$/);
    expect(archive.objects.get(`backups/${name}`)).toEqual(
      readFileSync(path.join(t.dataDir, "backups", name ?? "")),
    );

    // Once a day, not once an hour.
    t.clock.advance(HOUR);
    await t.app.settled();
    const puts = archive.calls.filter((call) => call.op === "put" && call.key.startsWith("backups/"));
    expect(puts).toHaveLength(1);
  });

  it("version 1 databases gain archived_at with their rows intact", async () => {
    const file = path.join(await tempDir(), "relspot.db");
    const old = new Database(file);
    old.exec(readFileSync(path.join(FIXTURES, "schema-v1.sql"), "utf8"));
    old.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', '1')").run();
    old
      .prepare(
        `INSERT INTO jobs (id, owner_id, chat_id, state, editor_text, round, created_at, updated_at, finished_at, bytes)
         VALUES (7, 2001, 2001, 'delivered', 'نص الخبر', 2, 1000, 2000, 2000, 4096)`,
      )
      .run();
    old.close();

    const store = new Store(file);
    onTestFinished(() => store.close());
    // Every step up to this version ran, the later ones after the first.
    expect(store.getMeta("schema_version")).toBe(String(SCHEMA_VERSION));
    expect(store.teamTemplates()).toEqual([]);
    expect(store.getJob(7)).toMatchObject({
      state: "delivered",
      editorText: "نص الخبر",
      round: 2,
      bytes: 4096,
      finishedAt: 2000,
      archivedAt: null,
    });
    // What was delivered before there was an archive goes into it at the next sweep.
    expect(store.unarchived().map((job) => job.id)).toEqual([7]);
    store.markArchived(7, 2, 3000);
    expect(store.getJob(7)?.archivedAt).toBe(3000);
    expect(store.unarchived()).toEqual([]);
  });
});
