import { statfs } from "node:fs/promises";
import path from "node:path";
import { SIZES, type SizeId } from "@relspot/core";
import type { Clock } from "./clock.ts";
import type { BotConfig } from "./config.ts";
import { jobDir, removeJobMedia } from "./job-files.ts";
import type { Logger } from "./log.ts";
import type { JobRow, Store } from "./store/store.ts";

/** Reads how large a disk is and how much of it is free. */
export interface DiskProbe {
  disk(dir: string): Promise<{ totalBytes: number; freeBytes: number }>;
}

/** The disk a folder is on, as the operating system reports it. */
export const systemDisk: DiskProbe = {
  async disk(dir) {
    for (let at = path.resolve(dir); ; at = path.dirname(at)) {
      try {
        const stats = await statfs(at);
        return { totalBytes: stats.blocks * stats.bsize, freeBytes: stats.bavail * stats.bsize };
      } catch (error) {
        // A folder that is not there yet will be made on the disk of the nearest one that is.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || path.dirname(at) === at) throw error;
      }
    }
  },
};

/** What a second of a finished clip is taken to weigh in one size, its preview and working files included. */
const CLIP_BYTES_PER_SECOND = 2.5 * 1024 * 1024;

/**
 * What a second of a montage takes in one size while it is put together and after: its scenes
 * and the whole of them, both nearly without loss, beside the preview and the final.
 */
export const CUT_BYTES_PER_SECOND = 10_000_000;

/**
 * What a request is taken to need on the disk before anything of it is there: its inputs
 * twice (the original and its working copy), a byte for each pixel of every final and half
 * a byte for each pixel of every preview, and for a clip 2.5 MB for each of its seconds in
 * every size.
 */
export function estimateJobBytes(input: {
  inputBytes: number;
  pictures: number;
  sizes: SizeId[];
  imageScale: number;
  videoSeconds?: number;
}): number {
  const rendered = input.sizes.reduce((sum, size) => {
    const { width, height } = SIZES[size];
    return sum + width * input.imageScale * height * input.imageScale + (width * height) / 2;
  }, 0);
  const clips = (input.videoSeconds ?? 0) * input.sizes.length * CLIP_BYTES_PER_SECOND;
  return input.inputBytes * 2 + input.pictures * rendered + clips;
}

export type Admission =
  | { ok: true }
  | { ok: false; reason: "over_budget" }
  | { ok: false; reason: "disk_guard"; freeBytes: number; minFreeBytes: number };

const DAY_MS = 24 * 3_600_000;
/** With no floor set, this share of the disk must stay free. */
export const MIN_FREE_SHARE = 0.05;

/**
 * Keeps the jobs' files within their share of the data disk. Only finished jobs ever lose
 * their media, the longest finished first; their rows stay, marked. A running job is never
 * touched. With a permanent archive, a delivery keeps its media until it is in the archive,
 * however long that takes; only a disk that has no room otherwise takes it sooner, and
 * that is logged as a warning.
 */
