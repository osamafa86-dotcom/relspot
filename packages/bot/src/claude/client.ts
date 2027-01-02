import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { type Ask, portOf } from "../ai/port.ts";
import { isLong, MONTAGE_MS } from "../ai/steps.ts";
import { type AiStep, type BotConfig, CLAUDE_STEPS, type ClaudeStep } from "../config.ts";
import type { FootageInput, ListenInput, RecutInput, StoryInput } from "../montage/prompts.ts";
import type { RawHeard, RawLook, RecutOutcome, StoryOutcome } from "../montage/schemas.ts";
import type { Reading, ReadingInput } from "../narration/reading.ts";
import type { OutletProfileInput, OutletsInput } from "../outlets/prompts.ts";
import type { OutletAnswer, OutletsMeant } from "../outlets/schemas.ts";
import type { StepUsage } from "../store/store.ts";
import type {
  LearnInput,
  LinesInput,
  ReviewInput,
  SpeechInput,
  TranslateInput,
  WishInput,
} from "../translation/prompts.ts";
import type {
  RawLearned,
  RawLines,
  RawReview,
  RawSpeech,
  RawTranslation,
  RawWish,
} from "../translation/schemas.ts";
import type {
  ChatInput,
  DesignInput,
  EditInput,
  StepRequest,
  TextsInput,
  UnderstandInput,
} from "./prompts.ts";
import type { ChatAnswer, DesignOutcome, Draft, EditOutcome } from "./schemas.ts";

/**
 * refused: Claude declined the request. unavailable: the API could not be reached, was
 * overloaded or limited the rate. auth: the key is missing, wrong or not allowed. credit:
 * the key is good and there is no money left on it.
 * bad_output: the reply was not the structured output asked for.
 */
export type ClaudeErrorCode = "refused" | "unavailable" | "auth" | "credit" | "bad_output";

export class ClaudeError extends Error {
  code: ClaudeErrorCode;
  /** What the requests that did get a reply used. */
  usage: StepUsage[];
  /** Whose failure it is, by the provider's name, when several may be asked. */
  by?: string;
  constructor(code: ClaudeErrorCode, message: string, usage: StepUsage[], cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ClaudeError";
    this.code = code;
    this.usage = usage;
  }
}

/** A step's output, with one usage entry for each request it took. */
export interface StepResult<T> {
  output: T;
  usage: StepUsage[];
}

/** The things the bot asks Claude for. Each is one request that returns structured data. */
export interface ClaudePort {
  understand(input: UnderstandInput): Promise<StepResult<Draft>>;
  /** Which outlets a request is to be made for, where its text names one. Asked as a part of understanding. */
  outletsMeant(input: OutletsInput): Promise<StepResult<OutletsMeant>>;
  /** What of a text is read aloud, and the names in it a machine says wrong. A part of understanding too. */
  reading(input: ReadingInput): Promise<StepResult<Reading>>;
  /** The identity of a page, out of what an admin gave for it. Asked of the designer's model. */
  outletProfile(input: OutletProfileInput, signal?: AbortSignal): Promise<StepResult<OutletAnswer>>;
  edit(input: EditInput): Promise<StepResult<EditOutcome>>;
  platformTexts(input: TextsInput): Promise<StepResult<{ platform: string; text: string }[]>>;
  /**
   * Writes a template for one request, or changes the one it has. The request takes
   * minutes: `signal` gives it up, when nobody waits for its answer any more.
   */
  design(input: DesignInput, signal?: AbortSignal): Promise<StepResult<DesignOutcome>>;
  /** One round of a conversation: what to say to the person, and what the bot is to do first. */
  chat(input: ChatInput): Promise<StepResult<ChatAnswer>>;
  /** Writes out what is said in a sound. Needs a model that hears. */
  listen(input: ListenInput, signal?: AbortSignal): Promise<StepResult<RawHeard>>;
  /** Says what is seen in the shots of some sheets. */
  footage(input: FootageInput, signal?: AbortSignal): Promise<StepResult<RawLook[]>>;
  /** Up to three stories out of a montage's material, or the one question before them. */
  story(input: StoryInput, signal?: AbortSignal): Promise<StepResult<StoryOutcome>>;
  /** Changes a montage's video as the editor asked. */
  recut(input: RecutInput, signal?: AbortSignal): Promise<StepResult<RecutOutcome>>;
  /** What a text asks of language and subtitles. Asked as a part of understanding. */
  wish(input: WishInput): Promise<StepResult<RawWish>>;
  /** The texts of a post in another language. */
  translate(input: TranslateInput, signal?: AbortSignal): Promise<StepResult<RawTranslation>>;
  /** What people say in a clip, as lines of subtitles. Asked as a part of translating. */
  translateSpeech(input: SpeechInput, signal?: AbortSignal): Promise<StepResult<RawSpeech>>;
  /** A translation read against its original by someone who did not make it. */
  review(input: ReviewInput, signal?: AbortSignal): Promise<StepResult<RawReview>>;
  /** Changes lines of subtitles as the editor asked. Asked as a part of translating. */
  lines(input: LinesInput, signal?: AbortSignal): Promise<StepResult<RawLines>>;
  /** What the team's corrections settle for its glossary. Asked as a part of reviewing. */
  learn(input: LearnInput): Promise<StepResult<RawLearned>>;
}

