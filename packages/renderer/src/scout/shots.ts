import { printDistance } from "./picture.ts";

/** What was read of each frame of a clip, in order, at an even rate. */
export interface FrameTrack {
  /** Frames a second. */
  rate: number;
  /** How far each frame is from the one before it, 0..100. */
  changed: number[];
  /** How far the whole picture moved since the frame before, in parts of its width. */
  moved: { x: number; y: number }[];
  red: number[];
  green: number[];
  blue: number[];
  light: number[];
  print: string[];
}

export interface Tone {
  luma: number;
  red: number;
  green: number;
  blue: number;
}

/** What was measured of a stretch. No number here is an opinion: what is too dark is decided elsewhere. */
export interface ShotFacts {
  /** The mean light, 0..1. */
  light: number;
  /** How much happens: the mean change from frame to frame, 0..100. */
  motion: number;
  /** How far the picture jitters about its own path, in hundredths of its width. */
  shake: number;
  tone: Tone;
  print: string;
}

/** A change this large, and this many times what goes on around it, is a cut. */
const LEAST_CUT = 5;
const CUT_OVER_NEIGHBOURS = 3.5;
/** A shot shorter than this is left out: nothing of it can be shown. */
const LEAST_SHOT_SEC = 0.5;
/** A stretch longer than this is split, into parts of about this length. */
const LONG_SEC = 10;
const PART_SEC = 8;

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[sorted.length >> 1] ?? 0;
};
const mean = (values: number[]): number =>
  values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;

/** The frames that begin another shot. A camera's flash, after which the picture is as it was, begins none. */
export function cutsOf(track: FrameTrack): number[] {
  const { changed, print, rate } = track;
  const around = Math.max(3, Math.round(rate / 2));
  const cuts: number[] = [];
  for (let frame = 1; frame < changed.length; frame++) {
    const change = changed[frame] as number;
    if (change < LEAST_CUT) continue;
    const neighbours: number[] = [];
    for (let i = Math.max(1, frame - around); i <= Math.min(changed.length - 1, frame + around); i++) {
      if (i !== frame) neighbours.push(changed[i] as number);
    }
    if (change < CUT_OVER_NEIGHBOURS * median(neighbours)) continue;
    if (change < Math.max(changed[frame - 1] as number, changed[frame + 1] ?? 0)) continue;
    const before = print[frame - 1] as string;
    const after = print[Math.min(print.length - 1, frame + 3)] as string;
    const flash = printDistance(before, after) <= 6 && change < 60 && frame + 3 < print.length;
    if (flash && near(track, frame - 1, frame + 3)) continue;
    const last = cuts.at(-1);
    if (last !== undefined && frame - last < 2) continue;
    cuts.push(frame);
  }
  return cuts;
}

/** Whether two frames have the same light and colour. */
function near(track: FrameTrack, a: number, b: number): boolean {
  return (["red", "green", "blue"] as const).every(
    (channel) => Math.abs((track[channel][a] as number) - (track[channel][b] as number)) < 0.03,
  );
}

/**
 * The stretches a clip is spoken of by: its shots, and the parts of its long shots, parted
 * where it is quiet. A shot that begins or ends at a cut keeps a frame's distance from it,
 * so that no frame of its neighbour is ever seen.
 */
export function stretchesOf(
  track: FrameTrack,
  durationSec: number,
  pauses: readonly (readonly [number, number])[],
): [number, number][] {
  const { rate, changed } = track;
  const cuts = cutsOf(track);
  const edges = [0, ...cuts, changed.length];
  const found: [number, number][] = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const from = i === 0 ? 0 : ((edges[i] as number) + 1) / rate;
    const to = i + 2 === edges.length ? durationSec : ((edges[i + 1] as number) - 1) / rate;
    if (to - from < LEAST_SHOT_SEC && cuts.length > 0) continue;
    const length = to - from;
    const parts = length > LONG_SEC ? Math.round(length / PART_SEC) : 1;
    let start = from;
    for (let part = 1; part < parts; part++) {
      const at = quietest(track, pauses, from + (length * part) / parts, Math.min(2, length / parts / 3));
      found.push([start, at]);
      start = at;
    }
    found.push([start, to]);
  }
  return found;
}

/** The best instant to part a stretch, no farther than `reach` from `ideal`: a pause, else the stillest frame. */
function quietest(
  { rate, changed }: FrameTrack,
  pauses: readonly (readonly [number, number])[],
  ideal: number,
  reach: number,
): number {
  let best: number | undefined;
  for (const [from, to] of pauses) {
    const at = Math.min(Math.max(ideal, from + 0.05), Math.max(from + 0.05, to - 0.05));
    if (Math.abs(at - ideal) > reach) continue;
    if (best === undefined || Math.abs(at - ideal) < Math.abs(best - ideal)) best = at;
  }
  if (best !== undefined) return best;
  const first = Math.max(1, Math.ceil((ideal - reach) * rate));
  const last = Math.min(changed.length - 1, Math.floor((ideal + reach) * rate));
  let frame = Math.round(ideal * rate);
  for (let i = first; i <= last; i++) {
    if ((changed[i] as number) < (changed[frame] ?? Number.POSITIVE_INFINITY)) frame = i;
  }
  return frame / rate;
}

/** What was measured between two instants. */
export function factsOf(track: FrameTrack, fromSec: number, toSec: number): ShotFacts {
  const first = Math.min(track.light.length - 1, Math.max(0, Math.ceil(fromSec * track.rate - 1e-6)));
  const last = Math.max(first + 1, Math.min(track.light.length, Math.ceil(toSec * track.rate - 1e-6)));
  const of = (values: number[]): number => mean(values.slice(first, last));
  // What lies between its first frame and its last: the change into the first is not its own.
  const steps = track.moved.slice(first + 1, last);
  const light = of(track.light);
  return {
    light,
    motion: mean(track.changed.slice(first + 1, last)),
    shake: jitter(steps, track.rate) * 100,
    tone: { luma: light, red: of(track.red), green: of(track.green), blue: of(track.blue) },
    print: track.print[Math.min(track.print.length - 1, (first + last) >> 1)] as string,
  };
}

/** How far a path strays from its own smoothed self: a pan is smooth, a hand is not. */
function jitter(steps: readonly { x: number; y: number }[], rate: number): number {
  if (steps.length < 4) return 0;
  const reach = Math.max(2, Math.round(rate / 2));
  const stray = (axis: "x" | "y"): number => {
    const path: number[] = [0];
    for (const step of steps) path.push((path.at(-1) as number) + step[axis]);
    let sum = 0;
    for (let i = 0; i < path.length; i++) {
      // As far to one side as to the other: a steady pan then cancels itself out.
      const near = Math.min(reach, i, path.length - 1 - i);
      const around = path.slice(i - near, i + near + 1);
      sum += ((path[i] as number) - mean(around)) ** 2;
    }
    return sum / path.length;
  };
  return Math.sqrt(stray("x") + stray("y"));
}
