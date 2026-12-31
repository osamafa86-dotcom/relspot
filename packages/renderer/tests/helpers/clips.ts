import { execFile } from "node:child_process";
import { open } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface ClipOptions {
  width?: number;
  height?: number;
  seconds?: number;
  /** Frames per second, as FFmpeg reads a rate: "30", "60", "30000/1001". */
  fps?: string;
  /** true: a tone at about -22 LUFS. "silent": a sound track of silence. false: no sound track. */
  audio?: boolean | "silent";
  /** The rotation mark a phone writes when it is held sideways. */
  rotate?: 90 | 180 | 270;
  /** HLG footage, as an iPhone records it. */
  hdr?: boolean;
  /** Frames at uneven times: three of every ten of `fps` are kept. */
  uneven?: boolean;
  /** Fine noise that changes every frame: hard to compress. */
  noisy?: boolean;
  format?: "mp4" | "webm";
}

/**
 * Writes a test clip. The picture is grey under a white grid, with a red band down its
 * left fifth, a blue band down its right fifth and a green marker in its top left corner,
 * so that a crop, a rotation or a blur shows up in the pixels.
 */
export async function makeClip(file: string, opts: ClipOptions = {}): Promise<void> {
  const width = opts.width ?? 1920;
  const height = opts.height ?? 1080;
  const seconds = opts.seconds ?? 2;
  const fps = opts.fps ?? "30";
  const audio = opts.audio ?? true;
  const band = Math.round(width / 5);
  const picture = [
    "drawgrid=w=16:h=16:t=2:color=white",
    `drawbox=x=0:y=0:w=${band}:h=ih:color=red:t=fill`,
    `drawbox=x=${width - band}:y=0:w=${band}:h=ih:color=blue:t=fill`,
    `drawbox=x=0:y=0:w=${band}:h=${Math.round(height / 5)}:color=green:t=fill`,
    ...(opts.noisy ? ["noise=alls=60:allf=t+u"] : []),
    `format=${opts.hdr ? "yuv420p10le" : "yuv420p"}`,
    // The marks of HLG are put on the frames themselves: a newer FFmpeg writes what the
    // frames say, not what the output's options say.
    ...(opts.hdr ? ["setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc"] : []),
    // Three frames of every ten, each at its own time: what a screen recording looks like.
    ...(opts.uneven ? ["select='lt(mod(n\\,10)\\,3)'"] : []),
  ].join(",");

  const args = ["-v", "error", "-nostdin", "-y"];
  args.push("-f", "lavfi", "-i", `color=c=gray:size=${width}x${height}:rate=${fps}:duration=${seconds}`);
  if (audio === true) {
    args.push("-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${seconds}`);
  } else if (audio === "silent") {
    args.push("-f", "lavfi", "-t", String(seconds), "-i", "anullsrc=r=48000:cl=stereo");
  }
  args.push("-vf", picture);
  if (opts.format === "webm") {
    args.push("-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-b:v", "1M");
    if (audio !== false) args.push("-c:a", "libopus", "-b:a", "64k");
  } else if (opts.hdr) {
    args.push(
      "-c:v",
      "libx265",
      "-preset",
      "ultrafast",
      "-x265-params",
      "log-level=error:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc",
      "-tag:v",
      "hvc1",
    );
    args.push("-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc");
    if (audio !== false) args.push("-c:a", "aac", "-b:a", "128k");
  } else {
    args.push("-c:v", "libx264", "-preset", "ultrafast", "-crf", opts.noisy ? "18" : "12");
    args.push(
      "-color_primaries",
      "bt709",
      "-color_trc",
      "bt709",
      "-colorspace",
      "bt709",
      "-color_range",
      "tv",
    );
    if (audio !== false) args.push("-c:a", "aac", "-b:a", "128k");
  }
  args.push("-t", String(seconds));
  if (opts.uneven) args.push("-fps_mode", "vfr");

  if (opts.rotate === undefined) {
    await run("ffmpeg", [...args, file]);
    return;
  }
  // The rotation mark is written when the finished clip is copied into its container.
  const flat = `${file}.flat.mp4`;
  await run("ffmpeg", [...args, flat]);
  await run("ffmpeg", [
    "-v",
    "error",
    "-nostdin",
    "-y",
    "-display_rotation",
    String(opts.rotate),
    "-i",
    flat,
    "-c",
    "copy",
    file,
  ]);
}

export interface OutputFacts {
  width: number;
  height: number;
  durationSec: number;
  fps: number;
  frameRate: string;
  frames: number;
  videoCodec: string;
  profile: string;
  /** The level the stream says it needs, times ten: 40 is level 4.0. */
  level: number;
  pixFmt: string;
  colorSpace: string | undefined;
  /** Bits per second of the picture track. */
  videoBitRate: number;
  audioCodec: string | undefined;
  sampleRate: number | undefined;
  channels: number | undefined;
  /** Bytes of the whole file. */
  bytes: number;
  /** The index comes before the media, so playing can start while the file still loads. */
  faststart: boolean;
}

async function topBoxes(file: string): Promise<string[]> {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const names: string[] = [];
    const head = Buffer.alloc(16);
    for (let at = 0; at + 8 <= size; ) {
      await handle.read(head, 0, 16, at);
      let length = head.readUInt32BE(0);
      if (length === 1) length = Number(head.readBigUInt64BE(8));
      names.push(head.toString("latin1", 4, 8));
      if (length < 8) break;
      at += length;
    }
    return names;
  } finally {
    await handle.close();
  }
}

