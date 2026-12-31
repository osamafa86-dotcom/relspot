import { describe, expect, it } from "vitest";
import { frameTime, outputFps, planFrames } from "../src/timeline.ts";

const fps30 = { num: 30, den: 1 };
const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

describe("which frames are drawn", () => {
  it("draws one frame of a page that never moves", () => {
    const plan = planFrames([], 2, fps30);
    expect(plan.frames).toBe(60);
    expect(plan.fps).toEqual(fps30);
    expect(plan.drawn).toEqual([0]);
    expect(plan.shows).toEqual(new Array(60).fill(0));
  });

  it("draws a moving stretch, a frame on each side of it, and the first frame after", () => {
    const plan = planFrames([[1, 1.5]], 4, fps30);
    expect(plan.frames).toBe(120);
    expect(plan.drawn).toEqual([0, ...range(29, 47)]);
    for (const frame of range(1, 28)) expect(plan.shows[frame]).toBe(0);
    for (const frame of range(29, 47)) expect(plan.shows[frame]).toBe(frame);
    for (const frame of range(48, 119)) expect(plan.shows[frame]).toBe(47);
  });

  it("cuts a stretch that ends past the clip at the last frame", () => {
    const plan = planFrames([[1.5, 9]], 2, fps30);
    expect(plan.frames).toBe(60);
    expect(plan.drawn).toEqual([0, ...range(44, 59)]);
    expect(plan.shows[59]).toBe(59);
  });

  it("draws the frames around a stretch of no length", () => {
    const plan = planFrames([[2, 2]], 4, fps30);
    expect(plan.drawn).toEqual([0, 59, 60, 61, 62]);
  });

  it("draws from the first frame when the page moves at once", () => {
    const plan = planFrames([[0, 0.1]], 1, fps30);
    expect(plan.drawn).toEqual([0, 1, 2, 3, 4, 5]);
    expect(plan.shows[29]).toBe(5);
  });

  it("rounds a clip's length to whole frames, and never to none", () => {
    expect(planFrames([], 29.03, fps30).frames).toBe(871);
    expect(planFrames([], 0.001, fps30).frames).toBe(1);
    expect(planFrames([], 2, { num: 30000, den: 1001 }).frames).toBe(60);
  });

  it("holds, for any stretches, that a frame shows an earlier drawn frame with no motion between", () => {
    let seed = 7;
    const random = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let round = 0; round < 200; round++) {
      const duration = 0.2 + random() * 12;
      const fps = [fps30, { num: 60, den: 1 }, { num: 30000, den: 1001 }, { num: 25, den: 1 }][round % 4] as {
        num: number;
        den: number;
      };
      const stretches: [number, number][] = [];
      for (let at = random() * 3; at < duration && stretches.length < 6; at += random() * 4) {
        const end = at + random() * 1.5;
        stretches.push([at, end]);
        at = end;
      }
      const plan = planFrames(stretches, duration, fps);
      const moving = (frame: number): boolean => {
        const time = frameTime(frame, fps);
        return stretches.some(([from, to]) => time >= from && time <= to);
      };
      expect(plan.shows).toHaveLength(plan.frames);
      expect(plan.drawn).toEqual([...new Set(plan.shows)].sort((a, b) => a - b));
      for (let frame = 0; frame < plan.frames; frame++) {
        const shown = plan.shows[frame] as number;
        expect(shown).toBeLessThanOrEqual(frame);
        expect(plan.shows[shown]).toBe(shown);
        for (let between = shown + 1; between <= frame; between++) expect(moving(between)).toBe(false);
      }
    }
  });
});

describe("the output's rate", () => {
  it("keeps the source's rate up to the highest allowed", () => {
    expect(outputFps({ num: 60000, den: 1001 }, 60)).toEqual({ num: 60000, den: 1001 });
    expect(outputFps({ num: 30, den: 1 }, 30)).toEqual({ num: 30, den: 1 });
    expect(outputFps({ num: 24000, den: 1001 }, 60)).toEqual({ num: 24000, den: 1001 });
  });

  it("halves a faster rate until it fits", () => {
    expect(outputFps({ num: 120, den: 1 }, 60)).toEqual({ num: 60, den: 1 });
    expect(outputFps({ num: 50, den: 1 }, 30)).toEqual({ num: 25, den: 1 });
    expect(outputFps({ num: 240, den: 1 }, 60)).toEqual({ num: 60, den: 1 });
    expect(outputFps({ num: 75, den: 1 }, 60)).toEqual({ num: 75, den: 2 });
    expect(outputFps({ num: 60000, den: 1001 }, 30)).toEqual({ num: 30000, den: 1001 });
  });
});

describe("the output's rate for a clip that is slow or uneven", () => {
  const at = (num: number, den = 1) => ({ num, den });

  it("takes the clock of a clip whose frames come at uneven times", () => {
    // A screen recording: timed by a clock of 60, a frame only when the screen changed.
    expect(outputFps(at(2160, 113), 60, at(60))).toEqual(at(60));
    expect(outputFps(at(2160, 113), 30, at(60))).toEqual(at(30));
    expect(outputFps(at(59, 2), 60, at(120))).toEqual(at(60));
    // A clock that is no rate anyone films at: thirty frames a second.
    expect(outputFps(at(20), 60, at(90_000))).toEqual(at(30));
    expect(outputFps(at(20), 60, at(90))).toEqual(at(30));
  });

  it("shows each frame of a slow clip a whole number of times, so the design moves smoothly", () => {
    expect(outputFps(at(15), 60, at(15))).toEqual(at(30));
    expect(outputFps(at(25, 2), 60)).toEqual(at(25));
    expect(outputFps(at(10), 60)).toEqual(at(30));
    expect(outputFps(at(8), 60)).toEqual(at(24));
    expect(outputFps(at(20), 60)).toEqual(at(40));
    // Film's rate is not slow.
    expect(outputFps(at(24_000, 1001), 60, at(24_000, 1001))).toEqual(at(24_000, 1001));
  });

  it("takes a rate that is a hair off a usual one for that one", () => {
    // A phone writes what its clock measured.
    expect(outputFps(at(3_443_400, 114_817), 60, at(30))).toEqual(at(30));
    expect(outputFps(at(2997, 100), 60)).toEqual(at(30_000, 1001));
    expect(outputFps(at(5994, 100), 30)).toEqual(at(30_000, 1001));
    expect(outputFps(at(55, 2), 60)).toEqual(at(55, 2));
  });
});

describe("the instant of a frame", () => {
  it("is its number over the rate", () => {
    expect(frameTime(0, fps30)).toBe(0);
    expect(frameTime(45, fps30)).toBe(1.5);
    expect(frameTime(30, { num: 30000, den: 1001 })).toBeCloseTo(1.001, 9);
  });
});
