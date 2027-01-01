import type { Cut, Scene, Tone } from "@relspot/core";
import { BACKDROP, containSize, coverSize, even, quoted, SCALER, soften, toneMapped } from "../compose.ts";
import type { PreparedImage, PreparedVideo } from "../media.ts";
import { VIDEO_INPUT } from "../video-probe.ts";
import { along, cropPath, growthOf, type Keyed } from "./framing.ts";

export interface Frame {
  width: number;
  height: number;
}

/** A scene with its footage, and which of its frames are wanted. */
export interface Taken {
  scene: Scene;
  source: PreparedVideo | PreparedImage;
  /** All the frames the scene takes in its cut. */
  whole: number;
  /** The first one wanted, and how many from there. They may lie past the scene's end. */
  from: number;
  frames: number;
}

/** What one input of a graph is read with, and the filters that make the wanted frames of it. */
export interface Reading {
  args: string[];
  /** From `[<input>:v]` to the label `out`, in BT.709 with full colour detail. */
  graph: (input: number, out: string) => string[];
}

/** The two passes that take the shaking out of a scene: it is measured, then it is undone. */
export interface Steadying {
  pass: "measure" | "undo";
  /** Where what was measured lies. */
  file: string;
}

/** The size at which a clip covers a frame, in even numbers: what steadies a picture ends at an odd one. */
function coverOf(video: PreparedVideo, frame: Frame): Frame {
  const { width, height } = coverSize(video, frame);
  return { width: width + (width % 2), height: height + (height % 2) };
}

const MIB = 1024 ** 2;

/**
 * About how much memory making a scene takes, in MiB: the encoder at the frame's size, the
 * frames a decoder holds of each clip that is read, and the steps of tone mapping.
 */
export function memoryOf(work: { taken: Taken; before?: Taken }, frame: Frame): number {
  const shown = frame.width * frame.height;
  const read = ({ source }: Taken): number => {
    const pixels = source.width * source.height;
    if (source.kind === "image") return (pixels * 9 + shown * 30) / MIB;
    return (pixels * 1.5 * 14 * (source.hdr ? 2 : 1) + (source.hdr ? shown * 72 : 0)) / MIB;
  };
  return 60 + (shown * 90) / MIB + read(work.taken) + (work.before === undefined ? 0 : read(work.before));
}

const rate = (fps: Cut["fps"]): string => `${fps.num}/${fps.den}`;
const TO_BT709 = `out_color_matrix=bt709:out_range=tv:flags=${SCALER},setsar=1,format=yuv444p`;

/** The correction of light and colour: worked on red, green and blue, as it was measured. */
function toned(tone: Tone | undefined): string {
  if (tone === undefined) return "";
  const { gamma, red, blue, saturation } = tone;
  const near = (value: number): boolean => Math.abs(value - 1) < 0.005;
  const parts: string[] = [];
  if (![gamma, red, blue].every(near)) {
    const channel = (by: number): string =>
      `'255*pow(clip(val*${by.toFixed(4)}/255,0,1),${(1 / gamma).toFixed(4)})'`;
    parts.push(
      "scale=in_color_matrix=bt709:in_range=tv",
      "format=gbrp",
      `lutrgb=r=${channel(red)}:g=${channel(1)}:b=${channel(blue)}`,
      `scale=${TO_BT709}`,
    );
  }
  if (!near(saturation)) {
    const by = `'128+(val-128)*${saturation.toFixed(4)}'`;
    parts.push(`lutyuv=u=${by}:v=${by}`);
  }
  return parts.map((part) => `,${part}`).join("");
}

/** The crop along a path. One that moves is placed anew for each frame, to the pixel. */
function cropped(keys: readonly Keyed[], frame: Frame): string {
  const [only] = keys;
  if (keys.length === 1 && only) return `crop=${frame.width}:${frame.height}:${only.x}:${only.y}:exact=1`;
  return `crop=${frame.width}:${frame.height}:'${along(keys, "x")}':'${along(keys, "y")}':exact=1`;
}

