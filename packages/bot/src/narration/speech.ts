import type { BotConfig } from "../config.ts";
import { reasonOf, VoiceError } from "../voice.ts";
import type { Piece } from "./pronounce.ts";

/** One piece of the script, and when it is heard. */
export interface TimedPiece {
  written: string;
  from: number;
  to: number;
}

export interface Spoken {
  /** An MP3. */
  sound: Buffer;
  durationSec: number;
  /** The words of the script with their times. */
  words: TimedPiece[];
}

/** Reads a text aloud in one of the voices of the team's account. */
export interface Speaker {
  speak(voiceId: string, pieces: readonly Piece[], signal?: AbortSignal): Promise<Spoken>;
  /**
   * Whether the key may speak at all, found out without making a sound: a voice is asked for
   * that nobody has. Throws what the service said otherwise.
   */
  mayBeUsed(): Promise<void>;
}

const FORMAT = "mp3_44100_128";
const BYTES_PER_SEC = 128_000 / 8;
const NOBODY = "relspotdoctorcheck00";

interface Alignment {
  characters: string[];
  character_start_times_seconds: number[];
  character_end_times_seconds: number[];
}

/**
 * ElevenLabs' text to speech. The words of the script get their times from the service,
 * which says when each character of the spoken text begins and ends.
 */
export function createSpeaker(opts: {
  apiKey: string;
  settings: BotConfig["voice"];
  fetch?: typeof fetch;
}): Speaker {
  const send = opts.fetch ?? fetch;
  const { speechModel, speechTimeoutMs } = opts.settings;
  const base = `${opts.settings.baseUrl.replace(/\/+$/, "")}/v1/text-to-speech`;
  const clean = (text: string): string =>
    (opts.apiKey === "" ? text : text.replaceAll(opts.apiKey, "***")).slice(0, 200);

  const ask = async (voiceId: string, text: string, given?: AbortSignal): Promise<unknown> => {
    const time = AbortSignal.timeout(speechTimeoutMs);
    const signal = given === undefined ? time : AbortSignal.any([time, given]);
    let response: Response;
    let body: unknown;
    try {
      response = await send(
        `${base}/${encodeURIComponent(voiceId)}/with-timestamps?output_format=${FORMAT}`,
        {
          method: "POST",
          headers: { "xi-api-key": opts.apiKey, "content-type": "application/json" },
          body: JSON.stringify({ text, model_id: speechModel }),
          signal,
        },
      );
      body = await response.json().catch(() => undefined);
    } catch (error) {
      given?.throwIfAborted();
      const why = clean(error instanceof Error ? error.message : String(error));
      throw new VoiceError(
        "unavailable",
        time.aborted
          ? `the speech service did not answer within ${speechTimeoutMs} ms`
          : `the speech service could not be reached (${why})`,
      );
    }
    if (response.ok) return body;
    const { status } = response;
    const reason = clean(reasonOf(body));
    const said = reason === "" ? "" : `: ${reason}`;
    if (status === 401 || status === 403) {
      throw new VoiceError("auth", `the key may not speak (${status})${said}`, status);
    }
    if (status === 429 || status >= 500) {
      throw new VoiceError("unavailable", `the speech service answered ${status}${said}`, status);
    }
    throw new VoiceError("refused", `the speech service refused the text (${status})${said}`, status);
  };

  return {
    async speak(voiceId, pieces, signal) {
      const body = (await ask(voiceId, pieces.map(({ spoken }) => spoken).join(""), signal)) as
        | { audio_base64?: unknown; alignment?: Alignment | null }
        | undefined;
      if (typeof body?.audio_base64 !== "string" || body.audio_base64 === "") {
        throw new VoiceError("unavailable", "the speech service answered without a sound");
      }
      const sound = Buffer.from(body.audio_base64, "base64");
      const durationSec = Math.round((sound.length / BYTES_PER_SEC) * 100) / 100;
      return { sound, durationSec, words: timed(pieces, body.alignment ?? undefined, durationSec) };
    },
    async mayBeUsed() {
      try {
        await ask(NOBODY, "a");
      } catch (error) {
        // It knew the key and went on to look for the voice.
        if (error instanceof VoiceError && error.code === "refused") return;
        throw error;
      }
    },
  };
}

/** The words of the script, each with its time; by their length where the service gave none. */
function timed(
  pieces: readonly Piece[],
  alignment: Alignment | undefined,
  durationSec: number,
): TimedPiece[] {
  const spoken = pieces.map((piece) => piece.spoken).join("");
  const signs = [...spoken];
  const given =
    alignment !== undefined &&
    alignment.characters?.join("") === spoken &&
    alignment.character_start_times_seconds?.length === alignment.characters.length &&
    alignment.character_end_times_seconds?.length === alignment.characters.length
      ? alignment
      : undefined;
  // By UTF-16 place, which is what the pieces are cut by.
  const starts: number[] = [];
  const ends: number[] = [];
  (given?.characters ?? signs).forEach((sign, index, all) => {
    const from = given?.character_start_times_seconds[index] ?? (index / all.length) * durationSec;
    const to = given?.character_end_times_seconds[index] ?? ((index + 1) / all.length) * durationSec;
    for (let i = 0; i < sign.length; i++) {
      starts.push(from);
      ends.push(to);
    }
  });
  let at = 0;
  return pieces.flatMap((piece): TimedPiece[] => {
    const from = at;
    at += piece.spoken.length;
    if (piece.written !== piece.spoken && /^\/.*\/$/.test(piece.spoken)) {
      return [{ written: piece.written, from: starts[from] ?? 0, to: ends[at - 1] ?? durationSec }];
    }
    return [...piece.written.matchAll(/\S+/g)].map((match) => ({
      written: match[0],
      from: starts[from + match.index] ?? 0,
      to: ends[from + match.index + match[0].length - 1] ?? durationSec,
    }));
  });
}
