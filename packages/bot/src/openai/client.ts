import { z } from "zod";
import { type Ask, portOf } from "../ai/port.ts";
import { type AiStep, MONTAGE_MS } from "../ai/steps.ts";
import { type AiCheck, ClaudeError, type ClaudePort } from "../claude/client.ts";
import type { StepRequest } from "../claude/prompts.ts";
import type { BotConfig } from "../config.ts";
import { post } from "../gemini/post.ts";
import type { StepUsage } from "../store/store.ts";

/** A reply that is not the output asked for is asked for once more. */
const ATTEMPTS = 2;

type Part =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } }
  | { type: "input_audio"; input_audio: { data: string; format: string } };

/** What is read of a reply. Every field may be missing. */
interface Reply {
  model?: string;
  choices?: {
    finish_reason?: string | null;
    message?: { content?: string | null; refusal?: string | null };
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number | null } | null;
    /** OpenRouter says what the request cost, in dollars. */
    cost?: number | null;
  };
  error?: { message?: unknown; code?: unknown };
}

/** A step's content as OpenAI's form has it: the same pictures, sounds and texts, in the same order. */
function toParts(content: StepRequest["content"]): Part[] {
  return content.map((block) => {
    if (block.type === "text") return { type: "text", text: block.text };
    if (block.type === "audio") {
      return {
        type: "input_audio",
        input_audio: { data: block.base64, format: block.mime.replace(/^.*\//, "") },
      };
    }
    if (block.type === "image" && block.source.type === "base64") {
      return {
        type: "image_url",
        image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` },
      };
    }
    throw new Error(`a "${block.type}" block cannot be sent in OpenAI's form`);
  });
}

/** OpenRouter passes requests on to others, and is told what it may do with them. */
const isOpenRouter = (settings: BotConfig["openai"]): boolean =>
  new URL(settings.baseUrl).hostname.endsWith("openrouter.ai");

/**
 * The same steps as Claude's over any service that takes OpenAI's form of a request. The
 * instructions and the shapes are the ones written for Claude; the answer is asked for as
 * JSON of the step's shape and parsed here before anyone uses it. The key travels in a
 * header and is in no error.
 */
export function askOpenAi(opts: {
  apiKey: string;
  settings: BotConfig["openai"];
  design: Pick<BotConfig["design"], "timeoutMs">;
  chat: Pick<BotConfig["chat"], "timeoutMs">;
  /** The steps of a montage. Without it, five minutes each. */
  montage?: Pick<BotConfig["montage"], "aiTimeoutMs">;
  fetch?: typeof fetch;
}): Ask {
  const { apiKey, settings } = opts;
  const { name } = settings;
  // Not node's fetch: it gives up after five minutes a request that was allowed more.
  const send = opts.fetch ?? post;
  const clean = (text: string): string =>
    (apiKey === "" ? text : text.replaceAll(apiKey, "***")).slice(0, 300);
  /** The service turned the shape away once: it is told the shape in words from then on. */
  let inWords = false;

  const timeFor = (step: AiStep): number =>
    step === "design"
      ? opts.design.timeoutMs
      : step === "chat"
        ? opts.chat.timeoutMs
        : step === "footage" || step === "story" || step === "recut" || step === "listen"
          ? (opts.montage?.aiTimeoutMs ?? MONTAGE_MS)
          : settings.timeoutMs;

  /** What a failure means, by its status and what the service says of it. */
  function failure(
    status: number,
    reply: Reply | undefined,
    step: AiStep,
    model: string,
    usage: StepUsage[],
  ) {
    const said = reply?.error;
    const reason = typeof said?.message === "string" ? clean(said.message) : "no reason given";
    const code = typeof said?.code === "string" ? said.code : "";
    if (
      status === 402 ||
      code === "insufficient_quota" ||
      /insufficient (credit|balance|quota)/i.test(reason)
    ) {
      return new ClaudeError("credit", `${name} has no credit left (${step})`, usage);
    }
    if (status === 401 || status === 403) {
      return new ClaudeError("auth", `${name} did not accept the API key (${step})`, usage);
    }
    if (status === 404) {
      return new ClaudeError("unavailable", `${name} has no model "${model}" for this key (${step})`, usage);
    }
    if (status === 408 || status === 429 || status >= 500) {
      return new ClaudeError(
        "unavailable",
        `${name} could not be reached: ${status} ${reason} (${step})`,
        usage,
      );
    }
    return new Error(`${name} refused the request: ${status}: ${reason} (${step})`);
  }

  return async (step, request, schema, given = {}) => {
    const model = given.model ?? settings.model;
    const { $schema: _, ...shape } = z.toJSONSchema(schema) as Record<string, unknown>;
    const usage: StepUsage[] = [];
    // One time for the whole step where a person waits, for each try otherwise.
    const whole = step === "chat" ? AbortSignal.timeout(timeFor(step)) : undefined;

    const ask = async (): Promise<Reply> => {
      const words = `\n\nYour whole answer is one JSON object of this JSON Schema, and nothing else:\n${JSON.stringify(shape)}`;
      const body = {
        model,
        messages: [
          { role: "system", content: inWords ? request.system + words : request.system },
          { role: "user", content: toParts(request.content) },
        ],
        response_format: inWords
          ? { type: "json_object" }
          : { type: "json_schema", json_schema: { name: step, strict: true, schema: shape } },
        ...(isOpenRouter(settings)
          ? { provider: { data_collection: "deny", ...(inWords ? {} : { require_parameters: true }) } }
          : {}),
      };
      const time = whole ?? AbortSignal.timeout(timeFor(step));
      let response: Response;
      try {
        response = await send(`${settings.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(body),
          signal: given.signal === undefined ? time : AbortSignal.any([time, given.signal]),
        });
      } catch (error) {
        throw new ClaudeError("unavailable", `${name} could not be reached (${step})`, usage, error);
      }
      const reply = (await response.json().catch(() => undefined)) as Reply | undefined;
      if (response.ok && reply?.error === undefined) return reply ?? {};
      const code = reply?.error?.code;
      const status = response.ok ? (typeof code === "number" ? code : 502) : response.status;
      const reason = String(reply?.error?.message ?? "");
      if (!inWords && status === 400 && /response_format|json_schema|structured output/i.test(reason)) {
        inWords = true;
        return ask();
      }
      throw failure(status, reply, step, model, usage);
    };

    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      const reply = await ask();
      const [choice] = reply.choices ?? [];
      const stopReason = choice?.finish_reason ?? "unknown";
      const used = reply.usage ?? {};
      const cached = used.prompt_tokens_details?.cached_tokens ?? 0;
      usage.push({
        step,
        model,
        servedModel: reply.model ?? model,
        inputTokens: Math.max(0, (used.prompt_tokens ?? 0) - cached),
        outputTokens: used.completion_tokens ?? 0,
        cacheReadTokens: cached,
        cacheWriteTokens: 0,
        stopReason,
        ...(typeof used.cost === "number" ? { costUsd: used.cost } : {}),
      });
      if (stopReason === "content_filter" || choice?.message?.refusal) {
        throw new ClaudeError("refused", `${name} declined the request (${step})`, usage);
      }
      if (stopReason === "length") {
        throw new ClaudeError("bad_output", `${name}'s reply stopped early: length (${step})`, usage);
      }
      try {
        // Told the shape in words, a model may fence its answer.
        const text = (choice?.message?.content ?? "").trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
        return { output: schema.parse(JSON.parse(text)), usage };
      } catch {
        // Not JSON, or not the shape: asked for once more.
      }
    }
    throw new ClaudeError("bad_output", `${name} did not return the structured output (${step})`, usage);
  };
}

export const createOpenAi = (opts: Parameters<typeof askOpenAi>[0]): ClaudePort => portOf(askOpenAi(opts));

/**
 * Asks the service for the models the settings name: whether the key is accepted and may use
 * them. OpenRouter lists its models to anyone, so there the key itself is asked about, and
 * what is left on it is told. Nothing is generated.
 */
export async function checkOpenAi(opts: {
  apiKey: string;
  settings: BotConfig["openai"];
  models: readonly string[];
  fetch?: typeof fetch;
}): Promise<AiCheck> {
  const { apiKey, settings } = opts;
  const send = opts.fetch ?? fetch;
  const get = async (route: string): Promise<{ status: number; body: unknown }> => {
    const response = await send(`${settings.baseUrl}/${route}`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(15_000),
    });
    return { status: response.status, body: await response.json().catch(() => undefined) };
  };
  const refused = (status: number): AiCheck => ({ ok: false, detail: `the key was refused (${status})` });
  try {
    let left = "";
    if (isOpenRouter(settings)) {
      const { status, body } = await get("key");
      if (status === 401 || status === 403) return refused(status);
      const remaining = (body as { data?: { limit_remaining?: unknown } } | undefined)?.data?.limit_remaining;
      if (typeof remaining === "number") left = ` ($${Math.round(remaining * 100) / 100} left on the key)`;
    }
    const { status, body } = await get("models");
    if (status === 401 || status === 403) return refused(status);
    if (status >= 400) return { ok: false, detail: `${settings.name} answered ${status}` };
    const list = (body as { data?: { id?: unknown }[] } | undefined)?.data ?? [];
    const known = new Set(list.map((model) => model.id));
    const missing = opts.models.filter((model) => !known.has(model) && !known.has(model.replace(/:.*$/, "")));
    if (missing.length > 0) {
      return {
        ok: false,
        detail: `${settings.name} has no model ${missing.map((m) => `"${m}"`).join(", ")}`,
      };
    }
    return { ok: true, detail: `${settings.name}: ${opts.models.join(", ")}${left}` };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return { ok: false, detail: `${settings.name} could not be reached at ${settings.baseUrl} (${why})` };
  }
}
