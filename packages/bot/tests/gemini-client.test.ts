import { describe, expect, it } from "vitest";
import { ClaudeError } from "../src/claude/client.ts";
import type { EditInput, MediaBrief, TextsInput, UnderstandInput } from "../src/claude/prompts.ts";
import { RULES } from "../src/claude/prompts.ts";
import type { Draft } from "../src/claude/schemas.ts";
import { type BotConfig, loadBotConfig } from "../src/config.ts";
import { createGemini } from "../src/gemini/client.ts";
import { PLATFORMS } from "../src/platforms.ts";
import { builtinManifests } from "./helpers/catalog.ts";

const KEY = "AIza-TEST-key-of-the-gemini-client";
const settings = (env: Record<string, string> = {}): BotConfig["gemini"] =>
  loadBotConfig(
    {
      RELSPOT_BOT_TOKEN: "t",
      RELSPOT_ADMIN_IDS: "1",
      RELSPOT_AI_PROVIDER: "gemini",
      GEMINI_API_KEY: KEY,
      RELSPOT_GEMINI_MODEL: "gemini-test",
      ...env,
    },
    { renderConcurrency: 1 },
  ).gemini;

const draft: Draft = {
  outcome: "proposal",
  question: null,
  language: "ar",
  templateId: "news",
  sizes: [],
  fields: [{ key: "headline", value: "افتتاح الخط الجديد" }],
  slideFields: [],
  placements: [],
};
const brief: MediaBrief = {
  id: "m1",
  kind: "image",
  width: 1280,
  height: 853,
  sentAsFile: false,
  snapshot: { mediaType: "image/jpeg", base64: "AAAA" },
};
const understandInput: UnderstandInput = {
  editorText: "نص الخبر",
  media: [brief],
  templates: builtinManifests(),
  defaultSizes: ["9:16", "1:1"],
};
const editInput: EditInput = {
  editorText: "نص الخبر",
  instruction: "قصّر العنوان",
  current: draft,
  media: [brief],
  templates: builtinManifests(),
  previews: [],
};
const textsInput: TextsInput = {
  editorText: "نص الخبر",
  voice: "دليل",
  platforms: [PLATFORMS.x, PLATFORMS.telegram].filter((p) => p !== undefined),
};

/** What Gemini answers: a status and a body, or a failure of the connection. */
type Scripted = { status?: number; body: unknown } | Error;

/** A reply whose one candidate holds `text` and stopped for `finishReason`. */
const answer = (text: unknown, extra: Record<string, unknown> = {}): Scripted => ({
  body: {
    candidates: [
      {
        content: { role: "model", parts: [{ text: typeof text === "string" ? text : JSON.stringify(text) }] },
        finishReason: "STOP",
      },
    ],
    usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 80, totalTokenCount: 1280 },
    modelVersion: "gemini-test-001",
    ...extra,
  },
});

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: {
    systemInstruction: { parts: { text: string }[] };
    contents: { role: string; parts: Record<string, unknown>[] }[];
    generationConfig: Record<string, unknown>;
  };
  signal: AbortSignal | null;
}