/** What asking a provider about its key and its models found. */
export interface AiCheck {
  ok: boolean;
  detail: string;
}

/** The time a question about a model may take. */
const CHECK_TIMEOUT_MS = 15_000;

/**
 * Asks Claude for each model the settings name, once: whether the key is accepted and
 * may use it. Nothing is generated and nothing is billed.
 */
export async function checkClaude(
  client: Pick<Anthropic, "models">,
  settings: BotConfig["claude"],
  steps: readonly ClaudeStep[] = CLAUDE_STEPS,
  /** More models to ask about, each with the setting that names it. */
  more: ReadonlyMap<string, string> = new Map(),
): Promise<AiCheck> {
  const named = new Map<string, string[]>([...more].map(([model, setting]) => [model, [setting]]));
  for (const step of steps) {
    const model = settings.models[step];
    named.set(model, [...(named.get(model) ?? []), `RELSPOT_MODEL_${step.toUpperCase()}`]);
  }
  const unusable: string[] = [];
  for (const [model, names] of named) {
    try {
      await client.models.retrieve(model, {}, { timeout: CHECK_TIMEOUT_MS, maxRetries: 0 });
    } catch (error) {
      if (
        error instanceof Anthropic.AuthenticationError ||
        error instanceof Anthropic.PermissionDeniedError
      ) {
        return { ok: false, detail: `the key was refused (${error.status})` };
      }
      if (error instanceof Anthropic.NotFoundError) {
        unusable.push(`the key cannot use the model "${model}" (${names.join(", ")})`);
        continue;
      }
      if (error instanceof Anthropic.APIConnectionError) {
        return { ok: false, detail: `Claude's API could not be reached (${error.message})` };
      }
      if (error instanceof Anthropic.APIError) {
        return { ok: false, detail: `Claude's API answered ${error.status}: ${error.message}` };
      }
      throw error;
    }
  }
  if (unusable.length > 0) return { ok: false, detail: unusable.join("; ") };
  return { ok: true, detail: [...named.keys()].join(", ") };
}

const MAX_TOKENS = 16000;
/** What a step of a montage may write, its thinking included: a long video is hundreds of scenes. */
const LONG_TOKENS = 64000;
/** A reply that is not the output asked for is asked for once more. */
const ATTEMPTS = 2;
// The first lets another model answer when the one asked for declines. The second is what
// the SDK's own parse() sends with a structured-output request.
const BETAS = ["server-side-fallback-2026-07-01", "structured-outputs-2025-12-15"];

function failure(error: unknown, step: AiStep, usage: StepUsage[]): unknown {
  // Said as a bad request, though nothing is wrong with the request.
  if (error instanceof Anthropic.BadRequestError && /credit balance/i.test(error.message)) {
    return new ClaudeError("credit", `Claude has no credit left (${step})`, usage, error);
  }
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
    return new ClaudeError("auth", `Claude did not accept the API key (${step})`, usage, error);
  }
  if (
    error instanceof Anthropic.RateLimitError ||
    error instanceof Anthropic.APIConnectionError ||
    error instanceof Anthropic.InternalServerError ||
    // A request that outlasted the time it was given is cut off here.
    error instanceof Anthropic.APIUserAbortError
  ) {
    return new ClaudeError("unavailable", `Claude could not be reached (${step})`, usage, error);
  }
  return error;
}

/** A request's blocks as Claude takes them: it reads and sees, and does not hear. */
function blocksOf(request: StepRequest): Anthropic.Beta.BetaContentBlockParam[] {
  return request.content.map((block) => {
    if (block.type === "audio") throw new Error("a sound cannot be sent to Claude");
    return block;
  });
}

