/**
 * How long a template's motion takes. `inSec` is the entrance and `outSec` the exit;
 * `fullSec` is the shortest length that plays what lies between them too. `tailSec` is how
 * far the motion runs past the clip's end: the clip's last frame stands still under it.
 */
export interface Motion {
  inSec: number;
  outSec: number;
  fullSec?: number | undefined;
  tailSec?: number | undefined;
}

/**
 * How long a clip is once a template has played over it. A template with a tail ends after
 * the footage, not over it, and has at least the time its entrance and its exit need.
 */
export function playedSec(motion: Motion | undefined, clipSec: number): number {
  if (motion?.tailSec === undefined) return clipSec;
  return Math.max(clipSec + motion.tailSec, motion.inSec + motion.outSec);
}

/**
 * The form of its motion a template plays in a clip:
 * "still" when the clip is shorter than the entrance, "brief" for the entrance only,
 * "short" for entrance and exit, "full" for all of it.
 */
export type MotionForm = "full" | "short" | "brief" | "still";

export function motionForm(motion: Motion | undefined, durationSec: number): MotionForm {
  if (motion === undefined) return "full";
  const ends = motion.inSec + motion.outSec;
  if (durationSec < motion.inSec) return "still";
  if (durationSec < ends) return "brief";
  if (durationSec < (motion.fullSec ?? ends)) return "short";
  return "full";
}
