import { spawn } from "node:child_process";
import { JobCancelledError } from "./cancel.ts";
import { MediaError } from "./media.ts";

/** FFmpeg ended with an error. `stderr` is the end of what it said. */
export class FfmpegError extends Error {
  stderr: string;
  constructor(code: number | null, stderr: string) {
    const said = stderr
      .trim()
      .split("\n")
      .filter((line) => line.trim() !== "")
      .slice(-3)
      .join(" | ");
    super(`ffmpeg ended with ${code === null ? "a signal" : `code ${code}`}: ${said || "it said nothing"}`);
    this.name = "FfmpegError";
    this.stderr = stderr;
  }
}

const KEPT = 64 * 1024;

/**
 * Runs ffmpeg and waits for it to end. `onProgress` hears how far the output has come, from
 * 0 to 1, when `durationSec` says how long the output will be. An aborted `signal` kills it
 * and rejects with JobCancelledError; a run that takes longer than `timeoutMs` is killed and
 * rejects with MediaError "timeout" for `mediaId`. Either way the process has ended before
 * the call rejects.
 */
export function runFfmpeg(
  args: string[],
  opts: {
    mediaId: string;
    timeoutMs: number;
    signal?: AbortSignal;
    durationSec?: number;
    onProgress?: (part: number) => void;
  },
): Promise<{ stderr: string }> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new JobCancelledError());
      return;
    }
    const child = spawn("ffmpeg", ["-nostdin", "-hide_banner", "-nostats", "-progress", "pipe:1", ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    let pending = "";
    let ended: "cancelled" | "timeout" | undefined;
    const kill = (why: "cancelled" | "timeout"): void => {
      ended ??= why;
      child.kill("SIGKILL");
    };
    const onAbort = (): void => kill("cancelled");
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => kill("timeout"), opts.timeoutMs);

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-KEPT);
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      if (!opts.onProgress || !opts.durationSec) return;
      for (const line of lines) {
        const found = /^out_time_(?:us|ms)=(\d+)/.exec(line);
        if (!found) continue;
        // Both names carry microseconds.
        const part = Math.max(0, Math.min(1, Number(found[1]) / 1e6 / opts.durationSec));
        try {
          opts.onProgress(part);
        } catch {
          // A listener's own failure is not the run's.
        }
      }
    });

    const finish = (error: Error | undefined): void => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (ended === "cancelled") reject(new JobCancelledError());
      else if (ended === "timeout") {
        reject(
          new MediaError(
            "timeout",
            opts.mediaId,
            `the clip took longer than ${Math.round(opts.timeoutMs / 1000)} s to process (RELSPOT_VIDEO_PATIENCE)`,
          ),
        );
      } else if (error) reject(error);
      else resolve({ stderr });
    };
    child.once("error", (error) => finish(error));
    child.once("close", (code) => finish(code === 0 ? undefined : new FfmpegError(code, stderr)));
  });
}