/**
 * The Claude steps over the official SDK. Claude is given no tools: each step is one request
 * whose answer must take the step's shape, and that answer is parsed here before anyone uses it.
 */
export function askClaude(opts: {
  client: Pick<Anthropic, "beta">;
  settings: BotConfig["claude"];
  design: Pick<BotConfig["design"], "timeoutMs" | "maxTokens">;
  chat: Pick<BotConfig["chat"], "timeoutMs">;
  /** The steps of a montage. Without it, ten minutes each. */
  montage?: Pick<BotConfig["montage"], "aiTimeoutMs">;
}): Ask {
  const { client, settings } = opts;

  // create() rather than parse(): parse() throws when a text block is not the output, and
  // the reply is lost with it — its stop reason, which tells a refusal from a broken answer,
  // and its usage. After a fallback the declined model's text precedes the answer, too.
  //
  // The designer writes whole files and thinks long, and so do the steps of a montage: such a
  // request is streamed, so that no connection sits silent for minutes, and is cut off when
  // its own time is up.
  const longOf = (step: ClaudeStep): { timeoutMs: number; maxTokens: number } | undefined =>
    step === "design"
      ? opts.design
      : isLong(step)
        ? { timeoutMs: opts.montage?.aiTimeoutMs ?? MONTAGE_MS, maxTokens: LONG_TOKENS }
        : undefined;

  return async (step, request, schema, given = {}) => {
    if (step === "listen") throw new ClaudeError("unavailable", "Claude does not hear (listen)", []);
    const long = longOf(step);
    const model = given.model ?? settings.models[step];
    const content = blocksOf(request);
    const format = zodOutputFormat(schema);
    const usage: StepUsage[] = [];
    // A person waits for a conversation's answer. Its time is one time for the whole step:
    // the SDK's own retries and a second try here all end with it.
    const deadline = step === "chat" ? AbortSignal.timeout(opts.chat.timeoutMs) : undefined;
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      let message: Anthropic.Beta.BetaMessage;
      const body = {
        model,
        max_tokens: long?.maxTokens ?? MAX_TOKENS,
        betas: BETAS,
        fallbacks: "default" as const,
        thinking: { type: "adaptive" as const },
        system: [
          { type: "text" as const, text: request.system, cache_control: { type: "ephemeral" as const } },
        ],
        messages: [{ role: "user" as const, content }],
      };
      try {
        message =
          long === undefined
            ? await client.beta.messages.create(
                { ...body, output_config: { effort: settings.effort[step], format } },
                deadline === undefined
                  ? { timeout: settings.timeoutMs }
                  : { timeout: opts.chat.timeoutMs, signal: deadline },
              )
            : await client.beta.messages
                .stream(
                  {
                    ...body,
                    // The shape alone: given the parser too, the stream throws on a reply
                    // that is not the output, and the reply is lost as with parse().
                    output_config: {
                      effort: settings.effort[step],
                      format: { type: format.type, schema: format.schema },
                    },
                  },
                  {
                    timeout: long.timeoutMs,
                    signal: AbortSignal.any([
                      AbortSignal.timeout(long.timeoutMs),
                      ...(given.signal === undefined ? [] : [given.signal]),
                    ]),
                  },
                )
                .finalMessage();
      } catch (error) {
        throw failure(error, step, usage);
      }
      const stopReason = message.stop_reason ?? "unknown";
      usage.push({
        step,
        model,
        servedModel: message.model,
        inputTokens: message.usage.input_tokens,
        outputTokens: message.usage.output_tokens,
        cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
        cacheWriteTokens: message.usage.cache_creation_input_tokens ?? 0,
        stopReason,
      });

      // The stop reason is read before the output: only a reply that ended its turn has one.
      if (stopReason === "refusal")
        throw new ClaudeError("refused", `Claude declined the request (${step})`, usage);
      if (stopReason === "schema_enforcement_failed") continue;
      if (stopReason !== "end_turn") {
        throw new ClaudeError("bad_output", `Claude's reply stopped early: ${stopReason} (${step})`, usage);
      }
      // The answer is the last text of the reply.
      const text = message.content.findLast((block) => block.type === "text");
      if (text?.type !== "text") continue;
      try {
        return { output: format.parse(text.text), usage };
      } catch (error) {
        if (!(error instanceof Anthropic.AnthropicError)) throw error;
      }
    }
    throw new ClaudeError("bad_output", `Claude did not return the structured output (${step})`, usage);
  };
}

export const createClaude = (opts: Parameters<typeof askClaude>[0]): ClaudePort => portOf(askClaude(opts));
