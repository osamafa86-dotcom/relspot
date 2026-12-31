export interface FramePlan {
  frames: number;
  fps: { num: number; den: number };
  /** For each frame, the frame whose picture it shows: itself when it is drawn. */
  shows: number[];
  /** The frames that are drawn, ascending. */
  drawn: number[];
}

type Rate = { num: number; den: number };

/** The rates clips are made at, and the faster ones that halve to them. */
const USUAL: readonly Rate[] = [
  { num: 24_000, den: 1001 },
  { num: 24, den: 1 },
  { num: 25, den: 1 },
  { num: 30_000, den: 1001 },
  { num: 30, den: 1 },
  { num: 48, den: 1 },
  { num: 50, den: 1 },
  { num: 60_000, den: 1001 },
  { num: 60, den: 1 },
  { num: 100, den: 1 },
  { num: 120, den: 1 },
  { num: 240, den: 1 },
];
/** Under this many frames a second a design's own motion stutters. */
const SLOWEST = 23.5;

const of = (rate: Rate): number => rate.num / rate.den;

/** The usual rate within a hundredth of a rate, if there is one: the nearest. */
function usual(rate: Rate): Rate | undefined {
  let best: Rate | undefined;
  for (const candidate of USUAL) {
    const off = Math.abs(of(rate) - of(candidate));
    if (off <= of(candidate) * 0.01 && (!best || off < Math.abs(of(rate) - of(best)))) best = candidate;
  }
  return best;
}

/**
 * The rate a clip is written at, which is the rate its design moves at.
 *
 * It is the clip's own rate, taken for the usual rate it is a hair off, and halved until it
 * is no more than `maxFps`. Two kinds of clip have no rate of their own to write at. One
 * whose frames come at uneven times, as a screen recording's do, has an average far under
 * the `clock` its frames are timed by: it is written at that clock when it is a usual rate,
 * at thirty frames a second otherwise. A slow clip is written at the first whole multiple
 * of its rate that is fast enough, so that each of its frames is shown equally long.
 */
export function outputFps(source: Rate, maxFps: number, clock?: Rate): Rate {
  let rate = source;
  if (clock && of(source) < of(clock) * 0.9) {
    rate = usual(clock) ?? { num: 30, den: 1 };
  } else if (of(source) < SLOWEST) {
    const times = Math.ceil(24 / of(source) - 1e-9);
    rate = { num: source.num * times, den: source.den };
  }
  rate = usual(rate) ?? rate;
  let { num, den } = rate;
  // A fraction in its lowest terms halves cleanly.
  const shared = gcd(num, den);
  num /= shared;
  den /= shared;
  while (num / den > maxFps) {
    if (num % 2 === 0) num /= 2;
    else den *= 2;
  }
  return { num, den };
}

function gcd(a: number, b: number): number {
  return b === 0 ? Math.abs(a) : gcd(b, a % b);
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
