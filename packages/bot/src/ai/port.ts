import type { z } from "zod";
import type { ClaudePort, StepResult } from "../claude/client.ts";
import {
  chatRequest,
  designRequest,
  editRequest,
  type StepRequest,
  textsRequest,
  understandRequest,
} from "../claude/prompts.ts";
import {
  chatSchema,
  designSchema,
  draftSchema,
  editSchema,
  textsSchema,
  toDesignOutcome,
  toEditOutcome,
} from "../claude/schemas.ts";
import type { AiStep } from "./steps.ts";

export interface AskOptions {
  /** Gives the request up, when nobody waits for its answer any more. */
  signal?: AbortSignal;
  /** The model to ask. Without it, the one the provider's settings give the step. */
  model?: string;
}

/** One request to a model, whose answer takes the shape asked for. Every provider has one. */
export type Ask = <T>(
  step: AiStep,
  request: StepRequest,
  schema: z.ZodType<T>,
  opts?: AskOptions,
) => Promise<StepResult<T>>;

/** The steps of the bot over whatever answers them. */
export function portOf(ask: Ask): ClaudePort {
  return {
    understand: (input) => ask("understand", understandRequest(input), draftSchema),
    async edit(input) {
      const { output, usage } = await ask("edit", editRequest(input), editSchema);
      return { output: toEditOutcome(output), usage };
    },
    async platformTexts(input) {
      const { output, usage } = await ask("texts", textsRequest(input), textsSchema);
      return { output: output.texts, usage };
    },
    async design(input, signal) {
      const { output, usage } = await ask(
        "design",
        designRequest(input),
        designSchema,
        signal === undefined ? {} : { signal },
      );
      return { output: toDesignOutcome(output), usage };
    },
    chat: (input) => ask("chat", chatRequest(input), chatSchema),
  };
}
