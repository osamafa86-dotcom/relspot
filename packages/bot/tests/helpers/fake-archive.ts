import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { type Archive, ArchiveError } from "../../src/archive.ts";

type Op = "put" | "get" | "list";

/** An archive in memory. A test can make its next calls fail, or all of them. */
export class FakeArchive implements Archive {
  readonly objects = new Map<string, Buffer>();
  /** Every call, in order, failed ones included. */
  readonly calls: { op: Op; key: string }[] = [];
  /** While true no call succeeds: the storage cannot be reached. */
  down = false;
  #failing = new Map<Op, number>();
  #held: Promise<void> | undefined;

  /** The next `times` calls of this kind fail. */
  failNext(op: Op, times = 1): void {
    this.#failing.set(op, (this.#failing.get(op) ?? 0) + times);
  }

  /** Every call from now on waits until the function this returns is called: a slow storage. */
  hold(): () => void {
    let release = (): void => {};
    this.#held = new Promise<void>((resolve) => {
      release = resolve;
    });
    return () => {
      this.#held = undefined;
      release();
    };
  }

  async #begin(op: Op, key: string): Promise<void> {
    await this.#held;
    this.calls.push({ op, key });
    const left = this.#failing.get(op) ?? 0;
    if (left > 0) this.#failing.set(op, left - 1);
    if (this.down || left > 0) throw new ArchiveError(`the archive could not be reached (${op} ${key})`);
  }

  async put(key: string, file: string): Promise<void> {
    await this.#begin("put", key);
    this.objects.set(key, await readFile(file));
  }

  async get(key: string, dest: string): Promise<void> {
    await this.#begin("get", key);
    const bytes = this.objects.get(key);
    if (bytes === undefined) throw new ArchiveError(`the archive has no "${key}"`);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(`${dest}.part`, bytes);
    await rename(`${dest}.part`, dest);
  }

  async list(prefix: string): Promise<{ key: string; bytes: number }[]> {
    await this.#begin("list", prefix);
    return this.keys(prefix).map((key) => ({ key, bytes: this.objects.get(key)?.length ?? 0 }));
  }

  /** The keys that start with `prefix`, sorted. */
  keys(prefix = ""): string[] {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
  }
}
