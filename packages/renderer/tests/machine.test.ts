import os from "node:os";
import { describe, expect, it } from "vitest";
import { limitsFrom, loadRendererConfig, machineLimits } from "../src/index.ts";

const GiB = 1024 ** 3;

describe("limitsFrom", () => {
  it.each([
    ["200000 100000", 16, 2],
    ["150000 100000", 16, 1],
    ["50000 100000", 4, 1],
    ["800000 100000", 4, 4],
    ["max 100000", 16, 16],
    [undefined, 8, 8],
    ["something else", 8, 8],
  ])("cpu.max %s on %i processors gives %i cores", (cpuMax, parallelism, cores) => {
    expect(
      limitsFrom({
        parallelism,
        ...(cpuMax === undefined ? {} : { cpuMax }),
        totalMemory: 64 * GiB,
        constrainedMemory: 0,
      }).cores,
    ).toBe(cores);
  });

  it("takes the container's memory when it is lower than the machine's", () => {
    expect(
      limitsFrom({ parallelism: 16, totalMemory: 64 * GiB, constrainedMemory: 4 * GiB }).memoryBytes,
    ).toBe(4 * GiB);
  });

  it("takes the machine's memory when the container has no limit", () => {
    const of = (constrainedMemory: number): number =>
      limitsFrom({ parallelism: 16, totalMemory: 64 * GiB, constrainedMemory }).memoryBytes;
    expect(of(0)).toBe(64 * GiB);
    expect(of(Number.NaN)).toBe(64 * GiB);
    expect(of(2 ** 63)).toBe(64 * GiB);
  });
});

it("derives the render concurrency and the picture limit from the container's limits", () => {
  const inContainer = limitsFrom({
    parallelism: 16,
    cpuMax: "200000 100000",
    totalMemory: 64 * GiB,
    constrainedMemory: 4 * GiB,
  });
  const config = loadRendererConfig({}, inContainer);
  expect(config.concurrency).toBe(1);
  expect(config.maxInputPixels).toBe((4 * GiB) / 16);
});

it("reads this machine: never more than it has", () => {
  const limits = machineLimits();
  expect(limits.cores).toBeGreaterThanOrEqual(1);
  expect(limits.cores).toBeLessThanOrEqual(os.availableParallelism());
  expect(limits.memoryBytes).toBeGreaterThan(0);
  expect(limits.memoryBytes).toBeLessThanOrEqual(os.totalmem());
});
