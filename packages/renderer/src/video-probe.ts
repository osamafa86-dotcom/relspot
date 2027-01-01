import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { MediaItem } from "@relspot/core";
import { locate, MediaError, type PreparedSound, type PreparedVideo } from "./media.ts";

const run = promisify(execFile);

/**
 * The containers a clip may come in. FFmpeg follows a playlist or a script to other files
 * and to the network; it is allowed to read these plain containers from disk and nothing else.
 */
export const VIDEO_FORMATS = "mov,matroska,avi,mpegts,mpeg,flv,asf";

/** The containers a file that is only heard may have: those, and the plain sound files. */
export const SOUND_FORMATS = `${VIDEO_FORMATS},mp3,wav,ogg,flac,aac,aiff`;

/** What goes before every clip FFmpeg or ffprobe is given to read. */
export const VIDEO_INPUT = ["-protocol_whitelist", "file", "-format_whitelist", VIDEO_FORMATS] as const;

const VIDEO_EXTENSIONS = new Set([
  ".mp4",
  ".mov",
  ".m4v",
  ".webm",
  ".mkv",
  ".avi",
  ".mpg",
  ".mpeg",
  ".3gp",
  ".ts",
  ".wmv",
  ".flv",
]);

/**
 * The filters that bring HDR footage (PQ or HLG) to ordinary colours: to linear light,
 * tone-mapped, and back to BT.709.
 */
export const TONEMAP =
  "zscale=min=bt2020nc:pin=bt2020:rin=tv:t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p";

interface ProbedStream {
  codec_type?: string;
  width?: number;
  height?: number;
  duration?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  sample_aspect_ratio?: string;
  color_transfer?: string;
  color_space?: string;
  disposition?: { attached_pic?: number };
  tags?: { rotate?: string };
  side_data_list?: { rotation?: number }[];
}

function fraction(text: string | undefined): { num: number; den: number } | undefined {
  const [num, den] = (text ?? "").split(/[/:]/).map(Number);
  if (num === undefined || den === undefined) return undefined;
  if (!Number.isInteger(num) || !Number.isInteger(den) || num <= 0 || den <= 0) return undefined;
  return { num, den };
}

/** The matrix a clip's colours are stored with. A clip that does not say is read as players read it: by its size. */
function matrixOf(space: string | undefined, width: number, height: number): PreparedVideo["matrix"] {
  if (space === "bt709") return "bt709";
  if (space === "bt2020nc" || space === "bt2020c") return "bt2020";
  if (space === "smpte170m" || space === "bt470bg") return "bt601";
  return Math.max(width, height) >= 1280 || Math.min(width, height) >= 720 ? "bt709" : "bt601";
}

/**
 * Reads what a clip is without decoding it: its upright size, length, rate, and whether it
 * has sound and HDR colours. The file is left alone. It fails with MediaError as a picture
 * does: `corrupt` for a clip that cannot be read, `unsupported` for a file that is not a clip.
 */
export async function probeVideo(
  jobDir: string,
  item: MediaItem,
  limits: { maxPixels: number; timeoutMs: number },
): Promise<PreparedVideo> {
  const source = await locate(item, jobDir);
  const fail = (code: "corrupt" | "unsupported" | "too_large" | "timeout", reason: string): MediaError =>
    new MediaError(code, item.id, reason);
  const named = VIDEO_EXTENSIONS.has(path.extname(item.file).toLowerCase());

  let stdout: string;
  try {
    ({ stdout } = await run(
      "ffprobe",
      ["-v", "error", ...VIDEO_INPUT, "-print_format", "json", "-show_format", "-show_streams", source],
      { timeout: limits.timeoutMs, maxBuffer: 16 * 1024 * 1024 },
    ));
  } catch (error) {
    if ((error as { killed?: boolean }).killed) {
      throw fail(
        "timeout",
        `"${item.file}" took longer than ${limits.timeoutMs} ms to read (RELSPOT_MEDIA_TIMEOUT_MS)`,
      );
    }
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw error;
    throw named
      ? fail("corrupt", `"${item.file}" could not be read as a clip`)
      : fail("unsupported", `"${item.file}" is not a kind of clip that can be read`);
  }

  const probe = JSON.parse(stdout) as { format?: { duration?: string }; streams?: ProbedStream[] };
  const streams = probe.streams ?? [];
  const video = streams.find(
    (stream) => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1,
  );
  if (!video) throw fail("unsupported", `"${item.file}" has no picture track`);
  if (!video.width || !video.height) throw fail("corrupt", `"${item.file}" does not say how large it is`);

  const durationSec = Number(video.duration ?? probe.format?.duration);
  if (!(durationSec > 0)) throw fail("corrupt", `"${item.file}" does not say how long it is`);
  const clock = fraction(video.r_frame_rate);
  const fps = fraction(video.avg_frame_rate) ?? clock;
  if (!fps) throw fail("corrupt", `"${item.file}" does not say how many frames a second it has`);
  const even = !clock || clock.num * fps.den === fps.num * clock.den;

  // Pixels that are not square are stretched to their shape when the clip is shown.
  const shape = fraction(video.sample_aspect_ratio) ?? { num: 1, den: 1 };
  const across = Math.round((video.width * shape.num) / shape.den);
  const turn =
    video.side_data_list?.find((side) => side.rotation !== undefined)?.rotation ??
    Number(video.tags?.rotate ?? 0);
  const sideways = Math.abs(Math.round(turn)) % 180 === 90;
  const width = sideways ? video.height : across;
  const height = sideways ? across : video.height;
  if (width * height > limits.maxPixels) {
    throw fail(
      "too_large",
      `"${item.file}" is ${width}x${height} pixels, more than the ${limits.maxPixels} this machine is set to read (RELSPOT_VIDEO_MAX_PIXELS)`,
    );
  }

  return {
    id: item.id,
    kind: "video",
    file: source,
    width,
    height,
    durationSec,
    fps,
    ...(even ? {} : { clockFps: clock }),
    hasAudio: streams.some((stream) => stream.codec_type === "audio"),
    hdr: video.color_transfer === "smpte2084" || video.color_transfer === "arib-std-b67",
    matrix: matrixOf(video.color_space, width, height),
  };
}