function gemini(script: Scripted[], env: Record<string, string> = {}) {
  const seen: Seen[] = [];
  const fake: typeof fetch = async (input, init) => {
    seen.push({
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: JSON.parse(String(init?.body)),
      signal: init?.signal ?? null,
    });
    const next = script.shift();
    if (next === undefined) throw new Error("the test scripted no further reply");
    if (next instanceof Error) throw next;
    return new Response(JSON.stringify(next.body), {
      status: next.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
  return {
    port: createGemini({
      apiKey: KEY,
      settings: settings(env),
      design: { timeoutMs: 600_000 },
      chat: { timeoutMs: 60_000 },
      fetch: fake,
    }),
    seen,
  };
}

const failure = async (work: Promise<unknown>): Promise<ClaudeError> => {
  const error = await work.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ClaudeError);
  return error as ClaudeError;
};

describe("createGemini", () => {
  it("asks for the step's shape: instructions, pictures and text in order, JSON by schema, the key in a header", async () => {
    const t = gemini([answer(draft)]);
    await t.port.understand(understandInput);
    const [request] = t.seen;
    expect(request?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent",
    );
    expect(request?.url).not.toContain(KEY);
    expect(request?.headers["x-goog-api-key"]).toBe(KEY);
    expect(request?.headers["content-type"]).toBe("application/json");

    const instructions = request?.body.systemInstruction.parts.map((part) => part.text).join("");
    expect(instructions?.startsWith(RULES)).toBe(true);
    expect(request?.body.contents).toHaveLength(1);
    expect(request?.body.contents[0]?.role).toBe("user");
    const parts = request?.body.contents[0]?.parts ?? [];
    // The picture first, as the instructions say "the pictures above".
    expect(parts[0]).toEqual({ inlineData: { mimeType: "image/jpeg", data: "AAAA" } });
    expect(parts.slice(1).every((part) => typeof part.text === "string")).toBe(true);
    expect(parts.map((part) => part.text ?? "").join("\n")).toContain("نص الخبر");

    const config = request?.body.generationConfig ?? {};
    expect(config.responseMimeType).toBe("application/json");
    const schema = config.responseJsonSchema as Record<string, unknown>;
    expect(schema.type).toBe("object");
    expect(schema.required).toContain("outcome");
    expect(schema.$schema).toBeUndefined();
    expect(request?.signal).not.toBeNull();
  });

  it("takes the address and the model from the settings", async () => {
    const t = gemini([answer(draft)], {
      RELSPOT_GEMINI_BASE_URL: "http://127.0.0.1:9911/",
      RELSPOT_GEMINI_MODEL: "gemini-pro-latest",
    });
    await t.port.understand(understandInput);
    expect(t.seen[0]?.url).toBe("http://127.0.0.1:9911/v1beta/models/gemini-pro-latest:generateContent");
  });

  it("returns the parsed draft and what the request used", async () => {
    const t = gemini([
      answer(draft, {
        usageMetadata: {
          promptTokenCount: 1200,
          cachedContentTokenCount: 200,
          candidatesTokenCount: 80,
          thoughtsTokenCount: 300,
        },
      }),
    ]);
    const { output, usage } = await t.port.understand(understandInput);
    expect(output).toEqual(draft);
    expect(usage).toEqual([
      {
        step: "understand",
        model: "gemini-test",
        servedModel: "gemini-test-001",
        // What was read from a cache is counted apart; thinking is output.
        inputTokens: 1000,
        outputTokens: 380,
        cacheReadTokens: 200,
        cacheWriteTokens: 0,
        stopReason: "STOP",
      },
    ]);
  });

  it("leaves the model's thoughts out of the answer", async () => {
    const t = gemini([
      {
        body: {
          candidates: [
            {
              content: {
                parts: [
                  { text: "The editor wants a news card…", thought: true },
                  { text: JSON.stringify(draft).slice(0, 40) },
                  { text: JSON.stringify(draft).slice(40) },
                ],
              },
              finishReason: "STOP",
            },
          ],
        },
      },
    ]);
    expect((await t.port.understand(understandInput)).output).toEqual(draft);
  });

  it("applies an edit and writes the platform texts through the same door", async () => {
    const t = gemini([
      answer({ ...draft, designerBrief: null }),
      answer({ texts: [{ platform: "x", text: "نص" }] }),
    ]);
    expect((await t.port.edit(editInput)).output).toMatchObject({ templateId: "news" });
    expect((await t.port.platformTexts(textsInput)).output).toEqual([{ platform: "x", text: "نص" }]);
    expect(t.seen[1]?.body.generationConfig.responseJsonSchema).toMatchObject({ required: ["texts"] });
  });

  it("a blocked prompt and a safety stop are refusals", async () => {
    const blocked = gemini([{ body: { promptFeedback: { blockReason: "SAFETY" }, usageMetadata: {} } }]);
    const first = await failure(blocked.port.understand(understandInput));
    expect(first.code).toBe("refused");
    expect(first.usage[0]?.stopReason).toBe("SAFETY");

    for (const finishReason of ["SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII"]) {
      const stopped = gemini([{ body: { candidates: [{ finishReason }] } }]);
      expect((await failure(stopped.port.understand(understandInput))).code).toBe("refused");
      expect(stopped.seen).toHaveLength(1);
    }
  });

  it("asks once more when the reply is not the shape asked for, then gives up as bad_output", async () => {
    const recovered = gemini([answer("not json at all"), answer(draft)]);
    const { output, usage } = await recovered.port.understand(understandInput);
    expect(output).toEqual(draft);
    expect(usage).toHaveLength(2);

    const never = gemini([answer({ outcome: "proposal" }), answer({ candidates: "none" })]);
    const error = await failure(never.port.understand(understandInput));
    expect(error.code).toBe("bad_output");
    expect(error.usage).toHaveLength(2);
    expect(never.seen).toHaveLength(2);
  });

  it("says a reply that ran out of room stopped early", async () => {
    const t = gemini([
      { body: { candidates: [{ content: { parts: [{ text: "{" }] }, finishReason: "MAX_TOKENS" }] } },
    ]);
    const error = await failure(t.port.understand(understandInput));
    expect(error.code).toBe("bad_output");
    expect(error.message).toContain("MAX_TOKENS");
    expect(t.seen).toHaveLength(1);
  });

  it("a refused key is auth; a rate limit, a server error, no connection and a timeout are unavailable", async () => {
    const google = (status: number, state: string, message: string): Scripted => ({
      status,
      body: { error: { code: status, message, status: state } },
    });
    const auth: Scripted[] = [
      google(400, "INVALID_ARGUMENT", "API key not valid. Please pass a valid API key."),
      google(401, "UNAUTHENTICATED", "Request had invalid authentication credentials."),
      google(403, "PERMISSION_DENIED", "Your API key was reported as leaked."),
    ];
    for (const reply of auth) {
      const t = gemini([reply]);
      expect((await failure(t.port.understand(understandInput))).code).toBe("auth");
    }

    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    const unavailable: Scripted[] = [
      google(429, "RESOURCE_EXHAUSTED", "Quota exceeded."),
      google(500, "INTERNAL", "An internal error has occurred."),
      google(503, "UNAVAILABLE", "The model is overloaded."),
      google(404, "NOT_FOUND", "models/gemini-test is not found for API version v1beta."),
      new TypeError("fetch failed"),
      timeout,
    ];
    for (const reply of unavailable) {
      const t = gemini([reply]);
      const error = await failure(t.port.understand(understandInput));
      expect(error.code).toBe("unavailable");
      expect(error.usage).toEqual([]);
      // Not asked again here: whether to try again is the job's to decide.
      expect(t.seen).toHaveLength(1);
    }
    const missing = await failure(
      gemini([google(404, "NOT_FOUND", "models/gemini-test is not found")]).port.understand(understandInput),
    );
    expect(missing.message).toContain("gemini-test");
    expect(missing.message).toContain("RELSPOT_GEMINI_MODEL");
  });

  it("passes another refusal of the request on with Google's reason, and without the key", async () => {
    const t = gemini([
      {
        status: 400,
        body: { error: { code: 400, status: "INVALID_ARGUMENT", message: "Unable to process input image." } },
      },
    ]);
    const error = await t.port.understand(understandInput).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ClaudeError);
    expect((error as Error).message).toContain("Unable to process input image.");
    expect((error as Error).message).toContain("400");
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(KEY);
  });

  it("gives each request the time the settings allow", async () => {
    const t = gemini([answer(draft)], { RELSPOT_GEMINI_TIMEOUT_MS: "5000" });
    expect(settings({ RELSPOT_GEMINI_TIMEOUT_MS: "5000" }).timeoutMs).toBe(5000);
    await t.port.understand(understandInput);
    expect(t.seen[0]?.signal?.aborted).toBe(false);
  });
});
