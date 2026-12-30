import { z } from "zod";
import { ClaudeError, type ClaudePort, type StepResult } from "../claude/client.ts";
import { editRequest, type StepRequest, textsRequest, understandRequest } from "../claude/prompts.ts";
import { draftSchema, editSchema, textsSchema, toEditOutcome } from "../claude/schemas.ts";
import type { BotConfig, ClaudeStep } from "../config.ts";
import type { StepUsage } from "../store/store.ts";

/** A reply that is not the output asked for is asked for once more. */
const ATTEMPTS = 2;

/** The reasons Gemini gives for a reply it stopped or would not start because of its content. */
const REFUSALS = new Set([
  "SAFETY",
  "RECITATION",
  "LANGUAGE",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "IMAGE_SAFETY",
  "IMAGE_PROHIBITED_CONTENT",
]);

type Part = { text: string } | { inlineData: { mimeType: string; data: string } };

/** What is read of a reply. Every field may be missing. */
interface Reply {
  candidates?: {
    content?: { parts?: { text?: string; thought?: boolean }[] };
    finishReason?: string;
  }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    cachedContentTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
  };
  modelVersion?: string;
}

/** A step's content as Gemini takes it: the same pictures and texts, in the same order. */
function toParts(content: StepRequest["content"]): Part[] {
  return content.map((block) => {
    if (block.type === "text") return { text: block.text };
    if (block.type === "image" && block.source.type === "base64") {
      return { inlineData: { mimeType: block.source.media_type, data: block.source.data } };
    }
    throw new Error(`a "${block.type}" block cannot be sent to Gemini`);
  });
}

/**
 * The same three steps as Claude's, over Gemini's REST API. The instructions and the
 * schemas are the ones written for Claude: each step is one request whose answer is asked
 * for as JSON of the step's shape, and that answer is parsed here before anyone uses it.
 * The key travels in a header, never in the address, so it is in no error and no log.
 */
export function createGemini(opts: {
  apiKey: string;
  settings: BotConfig["gemini"];
  fetch?: typeof fetch;
}): ClaudePort {
  const { apiKey, settings } = opts;
  const send = opts.fetch ?? fetch;
  const url = `${settings.baseUrl}/v1beta/models/${encodeURIComponent(settings.model)}:generateContent`;

  /** One request. A failure of the request itself is thrown; the reply is returned as it came. */
  async function ask(step: ClaudeStep, body: unknown, usage: StepUsage[]): Promise<Reply | undefined> {
    let response: Response;
    try {
      response = await send(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(settings.timeoutMs),
      });
    } catch (error) {
      throw new ClaudeError("unavailable", `Gemini could not be reached (${step})`, usage, error);
    }
    const reply: unknown = await response.json().catch(() => undefined);
    if (response.ok) return reply as Reply | undefined;

    const told = (reply as { error?: { message?: unknown; status?: unknown } } | undefined)?.error;
    const reason = typeof told?.message === "string" ? told.message : "no reason given";
    const state = typeof told?.status === "string" ? told.status : "";
    const { status } = response;
    if (status === 401 || status === 403 || (status === 400 && /api key/i.test(reason))) {
      throw new ClaudeError("auth", `Gemini did not accept the API key (${step})`, usage);
    }
    if (status === 404) {
      throw new ClaudeError(
        "unavailable",
        `Gemini has no model "${settings.model}" for this key (RELSPOT_GEMINI_MODEL) (${step})`,
        usage,
      );
    }
    if (status === 408 || status === 429 || status >= 500) {
      throw new ClaudeError(
        "unavailable",
        `Gemini could not be reached: ${status} ${state} (${step})`,
        usage,
      );
    }
    throw new Error(`Gemini refused the request: ${status} ${state}: ${reason} (${step})`);
  }

  async function run<T>(
    step: ClaudeStep,
    request: StepRequest,
    schema: z.ZodType<T>,
  ): Promise<StepResult<T>> {
    const { $schema: _, ...shape } = z.toJSONSchema(schema) as Record<string, unknown>;
    const body = {
      systemInstruction: { parts: [{ text: request.system }] },
      contents: [{ role: "user", parts: toParts(request.content) }],
      generationConfig: { responseMimeType: "application/json", responseJsonSchema: shape },
    };
    const usage: StepUsage[] = [];
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      const reply = (await ask(step, body, usage)) ?? {};
      const candidate = reply.candidates?.[0];
      const stopReason = candidate?.finishReason ?? reply.promptFeedback?.blockReason ?? "unknown";
      const used = reply.usageMetadata ?? {};
      const cached = used.cachedContentTokenCount ?? 0;
      usage.push({
        step,
        model: settings.model,
        servedModel: reply.modelVersion ?? settings.model,
        // Gemini counts what it read from a cache among the prompt's tokens, and its
        // thinking apart from the answer's.
        inputTokens: Math.max(0, (used.promptTokenCount ?? 0) - cached),
        outputTokens: (used.candidatesTokenCount ?? 0) + (used.thoughtsTokenCount ?? 0),
        cacheReadTokens: cached,
        cacheWriteTokens: 0,
        stopReason,
      });

      // A prompt that was blocked has no candidate at all.
      if (REFUSALS.has(stopReason) || (candidate === undefined && reply.promptFeedback?.blockReason)) {
        throw new ClaudeError("refused", `Gemini declined the request: ${stopReason} (${step})`, usage);
      }
      if (stopReason === "MAX_TOKENS") {
        throw new ClaudeError("bad_output", `Gemini's reply stopped early: MAX_TOKENS (${step})`, usage);
      }
      if (stopReason !== "STOP") continue;
      const text = (candidate?.content?.parts ?? [])
        .filter((part) => part.thought !== true && typeof part.text === "string")
        .map((part) => part.text)
        .join("");
      try {
        return { output: schema.parse(JSON.parse(text)), usage };
      } catch {
        // Not JSON, or not the shape: asked for once more.
      }
    }
    throw new ClaudeError("bad_output", `Gemini did not return the structured output (${step})`, usage);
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
