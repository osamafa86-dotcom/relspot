import { type Cut, sceneSec, sceneStarts } from "@relspot/core";
import type { LogFile } from "../montage/log.ts";
import { MISSING, numbered, type Origin, type Spoken, spokenOf } from "./cues.ts";
import type { ClipLines, KeptLine } from "./schemas.ts";

/** What is left out between two scenes, or said twice in them, without anybody hearing it. */
const SEAM_SEC = 0.05;
/** A word of which less is heard was cut in half. */
const HEARD = 0.7;
/** The words at the two edges of a line take this at least. */
const LEAST_WORD_SEC = 0.25;

/** A stretch of a file as it is heard in a cut, through every scene that it goes on over. */
interface Stretch {
  mediaId: string;
  /** `atSec` is where a part begins in the finished video. */
  parts: { fromSec: number; toSec: number; atSec: number; speed: number }[];
}

const startOf = ({ parts }: Stretch): number => parts[0]?.fromSec ?? 0;
const endOf = ({ parts }: Stretch): number => parts.at(-1)?.toSec ?? 0;

/**
 * What is heard of each file, in the order of the cut. Under a scene that is kept low there is
 * the air of a place, and no speech that anybody follows.
 */
function heardIn(cut: Cut): Stretch[] {
  const starts = sceneStarts(cut);
  const stretches: Stretch[] = [];
  cut.scenes.forEach((scene, index) => {
    const { voice, sound = "full", speed = 1 } = scene;
    if (voice === undefined && sound !== "full") return;
    const atSec = starts[index] ?? 0;
    const [mediaId, part] =
      voice === undefined
        ? [scene.mediaId, { fromSec: scene.inSec, toSec: scene.outSec, atSec, speed }]
        : [voice.mediaId, { fromSec: voice.inSec, toSec: voice.inSec + sceneSec(scene), atSec, speed: 1 }];
    const before = stretches.at(-1);
    const last = before?.parts.at(-1);
    const goesOn =
      before?.mediaId === mediaId &&
      last !== undefined &&
      Math.abs(last.toSec - part.fromSec) <= SEAM_SEC &&
      Math.abs(last.atSec + (last.toSec - last.fromSec) / last.speed - atSec) <= SEAM_SEC;
    if (goesOn) before?.parts.push(part);
    else stretches.push({ mediaId, parts: [part] });
  });
  return stretches;
}

const round = (value: number): number => Math.round(value * 1000) / 1000;

/** When a moment of the file comes in the finished video. */
function momentIn({ parts }: Stretch, sec: number): number {
  const [first] = parts;
  const part = parts.findLast(({ fromSec }) => fromSec <= sec) ?? first;
  if (part === undefined) return 0;
  const within = Math.min(Math.max(sec, part.fromSec), part.toSec);
  return round(part.atSec + (within - part.fromSec) / part.speed);
}

/** Whether most of this is heard in the stretch. */
function isHeard(stretch: Stretch, { fromSec, toSec }: Pick<Origin, "fromSec" | "toSec">): boolean {
  const heard = Math.min(toSec, endOf(stretch)) - Math.max(fromSec, startOf(stretch));
  return heard > 0 && heard >= (toSec - fromSec) * HEARD;
}

/** Whether all of it is, but for what nobody misses. */
const isWhole = (stretch: Stretch, { mediaId, fromSec, toSec }: Origin): boolean =>
  stretch.mediaId === mediaId &&
  isHeard(stretch, { fromSec, toSec: Math.min(toSec, fromSec + LEAST_WORD_SEC) }) &&
  isHeard(stretch, { fromSec: Math.max(fromSec, toSec - LEAST_WORD_SEC), toSec });

/**
 * The lines of a cut as it is now, out of those it had: a line whose words are all still heard
 * stays, at the time they have now. `rest` is what is said beside them and has no line yet.
 */
export function linesInCut(
  cut: Cut,
  files: readonly LogFile[],
  before?: ClipLines,
): { kept: KeptLine[]; rest: Spoken[] } {
  const stretches = heardIn(cut);
  const speaking = new Set(
    stretches
      .map(({ mediaId }) => mediaId)
      .filter((id) => files.some((file) => file.id === id && (file.said ?? []).length > 0)),
  );
  // Of two that hold the same words, the one a person corrected goes first.
  const old = (before?.lines ?? [])
    .filter((line): line is KeptLine & { of: Origin } => line.of !== undefined && line.text !== MISSING)
    .sort((a, b) => a.of.fromSec - b.of.fromSec || Number(a.was === undefined) - Number(b.was === undefined));
  const kept: KeptLine[] = [];
  const rest: Omit<Spoken, "no">[] = [];
  stretches.forEach((stretch, index) => {
    const own: Origin[] = [];
    for (const line of old) {
      const { of } = line;
      const last = own.at(-1);
      if (!isWhole(stretch, of) || (last !== undefined && of.fromSec < last.toSec - SEAM_SEC)) continue;
      own.push(of);
      kept.push({ ...line, fromSec: momentIn(stretch, of.fromSec), toSec: momentIn(stretch, of.toSec) });
    }
    const settled = [...own, ...(before?.dropped ?? []).filter(({ mediaId }) => mediaId === stretch.mediaId)];
    const said = files.find(({ id }) => id === stretch.mediaId)?.said ?? [];
    for (const { speaker, words } of spokenOf(said)) {
      const left = words.filter((word) => {
        const middle = (word.fromSec + word.toSec) / 2;
        return (
          isHeard(stretch, word) &&
          !settled.some(({ fromSec, toSec }) => middle >= fromSec && middle <= toSec)
        );
      });
      const heard = left.map(({ no, text, fromSec, toSec }) => ({
        no,
        text,
        fromSec: momentIn(stretch, fromSec),
        toSec: momentIn(stretch, toSec),
        of: { mediaId: stretch.mediaId, fromSec, toSec },
      }));
      const [first, last] = [heard[0], heard.at(-1)];
      if (first === undefined || last === undefined) continue;
      rest.push({
        speaker: speaking.size > 1 ? `${stretch.mediaId} ${speaker}` : speaker,
        fromSec: first.fromSec,
        toSec: last.toSec,
        stretch: index,
        words: heard,
      });
    }
  });
  return { kept, rest: numbered(rest) };
}

/** The files something is heard of in a cut. */
export const heardFiles = (cut: Cut): Set<string> => new Set(heardIn(cut).map(({ mediaId }) => mediaId));

/** What people hear said in a finished cut, at the times of the cut. */
export const spokenInCut = (cut: Cut, files: readonly LogFile[]): Spoken[] => linesInCut(cut, files).rest;
