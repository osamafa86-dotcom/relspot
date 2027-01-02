import type { Focus } from "@relspot/core";
import { printDistance, type Scouting, type Shot } from "@relspot/renderer";
import type { NarrationOf } from "../store/store.ts";
import type { RawLook } from "./schemas.ts";

/** What speaks against a shot, by what was measured of it. None of them takes it away. */
export const FLAGS = ["dark", "blurred", "shaky", "repeated"] as const;
export type Flag = (typeof FLAGS)[number];

/** How good a shot is for the story, by who looked at it. */
export const USES = ["strong", "usable", "weak"] as const;
export type Use = (typeof USES)[number];

/** One shot of the material. Its number is the same for the model, the editor and the program. */
export interface LogShot {
  no: number;
  mediaId: string;
  kind: "video" | "image";
  inSec: number;
  outSec: number;
  frames: Shot["frames"];
  sharpness: number;
  light: number;
  motion: number;
  shake: number;
  tone: Shot["tone"];
  print: string;
  flags: Flag[];
  /** The better shot that this one repeats. */
  sameAs?: number;
  /** What is seen in it, and how good it is. */
  seen?: string;
  use?: Use;
  /** What matters in it would be lost in a crop. */
  whole?: boolean;
  focus?: Focus[];
}

/** One sentence of what is said in a file. */
export interface Said {
  fromSec: number;
  toSec: number;
  speaker: string;
  text: string;
  /** Its words with their times, where a speech service wrote it out: text, from, to. */
  words?: [text: string, fromSec: number, toSec: number][];
}

export interface LogFile {
  id: string;
  kind: "video" | "image" | "audio";
  /** The name it was sent under, when it had one. */
  name?: string;
  durationSec: number;
  width: number;
  height: number;
  fps?: { num: number; den: number };
  hasAudio: boolean;
  loudness: number | null;
  pauses: [number, number][];
  beats: number[];
  pulse: number;
  speech: { file: string; fromSec: number; toSec: number }[];
  /** Undefined while nobody has written out what is said. */
  said?: Said[];
  language?: string;
  /** The bot read it aloud itself, in the voice of this name, and somebody approved it. */
  narration?: string;
}

/** Everything known of a montage's material, in words and numbers. */
export interface ShotLog {
  files: LogFile[];
  shots: LogShot[];
  /** Files that could not be read, by their names or ids. */
  failed: { id: string; name?: string; code: string }[];
  /** The text of documents that came with the material. */
  notes: string;
}

/** Under these a shot is dark or blurred, and over that it shakes: measured on real footage. */
const DARK = 0.16;
const BLURRED = 0.3;
export const SHAKY = 0.6;
/** Two pictures whose prints differ in no more bits than this show the same. */
const SAME = 6;
/** A sound that beats so surely is music, and not someone speaking. */
const MUSIC_PULSE = 0.3;

const meets = (from: number, to: number, a: number, b: number): boolean => from < b && to > a;

export const isMusic = (file: LogFile): boolean =>
  file.kind === "audio" && file.pulse >= MUSIC_PULSE && file.narration === undefined;

/** What is said while a stretch of a file plays. */
export const saidIn = (file: LogFile | undefined, fromSec: number, toSec: number): Said[] =>
  (file?.said ?? []).filter((line) => meets(line.fromSec, line.toSec, fromSec, toSec));

