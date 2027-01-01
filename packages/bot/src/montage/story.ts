import {
  type Cut,
  countGraphemes,
  cutSec,
  type Focus,
  type MediaItem,
  readingSec,
  type Scene,
  type SceneText,
  type SceneTextRules,
  type SizeId,
  sceneTextTimes,
  type TemplateManifest,
  type Tone,
} from "@relspot/core";
import type { Draft } from "../claude/schemas.ts";
import { buildJobSpec } from "../draft.ts";
import { saysIt, unfounded } from "./facts.ts";
import { clock, type LogFile, type LogShot, SHAKY, type ShotLog, saidIn } from "./log.ts";
import { layNarration, narrationIn, narrationSec } from "./narration.ts";
import type { RawScene, RawStory } from "./schemas.ts";
import { LEAST_SCENE_SEC, snap, takeAt } from "./snap.ts";

/** What a cut has to keep to, and what its words are checked against beside what is said. */
export interface CutRules {
  catalog: Map<string, TemplateManifest>;
  defaultSizes: SizeId[];
  /** The longest the video may be, where that is limited. */
  maxSec?: number;
  /** The length the editor asked for; 0 or nothing when they named none. */
  askedSec?: number;
  /** What is written in, where that is not the language of the story. */
  language?: string | null;
  /** Everything the team wrote: the request's text, and what was asked for since. */
  editorText: string;
}

/**
 * A cut, and what is wrong with the story it was made from. What is wrong was left out of
 * the cut, so it can be made as it is; a story with nothing to make a cut from has none.
 * `missed`: it lasts `sec`, which is not the length that was asked for.
 */
export type MadeCut = {
  problems: string[];
  why?: CutFault | undefined;
  missed?: { askedSec: number; sec: number };
} & ({ ok: true; cut: Cut; draft: Draft; story: RawStory } | { ok: false });

/**
 * What keeps a story from being the video it asks for, where an editor can put it right: a
 * shot with a number that is not there, more seconds than a video may last, nothing to show,
 * or more than the disk has room to put together.
 */
export type CutFault = "no_shot" | "too_long" | "nothing_left" | "no_room";

/** The name of the cut in a request's job: no file of the request is called so. */
export const CUT_ID = "cut";

const LEAST_CUT_SEC = 3;
/** So far from a length that was asked for a video may be: as whole sentences fall, by seconds and by share. */
const NEAR = { sec: 4, share: 0.15 };
/** The points a scene may be followed by. */
const MOST_FOCUS = 8;
const PICTURE_SEC = { usual: 3, least: 1, most: 12 };
/** Where the sound of footage is brought to, and where music lies under it. */
const SPEECH_LUFS = -18;
const MUSIC_LUFS = -24;
/** A file this quiet holds no speech: it is not made loud, for that would be noise. */
const HUSHED_LUFS = -42;
/** A point that moves less than this across the picture is held. */
const HELD = 0.08;
/** Under this much of the time a text needs to be read, it is left out. */
const READABLE = 0.7;

const round = (value: number, by = 1000): number => Math.round(value * by) / by;
const clamp = (value: number, from: number, to: number): number => Math.min(to, Math.max(from, value));
const tidy = (text: string): string => text.replace(/\s+/g, " ").trim();
const middle = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (sorted.length - 1) / 2;
  return ((sorted[Math.floor(at)] ?? 1) + (sorted[Math.ceil(at)] ?? 1)) / 2;
};

/** The frames a second most of the footage has. It is the whole log's, so that no change of the cut changes it. */
function fpsOf(log: ShotLog): Cut["fps"] {
  const time = new Map<string, number>();
  for (const { fps, durationSec } of log.files) {
    if (fps !== undefined) {
      const key = `${fps.num}/${fps.den}`;
      time.set(key, (time.get(key) ?? 0) + durationSec);
    }
  }
  const [most] = [...time].sort((a, b) => b[1] - a[1]);
  if (most === undefined) return { num: 30, den: 1 };
  const [num, den] = most[0].split("/").map(Number) as [number, number];
  let by = den;
  while (num / by > 60.5) by *= 2;
  return num / by < 23 ? { num: 25, den: 1 } : { num, den: by };
}

