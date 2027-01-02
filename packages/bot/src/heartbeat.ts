import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Clock } from "./clock.ts";

/**
 * Writes the time into `file` now and every `everyMs` after, until the returned function is
 * called. A health check reads it: a bot whose timers no longer run stops writing. The file
 * is replaced whole, so a reader never sees half of it. A write that fails is reported and
 * the next one is tried all the same.
 */
export function startHeartbeat(opts: {
  file: string;
  clock: Clock;
  everyMs?: number;
  onError?: (error: unknown) => void;
}): () => void {
  const everyMs = opts.everyMs ?? 15_000;
  let cancel: (() => void) | undefined;
  let stopped = false;
  const beat = (): void => {
    if (stopped) return;
    try {
      writeFileSync(`${opts.file}.next`, JSON.stringify({ at: opts.clock.now() }));
      renameSync(`${opts.file}.next`, opts.file);
    } catch (error) {
      opts.onError?.(error);
    }
    cancel = opts.clock.after(everyMs, beat);
  };
  beat();
  return () => {
    stopped = true;
    cancel?.();
  };
}

/** How long ago the heartbeat in `file` was written, in milliseconds. Undefined when there is none to read. */
export function heartbeatAge(file: string, now: number): number | undefined {
  try {
    const at = (JSON.parse(readFileSync(file, "utf8")) as { at?: unknown }).at;
    return typeof at === "number" ? now - at : undefined;
  } catch {
    return undefined;
  }
}