/** What a written clip is, as ffprobe reads it. */
export async function probeOutput(file: string): Promise<OutputFacts> {
  const { stdout } = await run("ffprobe", [
    "-v",
    "error",
    "-count_frames",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    file,
  ]);
  const probe = JSON.parse(stdout) as {
    format: { duration: string; size: string };
    streams: Record<string, string | number | undefined>[];
  };
  const video = probe.streams.find((stream) => stream.codec_type === "video");
  if (!video) throw new Error(`${file} has no picture track`);
  const audio = probe.streams.find((stream) => stream.codec_type === "audio");
  const [num, den] = String(video.avg_frame_rate).split("/").map(Number);
  const boxes = await topBoxes(file);
  return {
    width: Number(video.width),
    height: Number(video.height),
    durationSec: Number(video.duration ?? probe.format.duration),
    fps: (num ?? 0) / (den ?? 1),
    frameRate: String(video.avg_frame_rate),
    frames: Number(video.nb_read_frames),
    videoCodec: String(video.codec_name),
    profile: String(video.profile),
    level: Number(video.level),
    pixFmt: String(video.pix_fmt),
    colorSpace: video.color_space === undefined ? undefined : String(video.color_space),
    videoBitRate: Number(video.bit_rate),
    audioCodec: audio === undefined ? undefined : String(audio.codec_name),
    sampleRate: audio === undefined ? undefined : Number(audio.sample_rate),
    channels: audio === undefined ? undefined : Number(audio.channels),
    bytes: Number(probe.format.size),
    faststart: indexFirst(boxes),
  };
}

function indexFirst(boxes: string[]): boolean {
  const index = boxes.indexOf("moov");
  const media = boxes.indexOf("mdat");
  return index >= 0 && media >= 0 && index < media;
}

export interface Frame {
  width: number;
  height: number;
  /** The colour of a pixel. */
  at(x: number, y: number): [r: number, g: number, b: number];
  /** How much a patch of the picture varies: the variance of its brightness. */
  variance(x: number, y: number, width: number, height: number): number;
  /** The mean colour of a patch. */
  mean(x: number, y: number, width: number, height: number): [r: number, g: number, b: number];
}

