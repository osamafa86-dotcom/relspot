// Writes templates/_shared/sample.jpg, the photo that template previews are drawn on:
// an invented dusk landscape, so no real picture or person is involved.
// Run with: npx tsx scripts/make-sample.ts
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const WIDTH = 2400;
const HEIGHT = 3200;
const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../templates/_shared/sample.jpg");

/** A small seeded generator, so the file comes out the same on every run. */
function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const random = mulberry32(20261230);

/** One ridge line across the picture, as the outline of a filled shape. */
function ridge(base: number, height: number): string {
  const waves = Array.from({ length: 4 }, (_, i) => ({
    length: (WIDTH / (1.3 + i * 1.7)) * (0.8 + random() * 0.4),
    size: (height / (i + 1.5)) * (0.7 + random() * 0.6),
    shift: random() * Math.PI * 2,
  }));
  const points: string[] = [];
  // The shape runs past both sides and the bottom, so its blurred edge stays outside the picture.
  for (let x = -90; x <= WIDTH + 90; x += 30) {
    const y = waves.reduce((sum, w) => sum + Math.sin((x / w.length) * Math.PI * 2 + w.shift) * w.size, base);
    points.push(`${x},${y.toFixed(1)}`);
  }
  return `M-90,${HEIGHT + 90} L${points.join(" L")} L${WIDTH + 90},${HEIGHT + 90} Z`;
}

const ridges = [
  { base: 1900, height: 120, color: "#6b4a6e" },
  { base: 2120, height: 150, color: "#4d3557" },
  { base: 2380, height: 170, color: "#33243f" },
  { base: 2680, height: 190, color: "#1f1729" },
  { base: 3000, height: 160, color: "#120e19" },
];

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#162441"/>
      <stop offset="0.3" stop-color="#3d3b6e"/>
      <stop offset="0.5" stop-color="#a8526f"/>
      <stop offset="0.62" stop-color="#ee9a5e"/>
      <stop offset="0.7" stop-color="#f7c987"/>
    </linearGradient>
    <radialGradient id="sun" cx="0.5" cy="0.5" r="0.5">
      <stop offset="0" stop-color="#fff3d6" stop-opacity="0.95"/>
      <stop offset="0.25" stop-color="#ffd9a0" stop-opacity="0.6"/>
      <stop offset="1" stop-color="#ffb070" stop-opacity="0"/>
    </radialGradient>
    <filter id="soft" x="-5%" y="-5%" width="110%" height="110%"><feGaussianBlur stdDeviation="6"/></filter>
  </defs>
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#sky)"/>
  <circle cx="1560" cy="1930" r="760" fill="url(#sun)"/>
  <g filter="url(#soft)">
    ${ridges.map((r) => `<path d="${ridge(r.base, r.height)}" fill="${r.color}"/>`).join("\n    ")}
  </g>
</svg>`;

// Soft grain: coarse noise, enlarged, so the picture is not perfectly smooth.
const grainWidth = WIDTH / 4;
const grainHeight = HEIGHT / 4;
const grain = Buffer.alloc(grainWidth * grainHeight);
for (let i = 0; i < grain.length; i++) grain[i] = 128 + Math.round((random() - 0.5) * 26);
const grainLayer = await sharp(grain, { raw: { width: grainWidth, height: grainHeight, channels: 1 } })
  .resize(WIDTH, HEIGHT, { kernel: "cubic" })
  .toColourspace("srgb")
  .png()
  .toBuffer();

await sharp(Buffer.from(svg))
  .composite([{ input: grainLayer, blend: "soft-light" }])
  .removeAlpha()
  .jpeg({ quality: 80, mozjpeg: true })
  .toFile(out);
console.log(`${out}  ${WIDTH}x${HEIGHT}  ${Math.round((await stat(out)).size / 1024)} KB`);
