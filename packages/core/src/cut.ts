import { z } from "zod";
import { countGraphemes } from "./fields.ts";
import type { Film } from "./motion.ts";

/** Where the eye goes, at a moment of the source: 0..1 from the left and from the top. */
export interface Focus {
  /** Seconds from the start of the source, not of the scene. */
  at: number;
  x: number;
  y: number;
}

export const SCENE_TEXT_KINDS = ["statement", "label", "number", "quote"] as const;
/** A sentence; a place or a name; a large number with what it counts; words someone said. */
export type SceneTextKind = (typeof SCENE_TEXT_KINDS)[number];

export interface SceneText {
  kind: SceneTextKind;
  text: string;
  /** What the number counts, who said the quote, what the person named is. */
  detail?: string | undefined;
}

/** A correction of a shot's light and colour, small by design. 1 everywhere changes nothing. */
export interface Tone {
  gamma: number;
  red: number;
  blue: number;
  saturation: number;
}

/** One stretch of one file, as it is shown. */
export interface Scene {
  id: string;
  mediaId: string;
  /** The stretch of the source. For a picture, from 0 to how long it is shown. */
  inSec: number;
  outSec: number;
  speed?: number | undefined;
  /** What the crop keeps in view. None: the centre. */
  focus?: Focus[] | undefined;
  /** Shown whole on a blurred copy of itself, for what a crop would spoil: a document, a screen. */
  whole?: boolean | undefined;
  /** How it begins: on a cut, or dissolving out of the scene before it. */
  join?: "cut" | "dissolve" | undefined;
  sound?: "full" | "low" | "off" | undefined;
  gainDb?: number | undefined;
  /** What is heard instead of the scene's own sound: this file, from this second on. */
  voice?: { mediaId: string; inSec: number } | undefined;
  tone?: Tone | undefined;
  /** Shaking is taken out. */
  steady?: boolean | undefined;
  text?: SceneText | undefined;
}

/** A video cut from several files: a clip that is made before it is used as one. */
export interface Cut {
  id: string;
  fps: { num: number; den: number };
  scenes: Scene[];
  /**
   * Instead of scenes: so many seconds of nothing, for a design that moves without a picture.
   * The template sees an empty slot, and draws its own ground.
   */
  blankSec?: number | undefined;
  /** It was made as long as the design over it plays: nothing of the design comes after it. */
  whole?: true | undefined;
  /**
   * Music under all of it. `gainDb` brings the file to its usual place under speech and
   * footage, and `level`, 0..1, is how much of that is wanted.
   */
  music?:
    | {
        mediaId: string;
        inSec?: number | undefined;
        gainDb?: number | undefined;
        level?: number | undefined;
      }
    | undefined;
  /** A voice in it was made by a machine: every viewer is told so for as long as it runs. */
  generatedVoice?: boolean | undefined;
}

/**
 * How long a scene dissolves out of the one before it. What is seen of that one meanwhile is
 * what its file holds after its end, so that much is left free there.
 */
export const DISSOLVE_SEC = 0.5;

const id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "must be a short lowercase id like s1 or cut-2");
const unit = z.number().min(0).max(1);
const second = z.number().min(0).max(36_000);
const gain = z.number().min(-40).max(40);
const correction = z.number().min(0.5).max(2);

