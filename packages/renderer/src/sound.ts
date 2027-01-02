import { writeFile } from "node:fs/promises";
import type { SoundRules } from "@relspot/core";
import { MIX_RATE, samplesOf } from "./cut/mix.ts";
import type { PreparedSound } from "./media.ts";

const SIDES = 2;
/** The calm goes on, or is skipped, over this long: two stretches of it change places unheard. */
const SEAM_SEC = 0.6;
/** Over a clip that is heard itself the calm is this much quieter, in decibels. */
const UNDER_DB = -14;
/** And the clip this much quieter under the opening and the close. */
const CLIP_DB = -16;
/** One gives way to the other over this long. */
const TURN_SEC = 0.5;

const at = (seconds: number): number => Math.round(seconds * MIX_RATE);

/**
 * A kept sound at the length of a video: its opening and its close as they are, where they are,
 * and as much calm between them as the video asks for. At its own length it is itself, sample
 * for sample. Both sides in turn; lengths are in samples of one side.
 */
export function fitSound(source: Float32Array, length: number, rules: SoundRules): Float32Array {
  const own = source.length / SIDES;
  if (own === length) return source;
  const seam = at(SEAM_SEC);
  const closing = Math.min(at(rules.calmUntilEndSec), Math.floor(own / 2));
  const opening = Math.min(at(rules.calmFromSec), own - closing);
  const fitted = new Float32Array(length * SIDES);
  /** Lays source[from..] so that it is heard from `start`, over what came before by a seam. */
  const lay = (from: number, start: number, until: number, seamed: boolean): void => {
    for (let now = Math.max(0, start); now < Math.min(length, until); now++) {
      const i = from + now - start;
      if (i >= own) break;
      const into = seamed ? (now - start + 0.5) / seam : 1;
      const up = into >= 1 ? 1 : Math.sin((into * Math.PI) / 2);
      const down = into >= 1 ? 0 : Math.cos((into * Math.PI) / 2);
      for (let side = 0; side < SIDES; side++) {
        const place = now * SIDES + side;
        fitted[place] = (fitted[place] as number) * down + (source[i * SIDES + side] as number) * up;
      }
    }
  };
  const close = length - closing;
  // The whole of what comes before the close, then the calm again for as long as it takes.
  const calmEnd = own - closing;
  lay(0, 0, calmEnd, false);
  let end = calmEnd;
  const round = calmEnd - opening;
  while (end < close && round > 2 * seam) {
    lay(opening, end - seam, end - seam + round, true);
    end += round - seam;
  }
  // A seam before the close, where the source has the room for it.
  const lead = Math.min(seam, calmEnd, Math.max(0, close));
  lay(calmEnd - lead, close - lead, length, lead === seam);
  return fitted;
}

/** Stereo sound as a WAV of 32-bit floating numbers. */
function wav(samples: Float32Array): Buffer {
  const head = Buffer.alloc(44);
  const bytes = samples.byteLength;
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(36 + bytes, 4);
  head.write("WAVEfmt ", 8, "latin1");
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(3, 20);
  head.writeUInt16LE(SIDES, 22);
  head.writeUInt32LE(MIX_RATE, 24);
  head.writeUInt32LE(MIX_RATE * SIDES * 4, 28);
  head.writeUInt16LE(SIDES * 4, 32);
  head.writeUInt16LE(32, 34);
  head.write("data", 36, "latin1");
  head.writeUInt32LE(bytes, 40);
  return Buffer.concat([head, Buffer.from(samples.buffer, samples.byteOffset, bytes)]);
}

/** Writes a kept sound at a video's length, for the encoder. `under`: the clip is heard too. */
export async function writeSound(
  sound: PreparedSound,
  rules: SoundRules,
  out: { file: string; durationSec: number; under: boolean },
  run: { timeoutMs: number; signal?: AbortSignal },
): Promise<void> {
  const from = { file: sound.file, mediaId: sound.id, fromSec: 0, speed: 1 };
  const source = await samplesOf(from, at(sound.durationSec), run);
  const length = at(out.durationSec);
  // A file that says it is a hair longer or shorter than the video is as long as the video.
  const near = Math.abs(source.length / SIDES - length) < at(0.05);
  let fitted = source;
  if (near && source.length !== length * SIDES) {
    fitted = new Float32Array(length * SIDES);
    fitted.set(source.subarray(0, fitted.length));
  } else if (!near) {
    fitted = fitSound(source, length, rules);
  }
  if (out.under) {
    const low = 10 ** (UNDER_DB / 20);
    fitted = fitted.map((value, i) => {
      const now = Math.floor(i / SIDES) / MIX_RATE;
      const calm = calmAt(now, out.durationSec, rules);
      return value * (1 + (low - 1) * calm);
    });
  }
  await writeFile(out.file, wav(fitted));
}

/** How far into its calm the sound is at an instant: 0 at the opening and the close, 1 between. */
function calmAt(now: number, durationSec: number, rules: SoundRules): number {
  const into = (now - rules.calmFromSec) / TURN_SEC;
  const left = (durationSec - rules.calmUntilEndSec - now) / TURN_SEC;
  return Math.max(0, Math.min(1, into, left));
}

/** The level of a clip's own sound under a kept one, as FFmpeg's `volume` takes it. */
export function clipUnder(durationSec: number, rules: SoundRules): string {
  const low = 10 ** (CLIP_DB / 20);
  const calmTo = durationSec - rules.calmUntilEndSec;
  const calm = `clip(min((t-${rules.calmFromSec})/${TURN_SEC},(${calmTo.toFixed(4)}-t)/${TURN_SEC}),0,1)`;
  // The level is set once for every block of samples, and a filter before may hand over seconds in one.
  return `asetnsamples=n=1024:p=0,volume=eval=frame:volume='${low.toFixed(4)}+${(1 - low).toFixed(4)}*${calm}'`;
}
