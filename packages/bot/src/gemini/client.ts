import { z } from "zod";
import { type Ask, portOf } from "../ai/port.ts";
import { MONTAGE_MS } from "../ai/steps.ts";
import { type AiCheck, ClaudeError, type ClaudePort } from "../claude/client.ts";
import type { StepRequest } from "../claude/prompts.ts";
import type { AiStep, BotConfig } from "../config.ts";
import type { StepUsage } from "../store/store.ts";
import { post } from "./post.ts";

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
    if (block.type === "audio") return { inlineData: { mimeType: block.mime, data: block.base64 } };
    if (block.type === "image" && block.source.type === "base64") {
      return { inlineData: { mimeType: block.source.media_type, data: block.source.data } };
    }
    throw new Error(`a "${block.type}" block cannot be sent to Gemini`);
  });
}

/** What Gemini says is wrong with a request, as far as it says so. */
async function told(response: Response): Promise<{ reason: string; state: string }> {
  const body = (await response.json().catch(() => undefined)) as
    | { error?: { message?: unknown; status?: unknown } }
    | undefined;
  return {
    reason: typeof body?.error?.message === "string" ? body.error.message : "no reason given",
    state: typeof body?.error?.status === "string" ? body.error.status : "",
  };
}

/** Whether a refusal is about the key and not about the request. */
const keyRefused = (status: number, reason: string): boolean =>
  status === 401 || status === 403 || (status === 400 && /api key/i.test(reason));

/**
 * Asks Gemini for the model the settings name: whether the key is accepted and may use
 * it. When it may not, the models it may use are named. Nothing is generated.
 */
