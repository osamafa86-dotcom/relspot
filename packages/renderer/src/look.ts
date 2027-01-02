import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { cutSec, sceneFrames, sceneStarts } from "@relspot/core";
import { JobCancelledError } from "./cancel.ts";
import { toneMapped } from "./compose.ts";
import { cutPicture } from "./cut/assemble.ts";
import { runFfmpeg } from "./ffmpeg.ts";
import type { PreparedVideo } from "./media.ts";
import type { LoadedTemplate } from "./templates.ts";
import { VIDEO_INPUT } from "./video-probe.ts";

/**
 * A few small moments of a clip, side by side in one picture. The page lies over footage it
 * never sees: from this it judges how bright the ground under each of its texts is.
 */
export interface Look {
  file: string;
  /** How many moments it has, from the first to the last. */
  frames: number;
}

/** The longer edge of one moment, in pixels. */
const EDGE = 160;
/** How far through a clip its moments are taken. */
const MOMENTS = [0.03, 0.2, 0.4, 0.6, 0.8, 0.97];
/** The most scenes of a montage that are looked at, and how many at once. */
const MOST_SCENES = 12;
const AT_ONCE = 3;

interface Run {
  timeoutMs: number;
  signal?: AbortSignal;
}

/** True when a template judges the ground of any of its texts: only then is a clip looked at. */
export async function looksAtFootage(template: LoadedTemplate): Promise<boolean> {
  const page = await readFile(path.join(template.dir, "index.html"), "utf8");
  return page.includes("data-legible");
}

/** The size of one moment: the clip's shape, small, and even across and down. */
function momentSize(video: PreparedVideo): { width: number; height: number } {
  const by = EDGE / Math.max(video.width, video.height);
  const size = (edge: number): number => Math.max(2, Math.round((edge * by) / 2) * 2);
  return { width: size(video.width), height: size(video.height) };
}

/**
 * Puts one frame of each input side by side. The nearest key frame will do: a moment is no
 * exact instant. Of a clip whose only key frame is its first, FFmpeg gives no picture that way
 * and calls it done: such a clip, never a long one, is read frame by frame.
 */
async function sideBySide(
  shots: readonly { video: PreparedVideo; atSec: number }[],
  size: { width: number; height: number },
  id: string,
  file: string,
  run: Run,
): Promise<Look> {
  const inputs = (near: string[]): string[] =>
    shots.flatMap(({ video, atSec }) => [
      ...[...near, "-ss", atSec.toFixed(3)],
      ...[...VIDEO_INPUT, "-i", video.file],
    ]);
  const graph = shots.map(({ video }, i) =>
    [
      `[${i}:v:0]${video.hdr ? `${toneMapped(video, size).join(",")},` : ""}scale=${size.width}:${size.height}:flags=area`,
      `setsar=1,format=rgb24[s${i}]`,
    ].join(","),
  );
  const all = shots.map((_, i) => `[s${i}]`).join("");
  graph.push(shots.length === 1 ? `${all}null[out]` : `${all}hstack=inputs=${shots.length}[out]`);
  await rm(file, { force: true });
  for (const near of [["-skip_frame", "nokey", "-noaccurate_seek"], []]) {
    await runFfmpeg(
      [
        ...["-v", "error", ...inputs(near), "-filter_complex", graph.join(";"), "-map", "[out]"],
        ...["-frames:v", "1", "-f", "image2", "-y", file],
      ],
      { mediaId: id, ...run },
    );
    if (existsSync(file)) break;
  }
  if (!existsSync(file)) throw new Error("no moment of the clip could be read");
  return { file, frames: shots.length };
}

/** The middle of every scene, or of scenes evenly apart when there are many. */
function sceneMiddles({ cut }: NonNullable<PreparedVideo["from"]>): number[] {
  const starts = sceneStarts(cut);
  const middles = cut.scenes.map(
    (scene, i) => (starts[i] ?? 0) + (sceneFrames(scene, cut.fps) * cut.fps.den) / cut.fps.num / 2,
  );
  if (middles.length <= MOST_SCENES) return middles;
  const step = (middles.length - 1) / (MOST_SCENES - 1);
  return Array.from({ length: MOST_SCENES }, (_, i) => middles[Math.round(i * step)] as number);
}

async function lookAtCut(video: PreparedVideo, file: string, run: Run): Promise<Look> {
  const from = video.from as NonNullable<PreparedVideo["from"]>;
  const size = momentSize(video);
  const middles = sceneMiddles(from);
  const shots: { video: PreparedVideo; atSec: number }[] = [];
  const made = middles.map((_, i) => `${file}.${i}.mov`);
  let next = 0;
  const take = async (): Promise<void> => {
    for (let i = next++; i < middles.length; i = next++) {
      const atSec = Math.min(middles[i] as number, cutSec(from.cut));
      const shot = { ...size, atSec, file: made[i] as string, ...run };
      shots[i] = { video: await cutPicture(from.cut, from.sources, shot), atSec: 0 };
    }
  };
  try {
    const ended = await Promise.allSettled(Array.from({ length: AT_ONCE }, take));
    for (const end of ended) if (end.status === "rejected") throw end.reason;
    return await sideBySide(shots, size, video.id, file, run);
  } finally {
    await Promise.all(made.map((one) => rm(one, { force: true })));
  }
}

/**
 * Writes the look of a clip to `file`, a PNG. Of a cut it has the middle of each scene. A
 * clip that cannot be looked at has none: the page then stands as it was designed, and what
 * is wrong with the clip is for its render to say. It throws only when it is cancelled.
 */
export async function lookAt(video: PreparedVideo, file: string, run: Run): Promise<Look | undefined> {
  await mkdir(path.dirname(file), { recursive: true });
  try {
    // Of a blank there is nothing to see: the ground is the template's own.
    if (video.from?.cut.blankSec !== undefined) return undefined;
    if (video.from !== undefined) return await lookAtCut(video, file, run);
    const shots = MOMENTS.map((share) => ({ video, atSec: video.durationSec * share }));
    return await sideBySide(shots, momentSize(video), video.id, file, run);
  } catch (error) {
    if (error instanceof JobCancelledError) throw error;
    return undefined;
  }
}
