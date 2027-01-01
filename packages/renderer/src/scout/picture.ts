// What a frame says of itself and beside the frame before it. Every frame here is small and
// raw: three bytes to a pixel, row after row.

export interface Size {
  width: number;
  height: number;
}

/** The size footage has when its longer edge is `edge`, in even numbers, never enlarged. */
export function fitted(size: Size, edge: number): Size {
  const by = Math.min(1, edge / Math.max(size.width, size.height));
  const even = (value: number): number => Math.max(2, Math.round((value * by) / 2) * 2);
  return { width: even(size.width), height: even(size.height) };
}

/** Rec. 709 luma, 0..255. */
export function lumaOf(rgb: Uint8Array): Uint8Array {
  const luma = new Uint8Array(rgb.length / 3);
  for (let i = 0, at = 0; i < luma.length; i++, at += 3) {
    luma[i] = ((rgb[at] as number) * 54 + (rgb[at + 1] as number) * 183 + (rgb[at + 2] as number) * 19) >> 8;
  }
  return luma;
}

/** The mean of each channel, 0..1. */
export function meansOf(rgb: Uint8Array): { red: number; green: number; blue: number } {
  let red = 0;
  let green = 0;
  let blue = 0;
  for (let at = 0; at < rgb.length; at += 3) {
    red += rgb[at] as number;
    green += rgb[at + 1] as number;
    blue += rgb[at + 2] as number;
  }
  const all = (rgb.length / 3) * 255;
  return { red: red / all, green: green / all, blue: blue / all };
}

/** How far two frames are apart: the mean difference of their pixels, 0..100. */
export function difference(a: Uint8Array, b: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs((a[i] as number) - (b[i] as number));
  return (sum / a.length / 255) * 100;
}

export interface Profiles {
  across: Float32Array;
  down: Float32Array;
}

/** The mean of each column and of each row: what is needed to see how far a frame moved. */
export function profilesOf(luma: Uint8Array, { width, height }: Size): Profiles {
  const across = new Float32Array(width);
  const down = new Float32Array(height);
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      const value = luma[i] as number;
      across[x] = (across[x] as number) + value / height;
      down[y] = (down[y] as number) + value / width;
    }
  }
  return { across, down };
}

/** How far a line of means moved from `a` to `b`, in pixels, to a fraction of one. */
function shiftOf(a: Float32Array, b: Float32Array, most: number): number {
  const flat = (line: Float32Array): boolean => {
    let low = Number.POSITIVE_INFINITY;
    let high = Number.NEGATIVE_INFINITY;
    for (const value of line) {
      low = Math.min(low, value);
      high = Math.max(high, value);
    }
    return high - low < 4;
  };
  // A line with nothing on it gives no hold.
  if (flat(a) || flat(b)) return 0;
  const costs: number[] = [];
  for (let shift = -most; shift <= most; shift++) {
    let cost = 0;
    let light = 0;
    let count = 0;
    for (let i = Math.max(0, -shift); i < Math.min(a.length, a.length - shift); i++) {
      light += (b[i + shift] as number) - (a[i] as number);
      count++;
    }
    light /= count;
    for (let i = Math.max(0, -shift); i < Math.min(a.length, a.length - shift); i++) {
      cost += Math.abs((b[i + shift] as number) - (a[i] as number) - light);
    }
    costs.push(cost / count);
  }
  let best = 0;
  costs.forEach((cost, i) => {
    if (cost < (costs[best] as number)) best = i;
  });
  const before = costs[best - 1];
  const after = costs[best + 1];
  const here = costs[best] as number;
  if (before === undefined || after === undefined) return best - most;
  const bend = before - 2 * here + after;
  return best - most + (bend > 1e-6 ? (before - after) / (2 * bend) : 0);
}

/** How far the whole picture moved between two frames, in parts of the frame's width. */
export function movement(a: Profiles, b: Profiles): { x: number; y: number } {
  const width = a.across.length;
  const most = Math.max(4, Math.round(width / 10));
  return {
    x: shiftOf(a.across, b.across, most) / width,
    y: shiftOf(a.down, b.down, Math.min(most, Math.floor(a.down.length / 3))) / width,
  };
}

/**
 * How sharp a picture is, 0..1, whatever it shows: a sharp one loses much of its detail when
 * it is blurred, a blurred one next to nothing (Crete's measure).
 */
export function sharpnessOf(luma: Uint8Array, { width, height }: Size): number {
  const reach = 4;
  const along = (length: number, lines: number, step: number, next: number): number => {
    let detail = 0;
    let lost = 0;
    const soft = new Float32Array(length);
    for (let line = 0; line < lines; line++) {
      const start = line * next;
      let sum = 0;
      for (let i = -reach; i <= reach; i++) {
        sum += luma[start + Math.min(length - 1, Math.max(0, i)) * step] as number;
      }
      for (let i = 0; i < length; i++) {
        soft[i] = sum / (2 * reach + 1);
        sum +=
          (luma[start + Math.min(length - 1, i + reach + 1) * step] as number) -
          (luma[start + Math.max(0, i - reach) * step] as number);
      }
      for (let i = 1; i < length; i++) {
        const sharp = Math.abs((luma[start + i * step] as number) - (luma[start + (i - 1) * step] as number));
        const blurred = Math.abs((soft[i] as number) - (soft[i - 1] as number));
        detail += sharp;
        lost += Math.max(0, sharp - blurred);
      }
    }
    // A plain wall has no detail to lose.
    return detail / (length * lines) < 0.2 ? 0 : lost / detail;
  };
  return Math.min(along(width, height, 1, width), along(height, width, width, 1));
}

/** Eight by eight steps of light from left to right: pictures of the same thing have nearly the same. */
export function printOf(luma: Uint8Array, { width, height }: Size): string {
  const cells = new Float64Array(72);
  const counts = new Float64Array(72);
  for (let y = 0, i = 0; y < height; y++) {
    const row = Math.min(7, Math.floor((y * 8) / height));
    for (let x = 0; x < width; x++, i++) {
      const cell = row * 9 + Math.min(8, Math.floor((x * 9) / width));
      cells[cell] = (cells[cell] as number) + (luma[i] as number);
      counts[cell] = (counts[cell] as number) + 1;
    }
  }
  let print = "";
  for (let row = 0; row < 8; row++) {
    let bits = 0;
    for (let column = 0; column < 8; column++) {
      const at = row * 9 + column;
      const left = (cells[at] as number) / Math.max(1, counts[at] as number);
      const right = (cells[at + 1] as number) / Math.max(1, counts[at + 1] as number);
      bits = bits * 2 + (left > right ? 1 : 0);
    }
    print += bits.toString(16).padStart(2, "0");
  }
  return print;
}

/** In how many of their 64 steps two prints differ. */
export function printDistance(a: string, b: string): number {
  let distance = 0;
  for (let i = 0; i < 16; i++) {
    let bits = Number.parseInt(a[i] ?? "0", 16) ^ Number.parseInt(b[i] ?? "0", 16);
    for (; bits > 0; bits >>= 1) distance += bits & 1;
  }
  return distance;
}
