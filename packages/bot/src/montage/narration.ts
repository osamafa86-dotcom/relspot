import { type Cut, type Scene, sceneFrames } from "@relspot/core";
import { type LogFile, type LogShot, type ShotLog, saidIn } from "./log.ts";
import { LEAST_SCENE_SEC, takeAt } from "./snap.ts";

/** What is left after the last word before a video ends. */
const AFTER_SEC = 0.6;
/** So near the end of a sentence somebody else may speak: the scene before is made to fit. */
const TO_SENTENCE_SEC = 1;
/** Between a sentence and what is heard next. */
const BREATH_SEC = 0.12;
/** A scene that is added to carry the narration lasts about this long. */
const FILLING_SEC = 4;
/** What is left of a shot after such scenes is used when it is no shorter than this. */
const LEAST_FILLING_SEC = 1.5;
/** So long a video may go on after its narration without a word about it. */
const GOES_ON_SEC = 6;

const round = (value: number): number => Math.round(value * 1000) / 1000;

/** The recording the bot read aloud and somebody approved, where the material has one. */
export const narrationIn = (log: ShotLog): LogFile | undefined =>
  log.files.find((file) => file.narration !== undefined);

/** How long a video with this narration lasts at least. */
export const narrationSec = (file: LogFile): number =>
  Math.max(file.durationSec, (file.said?.at(-1)?.toSec ?? 0) + AFTER_SEC);

/**
 * Lays the narration under a cut: whole, once and in order, from the first scene to its
 * last word. The model chooses what is seen; where the voice has got to is counted here. A
 * scene in which somebody else is heard lets the narration wait, between two sentences
 * only. What is missing of the picture is filled from the best shots, so nothing that was
 * approved is left out. Gives what the model should have done otherwise.
 */
