import { describe, expect, it } from "vitest";
import { ClaudeError } from "../src/claude/client.ts";
import { type BotConfig, loadBotConfig } from "../src/config.ts";
import { checkOpenAi, createOpenAi } from "../src/openai/client.ts";
import { PLATFORMS } from "../src/platforms.ts";
import { builtinManifests } from "./helpers/catalog.ts";

const KEY = "sk-TEST-key-of-the-open-client";
const settings = (env: Record<string, string> = {}): BotConfig["openai"] =>
  loadBotConfig(
    {
      RELSPOT_BOT_TOKEN: "t",
      RELSPOT_ADMIN_IDS: "1",
      RELSPOT_AI_PROVIDER: "openai",
      OPENAI_API_KEY: KEY,
      RELSPOT_OPENAI_MODEL: "openai/gpt-test",
      ...env,
    },
    { renderConcurrency: 1 },
  ).openai;

type Scripted = { status?: number; body: unknown } | Error;
const draft = {
  outcome: "proposal",
  question: null,
  language: "ar",
  templateId: "news",
  sizes: [],
  fields: [{ key: "headline", value: "افتتاح الخط الجديد" }],
  slideFields: [],
  placements: [],
};
const answer = (content: unknown, extra: Record<string, unknown> = {}): Scripted => ({
  body: {
    model: "openai/gpt-test-0101",
    choices: [
      {
        finish_reason: "stop",
        message: {
          role: "assistant",
          content: typeof content === "string" ? content : JSON.stringify(content),
        },
      },
    ],
    usage: {
      prompt_tokens: 1200,
      completion_tokens: 80,
      prompt_tokens_details: { cached_tokens: 200 },
      cost: 0.00123,
    },
    ...extra,
  },
});
const failing = (status: number, message: string, extra: Record<string, unknown> = {}): Scripted => ({
  status,
  body: { error: { message, ...extra } },
});

interface Seen {
  url: string;
  headers: Record<string, string>;
  // biome-ignore lint/suspicious/noExplicitAny: the request as it was sent
  body: any;
}

function open(script: Scripted[], env: Record<string, string> = {}) {
  const seen: Seen[] = [];
  const fake: typeof fetch = async (input, init) => {
    seen.push({
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    });
    const next = script.shift();
    if (next === undefined) throw new Error("the test scripted no further reply");
    if (next instanceof Error) throw next;
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200 });
  };
  const port = createOpenAi({
    apiKey: KEY,
    settings: settings(env),
    design: { timeoutMs: 600_000 },
    chat: { timeoutMs: 60_000 },
    montage: { aiTimeoutMs: 300_000 },
    fetch: fake,
  });
  return { port, seen, fake };
}

const input = {
  editorText: "نص الخبر",
  media: [
    {
      id: "m1",
      kind: "image" as const,
      width: 1280,
      height: 853,
      sentAsFile: false,
      snapshot: { mediaType: "image/jpeg" as const, base64: "AAAA" },
    },
  ],
  templates: builtinManifests(),
  defaultSizes: ["9:16" as const],
};
const texts = { editorText: "نص", voice: "دليل", platforms: [PLATFORMS.x].filter((p) => p !== undefined) };
const codeOf = async (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "answered",
    (error: unknown) => (error instanceof ClaudeError ? error.code : `other: ${String(error)}`),
  );

