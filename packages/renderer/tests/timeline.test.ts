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

describe("the instant of a frame", () => {
  it("is its number over the rate", () => {
    expect(frameTime(0, fps30)).toBe(0);
    expect(frameTime(45, fps30)).toBe(1.5);
    expect(frameTime(30, { num: 30000, den: 1001 })).toBeCloseTo(1.001, 9);
  });
});