/** One frame of a clip, upright, in ordinary colours. */
export async function frameAt(file: string, atSec: number): Promise<Frame> {
  const size = await run("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=width,height:stream_side_data=rotation",
    "-of",
    "json",
    file,
  ]);
  const stream = (
    JSON.parse(size.stdout) as {
      streams: { width: number; height: number; side_data_list?: { rotation?: number }[] }[];
    }
  ).streams[0];
  if (!stream) throw new Error(`${file} has no picture track`);
  const turn = Math.abs(stream.side_data_list?.find((side) => side.rotation !== undefined)?.rotation ?? 0);
  const sideways = turn % 180 === 90;
  const width = sideways ? stream.height : stream.width;
  const height = sideways ? stream.width : stream.height;
  const { stdout } = await run(
    "ffmpeg",
    [
      "-v",
      "error",
      "-nostdin",
      "-ss",
      String(atSec),
      "-i",
      file,
      "-frames:v",
      "1",
      "-vf",
      "scale=out_range=full:flags=accurate_rnd+full_chroma_int,format=rgb24",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    { encoding: "buffer", maxBuffer: width * height * 3 + 1024 },
  );
  if (stdout.length !== width * height * 3) {
    throw new Error(`${file} at ${atSec} s: got ${stdout.length} bytes for ${width}x${height}`);
  }
  const at = (x: number, y: number): [number, number, number] => {
    const i = (Math.round(y) * width + Math.round(x)) * 3;
    return [stdout[i] ?? 0, stdout[i + 1] ?? 0, stdout[i + 2] ?? 0];
  };
  return {
    width,
    height,
    at,
    mean(x, y, w, h) {
      let red = 0;
      let green = 0;
      let blue = 0;
      for (let row = y; row < y + h; row++) {
        for (let col = x; col < x + w; col++) {
          const [r, g, b] = at(col, row);
          red += r;
          green += g;
          blue += b;
        }
      }
      return [red / (w * h), green / (w * h), blue / (w * h)];
    },
    variance(x, y, w, h) {
      let sum = 0;
      let squares = 0;
      for (let row = y; row < y + h; row++) {
        for (let col = x; col < x + w; col++) {
          const [r, g, b] = at(col, row);
          const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          sum += light;
          squares += light * light;
        }
      }
      const count = w * h;
      return squares / count - (sum / count) ** 2;
    },
  };
}

/** The colour of one pixel of the frame at this instant. */
export async function pixelAt(
  file: string,
  atSec: number,
  x: number,
  y: number,
): Promise<[r: number, g: number, b: number]> {
  return (await frameAt(file, atSec)).at(x, y);
}

/** The integrated loudness of a clip's sound, in LUFS. */
export async function loudnessOf(file: string): Promise<number> {
  const { stderr } = await run("ffmpeg", [
    "-v",
    "info",
    "-nostdin",
    "-i",
    file,
    "-vn",
    "-af",
    "ebur128=framelog=quiet",
    "-f",
    "null",
    "-",
  ]);
  const found = /Integrated loudness:\s+I:\s+(-?[\d.]+) LUFS/.exec(stderr);
  if (!found) throw new Error(`no loudness in: ${stderr.slice(-400)}`);
  return Number(found[1]);
}

/** The mean level of a stretch of a clip's sound, in decibels under full scale: silence is about -91. */
export async function volumeAt(file: string, fromSec: number, seconds: number): Promise<number> {
  const { stderr } = await run("ffmpeg", [
    "-v",
    "info",
    "-nostdin",
    "-ss",
    String(fromSec),
    "-t",
    String(seconds),
    "-i",
    file,
    "-vn",
    "-af",
    "volumedetect",
    "-f",
    "null",
    "-",
  ]);
  const found = /mean_volume: (-?[\d.]+) dB/.exec(stderr);
  if (!found) throw new Error(`no volume in: ${stderr.slice(-400)}`);
  return Number(found[1]);
}