/** The whole picture on a blurred copy of itself, from one label to another. */
function wholeOn(
  from: string,
  out: string,
  source: Frame,
  frame: Frame,
  scaled: (size: Frame) => string,
  name: string,
): string[] {
  const back = coverSize(source, frame, BACKDROP.grow);
  const inside = containSize(source, frame);
  const at = `${Math.floor((frame.width - inside.width) / 2)}:${Math.floor((frame.height - inside.height) / 2)}`;
  const middle = `${Math.floor((back.width - frame.width) / 2)}:${Math.floor((back.height - frame.height) / 2)}`;
  const dim = (mid: number): string => `'${mid}+(val-${mid})*${BACKDROP.brightness}'`;
  const sigma = (BACKDROP.blur * BACKDROP.grow * Math.min(frame.width, frame.height)) / 1080;
  return [
    `${from}split[${name}w][${name}n]`,
    `[${name}w]${scaled(back)},crop=${frame.width}:${frame.height}:${middle},${soften(sigma, frame.width, frame.height)},lutyuv=y=${dim(16)}:u=${dim(128)}:v=${dim(128)}[${name}g]`,
    `[${name}n]${scaled(inside)}[${name}f]`,
    `[${name}g][${name}f]overlay=${at}:format=yuv444${out}`,
  ];
}

/** The path as it is from the first wanted frame on. */
const since = (keys: readonly Keyed[], seconds: number): Keyed[] =>
  keys.map((key) => ({ ...key, at: key.at - seconds }));

/** A stretch of a clip. */
function clipReading(
  { scene, from, frames }: Taken,
  video: PreparedVideo,
  frame: Frame,
  fps: Cut["fps"],
  steadying: Steadying | undefined,
): Reading {
  const speed = scene.speed ?? 1;
  const skipped = (from * fps.den) / fps.num;
  // Never past the last frame: what is asked for after it is that frame, held.
  const last = Math.max(0, video.durationSec - (2 * video.fps.den) / video.fps.num);
  const start = Math.max(0, Math.min(scene.inSec + skipped * speed, last));
  const long = (((frames + 2) * fps.den) / fps.num) * speed + 0.2;
  const matrix = video.hdr ? "bt709" : video.matrix;
  const cover = coverOf(video, frame);
  const most = scene.whole === true ? coverSize(video, frame, BACKDROP.grow) : cover;
  const scaled = (size: Frame): string =>
    `scale=${size.width}:${size.height}:in_color_matrix=${matrix}:${TO_BT709}`;
  const first = [
    ...(speed === 1 ? [] : [`setpts=PTS/${speed}`]),
    `fps=fps=${rate(fps)}:start_time=0`,
    ...(video.hdr ? toneMapped(video, most) : []),
    // Footage that ends early stands still on its last frame.
    "tpad=stop_mode=clone:stop=-1",
    `trim=end_frame=${frames}`,
  ].join(",");
  // Both passes run on one core: with half the colour detail they take half the time.
  const steady =
    steadying === undefined
      ? ""
      : steadying.pass === "measure"
        ? `,format=yuv420p,vidstabdetect=shakiness=6:accuracy=12:result=${quoted(steadying.file)}`
        : `,format=yuv420p,vidstabtransform=input=${quoted(steadying.file)}:smoothing=14:optzoom=1:interpol=bicubic,format=yuv444p`;
  const path = since(cropPath(scene, cover, frame), skipped);
  return {
    args: ["-threads", "4", "-ss", start.toFixed(4), ...VIDEO_INPUT, "-t", long.toFixed(4), "-i", video.file],
    graph: (input, out) =>
      scene.whole === true
        ? [
            `[${input}:v:0]${first}[i${input}s]`,
            ...wholeOn(`[i${input}s]`, `${toned(scene.tone)}${out}`, video, frame, scaled, `i${input}`),
          ]
        : [
            `[${input}:v:0]${first},${scaled(cover)}${steady},${cropped(path, frame)}${toned(scene.tone)}${out}`,
          ],
  };
}