/** The light and colour the scenes are brought towards: the middle of the good shots. */
function commonTone(log: ShotLog): { luma: number; red: number; blue: number } {
  const good = log.shots.filter((shot) => !shot.flags.includes("dark"));
  const of = good.length > 0 ? good : log.shots;
  return {
    luma: middle(of.map(({ tone }) => tone.luma)),
    red: middle(of.map(({ tone }) => tone.red / Math.max(0.01, tone.green))),
    blue: middle(of.map(({ tone }) => tone.blue / Math.max(0.01, tone.green))),
  };
}

/** Half the way to the common light and colour, and never far: footage stays what it is. */
function toneOf(shot: LogShot, common: ReturnType<typeof commonTone>): Tone | undefined {
  const { luma, red, green, blue } = shot.tone;
  const near = (value: number): number => clamp(value, 0.02, 0.98);
  const half = (full: number, least: number, most: number): number =>
    round(clamp(Math.sqrt(full), least, most), 100);
  const tone = {
    // A dark shot is a night, more often than a mistake.
    gamma: half(
      Math.log(near(luma)) / Math.log(near(common.luma)),
      0.85,
      shot.flags.includes("dark") ? 1.15 : 1.3,
    ),
    red: half((common.red * Math.max(0.01, green)) / Math.max(0.01, red), 0.9, 1.12),
    blue: half((common.blue * Math.max(0.01, green)) / Math.max(0.01, blue), 0.9, 1.12),
    saturation: 1,
  };
  const plain = [tone.gamma, tone.red, tone.blue].every((value) => Math.abs(value - 1) < 0.025);
  return plain ? undefined : tone;
}

const gainOf = (file: LogFile | undefined, target: number): number => {
  const loudness = file?.loudness ?? null;
  if (loudness === null) return 0;
  return round(clamp(target - loudness, -20, loudness < HUSHED_LUFS ? 6 : 15), 10);
};

/** What of a shot's points to keep in view holds for a stretch of it. */
function focusOf(points: readonly Focus[] | undefined, from: number, to: number): Focus[] | undefined {
  if (points === undefined || points.length === 0) return undefined;
  const at = (sec: number): Focus => {
    const after = points.findIndex((point) => point.at >= sec);
    const b = points[after < 0 ? points.length - 1 : after] as Focus;
    const a = points[after <= 0 ? (after < 0 ? points.length - 1 : 0) : after - 1] as Focus;
    const part = b.at > a.at ? clamp((sec - a.at) / (b.at - a.at), 0, 1) : 0;
    return { at: round(sec), x: round(a.x + (b.x - a.x) * part), y: round(a.y + (b.y - a.y) * part) };
  };
  const path = [
    at(from),
    ...points.filter((point) => point.at > from && point.at < to).map((point) => at(point.at)),
    at(to),
  ];
  const mean = (of: (point: Focus) => number): number =>
    round(path.reduce((sum, point) => sum + of(point), 0) / path.length);
  const x = mean((point) => point.x);
  const y = mean((point) => point.y);
  const held = path.every((point) => Math.abs(point.x - x) < HELD && Math.abs(point.y - y) < HELD);
  return held ? [{ at: round(from), x, y }] : thinned(path);
}

/** The same path by as few points as a scene may have: the one the line misses least without goes first. */
function thinned(path: readonly Focus[]): Focus[] {
  const points = [...path];
  while (points.length > MOST_FOCUS) {
    const missed = points.slice(1, -1).map((point, index) => {
      const [a, b] = [points[index], points[index + 2]] as [Focus, Focus];
      const part = b.at > a.at ? (point.at - a.at) / (b.at - a.at) : 0;
      return Math.hypot(a.x + (b.x - a.x) * part - point.x, a.y + (b.y - a.y) * part - point.y);
    });
    points.splice(missed.indexOf(Math.min(...missed)) + 1, 1);
  }
  return points;
}

