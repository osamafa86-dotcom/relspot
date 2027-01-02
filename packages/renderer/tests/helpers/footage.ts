import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { promisify } from "node:util";
import sharp from "sharp";

const run = promisify(execFile);

/** One stretch of made-up footage. */
export interface FootagePart {
  /** What is seen: the same number, the same place. */
  scene: number;
  seconds: number;
  /** How the camera is held. A pan is smooth; a hand is not. */
  camera?: "still" | "pan" | "hand";
  /** Blurred, or nearly black. */
  spoilt?: "blurred" | "dark";
}

export interface FootageOptions {
  width?: number;
  height?: number;
  fps?: number;
  /** An expression of the sound in FFmpeg's aevalsrc, or no sound at all. */
  sound?: string;
}

/** A place of blocks and discs, drawn from a number. */
export function scenePicture(scene: number, width: number, height: number): Promise<Buffer> {
  let state = scene * 7919 + 17;
  const next = (): number => {
    state = (state * 48271) % 2147483647;
    return state / 2147483647;
  };
  const colour = (): string => `hsl(${Math.round(next() * 360)},${30 + next() * 50}%,${20 + next() * 60}%)`;
  const shapes = Array.from({ length: 60 }, (_, i) => {
    const x = next() * width;
    const y = next() * height;
    const size = (0.04 + next() * 0.16) * width;
    return i % 3 === 0
      ? `<circle cx="${x}" cy="${y}" r="${size / 2}" fill="${colour()}"/>`
      : `<rect x="${x}" y="${y}" width="${size}" height="${size * (0.3 + next())}" fill="${colour()}"/>`;
  });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${colour()}"/>${shapes.join("")}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

/** Writes a clip of the parts, one after another, with a cut between each two. */
export async function makeFootage(
  file: string,
  parts: FootagePart[],
  opts: FootageOptions = {},
): Promise<void> {
  const width = opts.width ?? 1280;
  const height = opts.height ?? 720;
  const fps = opts.fps ?? 30;
  // Room around the frame for the camera to move in.
  const wide = { width: Math.round((width * 1.25) / 2) * 2, height: Math.round((height * 1.25) / 2) * 2 };
  const stills: string[] = [];
  try {
    for (const [index, part] of parts.entries()) {
      const still = `${file}.${index}.png`;
      stills.push(still);
      await sharp(await scenePicture(part.scene, wide.width, wide.height)).toFile(still);
    }
    const graph = parts.map((part, index) => {
      const middle = { x: (wide.width - width) / 2, y: (wide.height - height) / 2 };
      const moves = {
        still: [`${middle.x}`, `${middle.y}`],
        pan: [`${wide.width - width}*n/${Math.round(part.seconds * fps)}`, `${middle.y}`],
        hand: [
          `${middle.x}+${width * 0.012}*(sin(n*0.9)+sin(n*0.37+1))`,
          `${middle.y}+${width * 0.012}*(sin(n*1.1)+sin(n*0.53+2))`,
        ],
      } as const;
      const [x, y] = moves[part.camera ?? "still"];
      const spoilt =
        part.spoilt === "blurred"
          ? ",gblur=sigma=9"
          : part.spoilt === "dark"
            ? ",lutrgb=r=val*0.08:g=val*0.08:b=val*0.08"
            : "";
      return `[${index}:v]format=rgb24,crop=${width}:${height}:'${x}':'${y}'${spoilt},setsar=1,format=yuv420p[v${index}]`;
    });
    const all = parts.map((_, index) => `[v${index}]`).join("");
    const length = parts.reduce((sum, part) => sum + part.seconds, 0);
    await run("ffmpeg", [
      "-v",
      "error",
      "-nostdin",
      "-y",
      ...parts.flatMap((part, index) => [
        "-loop",
        "1",
        "-framerate",
        String(fps),
        "-t",
        String(part.seconds),
        "-i",
        stills[index] as string,
      ]),
      ...(opts.sound === undefined
        ? []
        : ["-f", "lavfi", "-i", `aevalsrc=exprs='${opts.sound}':s=48000:d=${length}`]),
      "-filter_complex",
      `${graph.join(";")};${all}concat=n=${parts.length}:v=1:a=0,scale=out_color_matrix=bt709:out_range=tv[v]`,
      "-map",
      "[v]",
      ...(opts.sound === undefined ? [] : ["-map", `${parts.length}:a`, "-c:a", "aac", "-b:a", "128k"]),
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "12",
      "-pix_fmt",
      "yuv420p",
      "-colorspace",
      "bt709",
      "-color_primaries",
      "bt709",
      "-color_trc",
      "bt709",
      file,
    ]);
  } finally {
    await Promise.all(stills.map((still) => rm(still, { force: true })));
  }
}

/** Writes a sound file from an expression. */
export async function makeSound(file: string, seconds: number, expression: string): Promise<void> {
  await run("ffmpeg", [
    "-v",
    "error",
    "-nostdin",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `aevalsrc=exprs='${expression}':s=44100:d=${seconds}`,
    file,
  ]);
}

/** A tone while someone "speaks": on for the given stretches, and room noise between them. */
export const speaking = (stretches: [number, number][], hertz = 220): string =>
  `0.002*(random(0)-0.5)+${stretches.map(([from, to]) => `between(t,${from},${to})*0.3*sin(2*PI*${hertz}*t)*(0.7+0.3*sin(2*PI*4*t))`).join("+")}`;
