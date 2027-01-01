import type { Scene } from "@relspot/core";

interface Size {
  width: number;
  height: number;
}

/** A place of the crop's top left corner, at a moment of the scene. */
export interface Keyed {
  /** Seconds from the scene's start, as it is played. */
  at: number;
  x: number;
  y: number;
}

/** Two places nearer than this are one: the camera holds still instead of creeping. */
const SAME_PX = 24;

/**
 * Where a crop of `frame` stands in footage that was brought to `cover`, over the scene: its
 * middle on each point of interest, as far as the footage goes. One place when it need not move.
 */
export function cropPath(scene: Pick<Scene, "focus" | "inSec" | "speed">, cover: Size, frame: Size): Keyed[] {
  const place = (point: { x: number; y: number }): { x: number; y: number } => ({
    x: Math.round(Math.max(0, Math.min(cover.width - frame.width, cover.width * point.x - frame.width / 2))),
    y: Math.round(
      Math.max(0, Math.min(cover.height - frame.height, cover.height * point.y - frame.height / 2)),
    ),
  });
  const points = [...(scene.focus ?? [])].sort((a, b) => a.at - b.at);
  if (points.length === 0) return [{ at: 0, ...place({ x: 0.5, y: 0.5 }) }];
  const keys: Keyed[] = [];
  for (const point of points) {
    const next = { at: (point.at - scene.inSec) / (scene.speed ?? 1), ...place(point) };
    const last = keys.at(-1);
    if (last && Math.hypot(next.x - last.x, next.y - last.y) < SAME_PX) continue;
    keys.push(next);
  }
  return keys;
}

const number = (value: number): string => {
  const said = String(Math.round(value * 10_000) / 10_000);
  return said.startsWith("-") ? `(${said})` : said;
};

/**
 * One coordinate of a path as an FFmpeg expression of `time`: it rests before the first point
 * and after the last, and between two it starts and stops softly.
 */
export function along(keys: readonly Keyed[], axis: "x" | "y", time = "t"): string {
  const [first] = keys;
  if (first === undefined) return "0";
  const last = keys.at(-1) as Keyed;
  let expression = number(last[axis]);
  for (let i = keys.length - 2; i >= 0; i--) {
    const from = keys[i] as Keyed;
    const to = keys[i + 1] as Keyed;
    const span = Math.max(0.04, to.at - from.at);
    const part = `clip((${time}-${number(from.at)})/${number(span)},0,1)`;
    const eased = `st(0,${part})*ld(0)*(3-2*ld(0))`;
    const moved = `${number(from[axis])}+${number(to[axis] - from[axis])}*${eased}`;
    expression = `if(lt(${time},${number(to.at)}),${moved},${expression})`;
  }
  return expression;
}

/** A picture grows by this much a second, and by this much at most. */
const GROWTH_PER_SEC = 0.016;
const MOST_GROWTH = 0.12;

/** How far a picture that is shown this long is moved in on, as a part of its size. */
export const growthOf = (seconds: number): number => Math.min(MOST_GROWTH, GROWTH_PER_SEC * seconds);
