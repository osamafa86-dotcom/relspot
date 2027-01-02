/** What is read of a clip's sound: one channel at this rate. */
export const SOUND_RATE = 16_000;

/** The level is taken this often. */
const STEP_SEC = 0.02;
const FLOOR_DB = -60;
/** A silence shorter than this is a breath between two syllables. */
const LEAST_PAUSE_SEC = 0.2;
/** A click shorter than this does not end a silence. */
const CLICK_SEC = 0.05;

/** The level of the sound, in dB, once every 20 ms. */
export function levelsOf(samples: Int16Array): number[] {
  const step = Math.round(SOUND_RATE * STEP_SEC);
  const levels: number[] = [];
  for (let at = 0; at + step <= samples.length; at += step) {
    let sum = 0;
    for (let i = at; i < at + step; i++) sum += (samples[i] as number) ** 2;
    const level = 10 * Math.log10(sum / step / 32768 ** 2 + 1e-12);
    levels.push(Math.max(FLOOR_DB, level));
  }
  return levels;
}

/**
 * The stretches where nobody speaks: where the level is near the clip's own floor, whatever
 * that is. A clip with an even level has none that can be told.
 */
export function pausesOf(levels: readonly number[]): [number, number][] {
  const sorted = [...levels].sort((a, b) => a - b);
  const floor = sorted[Math.floor(sorted.length * 0.05)] ?? FLOOR_DB;
  const loud = sorted[Math.floor(sorted.length * 0.9)] ?? FLOOR_DB;
  if (loud - floor < 6) return [];
  const under = floor + 0.3 * (loud - floor);
  const pauses: [number, number][] = [];
  let from = -1;
  let loudSince = -1;
  const end = (at: number): void => {
    if (from >= 0 && (at - from) * STEP_SEC >= LEAST_PAUSE_SEC - 1e-9) {
      pauses.push([round(from * STEP_SEC), round(at * STEP_SEC)]);
    }
    from = -1;
    loudSince = -1;
  };
  levels.forEach((level, i) => {
    if (level <= under) {
      if (from < 0) from = i;
      loudSince = -1;
      return;
    }
    if (from < 0) return;
    if (loudSince < 0) loudSince = i;
    if ((i - loudSince + 1) * STEP_SEC > CLICK_SEC) end(loudSince);
  });
  end(loudSince >= 0 ? loudSince : levels.length);
  return pauses;
}

const round = (value: number): number => Math.round(value * 1000) / 1000;

const WINDOW = 512;
const HOP = 160;

/** The strength of a transform of 512 samples, in place. */
function transform(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j] as number, re[i] as number];
      [im[i], im[j]] = [im[j] as number, im[i] as number];
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const turn = (-2 * Math.PI) / size;
    for (let k = 0; k < half; k++) {
      const c = Math.cos(turn * k);
      const s = Math.sin(turn * k);
      for (let i = k; i < n; i += size) {
        const r = (re[i + half] as number) * c - (im[i + half] as number) * s;
        const m = (re[i + half] as number) * s + (im[i + half] as number) * c;
        re[i + half] = (re[i] as number) - r;
        im[i + half] = (im[i] as number) - m;
        re[i] = (re[i] as number) + r;
        im[i] = (im[i] as number) + m;
      }
    }
  }
}

/** How much louder each instant is than the one before it, over the pitches: one value every 10 ms. */
function onsets(samples: Int16Array): Float32Array {
  const count = Math.max(0, Math.floor((samples.length - WINDOW) / HOP));
  const found = new Float32Array(count);
  const shape = Float32Array.from(
    { length: WINDOW },
    (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / WINDOW),
  );
  const re = new Float32Array(WINDOW);
  const im = new Float32Array(WINDOW);
  let last = new Float32Array(WINDOW / 2);
  let now = new Float32Array(WINDOW / 2);
  for (let frame = 0; frame < count; frame++) {
    for (let i = 0; i < WINDOW; i++) {
      re[i] = ((samples[frame * HOP + i] as number) / 32768) * (shape[i] as number);
      im[i] = 0;
    }
    transform(re, im);
    let rise = 0;
    for (let bin = 1; bin < WINDOW / 2; bin++) {
      const strength = Math.log1p(100 * Math.hypot(re[bin] as number, im[bin] as number));
      now[bin] = strength;
      rise += Math.max(0, strength - (last[bin] as number));
    }
    found[frame] = frame === 0 ? 0 : rise;
    [last, now] = [now, last];
  }
  return found;
}