export async function checkGemini(opts: {
  apiKey: string;
  settings: BotConfig["gemini"];
  /** The model to ask about, with the setting that names it. Without it, the model of the steps. */
  model?: { id: string; setting: string };
  fetch?: typeof fetch;
}): Promise<AiCheck> {
  const { apiKey, settings } = opts;
  const model = opts.model ?? { id: settings.model, setting: "RELSPOT_GEMINI_MODEL" };
  const send = opts.fetch ?? fetch;
  const ask = (route: string): Promise<Response> =>
    send(`${settings.baseUrl}/v1beta/${route}`, {
      headers: { "x-goog-api-key": apiKey },
      signal: AbortSignal.timeout(15_000),
    });
  let response: Response;
  try {
    response = await ask(`models/${encodeURIComponent(model.id)}`);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return { ok: false, detail: `Gemini's API could not be reached at ${settings.baseUrl} (${why})` };
  }
  if (response.ok) {
    const body = (await response.json().catch(() => undefined)) as { displayName?: unknown } | undefined;
    const display = typeof body?.displayName === "string" ? ` (${body.displayName})` : "";
    return { ok: true, detail: `${model.id}${display}` };
  }
  const { reason, state } = await told(response);
  if (keyRefused(response.status, reason)) {
    return { ok: false, detail: `the key was refused (${response.status})` };
  }
  if (response.status !== 404) {
    return { ok: false, detail: `Gemini's API answered ${response.status} ${state}: ${reason}` };
  }
  let usable: string[] = [];
  try {
    const list = (await (await ask("models?pageSize=1000")).json()) as {
      models?: { name?: string; supportedGenerationMethods?: string[] }[];
    };
    usable = (list.models ?? [])
      .filter((model) => model.supportedGenerationMethods?.includes("generateContent"))
      .map((model) => (model.name ?? "").replace(/^models\//, ""))
      .filter((name) => name !== "");
  } catch {
    // The list is a help, not the finding.
  }
  const others = usable.length > 0 ? `; it can use: ${usable.join(", ")}` : "";
  return {
    ok: false,
    detail: `the key cannot use the model "${model.id}" (${model.setting})${others}`,
  };
}

/**
 * The same steps as Claude's, over Gemini's REST API. The instructions and the
 * schemas are the ones written for Claude: each step is one request whose answer is asked
 * for as JSON of the step's shape, and that answer is parsed here before anyone uses it.
 * The key travels in a header, never in the address, so it is in no error and no log.
 */
export function askGemini(opts: {
  apiKey: string;
  settings: BotConfig["gemini"];
  design: Pick<BotConfig["design"], "timeoutMs">;
  chat: Pick<BotConfig["chat"], "timeoutMs">;
  /** The steps of a montage. Without it, five minutes each. */
  montage?: Pick<BotConfig["montage"], "aiTimeoutMs">;
  fetch?: typeof fetch;
}): Ask {
  const { apiKey, settings } = opts;
  // Not node's fetch: it gives up after five minutes a request that was allowed more.
  const send = opts.fetch ?? post;
  /** The designer has a model and a time of its own. */
  const modelOf = (step: AiStep): string => (step === "design" ? settings.designModel : settings.model);
  /** The setting a model comes from, for whoever has to change it. */
  const settingOf = (step: AiStep, model: string): string =>
    model !== modelOf(step)
      ? "RELSPOT_AI_ROUTES, or the choice in /ai"
      : step === "design" && settings.designModel !== settings.model
        ? "RELSPOT_GEMINI_DESIGN_MODEL"
        : "RELSPOT_GEMINI_MODEL";
  const timeFor = (step: AiStep): number =>
    step === "design"
      ? opts.design.timeoutMs
      : step === "chat"
        ? opts.chat.timeoutMs
        : step === "footage" || step === "story" || step === "recut" || step === "listen"
          ? (opts.montage?.aiTimeoutMs ?? MONTAGE_MS)
          : settings.timeoutMs;

  /** One request. A failure of the request itself is thrown; the reply is returned as it came. */
  async function ask(
    step: AiStep,
    model: string,
    body: unknown,
    usage: StepUsage[],
    signal?: AbortSignal,
  ): Promise<Reply | undefined> {
    // The designer may take minutes; a conversation's answer is waited for by a person.
    const time = AbortSignal.timeout(timeFor(step));
    let response: Response;
    try {
      response = await send(
        `${settings.baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
          body: JSON.stringify(body),
          signal: signal === undefined ? time : AbortSignal.any([time, signal]),
        },
      );
    } catch (error) {
      throw new ClaudeError("unavailable", `Gemini could not be reached (${step})`, usage, error);
    }
    const reply: unknown = await response.json().catch(() => undefined);
    if (response.ok) return reply as Reply | undefined;

    const said = (reply as { error?: { message?: unknown; status?: unknown } } | undefined)?.error;
    const reason = typeof said?.message === "string" ? said.message : "no reason given";
    const state = typeof said?.status === "string" ? said.status : "";
    const { status } = response;
    if (keyRefused(status, reason)) {
      throw new ClaudeError("auth", `Gemini did not accept the API key (${step})`, usage);
    }
    if (status === 404) {
      throw new ClaudeError(
        "unavailable",
        `Gemini has no model "${model}" for this key (${settingOf(step, model)}) (${step})`,
        usage,
      );
    }
    // Out of money is said as too many requests, and no waiting helps it.
    if (
      status === 429 &&
      /credits? (are|is|have|has)? ?(depleted|exhausted|used up)|prepa(id|y)/i.test(reason)
    ) {
      throw new ClaudeError("credit", `Gemini has no credit left (${step})`, usage);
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

  return async (step, request, schema, given = {}) => {
    const { signal } = given;
    const model = given.model ?? modelOf(step);
    const { $schema: _, ...shape } = z.toJSONSchema(schema) as Record<string, unknown>;
    const body = {
      systemInstruction: { parts: [{ text: request.system }] },
      contents: [{ role: "user", parts: toParts(request.content) }],
      generationConfig: { responseMimeType: "application/json", responseJsonSchema: shape },
    };
    const usage: StepUsage[] = [];
    // A conversation's time is one time for the whole step, not for each try.
    const within =
      step === "chat"
        ? AbortSignal.any([
            AbortSignal.timeout(opts.chat.timeoutMs),
            ...(signal === undefined ? [] : [signal]),
          ])
        : signal;
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      const reply = (await ask(step, model, body, usage, within)) ?? {};
      const candidate = reply.candidates?.[0];
      const stopReason = candidate?.finishReason ?? reply.promptFeedback?.blockReason ?? "unknown";
      const used = reply.usageMetadata ?? {};
      const cached = used.cachedContentTokenCount ?? 0;
      usage.push({
        step,
        model,
        servedModel: reply.modelVersion ?? model,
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
  };
}

export const createGemini = (opts: Parameters<typeof askGemini>[0]): ClaudePort => portOf(askGemini(opts));
