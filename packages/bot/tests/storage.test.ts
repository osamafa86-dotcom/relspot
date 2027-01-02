import { existsSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { BotConfig } from "../src/config.ts";
import { folderBytes, jobDir } from "../src/job-files.ts";
import type { JobState } from "../src/job-states.ts";
import { createLogger } from "../src/log.ts";
import { B, M } from "../src/messages.ts";
import { estimateJobBytes, Storage, systemDisk } from "../src/storage.ts";
import { Store } from "../src/store/store.ts";
import { makeApp } from "./helpers/app.ts";
import { FakeClock } from "./helpers/fake-clock.ts";
import { FakeDisk } from "./helpers/fake-disk.ts";
import { delivered, last, now, ONE_SIZE, previewed, requested } from "./helpers/flow.ts";
import { clip, photo } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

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

/** A storage over a disk of 1000 bytes: the budget is 700, and 50 must stay free. */
async function setup(settings: Partial<BotConfig["storage"]> = {}, opts: { archive?: boolean } = {}) {
  const dataDir = await tempDir();
  const store = new Store(":memory:");
  const clock = new FakeClock();
  const disk = new FakeDisk();
  disk.totalBytes = 1000;
  disk.freeBytes = 1000;
  const logs: string[] = [];
  const storage = new Storage({
    store,
    disk,
    clock,
    dataDir,
    settings: { budgetPct: 70, retentionDays: 30, ...settings },
    log: createLogger({ secrets: [], write: (line) => logs.push(line) }),
    ...(opts.archive ? { archive: true } : {}),
  });
  /** A job whose files take this many bytes. A finished one was cancelled, unless it was delivered. */
  const job = async (bytes: number, as: "running" | "finished" | "delivered"): Promise<number> => {
    const { id } = store.createJob({ ownerId: 1, chatId: 1, now: clock.now() });
    const dir = jobDir(dataDir, id);
    for (const folder of ["input", "work", "output"])
      await mkdir(path.join(dir, folder), { recursive: true });
    await writeFile(path.join(dir, "input", "m1.jpg"), Buffer.alloc(bytes));
    await writeFile(path.join(dir, "job.json"), "{}");
    store.patchJob(id, { bytes }, clock.now());
    if (as === "finished") store.moveJob(id, "collecting", "cancelled", { actor: "test", now: clock.now() });
    if (as === "delivered") {
      let from: JobState = "collecting";
      for (const to of TO_DELIVERED) {
        store.moveJob(id, from, to, { actor: "test", now: clock.now() });
        from = to;
      }
    }
    clock.advance(1000);
    return id;
  };
  const hasMedia = (id: number): boolean => existsSync(path.join(jobDir(dataDir, id), "input"));
  return { dataDir, store, clock, disk, storage, logs, job, hasMedia };
}

describe("estimateJobBytes", () => {
  it("counts the inputs twice, a byte for each pixel of a final and half a byte for each of a preview", () => {
    expect(estimateJobBytes({ inputBytes: 1_000_000, pictures: 1, sizes: ["1:1"], imageScale: 2 })).toBe(
      2_000_000 + 2160 * 2160 + (1080 * 1080) / 2,
    );
  });

  it("counts every picture in every size", () => {
    const one = estimateJobBytes({ inputBytes: 0, pictures: 1, sizes: ["9:16", "1:1"], imageScale: 2 });
    expect(one).toBe(2160 * 3840 + (1080 * 1920) / 2 + 2160 * 2160 + (1080 * 1080) / 2);
    expect(estimateJobBytes({ inputBytes: 0, pictures: 3, sizes: ["9:16", "1:1"], imageScale: 2 })).toBe(
      3 * one,
    );
  });
});

describe("estimateJobBytes for a clip", () => {
  const MB = 1024 * 1024;

  it("adds 2.5 MB for each second in each size", () => {
    expect(
      estimateJobBytes({
        inputBytes: 10 * MB,
        pictures: 0,
        sizes: ["9:16", "1:1"],
        imageScale: 2,
        videoSeconds: 30,
      }),
    ).toBe(20 * MB + 150 * MB);
  });

  it("adds nothing for a request without a clip", () => {
    const plain = estimateJobBytes({ inputBytes: 1000, pictures: 1, sizes: ["1:1"], imageScale: 2 });
    expect(
      estimateJobBytes({ inputBytes: 1000, pictures: 1, sizes: ["1:1"], imageScale: 2, videoSeconds: 0 }),
    ).toBe(plain);
  });
});

describe("systemDisk", () => {
  it("reads the size and the free space of the disk a folder is on", async () => {
    const { totalBytes, freeBytes } = await systemDisk.disk(os.tmpdir());
    expect(totalBytes).toBeGreaterThan(0);
    expect(freeBytes).toBeGreaterThanOrEqual(0);
    expect(freeBytes).toBeLessThanOrEqual(totalBytes);
  });

  it("answers for a folder that is not there yet", async () => {
    const missing = path.join(await tempDir(), "not", "yet");
    expect((await systemDisk.disk(missing)).totalBytes).toBe((await systemDisk.disk(os.tmpdir())).totalBytes);
  });
});

describe("Storage.admit", () => {
  it("measures the bot's own jobs against a share of the data disk", async () => {
    const h = await setup();
    await h.job(300, "running");
    expect(h.storage.usedBytes()).toBe(300);
    expect(await h.storage.admit(400)).toEqual({ ok: true });
    expect(await h.storage.admit(401)).toMatchObject({ ok: false, reason: "over_budget" });
    expect(h.disk.asked).toEqual([h.dataDir, h.dataDir]);
  });

  it("follows the budget setting", async () => {
    const h = await setup({ budgetPct: 50 });
    expect(await h.storage.admit(500)).toEqual({ ok: true });
    expect(await h.storage.admit(501)).toMatchObject({ ok: false, reason: "over_budget" });
  });

  it("frees the media of the oldest finished job first, until the request fits", async () => {
    const h = await setup();
    const oldest = await h.job(200, "finished");
    const newer = await h.job(200, "finished");
    const running = await h.job(200, "running");
    expect(await h.storage.admit(250)).toEqual({ ok: true });

    expect(h.hasMedia(oldest)).toBe(false);
    for (const folder of ["work", "output"]) {
      expect(existsSync(path.join(jobDir(h.dataDir, oldest), folder))).toBe(false);
    }
    // The job itself stays on record.
    expect(existsSync(path.join(jobDir(h.dataDir, oldest), "job.json"))).toBe(true);
    expect(h.store.getJob(oldest)).toMatchObject({
      state: "cancelled",
      bytes: 0,
      mediaDeletedAt: h.clock.now(),
    });
    expect(h.hasMedia(newer)).toBe(true);
    expect(h.store.getJob(newer)).toMatchObject({ bytes: 200, mediaDeletedAt: null });
    expect(h.hasMedia(running)).toBe(true);
    expect(h.storage.usedBytes()).toBe(400);
    expect(h.logs.join("\n")).toContain(`"jobId":${oldest}`);
  });

  it("frees as many as it takes, and never a running job", async () => {
    const h = await setup();
    const a = await h.job(200, "finished");
    const b = await h.job(200, "finished");
    const running = await h.job(200, "running");
    expect(await h.storage.admit(450)).toEqual({ ok: true });
    expect([a, b, running].map(h.hasMedia)).toEqual([false, false, true]);
    expect(h.store.getJob(running)).toMatchObject({ bytes: 200, mediaDeletedAt: null });
  });

  it("refuses a request that would not fit even then, and deletes nothing for it", async () => {
    const h = await setup();
    const a = await h.job(200, "finished");
    const b = await h.job(200, "finished");
    await h.job(200, "running");
    expect(await h.storage.admit(501)).toMatchObject({ ok: false, reason: "over_budget" });
    expect([a, b].map(h.hasMedia)).toEqual([true, true]);
    expect(h.storage.usedBytes()).toBe(600);
  });

  it("refuses everything while less than a twentieth of the disk is free", async () => {
    const h = await setup();
    h.disk.freeBytes = 49;
    expect(await h.storage.admit(1)).toEqual({
      ok: false,
      reason: "disk_guard",
      freeBytes: 49,
      minFreeBytes: 50,
    });
    h.disk.freeBytes = 50;
    expect(await h.storage.admit(1)).toEqual({ ok: true });
  });

  it("keeps the floor free of what is made on the way, which can be many times what came in", async () => {
    const h = await setup();
    h.disk.freeBytes = 300;
    expect(await h.storage.admit(0, 250)).toEqual({ ok: true });
    // The disk is not full: it is this request that does not fit.
    expect(await h.storage.admit(0, 251)).toEqual({ ok: false, reason: "over_budget" });
    const old = await h.job(30, "finished");
    expect(await h.storage.admit(0, 270)).toEqual({ ok: true });
    expect(h.hasMedia(old)).toBe(false);
    h.disk.freeBytes = 1000;
    expect(await h.storage.admit(300, 401)).toMatchObject({ ok: false, reason: "over_budget" });
  });

  it("takes the floor from the setting when there is one", async () => {
    const h = await setup({ minFreeBytes: 100 });
    h.disk.freeBytes = 99;
    expect(await h.storage.admit(1)).toMatchObject({ ok: false, reason: "disk_guard", minFreeBytes: 100 });
    h.disk.freeBytes = 100;
    expect(await h.storage.admit(1)).toEqual({ ok: true });
  });

  it("frees finished media when that brings the disk back above the floor", async () => {
    const h = await setup();
    const old = await h.job(30, "finished");
    const newer = await h.job(30, "finished");
    h.disk.freeBytes = 25;
    expect(await h.storage.admit(1)).toEqual({ ok: true });
    expect([old, newer].map(h.hasMedia)).toEqual([false, true]);
  });

  it("deletes nothing when that would not bring the disk above the floor", async () => {
    const h = await setup();
    const old = await h.job(30, "finished");
    h.disk.freeBytes = 10;
    expect(await h.storage.admit(1)).toMatchObject({ ok: false, reason: "disk_guard" });
    expect(h.hasMedia(old)).toBe(true);
  });
});

describe("Storage.sweep", () => {
  it("removes the media of jobs finished longer ago than the retention, and keeps the others'", async () => {
    const h = await setup();
    const old = await h.job(100, "finished");
    h.clock.advance(2 * DAY);
    const recent = await h.job(100, "finished");
    h.clock.advance(29 * DAY);
    expect(await h.storage.sweep()).toEqual({ expired: [old], evicted: [] });
    expect([old, recent].map(h.hasMedia)).toEqual([false, true]);
    expect(h.store.getJob(old)).toMatchObject({ bytes: 0, mediaDeletedAt: h.clock.now() });
    expect(h.store.getJob(recent)?.mediaDeletedAt).toBeNull();
    // Nothing is left to do the second time.
    expect(await h.storage.sweep()).toEqual({ expired: [], evicted: [] });
  });

  it("follows the retention setting", async () => {
    const h = await setup({ retentionDays: 7 });
    const old = await h.job(100, "finished");
    h.clock.advance(7 * DAY);
    expect(await h.storage.sweep()).toEqual({ expired: [old], evicted: [] });
  });

  it("never expires a running job, however old", async () => {
    const h = await setup();
    const running = await h.job(100, "running");
    h.clock.advance(90 * DAY);
    expect(await h.storage.sweep()).toEqual({ expired: [], evicted: [] });
    expect(h.hasMedia(running)).toBe(true);
  });

  it("then brings the jobs back within the budget, the oldest finished first", async () => {
    const h = await setup();
    const a = await h.job(300, "finished");
    const b = await h.job(300, "finished");
    const running = await h.job(200, "running");
    expect(await h.storage.sweep()).toEqual({ expired: [], evicted: [a] });
    expect([a, b, running].map(h.hasMedia)).toEqual([false, true, true]);
    expect(h.storage.usedBytes()).toBe(500);
  });

  it("leaves a job alone that was opened again in the meantime", async () => {
    const h = await setup();
    const id = await h.job(100, "finished");
    h.clock.advance(31 * DAY);
    h.store.patchJob(id, { draft: {} }, h.clock.now());
    h.store.moveJob(id, "cancelled", "preview_queued", { actor: "test", now: h.clock.now() });
    expect(await h.storage.sweep()).toEqual({ expired: [], evicted: [] });
    expect(h.hasMedia(id)).toBe(true);
  });
});

describe("Storage with a permanent archive", () => {
  it("keeps a delivered job past its retention until it is in the archive", async () => {
    const h = await setup({}, { archive: true });
    const delivered = await h.job(100, "delivered");
    const cancelled = await h.job(100, "finished");
    h.clock.advance(31 * DAY);
    // What was never delivered has nothing to archive: it goes as before.
    expect(await h.storage.sweep()).toEqual({ expired: [cancelled], evicted: [] });
    expect(h.hasMedia(delivered)).toBe(true);

    h.store.markArchived(delivered, 1, h.clock.now());
    expect(await h.storage.sweep()).toEqual({ expired: [delivered], evicted: [] });
    expect(h.hasMedia(delivered)).toBe(false);
    expect(h.logs.join("\n")).not.toContain("before it was archived");
  });

  it("lets a delivered job go at its retention when there is no archive", async () => {
    const h = await setup();
    const delivered = await h.job(100, "delivered");
    h.clock.advance(31 * DAY);
    expect(await h.storage.sweep()).toEqual({ expired: [delivered], evicted: [] });
    expect(h.logs.join("\n")).not.toContain("before it was archived");
  });

  it("makes room with what is in the archive first, and says so when an unarchived delivery has to go", async () => {
    const h = await setup({}, { archive: true });
    const first = await h.job(400, "delivered");
    const second = await h.job(400, "delivered");
    h.store.markArchived(second, 1, h.clock.now());
    // Over the budget by 100: the older job is not in the archive yet, so the newer one goes.
    expect(await h.storage.sweep()).toEqual({ expired: [], evicted: [second] });
    expect(h.hasMedia(first)).toBe(true);
    expect(h.logs.join("\n")).not.toContain("before it was archived");

    // Room for the work in hand comes before the archive.
    expect(await h.storage.admit(700)).toEqual({ ok: true });
    expect(h.hasMedia(first)).toBe(false);
    const warned = h.logs.filter((line) => line.includes("media removed before it was archived"));
    expect(warned.map((line) => JSON.parse(line))).toMatchObject([{ level: "warn", jobId: first }]);
  });
});

describe("a new request and the disk", () => {
  it("counts a clip by its length: it is refused when the disk has no room for its finals", async () => {
    const t = await makeApp({ env: { ...ONE_SIZE, RELSPOT_DISK_BUDGET_PCT: "100" } });
    const bytes = statSync(clip).size;
    const estimate = estimateJobBytes({
      inputBytes: bytes,
      pictures: 0,
      sizes: ["1:1"],
      imageScale: 2,
      videoSeconds: 40,
    });
    // A picture of that size would fit many times over: what counts is the forty seconds.
    expect(estimate).toBeGreaterThan(100 * 1024 * 1024);
    t.disk.totalBytes = estimate - 1;
    t.disk.freeBytes = t.disk.totalBytes;
    await t.tg.video(t.editor, { file: clip, caption: "نص الخبر", seconds: 40 });
    await t.app.settled();
    expect(t.tg.to(t.editor.id).map((m) => m.text)).toEqual([M.noRoom]);
    expect(t.store.listJobs({})).toEqual([]);
    t.disk.totalBytes += 1;
    t.disk.freeBytes = t.disk.totalBytes;
    await t.tg.video(t.editor, { file: clip, caption: "نص الخبر", seconds: 40 });
    expect(t.store.listJobs({})).toHaveLength(1);
    await t.app.settled();
  });

  it("is refused when it cannot fit, and no job is created", async () => {
    const t = await makeApp();
    t.disk.totalBytes = 1_000_000;
    t.disk.freeBytes = 1_000_000;
    await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
    await t.app.settled();
    expect(t.tg.to(t.editor.id).map((m) => m.text)).toEqual([M.noRoom]);
    expect(t.store.listJobs({})).toEqual([]);
    expect(t.claude.inputs("understand")).toEqual([]);
  });

  it("is refused once for a whole album", async () => {
    const t = await makeApp();
    t.disk.totalBytes = 1_000_000;
    t.disk.freeBytes = 1_000_000;
    for (let i = 0; i < 3; i++) {
      await t.tg.photo(t.editor, { file: photo, groupId: "album", ...(i === 0 ? { caption: "نص" } : {}) });
    }
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    expect(t.tg.to(t.editor.id).map((m) => m.text)).toEqual([M.noRoom]);
    expect(t.store.listJobs({})).toEqual([]);
  });

  it("is estimated from the size Telegram announces and the default sizes", async () => {
    const t = await requested({ env: { ...ONE_SIZE, RELSPOT_DISK_BUDGET_PCT: "100" } });
    const announced = t.store.listMedia(1)[0]?.bytes ?? 0;
    expect(announced).toBeGreaterThan(0);
    const estimate = estimateJobBytes({ inputBytes: announced, pictures: 1, sizes: ["1:1"], imageScale: 2 });
    const used = t.store.getJob(1)?.bytes ?? 0;
    // One byte short of what the second request is taken to need.
    t.disk.totalBytes = used + estimate - 1;
    t.disk.freeBytes = t.disk.totalBytes;
    await t.tg.photo(t.editor, { file: photo, caption: "خبر ثانٍ" });
    expect(last(t).text).toBe(M.noRoom);
    t.disk.totalBytes += 1;
    t.disk.freeBytes = t.disk.totalBytes;
    await t.tg.photo(t.editor, { file: photo, caption: "خبر ثانٍ" });
    await t.app.settled();
    expect(t.store.getJob(2)?.state).toBe("proposed");
  });

  it("makes room by dropping the media of the oldest finished job, which can then not be opened again", async () => {
    const t = await delivered({ env: { ...ONE_SIZE, RELSPOT_DISK_BUDGET_PCT: "100" } });
    const used = t.store.getJob(1)?.bytes ?? 0;
    const announced = t.store.listMedia(1)[0]?.bytes ?? 0;
    const estimate = estimateJobBytes({ inputBytes: announced, pictures: 1, sizes: ["1:1"], imageScale: 2 });
    t.disk.totalBytes = used + estimate - 1;
    t.disk.freeBytes = t.disk.totalBytes;

    await t.tg.photo(t.editor, { file: photo, caption: "خبر ثانٍ" });
    await t.app.settled();
    expect(t.store.getJob(2)?.state).toBe("proposed");
    expect(t.store.getJob(1)).toMatchObject({ state: "delivered", bytes: 0, mediaDeletedAt: t.clock.now() });
    expect(existsSync(path.join(jobDir(t.dataDir, 1), "output"))).toBe(false);

    // It still shows in the history, without the button; a press of an older list says why.
    await t.tg.text(t.editor, "/history");
    const history = last(t);
    expect(history.text).toContain("#1 · «خبر» · سُلّم");
    expect(history.buttons).toEqual([]);
    expect(await t.tg.pressData(t.editor, history.id, "j:1:reopen")).toBe(M.mediaGone);
  });

  it("answers a retry of a failed job whose media is gone that it is gone", async () => {
    const t = await requested({ env: ONE_SIZE });
    t.renderer.throwNext(new Error("the browser is gone"));
    await t.tg.press(t.editor, t.card, B.go);
    await t.app.settled();
    const failed = last(t);
    expect(failed.text).toBe(M.failed.preview(1));
    t.store.patchJob(1, { mediaDeletedAt: t.clock.now(), bytes: 0 }, t.clock.now());
    expect(await t.tg.press(t.editor, failed, B.retry)).toBe(M.mediaGone);
    expect(t.store.getJob(1)?.state).toBe("failed");
  });

  it("keeps the job's recorded size current as its files arrive", async () => {
    const t = await requested({ env: ONE_SIZE });
    const dir = jobDir(t.dataDir, 1);
    expect(t.store.getJob(1)?.bytes).toBe(await folderBytes(dir));
    expect(t.store.getJob(1)?.bytes).toBeGreaterThan(0);
    await t.tg.press(t.editor, t.card, B.go);
    await t.app.settled();
    expect(t.store.getJob(1)?.bytes).toBe(await folderBytes(dir));
  });
});

describe("the disk guard", () => {
  it("refuses every new request while the disk is nearly full, and tells the admins once", async () => {
    const t = await makeApp();
    const notices = (): (string | undefined)[] => [t.admin, t.admin2].map((a) => t.tg.to(a.id).at(-1)?.text);
    const told = (): number[] => [t.admin, t.admin2].map((a) => t.tg.to(a.id).length);
    t.disk.freeBytes = 1024 ** 3;

    await t.tg.photo(t.editor, { file: photo, caption: "نص" });
    expect(t.tg.to(t.editor.id).map((m) => m.text)).toEqual([M.diskFull]);
    expect(t.store.listJobs({})).toEqual([]);
    const notice = M.diskFullAdmins(t.disk.freeBytes, t.disk.totalBytes * 0.05);
    expect(notices()).toEqual([notice, notice]);
    expect(notice).toContain("1.0 GB");
    expect(notice).toContain("5.0 GB");

    await t.tg.photo(t.editor, { file: photo, caption: "نص" });
    expect(t.tg.to(t.editor.id).map((m) => m.text)).toEqual([M.diskFull, M.diskFull]);
    expect(told()).toEqual([1, 1]);

    // Space returns: work goes on, and the next shortage is news again.
    t.disk.freeBytes = 50 * 1024 ** 3;
    await t.tg.photo(t.editor, { file: photo, caption: "نص" });
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(told()).toEqual([1, 1]);
    t.disk.freeBytes = 0;
    await t.tg.photo(t.editor, { file: photo, caption: "نص" });
    expect(last(t).text).toBe(M.diskFull);
    expect(told()).toEqual([2, 2]);
  });

  it("does not stop a request already under way", async () => {
    const t = await requested({ env: ONE_SIZE });
    t.disk.freeBytes = 0;
    await t.tg.press(t.editor, t.card, B.go);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
  });

  it("writes sizes the way people read them", () => {
    expect(M.diskFullAdmins(512 * 1024 ** 2, 2 * 1024 ** 3)).toContain("512 MB");
    expect(M.diskFullAdmins(0, 1536 * 1024 ** 2)).toContain("1.5 GB");
  });
});

describe("the sweep", () => {
  it("runs when the app starts and every hour after, until it stops", async () => {
    const t = await delivered({ env: ONE_SIZE });
    const cancelledLongAgo = (): number => {
      const { id } = t.store.createJob({ ownerId: t.editor.id, chatId: t.editor.id, now: t.clock.now() });
      t.store.moveJob(id, "collecting", "cancelled", { actor: "test", now: t.clock.now() - 31 * DAY });
      return id;
    };
    t.clock.advance(31 * DAY);
    await t.app.start();
    expect(t.store.getJob(1)?.mediaDeletedAt).toBe(t.clock.now());
    expect(existsSync(path.join(jobDir(t.dataDir, 1), "input"))).toBe(false);
    expect(t.logs.join("\n")).toContain("media removed");

    const second = cancelledLongAgo();
    t.clock.advance(HOUR - 1);
    await t.app.settled();
    expect(t.store.getJob(second)?.mediaDeletedAt).toBeNull();
    t.clock.advance(1);
    await t.app.settled();
    expect(t.store.getJob(second)?.mediaDeletedAt).toBe(t.clock.now());

    const third = cancelledLongAgo();
    t.clock.advance(HOUR);
    await t.app.settled();
    expect(t.store.getJob(third)?.mediaDeletedAt).not.toBeNull();

    // Stopping closes the database: all that can be seen of the sweep is that its timer is gone.
    expect(t.clock.pending).toBe(1);
    await t.app.stop();
    expect(t.clock.pending).toBe(0);
  });

  it("leaves the reopened job its media", async () => {
    const t = await previewed({ env: ONE_SIZE });
    t.clock.advance(31 * DAY);
    await t.app.start();
    expect(t.store.getJob(1)?.mediaDeletedAt).toBeNull();
    expect(now(t, t.preview).buttons.length).toBeGreaterThan(0);
    await t.app.stop();
  });
});
