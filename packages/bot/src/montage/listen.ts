import { readFile } from "node:fs/promises";
import path from "node:path";
import type { StepResult } from "../claude/client.ts";
import type { StepUsage } from "../store/store.ts";
import type { TimedWord, Transcriber } from "../voice.ts";
import type { LogFile, Said, ShotLog } from "./log.ts";
import type { ListenInput } from "./prompts.ts";
import type { RawHeard } from "./schemas.ts";
import { speaks } from "./snap.ts";

/** A silence this long ends a sentence, and no sentence is longer than that. */
const SILENCE_SEC = 0.8;
const LONGEST_SEC = 10;
/** Parts of the sound that are written out at once. */
const AT_ONCE = 4;

/** Words with their times, as sentences. */
export function sentencesOf(words: readonly TimedWord[]): Said[] {
  const lines: Said[] = [];
  let open: Said | undefined;
  const close = (): void => {
    const text = open?.text.replace(/\s+/g, " ").trim() ?? "";
    if (open !== undefined && text !== "") lines.push({ ...open, text });
    open = undefined;
  };
  for (const word of words) {
    if (word.text.trim() === "") {
      if (open !== undefined) open.text += word.text;
      continue;
    }
    if (
      open !== undefined &&
      (open.speaker !== word.speaker ||
        word.from - open.toSec > SILENCE_SEC ||
        word.to - open.fromSec > LONGEST_SEC)
    ) {
      close();
    }
    open ??= { fromSec: word.from, toSec: word.to, speaker: word.speaker, text: "", words: [] };
    open.text += word.text;
    open.words?.push([word.text.trim(), word.from, word.to]);
    open.toSec = word.to;
    if (/[.!?؟…]["»”]?$/.test(word.text.trim())) close();
  }
  close();
  return lines;
}

export interface Ears {
  /** A speech service, whose times are exact. It is asked first. */
  transcriber?: Pick<Transcriber, "words">;
  /** A model that hears. */
  listen?: (input: ListenInput, signal?: AbortSignal) => Promise<StepResult<RawHeard>>;
  signal?: AbortSignal;
  onUsage?(usage: StepUsage[]): void;
  /** Told after each part: so many of so many are written out. */
  onProgress?(done: number, total: number): void;
  /** Told why a part was not heard. */
  onFailure?(error: unknown, part: string): void;
}

const round = (value: number): number => Math.round(value * 100) / 100;

/** ISO 639-3, which the speech service writes, as the tags the rest of the bot uses. */
const TAGS: Record<string, string> = {
  ara: "ar",
  eng: "en",
  tur: "tr",
  fra: "fr",
  heb: "he",
  deu: "de",
  spa: "es",
};

/** Sentences of one part, on the clock of the whole file. */
function placed(lines: readonly Said[], part: LogFile["speech"][number]): Said[] {
  const lasts = part.toSec - part.fromSec;
  return lines.flatMap((line): Said[] => {
    const text = line.text.replace(/\s+/g, " ").trim();
    const fromSec = Math.max(0, line.fromSec);
    const toSec = Math.min(lasts, line.toSec);
    if (text === "" || toSec <= fromSec) return [];
    const at = (sec: number): number => round(part.fromSec + Math.min(toSec, Math.max(fromSec, sec)));
    return [
      {
        fromSec: at(fromSec),
        toSec: at(toSec),
        speaker: line.speaker.trim() || "speaker 1",
        text,
        ...(line.words ? { words: line.words.map(([word, from, to]) => [word, at(from), at(to)]) } : {}),
      },
    ];
  });
}

/**
 * Writes out what is said in every file in which someone may speak. A file that could not
 * be heard stays as it is, named: a montage is made without its words.
 */
export async function hearAll(
  log: ShotLog,
  jobDir: string,
  ears: Ears,
): Promise<{ log: ShotLog; unheard: string[] }> {
  const { signal } = ears;
  const wanted = log.files.filter(
    (file) => speaks(file) && file.said === undefined && file.speech.length > 0,
  );
  const parts = wanted.flatMap((file) => file.speech.map((part) => ({ file, part })));
  const heard = new Map<object, { language: string | undefined; lines: Said[] }>();
  let done = 0;

  const hear = async ({ part }: (typeof parts)[number]): Promise<void> => {
    signal?.throwIfAborted();
    const file = path.join(jobDir, part.file);
    if (ears.transcriber !== undefined) {
      try {
        const { language, words } = await ears.transcriber.words(file, "audio/mpeg", signal);
        heard.set(part, {
          language: language === null ? undefined : (TAGS[language] ?? language),
          lines: placed(sentencesOf(words), part),
        });
        return;
      } catch (error) {
        signal?.throwIfAborted();
        ears.onFailure?.(error, part.file);
      }
    }
    if (ears.listen === undefined) return;
    try {
      const sound = { type: "audio", mime: "audio/mp3", base64: await readFile(file, "base64") } as const;
      const { output, usage } = await ears.listen({ sound, durationSec: part.toSec - part.fromSec }, signal);
      ears.onUsage?.(usage);
      heard.set(part, { language: output.language.trim() || undefined, lines: placed(output.lines, part) });
    } catch (error) {
      signal?.throwIfAborted();
      ears.onFailure?.(error, part.file);
    }
  };

  const queue = [...parts];
  await Promise.all(
    Array.from({ length: Math.min(AT_ONCE, queue.length) }, async () => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        await hear(next);
        done += 1;
        ears.onProgress?.(done, parts.length);
      }
    }),
  );

  const unheard: string[] = [];
  const files = log.files.map((file): LogFile => {
    if (!wanted.includes(file)) return file;
    const found = file.speech.map((part) => heard.get(part));
    if (found.some((one) => one === undefined)) unheard.push(file.id);
    if (found.every((one) => one === undefined)) return file;
    const language = found.find((one) => one?.language !== undefined && one.lines.length > 0)?.language;
    return {
      ...file,
      said: found.flatMap((one) => one?.lines ?? []).sort((a, b) => a.fromSec - b.fromSec),
      ...(language === undefined ? {} : { language }),
    };
  });
  return { log: { ...log, files }, unheard };
}
