import type { Quality } from "@relspot/renderer";
import { describe, expect, it } from "vitest";
import type { JobState } from "../src/job-states.ts";
import { RenderQueue } from "../src/queue.ts";
import { Store } from "../src/store/store.ts";
import { FakeClock } from "./helpers/fake-clock.ts";

interface Started {
  id: number;
  quality: Quality;
  /** The job's state as the run was given it. */
  state: JobState;
  signal: AbortSignal;
  finish(): void;
  fail(error: Error): void;
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function harness(slots: number) {
  const store = new Store(":memory:");
  const clock = new FakeClock();
  const started: Started[] = [];
  const errors: unknown[] = [];
  const queue = new RenderQueue({
    slots,
    store,
    clock,
    log: { info: () => {}, warn: () => {}, error: (_msg, fields) => errors.push(fields) },
    run: (job, quality, signal) =>
      new Promise<void>((resolve, reject) => {
        started.push({ id: job.id, quality, state: job.state, signal, finish: resolve, fail: reject });
      }),
  });
  /** A job that waits in the queue since `at`. */
  const waiting = (to: "preview_queued" | "final_queued", at: number): number => {
    const { id } = store.createJob({ ownerId: 1, chatId: 1, now: at });
    const move = (from: JobState, next: JobState): void => {
      store.moveJob(id, from, next, { actor: "test", now: at });
    };
    move("collecting", "understanding");
    move("understanding", "proposed");
    move("proposed", "preview_queued");
    if (to === "final_queued") {
      move("preview_queued", "previewing");
      move("previewing", "preview_ready");
      move("preview_ready", "final_queued");
    }
    return id;
  };
  return { store, clock, queue, started, errors, waiting };
}

describe("RenderQueue", () => {
  it("renders a preview before a final that waited longer", async () => {
    const h = harness(1);
    const final = h.waiting("final_queued", 1000);
    const preview = h.waiting("preview_queued", 2000);
    h.queue.wake();
    await tick();
    expect(h.started.map((s) => [s.id, s.quality])).toEqual([[preview, "preview"]]);
    expect(h.queue.running()).toEqual([preview]);

    h.started[0]?.finish();
    await tick();
    expect(h.started.map((s) => [s.id, s.quality])).toEqual([
      [preview, "preview"],
      [final, "final"],
    ]);
  });

  it("takes the longest wait first among previews", async () => {
    const h = harness(1);
    const later = h.waiting("preview_queued", 2000);
    const earlier = h.waiting("preview_queued", 1000);
    h.queue.wake();
    await tick();
    expect(h.started.map((s) => s.id)).toEqual([earlier]);
    expect(h.store.queuedAhead(later)).toBe(0);
  });

  it("moves a job out of the queue as it starts, and hands the run the job as it then is", async () => {
    const h = harness(2);
    const preview = h.waiting("preview_queued", 1000);
    const final = h.waiting("final_queued", 1000);
    h.queue.wake();
    await tick();
    expect(h.started.map((s) => s.state)).toEqual(["previewing", "rendering_final"]);
    expect(h.store.getJob(preview)?.state).toBe("previewing");
    expect(h.store.getJob(final)?.state).toBe("rendering_final");
    expect(h.store.events(preview).at(-1)).toMatchObject({
      from: "preview_queued",
      to: "previewing",
      actor: "queue",
    });
  });

  it("renders as many jobs at once as it has slots, and starts the next when one ends", async () => {
    const h = harness(2);
    const a = h.waiting("preview_queued", 1000);
    const b = h.waiting("preview_queued", 2000);
    const c = h.waiting("preview_queued", 3000);
    h.queue.wake();
    h.queue.wake();
    await tick();
    expect(h.started.map((s) => s.id)).toEqual([a, b]);
    expect(h.store.getJob(c)?.state).toBe("preview_queued");

    h.started[1]?.finish();
    await tick();
    expect(h.started.map((s) => s.id)).toEqual([a, b, c]);
    expect(h.queue.running().sort()).toEqual([a, c]);
  });

  it("aborts the run of one job only", async () => {
    const h = harness(2);
    const a = h.waiting("preview_queued", 1000);
    const b = h.waiting("preview_queued", 2000);
    h.queue.wake();
    await tick();
    h.queue.abort(b);
    expect(h.started.find((s) => s.id === a)?.signal.aborted).toBe(false);
    expect(h.started.find((s) => s.id === b)?.signal.aborted).toBe(true);
    h.queue.abort(999);
  });

  it("starts a job that was queued again only after its earlier run has ended", async () => {
    const h = harness(2);
    const a = h.waiting("preview_queued", 1000);
    h.queue.wake();
    await tick();
    // An edit took the job away from its render and queued it again; the old run is still winding down.
    h.store.moveJob(a, "previewing", "editing", { actor: "test", now: 2000 });
    h.store.moveJob(a, "editing", "preview_queued", { actor: "test", now: 2000 });
    h.queue.wake();
    await tick();
    expect(h.started).toHaveLength(1);
    expect(h.store.getJob(a)?.state).toBe("previewing");

    h.started[0]?.finish();
    await tick();
    expect(h.started).toHaveLength(2);
    expect(h.started[1]).toMatchObject({ id: a, state: "previewing" });
    expect(h.started[1]?.signal.aborted).toBe(false);
  });

  it("frees the slot of a run that broke, and logs it", async () => {
    const h = harness(1);
    const a = h.waiting("preview_queued", 1000);
    const b = h.waiting("preview_queued", 2000);
    h.queue.wake();
    await tick();
    h.started[0]?.fail(new Error("the run broke"));
    await tick();
    expect(h.started.map((s) => s.id)).toEqual([a, b]);
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]).toMatchObject({ jobId: a });
  });

  it("says when nothing is running any more", async () => {
    const h = harness(1);
    await h.queue.idle();
    h.waiting("preview_queued", 1000);
    h.waiting("preview_queued", 2000);
    h.queue.wake();
    await tick();
    let idle = false;
    void h.queue.idle().then(() => {
      idle = true;
    });
    h.started[0]?.finish();
    await tick();
    expect(idle).toBe(false);
    h.started[1]?.finish();
    await tick();
    expect(idle).toBe(true);
    expect(h.queue.running()).toEqual([]);
  });

  it("does nothing when nothing waits", () => {
    const h = harness(1);
    h.queue.wake();
    expect(h.started).toEqual([]);
  });
});