/**
 * The instants music beats at, in seconds, and how sure its beat is, 0..1. The tempo is the
 * one the rises repeat at, between 60 and 180 a minute; the beats are then the run of
 * instants that follows both the tempo and the rises best (Ellis).
 */
export function beatsOf(samples: Int16Array): { beats: number[]; pulse: number } {
  const rises = onsets(samples);
  const perSec = SOUND_RATE / HOP;
  if (rises.length < perSec * 3) return { beats: [], pulse: 0 };
  // Against the second around it, so that a loud part does not drown a quiet one.
  const even = new Float32Array(rises.length);
  const reach = Math.round(perSec / 2);
  let sum = 0;
  let squares = 0;
  let from = 0;
  let to = 0;
  for (let i = 0; i < rises.length; i++) {
    while (to < Math.min(rises.length, i + reach)) {
      sum += rises[to] as number;
      squares += (rises[to] as number) ** 2;
      to++;
    }
    while (from < i - reach) {
      sum -= rises[from] as number;
      squares -= (rises[from] as number) ** 2;
      from++;
    }
    const average = sum / (to - from);
    const spread = Math.sqrt(Math.max(1e-6, squares / (to - from) - average ** 2));
    even[i] = Math.max(0, ((rises[i] as number) - average) / (spread + 0.1 * average + 1e-3));
  }
  const usual = even.reduce((total, value) => total + value, 0) / even.length;
  const like = (lag: number): number => {
    let total = 0;
    for (let i = lag; i < even.length; i++) {
      total += ((even[i] as number) - usual) * ((even[i - lag] as number) - usual);
    }
    return total / (even.length - lag);
  };
  const itself = like(0);
  if (itself <= 0) return { beats: [], pulse: 0 };
  let period = 0;
  let best = 0;
  let strength = 0;
  for (let lag = Math.round((perSec * 60) / 180); lag <= Math.round(perSec); lag++) {
    const score = like(lag);
    // A listener taps near two a second when the music allows more than one tempo.
    const weight = Math.exp(-0.5 * (Math.log2(lag / (perSec / 2)) / 0.9) ** 2);
    if (score * weight > best) {
      best = score * weight;
      period = lag;
      strength = score / itself;
    }
  }
  const pulse = Math.max(0, Math.min(1, strength));
  if (period === 0 || pulse < 0.1) return { beats: [], pulse };
  const score = new Float32Array(even.length);
  const back = new Int32Array(even.length).fill(-1);
  for (let i = 0; i < even.length; i++) {
    let top = 0;
    for (let gap = Math.round(period / 2); gap <= period * 2 && gap <= i; gap++) {
      const value = (score[i - gap] as number) - 100 * Math.log(gap / period) ** 2;
      if (value > top) {
        top = value;
        back[i] = i - gap;
      }
    }
    score[i] = (even[i] as number) + top;
  }
  let at = even.length - 1;
  for (let i = Math.max(0, even.length - period); i < even.length; i++) {
    if ((score[i] as number) > (score[at] as number)) at = i;
  }
  const beats: number[] = [];
  for (; at >= 0; at = back[at] as number) beats.push(at);
  // A rise is seen when half the window has reached it.
  return { beats: beats.reverse().map((frame) => round((frame * HOP + WINDOW * 0.75) / SOUND_RATE)), pulse };
}
