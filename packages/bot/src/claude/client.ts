import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { z } from "zod";
import { type BotConfig, CLAUDE_STEPS, type ClaudeStep } from "../config.ts";
import type { StepUsage } from "../store/store.ts";
import {
  type ChatInput,
  chatRequest,
  type DesignInput,
  designRequest,
  type EditInput,
  editRequest,
  type StepRequest,
  type TextsInput,
  textsRequest,
  type UnderstandInput,
  understandRequest,
} from "./prompts.ts";
import {
  type ChatAnswer,
  chatSchema,
  type DesignOutcome,
  type Draft,
  designSchema,
  draftSchema,
  type EditOutcome,
  editSchema,
  textsSchema,
  toDesignOutcome,
  toEditOutcome,
} from "./schemas.ts";

/**
 * refused: Claude declined the request. unavailable: the API could not be reached, was
 * overloaded or limited the rate. auth: the key is missing, wrong or not allowed.
 * bad_output: the reply was not the structured output asked for.
 */
export type ClaudeErrorCode = "refused" | "unavailable" | "auth" | "bad_output";

export class ClaudeError extends Error {
  code: ClaudeErrorCode;
  /** What the requests that did get a reply used. */
  usage: StepUsage[];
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
  edit(input: EditInput): Promise<StepResult<EditOutcome>>;
  platformTexts(input: TextsInput): Promise<StepResult<{ platform: string; text: string }[]>>;
  /**
   * Writes a template for one request, or changes the one it has. The request takes
   * minutes: `signal` gives it up, when nobody waits for its answer any more.
   */
  design(input: DesignInput, signal?: AbortSignal): Promise<StepResult<DesignOutcome>>;
  /** One round of a conversation: what to say to the person, and what the bot is to do first. */
  chat(input: ChatInput): Promise<StepResult<ChatAnswer>>;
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
): Promise<AiCheck> {
  const named = new Map<string, string[]>();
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
/** A reply that is not the output asked for is asked for once more. */
const ATTEMPTS = 2;
// The first lets another model answer when the one asked for declines. The second is what
// the SDK's own parse() sends with a structured-output request.
const BETAS = ["server-side-fallback-2026-07-01", "structured-outputs-2025-12-15"];

function failure(error: unknown, step: ClaudeStep, usage: StepUsage[]): unknown {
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

/**
 * The Claude steps over the official SDK. Claude is given no tools: each step is one request
 * whose answer must take the step's shape, and that answer is parsed here before anyone uses it.
 */
export function createClaude(opts: {
  client: Pick<Anthropic, "beta">;
  settings: BotConfig["claude"];
  design: Pick<BotConfig["design"], "timeoutMs" | "maxTokens">;
  chat: Pick<BotConfig["chat"], "timeoutMs">;
}): ClaudePort {
  const { client, settings } = opts;

  // create() rather than parse(): parse() throws when a text block is not the output, and
  // the reply is lost with it — its stop reason, which tells a refusal from a broken answer,
  // and its usage. After a fallback the declined model's text precedes the answer, too.
  //
  // The designer writes whole files and thinks long: its request is streamed, so that no
  // connection sits silent for minutes, and is cut off when its own time is up.
  async function run<T>(
    step: ClaudeStep,
    request: StepRequest,
    schema: z.ZodType<T>,
    long?: { timeoutMs: number; maxTokens: number; signal?: AbortSignal },
  ): Promise<StepResult<T>> {
    const model = settings.models[step];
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
        messages: [{ role: "user" as const, content: request.content }],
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
                      ...(long.signal === undefined ? [] : [long.signal]),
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
  }

  return {
    understand: (input) => run("understand", understandRequest(input), draftSchema),
    async edit(input) {
      const { output, usage } = await run("edit", editRequest(input), editSchema);
      return { output: toEditOutcome(output), usage };
    },
    async platformTexts(input) {
      const { output, usage } = await run("texts", textsRequest(input), textsSchema);
      return { output: output.texts, usage };
    },
    async design(input, signal) {
      const { output, usage } = await run("design", designRequest(input), designSchema, {
        ...opts.design,
        ...(signal === undefined ? {} : { signal }),
      });
      return { output: toDesignOutcome(output), usage };
    },
    chat: (input) => run("chat", chatRequest(input), chatSchema),
  };
}