/** Everything that may be written on the screen: what the team wrote, and what is said. */
const materialOf = (log: ShotLog, editorText: string): string =>
  [
    editorText,
    log.notes,
    ...log.files.map((file) => (file.said ?? []).map((line) => line.text).join(" ")),
  ].join("\n\n");

const unfoundedSaid = (where: string, text: string, material: string): string[] => {
  const { figures, quotes } = unfounded(text, material);
  return [
    ...figures.map(
      (figure) =>
        `${where}: the figure ${figure} is neither in the team's text nor in what is said; write only figures the material gives`,
    ),
    ...quotes.map(
      (words) => `${where}: "${words}" stands as a quote and is not word for word in the material`,
    ),
  ];
};

/** A scene's text as it may be shown, or what is wrong with it. */
function textOf(
  raw: RawScene["text"],
  rules: SceneTextRules,
  material: string,
  where: string,
): { text?: SceneText; problems: string[] } {
  const quote = raw.kind === "quote";
  const text = tidy(quote ? raw.text.replace(/^[\s«“"]+|[\s»”"]+$/g, "") : raw.text);
  const detail = tidy(raw.detail);
  if (raw.kind === "none" || text === "") return { problems: [] };
  const problems: string[] = [];
  if (!rules.kinds.includes(raw.kind)) {
    problems.push(`${where}: this template shows texts of the kinds ${rules.kinds.join(", ")} only`);
  }
  if (countGraphemes(text) > rules.maxChars) {
    problems.push(`${where}: its text has ${countGraphemes(text)} characters and may have ${rules.maxChars}`);
  }
  if (countGraphemes(detail) > rules.detailMaxChars) {
    problems.push(
      `${where}: its detail has ${countGraphemes(detail)} characters and may have ${rules.detailMaxChars}`,
    );
  }
  problems.push(...unfoundedSaid(where, `${text}\n${detail}`, material));
  if (quote && !saysIt(material, text)) {
    problems.push(
      `${where}: the quote "${text}" is not in the material word for word; copy it exactly or write no quote`,
    );
  }
  if (problems.length > 0) return { problems };
  return { text: { kind: raw.kind, text, ...(detail === "" ? {} : { detail }) }, problems };
}

/** The files as a job names them, for the checks a job goes through. */
const standIns = (log: ShotLog): MediaItem[] =>
  log.files.map(({ id, kind }) => ({
    id,
    kind,
    file: `${id}.${kind === "image" ? "jpg" : kind === "video" ? "mp4" : "mp3"}`,
  }));

/**
 * Makes the cut a story describes. The model names shots, seconds and words; everything
 * that can be measured is decided here: that the footage is there, where exactly to cut,
 * how loud and how light each scene is, what the crop keeps in view. What may stand on
 * the screen is checked against the material.
 */
