export interface FramePlan {
  frames: number;
  fps: { num: number; den: number };
  /** For each frame, the frame whose picture it shows: itself when it is drawn. */
  shows: number[];
  /** The frames that are drawn, ascending. */
  drawn: number[];
}

/** The output's rate: the source's, halved until it is no more than `maxFps`. */
export function outputFps(
  source: { num: number; den: number },
  maxFps: number,
): { num: number; den: number } {
  let { num, den } = source;
  while (num / den > maxFps) {
    if (num % 2 === 0) num /= 2;
    else den *= 2;
  }
  return { num, den };
}

/** The instant of a frame, in seconds from the clip's start. */
export function frameTime(index: number, fps: { num: number; den: number }): number {
  return (index * fps.den) / fps.num;
}

/**
 * A frame is drawn when it lies in a moving stretch, or within one frame of one, or is the
 * first frame of a still run. Every other frame shows the first frame of its run: a page
 * that stands still looks the same in each of them.
 */
export function planFrames(
  timeline: [number, number][],
  durationSec: number,
  fps: { num: number; den: number },
): FramePlan {
  const rate = fps.num / fps.den;
  const frames = Math.max(1, Math.round(durationSec * rate));
  const moving = new Array<boolean>(frames).fill(false);
  for (const [from, to] of timeline) {
    // A hair's width, so that an instant that falls on a frame is not taken for the one before.
    const first = Math.max(0, Math.floor(from * rate + 1e-9) - 1);
    const last = Math.min(frames - 1, Math.ceil(to * rate - 1e-9) + 1);
    for (let frame = first; frame <= last; frame++) moving[frame] = true;
  }
  const shows: number[] = [];
  const drawn: number[] = [];
  for (let frame = 0; frame < frames; frame++) {
    const held = frame > 0 && !moving[frame] && !moving[frame - 1];
    const shown = held ? (shows[frame - 1] as number) : frame;
    shows.push(shown);
    if (shown === frame) drawn.push(frame);
  }
  return { frames, fps, shows, drawn };
}
