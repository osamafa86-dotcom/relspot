import { describe, expect, it } from "vitest";
import { JobCancelledError } from "../src/cancel.ts";
import { Turns } from "../src/turns.ts";

/** A job that says when it starts and ends, and ends when it is told to. */
function job(name: string, log: string[]) {
  let finish: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return {
    finish,
    work: async (): Promise<string> => {
      log.push(`start ${name}`);
      await held;
      log.push(`end ${name}`);
      return name;
    },
  };
}
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("taking turns", () => {
  it("runs one job at a time, in the order they came", async () => {
    const log: string[] = [];
    const turns = new Turns(1);
    const [a, b] = [job("a", log), job("b", log)];
    const running = [turns.run(a.work), turns.run(b.work)];
    await settle();
    expect(log).toEqual(["start a"]);
    a.finish();
    await settle();
    expect(log).toEqual(["start a", "end a", "start b"]);
    b.finish();
    expect(await Promise.all(running)).toEqual(["a", "b"]);
  });

  it("lets an urgent job ahead of those that wait, not of the one in hand", async () => {
    const log: string[] = [];
    const turns = new Turns(1);
    const [a, b, c] = [job("a", log), job("b", log), job("c", log)];
    const running = [turns.run(a.work), turns.run(b.work), turns.run(c.work, { urgent: true })];
    for (const one of [a, c, b]) {
      await settle();
      one.finish();
    }
    await Promise.all(running);
    expect(log).toEqual(["start a", "end a", "start c", "end c", "start b", "end b"]);
  });

  it("runs as many at a time as it is wide", async () => {
    const log: string[] = [];
    const turns = new Turns(2);
    const [a, b, c] = [job("a", log), job("b", log), job("c", log)];
    const running = [turns.run(a.work), turns.run(b.work), turns.run(c.work)];
    await settle();
    expect(log).toEqual(["start a", "start b"]);
    for (const one of [a, b, c]) {
      one.finish();
      await settle();
    }
    await Promise.all(running);
    expect(log.at(-1)).toBe("end c");
  });

  it("gives the turn on when a job fails", async () => {
    const turns = new Turns(1);
    await expect(turns.run(() => Promise.reject(new Error("broke")))).rejects.toThrow("broke");
    expect(await turns.run(async () => "next")).toBe("next");
  });

  it("lets a job that waits be called off, and never starts it", async () => {
    const log: string[] = [];
    const turns = new Turns(1);
    const [a, b, c] = [job("a", log), job("b", log), job("c", log)];
    const stop = new AbortController();
    const first = turns.run(a.work);
    const second = turns.run(b.work, { signal: stop.signal });
    const third = turns.run(c.work);
    stop.abort();
    await expect(second).rejects.toBeInstanceOf(JobCancelledError);
    a.finish();
    await settle();
    c.finish();
    await Promise.all([first, third]);
    expect(log).toEqual(["start a", "end a", "start c", "end c"]);
  });

  it("does not start a job that was called off before it asked", async () => {
    const stop = new AbortController();
    stop.abort();
    let ran = false;
    const asked = new Turns(1).run(
      async () => {
        ran = true;
      },
      { signal: stop.signal },
    );
    await expect(asked).rejects.toBeInstanceOf(JobCancelledError);
    expect(ran).toBe(false);
  });

  it("is at least one wide", () => {
    expect(() => new Turns(0)).toThrow(RangeError);
  });
});