describe("a service that speaks OpenAI's form", () => {
  it("sends the instructions, the pictures and the shape of the answer, and reads what it cost", async () => {
    const { port, seen } = open([answer(draft)]);
    const { output, usage } = await port.understand(input);
    expect(output).toEqual(draft);
    const [request] = seen;
    expect(request?.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(request?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(request?.body.model).toBe("openai/gpt-test");
    expect(request?.body.messages.map((m: { role: string }) => m.role)).toEqual(["system", "user"]);
    expect(request?.body.messages[1].content).toContainEqual({
      type: "image_url",
      image_url: { url: "data:image/jpeg;base64,AAAA" },
    });
    expect(request?.body.response_format).toMatchObject({
      type: "json_schema",
      json_schema: {
        name: "understand",
        strict: true,
        schema: { type: "object", additionalProperties: false },
      },
    });
    // OpenRouter passes a request on: only to services that keep nothing of it, and take the shape.
    expect(request?.body.provider).toEqual({ data_collection: "deny", require_parameters: true });
    expect(usage).toEqual([
      {
        step: "understand",
        model: "openai/gpt-test",
        servedModel: "openai/gpt-test-0101",
        inputTokens: 1000,
        outputTokens: 80,
        cacheReadTokens: 200,
        cacheWriteTokens: 0,
        stopReason: "stop",
        costUsd: 0.00123,
      },
    ]);
  });

  it("sends nothing of OpenRouter's to another service", async () => {
    const { port, seen } = open([answer({ texts: [] })], {
      RELSPOT_OPENAI_BASE_URL: "https://api.example.com/v1/",
    });
    await port.platformTexts(texts);
    expect(seen[0]?.url).toBe("https://api.example.com/v1/chat/completions");
    expect(seen[0]?.body.provider).toBeUndefined();
  });

  it("a service that knows no shapes is given the shape in words, from then on", async () => {
    const { port, seen } = open([
      failing(400, "This response_format type is unavailable now"),
      answer({ texts: [{ platform: "x", text: "نص" }] }),
      answer({ texts: [] }),
    ]);
    const { output } = await port.platformTexts(texts);
    expect(output).toEqual([{ platform: "x", text: "نص" }]);
    expect(seen[1]?.body.response_format).toEqual({ type: "json_object" });
    expect(seen[1]?.body.messages[0].content).toContain('"platform"');
    await port.platformTexts(texts);
    expect(seen[2]?.body.response_format).toEqual({ type: "json_object" });
  });

  it("sends a sound under the name these services know it by", async () => {
    const { port, seen } = open([answer({ language: "ar", lines: [] })]);
    await port.listen({ sound: { type: "audio", mime: "audio/mp3", base64: "AAAA" }, durationSec: 3 });
    expect(seen[0]?.body.messages.at(-1).content[0]).toEqual({
      type: "input_audio",
      input_audio: { data: "AAAA", format: "mp3" },
    });
  });

  it("tells the failures apart", async () => {
    const one = (reply: Scripted) => codeOf(open([reply]).port.understand(input));
    expect(await one(failing(401, "No auth credentials found"))).toBe("auth");
    expect(await one(failing(403, "Key not allowed"))).toBe("auth");
    expect(await one(failing(402, "Insufficient credits"))).toBe("credit");
    expect(await one(failing(429, "You exceeded your quota", { code: "insufficient_quota" }))).toBe("credit");
    expect(await one(failing(429, "Rate limit reached"))).toBe("unavailable");
    expect(await one(failing(503, "Overloaded"))).toBe("unavailable");
    expect(await one(failing(404, "No such model"))).toBe("unavailable");
    expect(await one(new TypeError("fetch failed"))).toBe("unavailable");
    // OpenRouter can answer 200 and put the failure in the body.
    expect(await one({ body: { error: { code: 502, message: "Provider returned error" } } })).toBe(
      "unavailable",
    );
  });

  it("a refusal is not asked again; a broken answer is, once", async () => {
    const declined = answer(null, {
      choices: [{ finish_reason: "stop", message: { content: null, refusal: "I cannot" } }],
    });
    expect(await codeOf(open([declined]).port.understand(input))).toBe("refused");
    const filtered = answer(null, {
      choices: [{ finish_reason: "content_filter", message: { content: "" } }],
    });
    expect(await codeOf(open([filtered]).port.understand(input))).toBe("refused");

    const { port, seen } = open([answer("not json"), answer(draft)]);
    expect((await port.understand(input)).usage).toHaveLength(2);
    expect(seen).toHaveLength(2);
    expect(await codeOf(open([answer("{}"), answer("{}")]).port.understand(input))).toBe("bad_output");
    const cut = answer("{", { choices: [{ finish_reason: "length", message: { content: "{" } }] });
    expect(await codeOf(open([cut]).port.understand(input))).toBe("bad_output");
  });

  it("the key is in no error", async () => {
    const error = await open([failing(400, `bad key ${KEY}`)])
      .port.understand(input)
      .catch((e: unknown) => e as Error);
    expect(String((error as Error).message)).not.toContain(KEY);
  });
});

describe("checking the key", () => {
  const check = (script: Scripted[], env: Record<string, string> = {}) => {
    const { fake, seen } = open(script, env);
    return checkOpenAi({
      apiKey: KEY,
      settings: settings(env),
      models: ["openai/gpt-test"],
      fetch: fake,
    }).then((found) => ({ ...found, seen }));
  };
  it("OpenRouter says whether the key is good and what is left on it", async () => {
    const found = await check([
      { body: { data: { limit_remaining: 12.5, usage_monthly: 3 } } },
      { body: { data: [{ id: "openai/gpt-test" }] } },
    ]);
    expect(found).toMatchObject({ ok: true });
    expect(found.detail).toContain("openai/gpt-test");
    expect(found.detail).toContain("$12.5 left");
    expect(found.seen.map((s) => s.url)).toEqual([
      "https://openrouter.ai/api/v1/key",
      "https://openrouter.ai/api/v1/models",
    ]);
  });
  it("names a model the service does not have, and a key it refuses", async () => {
    const missing = await check([{ body: { data: {} } }, { body: { data: [{ id: "other" }] } }]);
    expect(missing).toMatchObject({ ok: false });
    expect(missing.detail).toMatch(/openai\/gpt-test/);
    expect(await check([failing(401, "no")])).toMatchObject({
      ok: false,
      detail: "the key was refused (401)",
    });
    const plain = await check([{ body: { data: [{ id: "openai/gpt-test" }] } }], {
      RELSPOT_OPENAI_BASE_URL: "https://api.example.com/v1",
    });
    expect(plain.ok).toBe(true);
  });
});