/** A picture, held: moved in on slowly, or passed over from point to point. */
function pictureReading(
  { scene, whole, from, frames }: Taken,
  picture: PreparedImage,
  frame: Frame,
  fps: Cut["fps"],
): Reading {
  const skipped = (from * fps.den) / fps.num;
  const scaled = (size: Frame): string => `scale=${size.width}:${size.height}:${TO_BT709}`;
  // Read and scaled once, and shown again for every frame.
  const held = `loop=loop=-1:size=1,setpts=N/(${rate(fps)})/TB,fps=fps=${rate(fps)}:start_time=0,trim=end_frame=${frames}`;
  const growth = growthOf((whole * fps.den) / fps.num);
  const roomy = {
    width: even(Math.ceil(frame.width * (1 + growth)) + 1),
    height: even(Math.ceil(frame.height * (1 + growth)) + 1),
  };
  const down = `scale=${frame.width}:${frame.height}:flags=bicubic,setsar=1`;
  // The window on the roomy frame draws in evenly, toward what is looked at, down to the frame's own size.
  const inward = (aim: { x: number; y: number }): string => {
    const part = `${(growth / (1 + growth)).toFixed(6)}*(on+${from})/${Math.max(1, whole - 1)}`;
    const edges = (size: "W" | "H", to: number): [string, string] => [
      `'${size}*(${to.toFixed(4)}*${part})'`,
      `'${size}*(1-${(1 - to).toFixed(4)}*${part})'`,
    ];
    const [x0, x1] = edges("W", aim.x);
    const [y0, y1] = edges("H", aim.y);
    return `perspective=x0=${x0}:y0=${y0}:x1=${x1}:y1=${y0}:x2=${x0}:y2=${y1}:x3=${x1}:y3=${y1}:sense=source:interpolation=cubic:eval=frame`;
  };
  return {
    args: ["-protocol_whitelist", "file", "-i", picture.file],
    graph: (input, out) => {
      const name = `i${input}`;
      const parts: string[] = [];
      let source = `[${input}:v:0]`;
      if (picture.file.endsWith(".png")) {
        // What is see-through is paper.
        parts.push(
          `${source}format=rgba,split[${name}p][${name}o]`,
          `[${name}p]lutrgb=r=255:g=255:b=255:a=255[${name}q]`,
          `[${name}q][${name}o]overlay=format=rgb,format=rgb24[${name}i]`,
        );
        source = `[${name}i]`;
      }
      const end = `${down}${toned(scene.tone)}${out}`;
      if (scene.whole === true) {
        parts.push(
          ...wholeOn(source, `[${name}h]`, picture, roomy, scaled, name),
          `[${name}h]format=yuv444p,${held},${inward({ x: 0.5, y: 0.5 })},${end}`,
        );
        return parts;
      }
      const path = cropPath(scene, coverSize(picture, frame), frame);
      if (path.length > 1) {
        // At twice the size a slow move goes half a pixel at a time.
        const cover = coverSize(picture, frame);
        const keys = path.map((key) => ({ at: key.at, x: key.x * 2, y: key.y * 2 }));
        const size = { width: cover.width * 2, height: cover.height * 2 };
        const view = { width: frame.width * 2, height: frame.height * 2 };
        parts.push(`${source}${scaled(size)},${held},${cropped(since(keys, skipped), view)},${end}`);
        return parts;
      }
      const large = coverSize(picture, roomy);
      const at = cropPath(scene, large, roomy)[0] as Keyed;
      const look = scene.focus?.[0] ?? { x: 0.5, y: 0.5 };
      const within = (value: number, size: number, start: number, view: number): number =>
        Math.max(0, Math.min(1, (value * size - start) / view));
      const aim = {
        x: within(look.x, large.width, at.x, roomy.width),
        y: within(look.y, large.height, at.y, roomy.height),
      };
      parts.push(
        `${source}${scaled(large)},crop=${roomy.width}:${roomy.height}:${at.x}:${at.y}:exact=1,${held},${inward(aim)},${end}`,
      );
      return parts;
    },
  };
}

/** How the wanted frames of a scene are read into a frame. */
export const reading = (taken: Taken, frame: Frame, fps: Cut["fps"], steadying?: Steadying): Reading =>
  taken.source.kind === "video"
    ? clipReading(taken, taken.source, frame, fps, steadying)
    : pictureReading(taken, taken.source, frame, fps);
