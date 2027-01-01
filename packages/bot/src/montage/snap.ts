import { type Cut, DISSOLVE_SEC, type Scene, sceneFrames } from "@relspot/core";
import { isMusic, type LogFile, type ShotLog } from "./log.ts";

/** How far an edge is moved to come beside a word, and how far to fall on a beat. */
const TO_PAUSE_SEC = 0.6;
const TO_BEAT_SEC = 0.35;
export const LEAST_SCENE_SEC = 0.6;
/** What is left before the first word and after the last one. */
const LEAD_SEC = 0.12;
const TAIL_SEC = 0.18;
/** So near the end of what is heard, a scene goes on with it. */
const LINKED_SEC = 0.4;
/** The first and the last moment of a file are beside no word. */
const EDGE_SEC = 0.05;

const round = (value: number): number => Math.round(value * 1000) / 1000;

/** A file whose sound is made of words, as far as anyone knows. */
export const speaks = (file: LogFile | undefined): boolean =>
  file !== undefined &&
  file.kind !== "image" &&
  file.hasAudio &&
  file.loudness !== null &&
  !isMusic(file) &&
  (file.said === undefined || file.said.length > 0);

/** The stretch of a file around a second of it in which the picture is never cut. */
export function takeAt(log: ShotLog, mediaId: string, sec: number): { from: number; to: number } | undefined {
  const shots = log.shots.filter((shot) => shot.mediaId === mediaId).sort((a, b) => a.inSec - b.inSec);
  const at = shots.findLastIndex((shot) => shot.inSec <= sec + 1e-3);
  const here = shots[at];
  if (here === undefined || sec > here.outSec + 1e-3) return undefined;
  let { inSec: from, outSec: to } = here;
  for (let i = at - 1; i >= 0 && Math.abs((shots[i]?.outSec as number) - from) < 1e-3; i--) {
    from = shots[i]?.inSec as number;
  }
  for (let i = at + 1; i < shots.length && Math.abs((shots[i]?.inSec as number) - to) < 1e-3; i++) {
    to = shots[i]?.outSec as number;
  }
  return { from, to };
}

const besideWords = (file: LogFile, sec: number): boolean =>
  sec <= EDGE_SEC ||
  sec >= file.durationSec - EDGE_SEC ||
  file.pauses.some(([from, to]) => sec >= from - 1e-3 && sec <= to + 1e-3);

/** Where to begin, or to end, so that no word is cut; the second given when that is as good as any. */
function beside(file: LogFile, sec: number, edge: "start" | "end", from: number, to: number): number {
  if (besideWords(file, sec)) return sec;
  const places = file.pauses
    .map(([begins, ends]) => {
      const half = (ends - begins) / 2;
      return edge === "start" ? ends - Math.min(LEAD_SEC, half) : begins + Math.min(TAIL_SEC, half);
    })
    .filter((place) => place >= from && place <= to && Math.abs(place - sec) <= TO_PAUSE_SEC)
    .sort((a, b) => Math.abs(a - sec) - Math.abs(b - sec));
  return places[0] ?? sec;
}

/** What is heard of a scene as something to listen to: a file, and from which second. */
function heardOf(
  scene: Scene,
  files: ReadonlyMap<string, LogFile>,
): { file: LogFile; from: number } | undefined {
  const own = scene.voice === undefined;
  const file = files.get(scene.voice?.mediaId ?? scene.mediaId);
  if (file === undefined || !speaks(file)) return undefined;
  if (own && ((scene.sound ?? "full") !== "full" || (scene.speed ?? 1) !== 1)) return undefined;
  return { file, from: scene.voice?.inSec ?? scene.inSec };
}

/**
 * The cut with its edges where an editor would put them. What is heard begins and ends
 * beside a word; a picture that changes while someone goes on speaking changes under a
 * voice that stays whole; and with music under it, a picture changes on the beat. Nothing
 * is taken from outside its take. Doing it again changes nothing.
 */
