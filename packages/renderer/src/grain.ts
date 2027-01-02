import path from "node:path";
import sharp from "sharp";

/** How many pictures of grain take turns. */
export const GRAIN_FRAMES = 12;
/** How far one grain reaches, in pixels of the finished picture. */
const GRAIN_SIGMA = 0.7;

/** Numbers that look drawn by chance and are the same each time. */
function chance(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Writes the pictures of grain: grey around 128, for FFmpeg to add. Returns their pattern. */
export async function writeGrain(
  dir: string,
  width: number,
  height: number,
  strength: number,
): Promise<string> {
  const reach = 3;
  const kernel = Array.from({ length: 2 * reach + 1 }, (_, i) =>
    Math.exp(-((i - reach) ** 2) / (2 * GRAIN_SIGMA ** 2)),
  );
  const all = kernel.reduce((a, b) => a + b, 0);
  const weights = kernel.map((value) => value / all);
  // In the video's narrower range a level is a little less.
  const by = (strength * 219) / 255;
  await Promise.all(
    Array.from({ length: GRAIN_FRAMES }, async (_, picture) => {
      const next = chance(7 + picture);
      const dots = new Float32Array(width * height);
      for (let i = 0; i < dots.length; i += 2) {
        const far = Math.sqrt(-2 * Math.log(1 - next()));
        const way = 2 * Math.PI * next();
        dots[i] = far * Math.cos(way);
        if (i + 1 < dots.length) dots[i + 1] = far * Math.sin(way);
      }
      const across = new Float32Array(dots.length);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          let sum = 0;
          for (let k = -reach; k <= reach; k++) {
            const at = Math.min(width - 1, Math.max(0, x + k));
            sum += (dots[y * width + at] as number) * (weights[k + reach] as number);
          }
          across[y * width + x] = sum;
        }
      }
      const grey = Buffer.allocUnsafe(dots.length);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          let sum = 0;
          for (let k = -reach; k <= reach; k++) {
            const at = Math.min(height - 1, Math.max(0, y + k));
            sum += (across[at * width + x] as number) * (weights[k + reach] as number);
          }
          grey[y * width + x] = Math.max(0, Math.min(255, Math.round(128 + sum * by)));
        }
      }
      await sharp(grey, { raw: { width, height, channels: 1 } })
        .toColourspace("b-w")
        .png({ compressionLevel: 1 })
        .toFile(path.join(dir, `grain-${String(picture).padStart(2, "0")}.png`));
    }),
  );
  return "grain-%02d.png";
}