export function toCut(story: RawStory, log: ShotLog, rules: CutRules): MadeCut {
  const problems: string[] = [];
  let why: CutFault | undefined;
  const files = new Map(log.files.map((file) => [file.id, file]));
  const shots = new Map(log.shots.map((shot) => [shot.no, shot]));
  const manifest = rules.catalog.get(story.templateId);
  const material = materialOf(log, rules.editorText);
  const common = commonTone(log);
  const scenes: Scene[] = [];
  const narration = narrationIn(log);

  story.scenes.forEach((told, index) => {
    // Where the narration is heard is counted below, whatever the model wrote.
    const narrated = narration !== undefined && told.voice.file === narration.id;
    const raw: RawScene = narrated ? { ...told, voice: { file: "", fromSec: 0 }, sound: "low" } : told;
    const where = `scene ${index + 1}`;
    const shot = shots.get(raw.shot);
    if (shot === undefined) {
      problems.push(
        `${where}: there is no shot ${raw.shot}; the shots are numbered 1 to ${log.shots.length}`,
      );
      why = "no_shot";
      return;
    }
    const file = files.get(shot.mediaId);
    const still = shot.kind === "image";
    let inSec = 0;
    let outSec = clamp(raw.toSec - raw.fromSec, 0, PICTURE_SEC.most);
    if (still) {
      if (outSec < PICTURE_SEC.least) outSec = PICTURE_SEC.usual;
    } else {
      const take = takeAt(log, shot.mediaId, shot.inSec) ?? { from: shot.inSec, to: shot.outSec };
      const asked = raw.toSec - raw.fromSec;
      inSec = clamp(raw.fromSec, shot.inSec, shot.outSec);
      outSec = Math.min(raw.toSec, take.to);
      if (outSec - inSec < Math.max(LEAST_SCENE_SEC, asked / 2)) {
        problems.push(
          `${where}: seconds ${raw.fromSec} to ${raw.toSec} are not in shot ${shot.no}, which runs from ${shot.inSec} to ${shot.outSec} of ${shot.mediaId}`,
        );
        // The shot is the one that was meant, and as much of it as was asked for.
        inSec = shot.inSec;
        outSec = Math.min(shot.outSec, inSec + Math.max(2, asked));
      }
    }

    const speed = raw.speed > 0 ? round(clamp(raw.speed, 0.25, 8), 100) : 1;
    const voiced = raw.voice.file === "" ? undefined : files.get(raw.voice.file);
    if (
      raw.voice.file !== "" &&
      (voiced === undefined || !voiced.hasAudio || raw.voice.fromSec >= voiced.durationSec)
    ) {
      problems.push(
        `${where}: nothing can be heard of ${raw.voice.file} from second ${raw.voice.fromSec} on; name a file with sound and a second inside it`,
      );
    }
    const voice =
      voiced?.hasAudio &&
      raw.voice.fromSec < voiced.durationSec &&
      !(voiced.id === shot.mediaId && speed === 1 && Math.abs(raw.voice.fromSec - inSec) < 0.1)
        ? { mediaId: voiced.id, inSec: round(Math.max(0, raw.voice.fromSec)) }
        : undefined;
    const own = voiced !== undefined && voice === undefined ? "full" : raw.sound;
    // What is said cannot be sped up or slowed down.
    const garbled = speed !== 1 && own === "full" && saidIn(file, inSec, outSec).length > 0;
    const sound = still || file?.hasAudio !== true || garbled ? "off" : own;

    const room = manifest?.sceneTexts;
    const written: ReturnType<typeof textOf> =
      room === undefined ? { problems: [] } : textOf(raw.text, room, material, where);
    problems.push(...written.problems);
    const tone = toneOf(shot, common);
    const heard = voice === undefined ? (sound === "off" ? undefined : file) : voiced;
    const gainDb = gainOf(heard, SPEECH_LUFS);
    scenes.push({
      id: `s${index + 1}`,
      mediaId: shot.mediaId,
      inSec: round(inSec),
      outSec: round(outSec),
      ...(speed === 1 ? {} : { speed }),
      ...(raw.whole ? { whole: true } : {}),
      ...(raw.join === "dissolve" && scenes.length > 0 ? { join: "dissolve" as const } : {}),
      sound,
      ...(gainDb === 0 ? {} : { gainDb }),
      ...(voice === undefined ? {} : { voice }),
      ...(tone === undefined ? {} : { tone }),
      ...(!still && !raw.whole && shot.shake > SHAKY ? { steady: true } : {}),
      ...(written.text === undefined ? {} : { text: written.text }),
    });
  });

  const named = story.music.file === "" ? undefined : files.get(story.music.file);
  if (story.music.file !== "" && named?.kind !== "audio") {
    problems.push(`music: ${story.music.file} is not a sound file of the material`);
  }
  if (scenes.length === 0) {
    return {
      ok: false,
      problems: [...problems, "the video has no scene that can be made"],
      why: why ?? "nothing_left",
    };
  }
  const song = named?.kind === "audio" ? named : undefined;
  const level = story.music.level > 0 ? round(Math.min(1, story.music.level), 100) : 1;
  const songFrom = round(clamp(story.music.fromSec, 0, Math.max(0, (song?.durationSec ?? 0) - 1)));
  const snapped = snap(
    {
      id: CUT_ID,
      fps: fpsOf(log),
      scenes,
      ...(song === undefined
        ? {}
        : { music: { mediaId: song.id, inSec: songFrom, gainDb: gainOf(song, MUSIC_LUFS), level } }),
    },
    log,
  );
  const laid =
    narration === undefined
      ? undefined
      : layNarration(snapped, log, narration, {
          gainDb: gainOf(narration, SPEECH_LUFS),
          scene: (shot, inSec, outSec, id) => {
            const tone = toneOf(shot, common);
            return {
              ...{ id, mediaId: shot.mediaId, inSec, outSec },
              ...(shot.whole === true ? { whole: true } : {}),
              ...(tone === undefined ? {} : { tone }),
              ...(shot.kind === "video" && shot.whole !== true && shot.shake > SHAKY ? { steady: true } : {}),
            };
          },
        });
  const cut: Cut = laid === undefined ? snapped : { ...laid.cut, generatedVoice: true };
  problems.push(...(laid?.problems ?? []));
  for (const scene of cut.scenes) {
    const shot = log.shots.find(
      (one) => one.mediaId === scene.mediaId && scene.inSec >= one.inSec - 1e-3 && scene.inSec <= one.outSec,
    );
    // A scene that goes on into the next shot goes by the points of both.
    const points = log.shots.flatMap((one) => (one.mediaId === scene.mediaId ? (one.focus ?? []) : []));
    const near = points.filter(
      (point) => point.at >= (shot?.inSec ?? 0) - 1e-3 && point.at <= scene.outSec + 1,
    );
    const focus = focusOf(near.length > 0 ? near : shot?.focus, scene.inSec, scene.outSec);
    if (focus !== undefined) scene.focus = focus;
  }

  const total = cutSec(cut);
  // A narration was approved as it is: a video may always last as long as it does.
  const maxSec =
    rules.maxSec === undefined || narration === undefined
      ? rules.maxSec
      : Math.max(rules.maxSec, Math.ceil(narrationSec(narration)) + 1);
  if (maxSec !== undefined && total > maxSec + 0.5) {
    return {
      ok: false,
      problems: [
        ...problems,
        `the video lasts ${round(total, 10)} seconds and may last ${maxSec} seconds at most`,
      ],
      why: "too_long",
    };
  }
  if (total < LEAST_CUT_SEC) {
    return {
      ok: false,
      problems: [...problems, `the video lasts only ${round(total, 10)} seconds`],
      why: why ?? "nothing_left",
    };
  }
  // With a narration it is the narration that says how long.
  const askedSec = narration === undefined ? (rules.askedSec ?? 0) : 0;
  const missed =
    askedSec > 0 && Math.abs(total - askedSec) > Math.max(NEAR.sec, askedSec * NEAR.share)
      ? { askedSec, sec: total }
      : undefined;
  if (missed !== undefined) {
    problems.push(
      `the video lasts ${round(total, 10)} seconds and the editor asked for ${round(askedSec, 10)}: ${
        total < askedSec
          ? "add scenes that carry the story on, and let who speaks say more, as far as the material goes without repeating itself"
          : "take out the scenes that add least"
      }`,
    );
  }
  if (manifest?.sceneTexts !== undefined) {
    const times = new Map(sceneTextTimes(cut, manifest.sceneTexts, total).map((one) => [one.sceneId, one]));
    for (const scene of cut.scenes) {
      if (scene.text === undefined) continue;
      const time = times.get(scene.id);
      const needs = readingSec(scene.text);
      if (time !== undefined && time.toSec - time.fromSec >= needs * READABLE) continue;
      const room = manifest.sceneTexts;
      problems.push(
        `scene ${scene.id.slice(1)}: its text needs ${round(needs, 10)} seconds to be read and has ${round(time === undefined ? 0 : time.toSec - time.fromSec, 10)}; texts of scenes stand between second ${room.fromSec} and ${round(Math.max(room.fromSec, total - room.untilSec), 10)} of this video, half of their time at least over their own scene`,
      );
      delete scene.text;
    }
  }

  const fields = story.fields.flatMap((entry) => {
    const wrong = unfoundedSaid(`field "${entry.key}"`, entry.value, material);
    if (wrong.length === 0) return [entry];
    problems.push(...wrong);
    return [];
  });
  const draft: Draft = {
    outcome: "proposal",
    question: null,
    language: story.language,
    templateId: story.templateId,
    sizes: story.sizes,
    fields,
    slideFields: [],
    placements: [],
    cut,
  };
  const built = buildJobSpec(draft, standIns(log), rules.catalog, {
    sizes: rules.defaultSizes,
    language: rules.language ?? null,
  });
  if (!built.ok) return { ok: false, problems: [...problems, ...built.problems] };
  const made = storyOf(story, cut, log, fields);
  return {
    ...{ ok: true, cut, story: made, draft: { ...draft, story: made }, problems, why },
    ...(missed === undefined ? {} : { missed }),
  };
}

