import type { DiskProbe } from "../../src/storage.ts";

const GB = 1024 ** 3;

/** A disk whose size and free space a test sets. Roomy unless told otherwise. */
export class FakeDisk implements DiskProbe {
  totalBytes = 100 * GB;
  freeBytes = 50 * GB;
  /** The folders asked about. */
  readonly asked: string[] = [];

  async disk(dir: string): Promise<{ totalBytes: number; freeBytes: number }> {
    this.asked.push(dir);
    return { totalBytes: this.totalBytes, freeBytes: this.freeBytes };
  }
}