export function layNarration(
  cut: Cut,
  log: ShotLog,
  narration: LogFile,
  opts: {
    gainDb: number;
    /** A scene of this stretch of a shot, for what the model left without a picture. */
    scene(shot: LogShot, inSec: number, outSec: number, id: string): Scene;
  },
): { cut: Cut; problems: string[] } {
  const problems: string[] = [];
  const files = new Map(log.files.map((file) => [file.id, file]));
  const lines = narration.said ?? [];
  const whole = narrationSec(narration);
  const frame = cut.fps.den / cut.fps.num;
  const lasts = (scene: Scene): number => sceneFrames(scene, cut.fps) * frame;

  /** Somebody of the footage is to be heard in this scene. */
  const speaksItself = (scene: Scene): boolean => {
    if (scene.voice !== undefined) return scene.voice.mediaId !== narration.id;
    if ((scene.sound ?? "full") !== "full" || (scene.speed ?? 1) !== 1) return false;
    return saidIn(files.get(scene.mediaId), scene.inSec, scene.outSec).length > 0;
  };
  /** Makes a scene so much longer or shorter, as far as its footage goes. */
  const stretch = (scene: Scene, by: number): boolean => {
    const speed = scene.speed ?? 1;
    const outSec = round(scene.outSec + by * speed);
    const still = files.get(scene.mediaId)?.kind === "image";
    const to = still
      ? Number.POSITIVE_INFINITY
      : (takeAt(log, scene.mediaId, scene.inSec)?.to ?? scene.outSec);
    if (outSec > to + 1e-3 || (outSec - scene.inSec) / speed < LEAST_SCENE_SEC) return false;
    scene.outSec = outSec;
    return true;
  };

  const scenes: Scene[] = [];
  let at = 0;
  let waiting = false;
  cut.scenes.forEach((given, index) => {
    const scene: Scene = { ...given };
    const before = scenes.at(-1);
    if (speaksItself(scene)) {
      if (waiting || at === 0 || at >= whole - AFTER_SEC) {
        waiting = at > 0;
        scenes.push(scene);
        return;
      }
      const ended = lines.findIndex(
        (line, no) => no < lines.length - 1 && Math.abs(line.toSec - at) <= TO_SENTENCE_SEC,
      );
      const next = lines[ended + 1];
      const line = lines[ended];
      if (line !== undefined && next !== undefined && before !== undefined) {
        const to = Math.min(line.toSec + BREATH_SEC, next.fromSec);
        if (Math.abs(to - at) < frame || stretch(before, to - at)) {
          delete scene.join;
          at = Math.max(to, next.fromSec - BREATH_SEC);
          waiting = true;
          scenes.push(scene);
          return;
        }
      }
      problems.push(
        `scene ${index + 1}: somebody else speaks at second ${round(at)} of the narration, in the middle of a sentence; let them speak only where one of its sentences ends, or set the scene's sound to "low"`,
      );
    }
    waiting = false;
    delete scene.voice;
    delete scene.gainDb;
    if (at < whole - frame) {
      scene.voice = { mediaId: narration.id, inSec: round(at) };
      scene.sound = "off";
      if (opts.gainDb !== 0) scene.gainDb = opts.gainDb;
      at += lasts(scene);
    } else if (given.voice === undefined && given.gainDb !== undefined) scene.gainDb = given.gainDb;
    scenes.push(scene);
  });

  const over = scenes.reduce((sum, scene) => sum + lasts(scene), 0);
  const last = scenes.at(-1);
  if (at < whole) {
    const short = whole - at;
    if (last?.voice?.mediaId !== narration.id || !stretch(last, short)) {
      if (short > AFTER_SEC) {
        problems.push(
          `the narration lasts ${round(whole)} seconds and is seen for ${round(at)}: add scenes for ${round(short)} seconds more, so that it is heard to its end`,
        );
      }
      fill();
    }
  } else if (last !== undefined) {
    const spoken = scenes.findLastIndex(
      (scene) => scene.voice?.mediaId === narration.id || speaksItself(scene),
    );
    const rest = scenes.slice(spoken + 1).reduce((sum, scene) => sum + lasts(scene), 0);
    if (rest > GOES_ON_SEC) {
      problems.push(
        `the video lasts ${round(over)} seconds and nothing is said in its last ${round(rest)}: end it soon after the narration`,
      );
    }
  }
  return { cut: { ...cut, scenes }, problems };

  /** Goes on with shots the cut does not show, the better ones first, and then with them all again. */
  function fill(): void {
    const used = scenes.map(({ mediaId, inSec, outSec }) => ({ mediaId, inSec, outSec }));
    const worth = (shot: LogShot): number =>
      (shot.use === "strong" ? 2 : shot.use === "weak" ? -2 : 0) - shot.flags.length;
    const pieces = [...log.shots]
      .sort((a, b) => worth(b) - worth(a) || a.no - b.no)
      .flatMap((shot) => {
        if (shot.kind === "image") return [{ shot, from: 0, to: FILLING_SEC }];
        const parts: { shot: LogShot; from: number; to: number }[] = [];
        for (
          let from = shot.inSec;
          shot.outSec - from >= LEAST_FILLING_SEC || from === shot.inSec;
          from += FILLING_SEC
        ) {
          parts.push({ shot, from, to: Math.min(shot.outSec, from + FILLING_SEC) });
        }
        return parts;
      });
    const free = pieces.filter(
      ({ shot, from, to }) =>
        !used.some(
          (one) =>
            one.mediaId === shot.mediaId &&
            (shot.kind === "image" || (one.inSec < to - 0.2 && one.outSec > from + 0.2)),
        ),
    );
    const names = new Set(scenes.map(({ id }) => id));
    let no = scenes.length;
    const queue = [...free];
    while (at < whole - frame) {
      if (queue.length === 0) queue.push(...pieces);
      const piece = queue.shift();
      if (piece === undefined) return;
      const length = Math.min(piece.to - piece.from, Math.max(1, whole - at));
      do no += 1;
      while (names.has(`s${no}`));
      const scene = opts.scene(piece.shot, round(piece.from), round(piece.from + length), `s${no}`);
      scene.voice = { mediaId: narration.id, inSec: round(at) };
      scene.sound = "off";
      if (opts.gainDb !== 0) scene.gainDb = opts.gainDb;
      scenes.push(scene);
      at += lasts(scene);
    }
  }
}