export const sceneTextSchema = z.strictObject({
  kind: z.enum(SCENE_TEXT_KINDS),
  text: z.string().min(1).max(400),
  detail: z.string().min(1).max(200).optional(),
});
const sceneSchema = z.strictObject({
  id,
  mediaId: z.string().min(1),
  inSec: second,
  outSec: second,
  speed: z.number().min(0.25).max(8).optional(),
  focus: z
    .array(z.strictObject({ at: second, x: unit, y: unit }))
    .max(8)
    .optional(),
  whole: z.boolean().optional(),
  join: z.enum(["cut", "dissolve"]).optional(),
  sound: z.enum(["full", "low", "off"]).optional(),
  gainDb: gain.optional(),
  voice: z.strictObject({ mediaId: z.string().min(1), inSec: second }).optional(),
  tone: z
    .strictObject({ gamma: correction, red: correction, blue: correction, saturation: correction })
    .optional(),
  steady: z.boolean().optional(),
  text: sceneTextSchema.optional(),
});
export const cutSchema = z.strictObject({
  id,
  fps: z.strictObject({ num: z.number().int().positive(), den: z.number().int().positive() }),
  scenes: z.array(sceneSchema).max(5000),
  blankSec: z.number().positive().max(60).optional(),
  whole: z.literal(true).optional(),
  music: z
    .strictObject({
      mediaId: z.string().min(1),
      inSec: second.optional(),
      gainDb: gain.optional(),
      level: unit.optional(),
    })
    .optional(),
  generatedVoice: z.boolean().optional(),
});

/**
 * The clip a template plays over when it moves by itself: the picture, held and moved in on
 * slowly, or nothing at all.
 */
export function aloneCut(
  id: string,
  sec: number,
  picture?: Pick<Scene, "mediaId" | "whole"> & {
    focusX?: number | undefined;
    focusY?: number | undefined;
    /** It is a clip of so many seconds: it is played slower where the design plays longer. */
    clipSec?: number | undefined;
  },
  /** For a template that draws its videos whole: its own rate, and a cut as long as it plays. */
  film?: Film,
): Cut {
  const made = {
    id,
    fps: { num: film?.fps ?? 30, den: 1 },
    ...(film === undefined ? {} : { whole: true as const }),
  };
  if (picture === undefined) return { ...made, scenes: [], blankSec: sec };
  const { mediaId, whole, focusX: x = 0.5, focusY: y = 0.5, clipSec = sec } = picture;
  const seen = whole === true ? { whole } : { focus: [{ at: 0, x, y }] };
  const slow = clipSec < sec ? { speed: clipSec / sec } : {};
  return {
    ...made,
    scenes: [{ id: "s1", mediaId, inSec: 0, outSec: Math.min(sec, clipSec), ...slow, ...seen }],
  };
}

/** How long a scene takes before it is counted in frames. */
export const sceneSec = (scene: Pick<Scene, "inSec" | "outSec" | "speed">): number =>
  (scene.outSec - scene.inSec) / (scene.speed ?? 1);

/** The frames a scene takes. Its own length decides, so a change elsewhere leaves it as it is. */
export const sceneFrames = (scene: Scene, fps: Cut["fps"]): number =>
  Math.max(1, Math.round((sceneSec(scene) * fps.num) / fps.den));

export const cutFrames = (cut: Cut): number =>
  cut.blankSec === undefined
    ? cut.scenes.reduce((sum, scene) => sum + sceneFrames(scene, cut.fps), 0)
    : Math.max(1, Math.round((cut.blankSec * cut.fps.num) / cut.fps.den));

/** How long the whole is: the time of its frames. */
export const cutSec = (cut: Cut): number => (cutFrames(cut) * cut.fps.den) / cut.fps.num;

/** When each scene begins in the finished video. */
export function sceneStarts(cut: Cut): number[] {
  let frames = 0;
  return cut.scenes.map((scene) => {
    const at = (frames * cut.fps.den) / cut.fps.num;
    frames += sceneFrames(scene, cut.fps);
    return at;
  });
}

/** The files a cut is made from, each once, in the order they are met. */
export function cutMedia(cut: Cut): string[] {
  const ids = cut.scenes.flatMap((scene) => [
    scene.mediaId,
    ...(scene.voice === undefined ? [] : [scene.voice.mediaId]),
  ]);
  return [...new Set([...ids, ...(cut.music === undefined ? [] : [cut.music.mediaId])])];
}