/** Reads how long a file's sound is. It fails with MediaError, as a clip does. */
export async function probeSound(
  jobDir: string,
  item: MediaItem,
  limits: { timeoutMs: number },
): Promise<PreparedSound> {
  const file = await locate(item, jobDir);
  const input = ["-protocol_whitelist", "file", "-format_whitelist", SOUND_FORMATS];
  const shown = ["-select_streams", "a:0", "-show_entries", "stream=codec_type:format=duration"];
  try {
    const { stdout } = await run("ffprobe", ["-v", "error", ...input, ...shown, "-of", "json", file], {
      timeout: limits.timeoutMs,
    });
    const probe = JSON.parse(stdout) as { format?: { duration?: string }; streams?: unknown[] };
    const durationSec = Number(probe.format?.duration);
    if ((probe.streams?.length ?? 0) > 0 && durationSec > 0) {
      return { id: item.id, kind: "audio", file, durationSec };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw error;
  }
  throw new MediaError("corrupt", item.id, `"${item.file}" has no sound that can be read`);
}

/** The instants a clip is looked at: a tenth, a half and nine tenths of the way through. */
export function moments(video: PreparedVideo): [number, number, number] {
  // The last frame starts one frame before the end.
  const last = Math.max(0, video.durationSec - (2 * video.fps.den) / video.fps.num);
  const at = (share: number): number => Math.min(last, video.durationSec * share);
  return [at(0.1), at(0.5), at(0.9)];
}

/**
 * Writes three moments of the clip as one JPEG for a model to look at: side by side when
 * the clip is upright, stacked when it is wide. The picture's longer edge is at most `edge`
 * pixels. `file` is relative to the job folder.
 */
export async function snapshotVideo(
  jobDir: string,
  video: PreparedVideo,
  opts: { edge: number; file: string; timeoutMs: number },
): Promise<void> {
  const upright = video.height >= video.width;
  const whole = upright
    ? { width: video.width * 3, height: video.height }
    : { width: video.width, height: video.height * 3 };
  const shrink = Math.min(1, opts.edge / Math.max(whole.width, whole.height));
  const width = Math.max(2, Math.floor(video.width * shrink));
  const height = Math.max(2, Math.floor(video.height * shrink));
  const target = path.join(jobDir, opts.file);
  await mkdir(path.dirname(target), { recursive: true });

  const inputs = moments(video).flatMap((at) => ["-ss", at.toFixed(3), ...VIDEO_INPUT, "-i", video.file]);
  const one = (index: number): string =>
    `[${index}:v]${video.hdr ? `${TONEMAP},` : ""}scale=${width}:${height}:flags=bicubic,setsar=1[s${index}]`;
  const graph = `${one(0)};${one(1)};${one(2)};[s0][s1][s2]${upright ? "hstack" : "vstack"}=inputs=3[out]`;
  try {
    await run(
      "ffmpeg",
      [
        "-v",
        "error",
        "-nostdin",
        "-y",
        ...inputs,
        "-filter_complex",
        graph,
        "-map",
        "[out]",
        "-frames:v",
        "1",
        "-q:v",
        "3",
        "-f",
        "image2",
        target,
      ],
      { timeout: opts.timeoutMs },
    );
  } catch (error) {
    if ((error as { killed?: boolean }).killed) {
      throw new MediaError(
        "timeout",
        video.id,
        `the clip took longer than ${opts.timeoutMs} ms to look at (RELSPOT_MEDIA_TIMEOUT_MS)`,
      );
    }
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw error;
    throw new MediaError("corrupt", video.id, "the clip's frames could not be read");
  }
}
