import { JobCancelledError } from "./cancel.ts";

/**
 * Lets a set number of heavy jobs run at a time. Of those that wait, an urgent one goes
 * first; within each kind, first come first served.
 */
export class Turns {
  #free: number;
  readonly #urgent: (() => void)[] = [];
  readonly #others: (() => void)[] = [];

  constructor(width: number) {
    if (!Number.isInteger(width) || width < 1)
      throw new RangeError("width must be a whole number of 1 or more");
    this.#free = width;
  }

  /**
   * Runs `work` once a place is free. A job whose `signal` is aborted while it waits never
   * starts: the call rejects with JobCancelledError. Once started, stopping is the job's own.
   */
  async run<T>(work: () => Promise<T>, opts: { urgent?: boolean; signal?: AbortSignal } = {}): Promise<T> {
    const { signal } = opts;
    if (signal?.aborted) throw new JobCancelledError();
    if (this.#free > 0) this.#free--;
    else {
      const line = opts.urgent ? this.#urgent : this.#others;
      await new Promise<void>((resolve, reject) => {
        const leave = (): void => {
          line.splice(line.indexOf(go), 1);
          reject(new JobCancelledError());
        };
        const go = (): void => {
          signal?.removeEventListener("abort", leave);
          resolve();
        };
        line.push(go);
        signal?.addEventListener("abort", leave, { once: true });
      });
    }
    try {
      return await work();
    } finally {
      // The place goes straight to the next in line, so nobody who comes now gets ahead of it.
      const next = this.#urgent.shift() ?? this.#others.shift();
      if (next) next();
      else this.#free++;
    }
  }
}