/** Everything wrong with a cut, one sentence each. What the files hold is not known here. */
export function cutIssues(cut: Cut, media: readonly { id: string; kind: string }[]): string[] {
  const issues: string[] = [];
  const kindOf = new Map(media.map((item) => [item.id, item.kind]));
  if (cut.scenes.length === 0 && cut.blankSec === undefined) issues.push("a cut needs at least one scene");
  if (cut.scenes.length > 0 && cut.blankSec !== undefined) issues.push("a blank cut has no scenes");
  const seen = new Set<string>();
  for (const scene of cut.scenes) {
    const say = (what: string): void => void issues.push(`scene ${scene.id}: ${what}`);
    if (seen.has(scene.id)) say("the id is used by more than one scene");
    seen.add(scene.id);
    const kind = kindOf.get(scene.mediaId);
    if (kind === undefined) say(`no media with id ${scene.mediaId}`);
    else if (kind === "audio") say(`${scene.mediaId} has no picture`);
    if (scene.outSec <= scene.inSec) say("ends before it begins");
    if (scene.focus?.some((point) => point.at < scene.inSec - 1e-6 || point.at > scene.outSec + 1e-6)) {
      say("a focus lies outside the scene");
    }
    if (scene.voice !== undefined) {
      const voice = kindOf.get(scene.voice.mediaId);
      if (voice === undefined) say(`no media with id ${scene.voice.mediaId}`);
      else if (voice === "image") say(`the voice of ${scene.voice.mediaId} cannot be heard: it is a picture`);
    }
  }
  if (cut.music !== undefined) {
    const kind = kindOf.get(cut.music.mediaId);
    if (kind === undefined) issues.push(`music: no media with id ${cut.music.mediaId}`);
    else if (kind === "image") issues.push(`music: ${cut.music.mediaId} is a picture`);
  }
  return issues;
}

/** Where a template has room for the texts of scenes, and what it takes there. */
export interface SceneTextRules {
  kinds: readonly SceneTextKind[];
  /** The first second they may stand at, and how long before the end the last has to be gone. */
  fromSec: number;
  untilSec: number;
  maxChars: number;
  detailMaxChars: number;
}

export interface SceneTextTime {
  sceneId: string;
  text: SceneText;
  fromSec: number;
  toSec: number;
}

/** A text on the screen for less than this is a flicker. */
const LEAST_SEC = 1.2;
/** What a reader needs: a moment to notice, then this many characters a second. */
const NOTICE_SEC = 0.9;
const CHARS_PER_SEC = 15;

/** How long a text has to stand to be read. */
export const readingSec = (text: SceneText): number =>
  Math.max(1.8, NOTICE_SEC + countGraphemes(`${text.text}${text.detail ?? ""}`) / CHARS_PER_SEC);

/**
 * When each scene's text comes and goes, in a video `durationSec` long: with its scene,
 * inside the time the template leaves, and on over following scenes without a text of
 * their own until it can be read. One with too little time left is left out, and so is
 * one that would stand over other scenes for most of its time: it would be read as theirs.
 */
export function sceneTextTimes(cut: Cut, rules: SceneTextRules, durationSec: number): SceneTextTime[] {
  const starts = sceneStarts(cut);
  const total = cutSec(cut);
  const last = Math.min(total, durationSec - rules.untilSec);
  const times: SceneTextTime[] = [];
  cut.scenes.forEach((scene, index) => {
    if (scene.text === undefined) return;
    const fromSec = Math.max(starts[index] as number, rules.fromSec);
    const ownEnd = starts[index + 1] ?? total;
    const following = cut.scenes.findIndex((later, at) => at > index && later.text !== undefined);
    const room = following < 0 ? total : (starts[following] as number);
    const toSec = Math.min(last, room, Math.max(ownEnd, fromSec + readingSec(scene.text)));
    if (toSec - fromSec < LEAST_SEC || ownEnd - fromSec < (toSec - fromSec) / 2) return;
    times.push({ sceneId: scene.id, text: scene.text, fromSec, toSec });
  });
  return times;
}
