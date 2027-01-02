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
 * For a template that draws the whole picture itself, footage and all: its page is given each
 * frame of the footage to put where it wants, and what it shows is the finished frame. It can
 * shake the footage, push into it and lay light over it, which a layer over footage cannot.
 */
export interface Film {
  /** Frames a second where the footage is a held picture or nothing. A clip keeps its own rate. */
  fps: number;
  /** The strength of the grain laid over every frame, in levels of 255. */
  grain?: number | undefined;
  /**
   * A frame of a fast passage is the mean of so many pictures, spread over this part of its
   * time: what moves leaves a trace, as on film. `from` are passages in seconds from the
   * start, `untilEnd` in seconds before the end.
   */
  blur?:
    | {
        exposures: number;
        shutter: number;
        from: [number, number][];
        untilEnd: [number, number][];
      }
    | undefined;
}

/**
 * Where the sound a team keeps for a template is calm: from so many seconds after its start to
 * so many before its end. A longer video goes on in the calm, a shorter one skips some of it:
 * what is heard at the opening and at the close stays on what is seen.
 */
export interface SoundRules {
  calmFromSec: number;
  calmUntilEndSec: number;
}

/**
 * How long a clip is once a template has played over it. A template with a tail ends after
 * the footage, not over it, and has at least the time its entrance and its exit need. With
 * `whole` the footage was made as long as the design, and its tail lies over it.
 */
export function playedSec(motion: Motion | undefined, clipSec: number, whole = false): number {
  if (motion?.tailSec === undefined) return clipSec;
  return Math.max(clipSec + (whole ? 0 : motion.tailSec), motion.inSec + motion.outSec);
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
