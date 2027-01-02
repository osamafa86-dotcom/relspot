import type { Scouting, Shot } from "@relspot/renderer";
import { buildLog, type LogFile, type Said, type ShotLog } from "../../src/montage/log.ts";
import type { RawScene, RawStory } from "../../src/montage/schemas.ts";
import { shotOf } from "./fake-renderer.ts";

type Clip = Extract<Scouting, { kind: "video" }>;
type Sound = Extract<Scouting, { kind: "audio" }>;

/** A clip as scouting reports it, in shots of these edges. */
export const clip = (id: string, edges: number[], over: Partial<Clip> = {}): Clip => ({
  id,
  ok: true,
  kind: "video",
  width: 1920,
  height: 1080,
  durationSec: edges.at(-1) ?? 0,
  hasAudio: true,
  fps: { num: 30, den: 1 },
  shots: edges.slice(1).map((to, index): Shot => shotOf(id, index + 1, edges[index] as number, to)),
  pauses: [],
  loudness: -20,
  speech: [{ file: `work/scout/${id}-speech-1.mp3`, fromSec: 0, toSec: edges.at(-1) ?? 0 }],
  ...over,
});

export const picture = (id: string): Scouting => ({
  id,
  ok: true,
  kind: "image",
  width: 1200,
  height: 900,
  shots: [{ ...shotOf(id, 1, 0, 0), motion: 0, shake: 0 }],
});

export const music = (id: string, everySec: number, over: Partial<Sound> = {}): Sound => ({
  id,
  ok: true,
  kind: "audio",
  durationSec: 60,
  beats: Array.from({ length: Math.floor(60 / everySec) }, (_, i) => i * everySec),
  pulse: 0.7,
  pauses: [],
  loudness: -10,
  speech: [],
  ...over,
});

/** A log of these files, with what is said in some of them. */
export function logOf(files: Scouting[], said: Record<string, Said[]> = {}, notes = ""): ShotLog {
  const log = buildLog(files, new Map(), notes);
  return {
    ...log,
    files: log.files.map((file): LogFile => {
      const lines = said[file.id];
      return lines === undefined ? file : { ...file, said: lines };
    }),
  };
}

export const rawScene = (
  shot: number,
  fromSec: number,
  toSec: number,
  over: Partial<RawScene> = {},
): RawScene => ({
  shot,
  fromSec,
  toSec,
  speed: 1,
  whole: false,
  join: "cut",
  sound: "full",
  voice: { file: "", fromSec: 0 },
  text: { kind: "none", text: "", detail: "" },
  ...over,
});

export const rawStory = (scenes: RawScene[], over: Partial<RawStory> = {}): RawStory => ({
  title: "من السوق",
  summary: "تبدأ بالسوق ثم تنتقل إلى المتحدث.",
  language: "ar",
  templateId: "news",
  sizes: [],
  fields: [
    { key: "headline", value: "السوق يعود إلى الحياة" },
    { key: "highlight", value: "بعد أشهر من الإغلاق" },
  ],
  scenes,
  music: { file: "", fromSec: 0, level: 1 },
  ...over,
});