export function snap(cut: Cut, log: ShotLog): Cut {
  const files = new Map(log.files.map((file) => [file.id, file]));
  const scenes: Scene[] = cut.scenes.map((scene) => ({
    ...scene,
    ...(scene.voice === undefined ? {} : { voice: { ...scene.voice } }),
  }));
  const frame = cut.fps.den / cut.fps.num;
  const lasts = (scene: Scene): number => sceneFrames(scene, cut.fps) * frame;
  const heard = scenes.map((scene) => heardOf(scene, files));
  const goesOn = scenes.map((_, index) => {
    const before = heard[index - 1];
    const now = heard[index];
    if (index === 0 || before === undefined || now === undefined || before.file !== now.file) return false;
    return Math.abs(before.from + lasts(scenes[index - 1] as Scene) - now.from) < LINKED_SEC;
  });
  const song = cut.music === undefined ? undefined : files.get(cut.music.mediaId);
  const beats =
    song !== undefined && isMusic(song) ? song.beats.map((beat) => beat - (cut.music?.inSec ?? 0)) : [];

  let start = 0;
  let spokenTo = 0;
  scenes.forEach((scene, index) => {
    const sound = heard[index];
    const still = files.get(scene.mediaId)?.kind === "image";
    const take = still ? { from: 0, to: Number.POSITIVE_INFINITY } : takeAt(log, scene.mediaId, scene.inSec);
    if (take === undefined) return;
    const speed = scene.speed ?? 1;
    const next = scenes[index + 1];
    const ends = sound !== undefined && !goesOn[index + 1];
    if (next?.join === "dissolve" && !still) {
      // What the next scene dissolves out of is this one's footage after its end.
      const to = round(take.to - DISSOLVE_SEC * speed);
      if (scene.outSec <= to) take.to = to;
      else if (sound === undefined && (to - scene.inSec) / speed >= LEAST_SCENE_SEC) {
        take.to = to;
        scene.outSec = to;
      } else delete next.join;
    }
    const begin = (sec: number): void => {
      if (scene.voice !== undefined) scene.voice.inSec = round(Math.max(0, sec));
      else if (sec >= take.from && sec <= scene.outSec - LEAST_SCENE_SEC) scene.inSec = round(sec);
    };
    const from = (): number => scene.voice?.inSec ?? scene.inSec;
    /** Ends the scene so much later, when its take has that much and the scene stays long enough. */
    const later = (by: number): boolean => {
      const outSec = round(scene.outSec + by * speed);
      if (outSec > take.to + 1e-3 || (outSec - scene.inSec) / speed < LEAST_SCENE_SEC) return false;
      scene.outSec = outSec;
      return true;
    };

    if (sound !== undefined) {
      if (goesOn[index]) begin(spokenTo);
      else begin(beside(sound.file, from(), "start", 0, sound.file.durationSec));
    }
    if (ends) {
      const now = from() + lasts(scene);
      const room = (take.to - scene.outSec) / speed;
      const place = beside(sound.file, now, "end", now - TO_PAUSE_SEC, now + room);
      if (Math.abs(place - now) > frame / 2) later(place - now);
    }
    const samePicture =
      next !== undefined &&
      next.mediaId === scene.mediaId &&
      Math.abs(next.inSec - scene.outSec) < LINKED_SEC;
    if (beats.length > 0 && next !== undefined && !samePicture) {
      const change = start + lasts(scene);
      const beat = beats.reduce((a, b) => (Math.abs(b - change) < Math.abs(a - change) ? b : a));
      const by = beat - change;
      if (Math.abs(by) > frame && Math.abs(by) <= TO_BEAT_SEC) {
        if (!ends || besideWords(sound.file, from() + lasts(scene) + by)) later(by);
      }
    }
    start += lasts(scene);
    if (sound !== undefined) spokenTo = from() + lasts(scene);
  });
  return { ...cut, scenes };
}