/** The log as the measurements alone give it. `names` are what the files were called. */
export function buildLog(
  scoutings: readonly Scouting[],
  names: ReadonlyMap<string, string> = new Map(),
  notes = "",
  narrations: ReadonlyMap<string, NarrationOf> = new Map(),
): ShotLog {
  const files: LogFile[] = [];
  const shots: LogShot[] = [];
  const failed: ShotLog["failed"] = [];
  const named = (id: string): { name?: string } => {
    const name = names.get(id);
    return name === undefined ? {} : { name };
  };
  for (const found of scoutings) {
    if (!found.ok) {
      failed.push({ id: found.id, ...named(found.id), code: found.code });
      continue;
    }
    const sound = found.kind === "image" ? undefined : found;
    const narration = narrations.get(found.id);
    files.push({
      id: found.id,
      kind: found.kind,
      ...named(found.id),
      durationSec: sound?.durationSec ?? 0,
      width: found.kind === "audio" ? 0 : found.width,
      height: found.kind === "audio" ? 0 : found.height,
      ...(found.kind === "video" ? { fps: found.fps } : {}),
      hasAudio: found.kind === "audio" || (found.kind === "video" && found.hasAudio),
      loudness: sound?.loudness ?? null,
      pauses: sound?.pauses ?? [],
      beats: found.kind === "audio" ? found.beats : [],
      pulse: found.kind === "audio" ? found.pulse : 0,
      speech: sound?.speech ?? [],
      // What is said in it is known to the letter: nobody has to write it out.
      ...(narration === undefined
        ? {}
        : {
            speech: [],
            narration: narration.name,
            said: narration.lines.map((line) => ({ ...line, speaker: "narrator" })),
          }),
    });
    if (found.kind === "audio") continue;
    for (const shot of found.shots) {
      const { inSec, outSec, frames, sharpness, light, motion, shake, tone, print } = shot;
      const flags: Flag[] = [
        ...(light < DARK ? (["dark"] as const) : []),
        ...(sharpness < BLURRED ? (["blurred"] as const) : []),
        ...(shake > SHAKY ? (["shaky"] as const) : []),
      ];
      const measured = { frames, sharpness, light, motion, shake, tone, print, flags };
      shots.push({
        ...{ no: shots.length + 1, mediaId: found.id, kind: found.kind, inSec, outSec },
        ...measured,
      });
    }
  }
  return { files, shots, failed, notes };
}

/**
 * Marks the shots that show what a better one in another file shows. Two shots in which
 * someone speaks are not the same however alike they look: what is said differs.
 */
export function markRepeats(log: ShotLog): ShotLog {
  const files = new Map(log.files.map((file) => [file.id, file]));
  const speaks = (shot: LogShot): boolean =>
    saidIn(files.get(shot.mediaId), shot.inSec, shot.outSec).length > 0;
  const worth = (shot: LogShot): number => shot.sharpness - shot.flags.length;
  const kept: LogShot[] = [];
  const marks = new Map<number, number>();
  const silent = log.shots.filter((shot) => !speaks(shot));
  for (const shot of [...silent].sort((a, b) => worth(b) - worth(a) || a.no - b.no)) {
    const same = kept.find(
      (better) => better.mediaId !== shot.mediaId && printDistance(better.print, shot.print) <= SAME,
    );
    if (same === undefined) kept.push(shot);
    else marks.set(shot.no, same.no);
  }
  return {
    ...log,
    shots: log.shots.map((shot) => {
      const sameAs = marks.get(shot.no);
      const { sameAs: _, ...rest } = shot;
      const flags = shot.flags.filter((flag) => flag !== "repeated");
      return sameAs === undefined ? { ...rest, flags } : { ...rest, flags: [...flags, "repeated"], sameAs };
    }),
  };
}

/** What was seen of some shots, put with them. What is said of a shot that is not there is dropped. */
export function addLooks(log: ShotLog, looks: readonly RawLook[]): ShotLog {
  const unit = (value: number): number => Math.min(1, Math.max(0, value));
  const seen = new Map(looks.map((look) => [look.shot, look]));
  return {
    ...log,
    shots: log.shots.map((shot) => {
      const look = seen.get(shot.no);
      if (look === undefined) return shot;
      const focus = look.focus.flatMap(({ picture, x, y }): Focus[] => {
        const frame = shot.frames[picture - 1];
        return frame === undefined ? [] : [{ at: frame.atSec, x: unit(x), y: unit(y) }];
      });
      return {
        ...shot,
        seen: look.seen.replace(/\s+/g, " ").trim(),
        use: look.use,
        ...(look.whole ? { whole: true } : {}),
        ...(focus.length > 0 ? { focus: focus.sort((a, b) => a.at - b.at) } : {}),
      };
    }),
  };
}

/** A moment of a file: 1:04.5. */
export function clock(seconds: number): string {
  const tenths = Math.round(Math.max(0, seconds) * 10);
  const minutes = Math.floor(tenths / 600);
  const rest = (tenths % 600) / 10;
  return `${minutes}:${rest < 10 ? "0" : ""}${rest.toFixed(1)}`;
}

const sec = (value: number): string => String(Math.round(value * 100) / 100);

