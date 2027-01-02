import { copyFile, rename, rm, stat } from "node:fs/promises";

interface Made<T> {
  file: string;
  bytes: number;
  mtimeMs: number;
  done: T;
}

/** As many clips are remembered: far more than wait for an approval at one time. */
const MOST = 500;

/**
 * The clips this process has written, each by everything it was made from. A clip asked for
 * again from the same things is the same file: the preview an editor approves is the final
 * of its size, and is not drawn and encoded a second time.
 *
 * It is kept in memory only. Another version of the renderer starts with none, so what its
 * own code would draw differently is never taken from a version before it.
 */
export class MadeClips<T extends object = object> {
  readonly #made = new Map<string, Made<T>>();

  /** Remembers that `file` was made from what `key` says, and what was said of it. */
  async keep(key: string, file: string, done: T): Promise<void> {
    const { size, mtimeMs } = await stat(file);
    this.#made.delete(key);
    this.#made.set(key, { file, bytes: size, mtimeMs, done });
    const [oldest] = this.#made.keys();
    if (this.#made.size > MOST && oldest !== undefined) this.#made.delete(oldest);
  }

  /**
   * Writes the clip made from what `key` says to `out`, and gives what was said of it.
   * Undefined when there is none, or when its file is gone or no longer the one that was made.
   */
  async take(key: string, out: string): Promise<T | undefined> {
    const made = this.#made.get(key);
    if (made === undefined) return undefined;
    const partial = `${out}.partial`;
    try {
      await copyFile(made.file, partial);
      // Looked at after the copy: a file that changed while it was copied is not taken either.
      const now = await stat(made.file);
      if (now.size !== made.bytes || now.mtimeMs !== made.mtimeMs) return undefined;
      await rename(partial, out);
      return made.done;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    } finally {
      await rm(partial, { force: true });
    }
  }
}
