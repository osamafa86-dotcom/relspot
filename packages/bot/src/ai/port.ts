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
import { footageRequest, listenRequest, recutRequest, storyRequest } from "../montage/prompts.ts";
import { footageSchema, heardSchema, recutSchema, storySchema, toRecutOutcome } from "../montage/schemas.ts";
import { readingRequest, readingSchema } from "../narration/reading.ts";
import { outletsRequest, profileRequest } from "../outlets/prompts.ts";
import { outletAnswerSchema, outletsMeantSchema } from "../outlets/schemas.ts";
import {
  learnRequest,
  linesRequest,
  reviewRequest,
  speechRequest,
  translateRequest,
  wishRequest,
} from "../translation/prompts.ts";
import {
  learnedSchema,
  linesSchema,
  reviewSchema,
  speechSchema,
  translationSchema,
  wishSchema,
} from "../translation/schemas.ts";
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

const until = (signal: AbortSignal | undefined): AskOptions => (signal === undefined ? {} : { signal });

/** The steps of the bot over whatever answers them. */
export function portOf(ask: Ask): ClaudePort {
  return {
    understand: (input) => ask("understand", understandRequest(input), draftSchema),
    outletsMeant: (input) => ask("understand", outletsRequest(input), outletsMeantSchema),
    reading: (input) => ask("understand", readingRequest(input), readingSchema),
    outletProfile: (input, signal) => ask("design", profileRequest(input), outletAnswerSchema, until(signal)),
    async edit(input) {
      const { output, usage } = await ask("edit", editRequest(input), editSchema);
      return { output: toEditOutcome(output), usage };
    },
    async platformTexts(input) {
      const { output, usage } = await ask("texts", textsRequest(input), textsSchema);
      return { output: output.texts, usage };
    },
    async design(input, signal) {
      const { output, usage } = await ask("design", designRequest(input), designSchema, until(signal));
      return { output: toDesignOutcome(output), usage };
    },
    chat: (input) => ask("chat", chatRequest(input), chatSchema),
    listen: (input, signal) => ask("listen", listenRequest(input), heardSchema, until(signal)),
    async footage(input, signal) {
      const { output, usage } = await ask("footage", footageRequest(input), footageSchema, until(signal));
      return { output: output.shots, usage };
    },
    async story(input, signal) {
      const { output, usage } = await ask("story", storyRequest(input), storySchema, until(signal));
      const { question, ...told } = output;
      return { output: { question: question.trim() || null, ...told }, usage };
    },
    async recut(input, signal) {
      const { output, usage } = await ask("recut", recutRequest(input), recutSchema, until(signal));
      return { output: toRecutOutcome(output), usage };
    },
    wish: (input) => ask("understand", wishRequest(input), wishSchema),
    translate: (input, signal) => ask("translate", translateRequest(input), translationSchema, until(signal)),
    translateSpeech: (input, signal) => ask("translate", speechRequest(input), speechSchema, until(signal)),
    review: (input, signal) => ask("review", reviewRequest(input), reviewSchema, until(signal)),
    lines: (input, signal) => ask("translate", linesRequest(input), linesSchema, until(signal)),
    learn: (input) => ask("review", learnRequest(input), learnedSchema),
  };
}