/** The material as the model reads it: every file, and every shot with its number. */
export function describeLog(log: ShotLog, opts: { shots?: readonly LogShot[] } = {}): string {
  const files = new Map(log.files.map((file) => [file.id, file]));
  const shots = opts.shots ?? log.shots;
  const lines = log.files.map((file) => {
    const what =
      file.kind === "image"
        ? "a picture"
        : file.kind === "video"
          ? `a clip of ${sec(file.durationSec)} s, ${file.hasAudio ? "with sound" : "silent"}`
          : file.narration !== undefined
            ? `the narration, ${sec(file.durationSec)} s, heard only`
            : isMusic(file)
              ? `music of ${sec(file.durationSec)} s${file.beats.length > 1 ? `, a beat every ${sec(beatOf(file))} s` : ""}`
              : `a recording of ${sec(file.durationSec)} s, heard only`;
    const size = file.kind === "audio" ? "" : `, ${file.width}×${file.height}`;
    const name = file.name === undefined ? "" : `, sent as ${JSON.stringify(file.name.slice(0, 120))}`;
    return `- ${file.id}: ${what}${size}${name}`;
  });
  const shown = shots.map((shot) => {
    const at =
      shot.kind === "image"
        ? "picture"
        : `${sec(shot.inSec)}–${sec(shot.outSec)} s (${sec(shot.outSec - shot.inSec)} s)`;
    const facts = [
      ...(shot.use === undefined ? [] : [shot.use]),
      ...shot.flags.map((flag) => (flag === "repeated" ? `repeats shot ${shot.sameAs}` : flag)),
      ...(shot.kind === "video"
        ? [shot.motion > 6 ? "much movement" : shot.motion > 2 ? "some movement" : "calm"]
        : []),
      ...(shot.whole === true ? ["must not be cropped"] : []),
    ];
    return `- ${shot.no} | ${shot.mediaId} | ${at} | ${facts.join(", ")}${shot.seen === undefined ? "" : ` | ${shot.seen}`}`;
  });
  const said = log.files.flatMap((file) => {
    if (file.said === undefined || file.said.length === 0) return [];
    const inside = opts.shots === undefined || shots.some((shot) => shot.mediaId === file.id);
    if (!inside) return [];
    return [
      `### In ${file.id}${file.language === undefined ? "" : ` (${file.language})`}`,
      ...file.said.map(
        (line) =>
          `- ${sec(line.fromSec)}–${sec(line.toSec)} s, ${line.speaker}: ${JSON.stringify(line.text)}`,
      ),
    ];
  });
  const all = opts.shots === undefined ? [`${totalOf(log)}\n`] : [];
  const unheard = [...files.values()].filter(
    (file) => file.said === undefined && file.speech.length > 0 && !isMusic(file),
  );
  return [
    `## The files\n\n${[...all, ...lines].join("\n")}`,
    `## The shots: number | file | seconds of the file | what was measured | what is seen\n\n${shown.join("\n")}`,
    ...(said.length > 0 ? [`## What is said, with the seconds of the file\n\n${said.join("\n")}`] : []),
    ...(unheard.length > 0
      ? [
          `Nobody wrote out what is said in ${unheard.map((file) => file.id).join(", ")}: treat it as sound whose words are not known.`,
        ]
      : []),
  ].join("\n\n");
}

/** How much footage there is, and how much of it somebody speaks in: no model adds up a hundred shots. */
function totalOf(log: ShotLog): string {
  const shots = log.shots.filter((shot) => shot.kind === "video");
  const pictures = log.shots.length - shots.length;
  const long = (seconds: number): string => clock(seconds).replace(/\..*$/, "");
  const sum = (stretches: readonly (readonly [number, number])[]): number =>
    stretches.reduce((total, [from, to]) => total + to - from, 0);
  const parts = [
    ...(shots.length === 0
      ? []
      : [
          `${shots.length === 1 ? "a shot" : `${shots.length} shots`} of ${long(sum(shots.map((shot) => [shot.inSec, shot.outSec])))}`,
        ]),
    ...(pictures === 0 ? [] : [pictures === 1 ? "a picture" : `${pictures} pictures`]),
  ];
  // Where nobody wrote the words out, the stretches that were given to be written out.
  const speech = log.files
    .filter((file) => !isMusic(file) && file.narration === undefined)
    .reduce(
      (total, file) =>
        total + sum((file.said ?? file.speech).map(({ fromSec, toSec }) => [fromSec, toSec] as const)),
      0,
    );
  const heard = speech > 0 ? `people speak for ${long(speech)} of it` : "nobody is heard speaking";
  return `In all: ${parts.join(" and ")}; ${heard}.`;
}

/** The time between two beats, by the middle one of all the gaps. */
function beatOf(file: LogFile): number {
  const gaps = file.beats.slice(1).map((beat, index) => beat - (file.beats[index] as number));
  gaps.sort((a, b) => a - b);
  return gaps[gaps.length >> 1] ?? 0;
}
