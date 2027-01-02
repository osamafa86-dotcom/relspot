import { randomUUID } from "node:crypto";
import { openAsBlob } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import type { Api, Context } from "grammy";
import { seenBy } from "./chat/actions.ts";
import type { Conversation } from "./chat/conversation.ts";
import { pieces } from "./chat/pieces.ts";
import type { BotConfig } from "./config.ts";
import { callsBot, itself } from "./groups.ts";
import type { Logger } from "./log.ts";
import { M } from "./messages.ts";
import { answerIn, isGroup, threadOf } from "./places.ts";
import type { Store } from "./store/store.ts";
import type { TelegramFiles } from "./telegram-files.ts";

/**
 * auth: the service refused the key, or the key may not transcribe.
 * unavailable: no answer, an answer that is not one, or too many requests; a retry may work.
 * refused: the service understood the request and will not take it.
 */
export class VoiceError extends Error {
  code: "auth" | "unavailable" | "refused";
  /** The HTTP status the service answered with, when it answered. */
  status: number | undefined;
  constructor(code: VoiceError["code"], message: string, status?: number) {
    super(message);
    this.name = "VoiceError";
    this.code = code;
    this.status = status;
  }
}

/** A word, or the space between two, and when it is said. */
export interface TimedWord {
  text: string;
  from: number;
  to: number;
  speaker: string;
}

/** Writes out what is said in a sound file. */
export interface Transcriber {
  transcribe(file: string, mime: string): Promise<{ text: string; language: string | null }>;
  /** Word by word, with who speaks. For a long recording, which may take minutes. */
  words(
    file: string,
    mime: string,
    signal?: AbortSignal,
  ): Promise<{ words: TimedWord[]; language: string | null }>;
}

/** The time a long recording may take, whatever is set for a voice message. */
const LONG_MS = 5 * 60_000;

/** The longest piece of the service's own words that a failure quotes. */
const REASON_SHOWN = 200;

/** What a failed answer says about itself, as far as it can be read. */
export function reasonOf(body: unknown): string {
  if (typeof body !== "object" || body === null) return "";
  const detail = (body as { detail?: unknown }).detail;
  if (typeof detail === "string") return detail;
  if (typeof detail === "object" && detail !== null) {
    const { message, status } = detail as { message?: unknown; status?: unknown };
    if (typeof message === "string") return message;
    if (typeof status === "string") return status;
  }
  return "";
}

/**
 * ElevenLabs' speech to text: the file goes up as a form, the words come back. The key
 * travels in a header and never appears in a failure.
 */
export function createTranscriber(opts: {
  apiKey: string;
  settings: BotConfig["voice"];
  fetch?: typeof fetch;
}): Transcriber {
  const send = opts.fetch ?? fetch;
  const { model, timeoutMs } = opts.settings;
  const address = `${opts.settings.baseUrl.replace(/\/+$/, "")}/v1/speech-to-text`;
  const clean = (text: string): string =>
    (opts.apiKey === "" ? text : text.replaceAll(opts.apiKey, "***")).slice(0, REASON_SHOWN);
  const why = (error: unknown): string => clean(error instanceof Error ? error.message : String(error));

  const ask = async (
    file: string,
    mime: string,
    more: Record<string, string>,
    timeMs: number,
    given?: AbortSignal,
  ): Promise<{ text: string; language: string | null; words: unknown }> => {
    const form = new FormData();
    form.set("model_id", model);
    form.set("tag_audio_events", "false");
    for (const [name, value] of Object.entries(more)) form.set(name, value);
    try {
      form.set("file", await openAsBlob(file, { type: mime }), path.basename(file));
    } catch (error) {
      throw new VoiceError("unavailable", `the sound file could not be read (${why(error)})`);
    }

    // One clock for the request and its answer: a service that never answers ends here.
    const time = AbortSignal.timeout(timeMs);
    const signal = given === undefined ? time : AbortSignal.any([time, given]);
    let response: Response;
    let body: unknown;
    try {
      response = await send(address, {
        method: "POST",
        headers: { "xi-api-key": opts.apiKey },
        body: form,
        signal,
      });
      body = await response.json().catch(() => undefined);
    } catch (error) {
      if (time.aborted) {
        throw new VoiceError("unavailable", `the voice service did not answer within ${timeMs} ms`);
      }
      throw new VoiceError("unavailable", `the voice service could not be reached (${why(error)})`);
    }

    if (!response.ok) {
      const { status } = response;
      const reason = clean(reasonOf(body));
      const said = reason === "" ? "" : `: ${reason}`;
      if (status === 401 || status === 403) {
        throw new VoiceError("auth", `the key was refused (${status})${said}`, status);
      }
      if (status === 429 || status >= 500) {
        throw new VoiceError("unavailable", `the voice service answered ${status}${said}`, status);
      }
      throw new VoiceError("refused", `the voice service refused the sound (${status})${said}`, status);
    }
    const answer = body as { text?: unknown; language_code?: unknown; words?: unknown } | undefined;
    if (typeof answer?.text !== "string") {
      throw new VoiceError("unavailable", "the voice service answered without a transcript", response.status);
    }
    return {
      text: answer.text.trim(),
      language: typeof answer.language_code === "string" ? answer.language_code : null,
      words: answer.words,
    };
  };

  return {
    async transcribe(file, mime) {
      const { text, language } = await ask(file, mime, {}, timeoutMs);
      return { text, language };
    },
    async words(file, mime, signal) {
      const asked = { diarize: "true", timestamps_granularity: "word" };
      const { words, language } = await ask(file, mime, asked, Math.max(timeoutMs, LONG_MS), signal);
      return { words: (Array.isArray(words) ? words : []).flatMap(timedWord), language };
    },
  };
}