export class Storage {
  #deps: {
    store: Store;
    disk: DiskProbe;
    clock: Clock;
    dataDir: string;
    settings: BotConfig["storage"];
    log: Logger;
    archive?: boolean;
  };

  constructor(deps: {
    store: Store;
    disk: DiskProbe;
    clock: Clock;
    dataDir: string;
    settings: BotConfig["storage"];
    log: Logger;
    /** There is a permanent archive: a delivery waits for it before its retention ends. */
    archive?: boolean;
  }) {
    this.#deps = deps;
  }

  /** The sum of the jobs' recorded bytes. */
  usedBytes(): number {
    return this.#deps.store.usedBytes();
  }

  /**
   * Whether a new request of this many bytes may come in. Space is freed first when that
   * is enough to let it in; when it would not be, nothing is deleted for it.
   */
  async admit(bytes: number, workBytes = 0): Promise<Admission> {
    const { store, disk, dataDir, settings } = this.#deps;
    const { totalBytes, freeBytes } = await disk.disk(dataDir);
    const minFreeBytes = settings.minFreeBytes ?? totalBytes * MIN_FREE_SHARE;
    const budget = (totalBytes * settings.budgetPct) / 100;
    /** How far the disk is under its floor, and how far the jobs would be over their budget or under the floor. */
    const short = Math.max(0, minFreeBytes - freeBytes);
    const over = Math.max(
      0,
      store.usedBytes() + bytes + workBytes - budget,
      workBytes > 0 ? minFreeBytes + workBytes - freeBytes : 0,
    );
    if (short === 0 && over === 0) return { ok: true };

    const candidates = this.#freeable().filter((job) => job.bytes > 0);
    const freeable = candidates.reduce((sum, job) => sum + job.bytes, 0);
    if (freeable < short) return { ok: false, reason: "disk_guard", freeBytes, minFreeBytes };
    if (freeable < over) return { ok: false, reason: "over_budget" };

    const needed = Math.max(short, over);
    let freed = 0;
    for (const job of candidates) {
      if (freed >= needed) break;
      if (await this.#drop(job, "room for a new request")) freed += job.bytes;
    }
    // A job that was opened again meanwhile kept its files: there may be less room than was counted.
    return freed >= needed ? { ok: true } : { ok: false, reason: "over_budget" };
  }

  /** Retention first: what finished long enough ago goes. Then the budget: the oldest go until the jobs fit. */
  async sweep(): Promise<{ expired: number[]; evicted: number[] }> {
    const { store, disk, clock, dataDir, settings } = this.#deps;
    const expired: number[] = [];
    const evicted: number[] = [];
    const cutoff = clock.now() - settings.retentionDays * DAY_MS;
    for (const job of store.finishedWithMedia()) {
      const finishedAt = job.finishedAt ?? job.updatedAt;
      // With an archive, what was delivered stays until it is in it: the archive is where it is kept for good.
      if (this.#unarchived(job)) continue;
      if (finishedAt <= cutoff && (await this.#drop(job, "retention"))) expired.push(job.id);
    }
    const { totalBytes } = await disk.disk(dataDir);
    const budget = (totalBytes * settings.budgetPct) / 100;
    for (const job of this.#freeable()) {
      if (store.usedBytes() <= budget) break;
      if (job.bytes > 0 && (await this.#drop(job, "budget"))) evicted.push(job.id);
    }
    return { expired, evicted };
  }

  /**
   * The finished jobs that still have their media, in the order they are let go for room:
   * the longest finished first, and a delivery the archive is still owed after all others.
   */
  #freeable(): JobRow[] {
    const jobs = this.#deps.store.finishedWithMedia();
    return [...jobs.filter((job) => !this.#unarchived(job)), ...jobs.filter((job) => this.#unarchived(job))];
  }

  /** A delivery the archive is still owed. Never true without an archive. */
  #unarchived(job: JobRow): boolean {
    return this.#deps.archive === true && job.state === "delivered" && job.archivedAt === null;
  }

  /** Deletes a finished job's media. False when the job is no longer finished. */
  async #drop(job: JobRow, why: string): Promise<boolean> {
    const { store, clock, dataDir, log } = this.#deps;
    // The record first: a job that was opened again a moment ago is not finished, and keeps its files.
    if (!store.dropMedia(job.id, clock.now())) return false;
    // Room for the work in hand comes before the archive: the delivery is then kept nowhere.
    if (this.#unarchived(job)) log.warn("media removed before it was archived", { jobId: job.id, why });
    try {
      const freedBytes = await removeJobMedia(jobDir(dataDir, job.id), "all");
      log.info("media removed", { jobId: job.id, why, freedBytes });
    } catch (error) {
      log.error("media could not be removed", { jobId: job.id, why, error });
    }
    return true;
  }
}