/** The shot a second of a file is in. */
const shotAt = (log: ShotLog, mediaId: string, sec: number): LogShot | undefined =>
  log.shots.findLast((shot) => shot.mediaId === mediaId && shot.inSec <= sec + 1e-3);

/** The story as it was really cut, for the next time it is changed. */
function storyOf(story: RawStory, cut: Cut, log: ShotLog, fields: RawStory["fields"]): RawStory {
  return {
    ...story,
    title: tidy(story.title),
    summary: tidy(story.summary),
    fields,
    scenes: cut.scenes.map((scene) => ({
      shot: shotAt(log, scene.mediaId, scene.inSec)?.no ?? 0,
      fromSec: scene.inSec,
      toSec: scene.outSec,
      speed: scene.speed ?? 1,
      whole: scene.whole === true,
      join: scene.join ?? "cut",
      sound: scene.sound ?? "full",
      voice: { file: scene.voice?.mediaId ?? "", fromSec: scene.voice?.inSec ?? 0 },
      text: {
        kind: scene.text?.kind ?? "none",
        text: scene.text?.text ?? "",
        detail: scene.text?.detail ?? "",
      },
    })),
    music: {
      file: cut.music?.mediaId ?? "",
      fromSec: cut.music?.inSec ?? 0,
      level: cut.music?.level ?? 1,
    },
  };
}

/** The shot each scene of a cut is from, and what is seen in it. */
export const scenesOf = (cut: Cut, log: ShotLog): { shot: number; seen?: string }[] =>
  cut.scenes.map((scene) => {
    const shot = shotAt(log, scene.mediaId, scene.inSec);
    return { shot: shot?.no ?? 0, ...(shot?.seen === undefined ? {} : { seen: shot.seen }) };
  });

/** When each scene begins, and what it shows, by the numbers the editor knows them by. */
export function describeCut(cut: Cut, log: ShotLog): string {
  let at = 0;
  const frame = cut.fps.den / cut.fps.num;
  const lines = cut.scenes.map((scene, index) => {
    const from = at;
    at += Math.max(1, Math.round((scene.outSec - scene.inSec) / (scene.speed ?? 1) / frame)) * frame;
    const shot = shotAt(log, scene.mediaId, scene.inSec);
    const seen = shot?.seen === undefined ? "" : `: ${shot.seen}`;
    return `- scene ${index + 1}, ${clock(from)} to ${clock(at)}, shot ${shot?.no ?? "?"}${seen}`;
  });
  return `### When each scene is seen\n\n${lines.join("\n")}`;
}
