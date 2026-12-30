import { readFileSync } from "node:fs";
import os from "node:os";

/**
 * What a process may use, from what it sees. In a container the limit is the container's:
 * `cpuMax` is the content of the cgroup's cpu.max ("<quota> <period>", or "max <period>"),
 * `constrainedMemory` its memory limit in bytes, 0 when there is none.
 */
export function limitsFrom(seen: {
  parallelism: number;
  cpuMax?: string;
  totalMemory: number;
  constrainedMemory: number;
}): { cores: number; memoryBytes: number } {
  let cores = seen.parallelism;
  const [quota, period] = (seen.cpuMax ?? "").trim().split(/\s+/).map(Number);
  if (quota !== undefined && period !== undefined && quota > 0 && period > 0) {
    // Part of a core cannot run a render of its own.
    cores = Math.min(cores, Math.max(1, Math.floor(quota / period)));
  }
  const limited = seen.constrainedMemory > 0 && seen.constrainedMemory < seen.totalMemory;
  return { cores, memoryBytes: limited ? seen.constrainedMemory : seen.totalMemory };
}

/** The limits of this process: the machine's, or its container's where those are lower. */
export function machineLimits(): { cores: number; memoryBytes: number } {
  let cpuMax: string | undefined;
  try {
    cpuMax = readFileSync("/sys/fs/cgroup/cpu.max", "utf8");
  } catch {
    // No cgroup v2 here: the processors are the limit.
  }
  return limitsFrom({
    parallelism: os.availableParallelism(),
    ...(cpuMax === undefined ? {} : { cpuMax }),
    totalMemory: os.totalmem(),
    constrainedMemory: Number(process.constrainedMemory?.() ?? 0),
  });
}
