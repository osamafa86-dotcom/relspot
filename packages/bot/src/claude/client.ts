import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { z } from "zod";
import type { BotConfig, ClaudeStep } from "../config.ts";
import type { StepUsage } from "../store/store.ts";
import {
  type EditInput,
  editRequest,
  type StepRequest,
  type TextsInput,
  textsRequest,
  type UnderstandInput,
  understandRequest,
} from "./prompts.ts";
import {
  type Draft,
  draftSchema,
  type EditOutcome,
  editSchema,
  textsSchema,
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

/** The three things the bot asks Claude for. Each is one request that returns structured data. */
export interface ClaudePort {
  understand(input: UnderstandInput): Promise<StepResult<Draft>>;
  edit(input: EditInput): Promise<StepResult<EditOutcome>>;
  platformTexts(input: TextsInput): Promise<StepResult<{ platform: string; text: string }[]>>;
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
    error instanceof Anthropic.InternalServerError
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
}): ClaudePort {
  const { client, settings } = opts;

  // create() rather than parse(): parse() throws when a text block is not the output, and
  // the reply is lost with it — its stop reason, which tells a refusal from a broken answer,
  // and its usage. After a fallback the declined model's text precedes the answer, too.
  async function run<T>(
    step: ClaudeStep,
    request: StepRequest,
    schema: z.ZodType<T>,
  ): Promise<StepResult<T>> {
    const model = settings.models[step];
    const format = zodOutputFormat(schema);
    const usage: StepUsage[] = [];
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      let message: Anthropic.Beta.BetaMessage;
      try {
        message = await client.beta.messages.create(
          {
            model,
            max_tokens: MAX_TOKENS,
            betas: BETAS,
            fallbacks: "default",
            thinking: { type: "adaptive" },
            output_config: { effort: settings.effort[step], format },
            system: [{ type: "text", text: request.system, cache_control: { type: "ephemeral" } }],
            messages: [{ role: "user", content: request.content }],
          },
          { timeout: settings.timeoutMs },
        );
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
  };
}
