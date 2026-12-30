import { describe, expect, it } from "vitest";
import { FINISHED, JOB_STATES, MOVES } from "../src/job-states.ts";

describe("job states", () => {
  it("names every stage of a job, in order", () => {
    expect(JOB_STATES).toEqual([
      "collecting",
      "understanding",
      "asking",
      "proposed",
      "preview_queued",
      "previewing",
      "preview_ready",
      "editing",
      "final_queued",
      "rendering_final",
      "delivering",
      "delivered",
      "failed",
      "cancelled",
      "expired",
    ]);
  });

  it("gives every state a row of allowed moves, each to a known state and never to itself", () => {
    expect(Object.keys(MOVES).sort()).toEqual([...JOB_STATES].sort());
    for (const state of JOB_STATES) {
      for (const to of MOVES[state]) {
        expect(JOB_STATES).toContain(to);
        expect(to).not.toBe(state);
      }
    }
  });

  it("counts delivered, failed, cancelled and expired as finished", () => {
    expect([...FINISHED].sort()).toEqual(["cancelled", "delivered", "expired", "failed"]);
  });

  it("lets a job start over only where that makes sense", () => {
    expect(MOVES.expired).toEqual([]);
    expect(MOVES.delivered).toEqual(["preview_queued"]);
    expect(MOVES.cancelled).toEqual(["preview_queued"]);
    expect(MOVES.delivering).not.toContain("cancelled");
    expect(MOVES.failed).toEqual(
      expect.arrayContaining(["understanding", "preview_queued", "final_queued", "delivering"]),
    );
  });

  it("can reach delivery from collection", () => {
    const seen = new Set<string>(["collecting"]);
    const queue = ["collecting"];
    while (queue.length > 0) {
      const state = queue.shift() as keyof typeof MOVES;
      for (const to of MOVES[state]) {
        if (!seen.has(to)) {
          seen.add(to);
          queue.push(to);
        }
      }
    }
    expect([...seen].sort()).toEqual([...JOB_STATES].sort());
  });
});
