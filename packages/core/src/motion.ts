/**
 * How long a template's motion takes. `inSec` is the entrance and `outSec` the exit;
 * `fullSec` is the shortest length that plays what lies between them too. `tailSec` is how
 * far the motion runs past the clip's end: the clip's last frame stands still under it.
 * `aloneSec` is for a template that moves without a clip too, over a held picture or over its
 * own ground: how long it then plays from the first frame to the last.
 */
export interface Motion {
  inSec: number;
  outSec: number;
  fullSec?: number | undefined;
  tailSec?: number | undefined;
  aloneSec?: number | undefined;
}

/**
 * How long a clip is once a template has played over it. A template with a tail ends after
 * the footage, not over it, and has at least the time its entrance and its exit need.
 */
export function playedSec(motion: Motion | undefined, clipSec: number): number {
  if (motion?.tailSec === undefined) return clipSec;
  return Math.max(clipSec + motion.tailSec, motion.inSec + motion.outSec);
}

/** A text of so many characters can be read in the time a template has by itself. */
const ALONE_CHARS = 100;
/** Each character beyond those takes its reader this long. */
const CHAR_SEC = 1 / 15;

/**
 * How long a template plays by itself with a text of so many characters, its tail with it: as
 * long as it says, and longer for a text that takes longer to read. Undefined for a template
 * that moves over a clip only.
 */
export function playsAloneSec(motion: Motion | undefined, chars: number): number | undefined {
  if (motion?.aloneSec === undefined) return undefined;
  return motion.aloneSec + Math.max(0, chars - ALONE_CHARS) * CHAR_SEC;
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
