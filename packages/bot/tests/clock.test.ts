import { describe, expect, it } from "vitest";
import { systemClock } from "../src/clock.ts";
import { FakeClock } from "./helpers/fake-clock.ts";

describe("FakeClock", () => {
  it("runs what is due, in time order, and nothing early", () => {
    const clock = new FakeClock(1000);
    const ran: string[] = [];
    clock.after(300, () => ran.push("b"));
    clock.after(100, () => ran.push("a"));
    clock.after(301, () => ran.push("c"));
    clock.advance(99);
    expect(ran).toEqual([]);
    clock.advance(201);
    expect(ran).toEqual(["a", "b"]);
    expect(clock.now()).toBe(1300);
    clock.advance(1);
    expect(ran).toEqual(["a", "b", "c"]);
  });

  it("never runs a cancelled timer", () => {
    const clock = new FakeClock();
    const ran: string[] = [];
    const cancel = clock.after(50, () => ran.push("x"));
    cancel();
    clock.advance(100);
    expect(ran).toEqual([]);
  });

  it("runs a timer set by a timer when its time has come within the same advance", () => {
    const clock = new FakeClock(0);
    const ran: number[] = [];
    clock.after(10, () => {
      ran.push(clock.now());
      clock.after(10, () => ran.push(clock.now()));
    });
    clock.advance(25);
    expect(ran).toEqual([10, 20]);
    expect(clock.now()).toBe(25);
  });
});

describe("systemClock", () => {
  it("tells the time and runs a callback later unless cancelled", async () => {
    expect(Math.abs(systemClock.now() - Date.now())).toBeLessThan(1000);
    const ran: string[] = [];
    systemClock.after(5, () => ran.push("kept"));
    systemClock.after(5, () => ran.push("dropped"))();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(ran).toEqual(["kept"]);
  });
});
