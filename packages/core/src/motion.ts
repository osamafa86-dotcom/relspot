/**
 * How long a template's motion takes. `inSec` is the entrance and `outSec` the exit;
 * `fullSec` is the shortest clip that plays what lies between them too.
 */
export interface Motion {
  inSec: number;
  outSec: number;
  fullSec?: number | undefined;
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
