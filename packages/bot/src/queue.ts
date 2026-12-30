import type { Quality } from "@relspot/renderer";
import type { Clock } from "./clock.ts";
import type { Logger } from "./log.ts";
import type { JobRow, Store } from "./store/store.ts";

interface Run {
  jobId: number;
  controller: AbortController;
  done: Promise<void>;
}

export interface QueueOptions {
  /** How many jobs render at once. */
  slots: number;
  store: Store;
  clock: Clock;
  run(job: JobRow, quality: Quality, signal: AbortSignal): Promise<void>;
  log?: Logger;
  /** Told of every run, so that whoever waits for the work in hand waits for renders too. */
  track?: (work: Promise<unknown>) => void;
  /** Told when a job's run has ended and its slot is free again. */
  ended?: (jobId: number) => void;
}

/**
 * Decides which job is rendered next and how many at once. The queue itself is the jobs'
 * states in the database (previews before finals, the longest wait first), so nothing is
 * lost in a restart: this class only starts what the database says is waiting.
 */
export class RenderQueue {
  #opts: QueueOptions;
  #runs = new Set<Run>();
  #stopped = false;

  constructor(opts: QueueOptions) {
    this.#opts = opts;
  }

  /** Starts whatever may start now. */
  wake(): void {
    const { store, clock, slots } = this.#opts;
    if (this.#stopped) return;
    while (this.#runs.size < slots) {
      const next = store.nextQueued();
      if (next === undefined) return;
      const quality: Quality = next.state === "preview_queued" ? "preview" : "final";
      const to = quality === "preview" ? "previewing" : "rendering_final";
      // Someone else moved it in the meantime: look again.
      if (!store.moveJob(next.id, next.state, to, { actor: "queue", now: clock.now() })) continue;
      this.#start(next.id, quality);
    }
  }

  /** Nothing more is started. Renders under way go on to their end; what waits is left for the next start. */
  stop(): void {
    this.#stopped = true;
  }

  /** Stops that job's running render, if it has one. */
  abort(jobId: number): void {
    for (const run of this.#runs) if (run.jobId === jobId) run.controller.abort();
  }

  /** The jobs that hold a slot. */
  running(): number[] {
    return [...this.#runs].map((run) => run.jobId);
  }

  /** Resolves when nothing is running. */
  async idle(): Promise<void> {
    while (this.#runs.size > 0) await Promise.all([...this.#runs].map((run) => run.done));
  }

  #start(jobId: number, quality: Quality): void {
    const { store, log, track } = this.#opts;
    const controller = new AbortController();
    // A job taken from its render and queued again may still have that render winding
    // down: the two must not write the same files at once.
    const earlier = [...this.#runs].filter((run) => run.jobId === jobId).map((run) => run.done);
    const run: Run = { jobId, controller, done: Promise.resolve() };
    run.done = Promise.all(earlier)
      .then(async () => {
        const job = store.getJob(jobId);
        if (job !== undefined) await this.#opts.run(job, quality, controller.signal);
      })
      .catch((error: unknown) => log?.error("a render run broke", { jobId, quality, error }))
      .finally(() => {
        this.#runs.delete(run);
        this.#opts.ended?.(jobId);
        this.wake();
      });
    this.#runs.add(run);
    track?.(run.done);
  }
}