/** One entry of the service's list of words. What is not one is left out. */
function timedWord(entry: unknown): TimedWord[] {
  const { text, start, end, speaker_id, type } = (entry ?? {}) as Record<string, unknown>;
  if (typeof text !== "string" || typeof start !== "number" || typeof end !== "number") return [];
  if (type !== "word" && type !== "spacing") return [];
  return [{ text, from: start, to: end, speaker: typeof speaker_id === "string" ? speaker_id : "speaker_0" }];
}

/** One second of a tone as a WAV file: what the doctor has transcribed to prove the key. */
export function testTone(): Buffer {
  const rate = 16_000;
  const data = Buffer.alloc(rate * 2);
  for (let i = 0; i < rate; i++) {
    data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 12_000), i * 2);
  }
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVE", 8, "latin1");
  head.write("fmt ", 12, "latin1");
  head.writeUInt32LE(16, 16);
  // Plain PCM, one channel, 16 bits a sample.
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36, "latin1");
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

/** How many sounds in a row the service must refuse before the admins are told. */
const REFUSALS_BEFORE_ADMINS = 3;

/** A voice message as Telegram announces it. */
export interface VoiceNote {
  fileId: string;
  seconds: number;
  mime: string | null;
}

/**
 * What a voice message goes through before it is a turn of the conversation: it is
 * fetched, written out by the service, shown to the editor as it was heard, and then
 * handled as if it had been typed. Nothing of the sound is kept. In a group, what someone said
 * without speaking to the bot is shown only once the conversation has taken it for the bot's.
 */
export function createListener(
  deps: { config: BotConfig; store: Store; log: Logger; track(work: Promise<unknown>): void },
  ops: { api: Api; files: TelegramFiles; conversation: Conversation; transcriber?: Transcriber },
): (ctx: Context, note: VoiceNote) => Promise<void> {
  const { config, log } = deps;
  const dir = path.join(config.dataDir, "voice");
  /** Once, however many messages run into it; again only after the key has worked in between. */
  let keyTold = false;
  /** The sounds the service would not take, one after another, since it last heard one. */
  let refusals = 0;
  let refusalsTold = false;

  const tellAdmins = (text: string): void => {
    for (const adminId of config.adminIds) {
      deps.track(
        ops.api
          .sendMessage(adminId, text)
          .catch((error: unknown) =>
            log.warn("an admin could not be told that voice messages are not heard", { adminId, error }),
          ),
      );
    }
  };

  /** What the person is told, by the kind of failure: only one of them is worth sending again. */
  const failed = (error: unknown): string => {
    if (!(error instanceof VoiceError) || error.code === "unavailable") return M.voiceFailed;
    if (error.code === "auth") {
      if (!keyTold) tellAdmins(M.adminVoiceAuth);
      keyTold = true;
      return M.voiceDown;
    }
    // One sound that is not taken may be that sound's fault. Several in a row are a setting's:
    // a model the service does not know, a subscription that has run out.
    refusals += 1;
    if (refusals >= REFUSALS_BEFORE_ADMINS && !refusalsTold) {
      tellAdmins(M.adminVoiceRefused(error.message));
      refusalsTold = true;
    }
    return M.voiceRefused;
  };

  return async (ctx, note) => {
    const chatId = ctx.chat?.id;
    const by = ctx.from?.id;
    if (chatId === undefined || by === undefined) return;
    // What the person had before them when they spoke: writing it out takes a while.
    const threadId = threadOf(ctx.msg);
    const seen = seenBy(deps, by, { chatId, threadId });
    const called =
      !isGroup(chatId) ||
      (ctx.message !== undefined && callsBot(ctx.message, itself(ctx), config.groupNames));
    if (ops.transcriber === undefined) {
      await answerIn(ctx, M.voiceOff);
      return;
    }
    if (note.seconds > config.voice.maxSeconds) {
      await answerIn(ctx, M.voiceTooLong(config.voice.maxSeconds));
      return;
    }

    if (called) {
      await ops.api
        .sendChatAction(chatId, "typing", threadId === 0 ? {} : { message_thread_id: threadId })
        .catch(() => undefined);
    }
    const file = path.join(dir, `${randomUUID()}.oga`);
    let heard: string;
    try {
      await mkdir(dir, { recursive: true });
      await ops.files.fetch(note.fileId, file);
      heard = (await ops.transcriber.transcribe(file, note.mime ?? "audio/ogg")).text.trim();
      keyTold = false;
      refusals = 0;
      refusalsTold = false;
    } catch (error) {
      // What the service says of a failure is about the request, not about what was said in
      // the recording: it is how a wrong setting is found.
      log.warn("a voice message could not be heard", {
        chatId,
        seconds: note.seconds,
        ...(error instanceof VoiceError
          ? { code: error.code, status: error.status, said: error.message }
          : { error }),
      });
      await answerIn(ctx, failed(error));
      return;
    } finally {
      await rm(file, { force: true });
    }
    if (heard === "") {
      await answerIn(ctx, M.voiceEmpty);
      return;
    }
    const echo = async (): Promise<void> => {
      for (const piece of pieces(M.heard(heard))) await answerIn(ctx, piece);
    };
    if (called) await echo();
    ops.conversation.take(ctx, heard, "voice", heard.length, { seen, ...(called ? {} : { echo }) });
  };
}
