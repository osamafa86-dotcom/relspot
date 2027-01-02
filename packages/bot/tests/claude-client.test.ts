import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { ClaudeError, createClaude } from "../src/claude/client.ts";
import type { EditInput, MediaBrief, TextsInput, UnderstandInput } from "../src/claude/prompts.ts";
import type { Draft } from "../src/claude/schemas.ts";
import { type BotConfig, loadBotConfig } from "../src/config.ts";
import { PLATFORMS } from "../src/platforms.ts";
import { builtinManifests } from "./helpers/catalog.ts";
import { FakeClaude } from "./helpers/fake-claude.ts";

const settings = (env: Record<string, string> = {}): BotConfig["claude"] =>
  loadBotConfig({ RELSPOT_BOT_TOKEN: "t", RELSPOT_ADMIN_IDS: "1", ...env }, { renderConcurrency: 1 }).claude;
/** The designer's limits: these tests ask for the other steps. */
const design = { timeoutMs: 600_000, maxTokens: 32_000 };
/** The conversation's time: these tests ask for the steps that make a design. */
const chat = { timeoutMs: 60_000 };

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

interface Reply {
  stop_reason?: string;
  model?: string;
  /** The reply's blocks; a string is one text block. */
  content?: string | unknown[];
  usage?: Record<string, number | null>;
}
type Scripted = Reply | Error;

/** The parts of a request the tests look at. */
interface SentBody {
  model: string;
  max_tokens: number;
  betas: string[];
  fallbacks: unknown;
  thinking: unknown;
  output_config: {
    effort: string;
    format: { type: string; schema: { properties: Record<string, unknown> } };
  };
  system: unknown;
  messages: { role: string; content: { type: string }[] }[];
  stream?: unknown;
  tools?: unknown;
}
interface SentOptions {
  timeout?: number;
}

/** A client whose create() records what it was sent and answers from a script. */
function stub(...script: Scripted[]) {
  const sent: { body: SentBody; options: SentOptions }[] = [];
  const client = {
    beta: {
      messages: {
        create: async (body: SentBody, options: SentOptions) => {
          sent.push({ body, options });
          const next = script.shift();
          if (!next) throw new Error("the script has no reply left");
          if (next instanceof Error) throw next;
          const content = next.content ?? JSON.stringify(draft);
          return {
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: next.model ?? body.model,
            stop_reason: next.stop_reason ?? "end_turn",
            content: typeof content === "string" ? [{ type: "text", text: content }] : content,
            usage: {
              input_tokens: 1200,
              output_tokens: 300,
              cache_read_input_tokens: 1000,
              cache_creation_input_tokens: 0,
              ...next.usage,
            },
          };
        },
      },
    },
  } as unknown as Pick<Anthropic, "beta">;
  return { client, sent };
}

const entry = (over: Record<string, unknown> = {}) => ({
  step: "understand",
  model: "claude-opus-5-6",
  servedModel: "claude-opus-5-6",
  inputTokens: 1200,
  outputTokens: 300,
  cacheReadTokens: 1000,
  cacheWriteTokens: 0,
  stopReason: "end_turn",
  ...over,
});

const caught = async (work: Promise<unknown>): Promise<ClaudeError> => {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof ClaudeError)) throw new Error(`expected a ClaudeError, got ${String(error)}`);
  return error;
};

// biome-ignore lint/suspicious/noExplicitAny: each of the SDK's error classes fixes its own status type
const apiError = (Kind: new (...args: any[]) => Error, status: number): Error =>
  new Kind(status, { type: "error", error: { type: "x", message: "no" } }, "no", new Headers());

describe("the request to Claude", () => {
  it("asks for structured output from the step's model, with adaptive thinking, fallbacks and a cached system text", async () => {
    const { client, sent } = stub({});
    await createClaude({ client, settings: settings(), design, chat }).understand(understandInput);
    expect(sent).toHaveLength(1);
    const first = sent[0];
    if (!first) throw new Error("nothing was sent");
    const { body, options } = first;
    expect(body.model).toBe("claude-opus-5-6");
    expect(body.max_tokens).toBe(16000);
    expect(body.betas).toEqual(["server-side-fallback-2026-07-01", "structured-outputs-2025-12-15"]);
    expect(body.fallbacks).toBe("default");
    expect(body.thinking).toEqual({ type: "adaptive" });
    expect(body.output_config.effort).toBe("high");
    expect(body.output_config.format.type).toBe("json_schema");
    expect(body.output_config.format.schema.properties.templateId).toBeDefined();
    expect(body.system).toEqual([
      { type: "text", text: expect.any(String), cache_control: { type: "ephemeral" } },
    ]);
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.role).toBe("user");
    expect(body.messages[0]?.content.map((c) => c.type)).toEqual(["image", "text"]);
    expect(body.stream).toBeUndefined();
    expect(body.tools).toBeUndefined();
    expect(options.timeout).toBe(120_000);
  });

  it("uses each step's own model, effort and output shape", async () => {
    const { client, sent } = stub(
      {},
      { content: JSON.stringify({ ...draft, designerBrief: null }) },
      { content: '{"texts":[]}' },
    );
    const claude = createClaude({
      client,
      settings: settings({
        RELSPOT_MODEL_EDIT: "claude-sonnet-5-6",
        RELSPOT_EFFORT_EDIT: "medium",
        RELSPOT_MODEL_TEXTS: "claude-haiku-5-5",
        RELSPOT_EFFORT_TEXTS: "low",
        RELSPOT_CLAUDE_TIMEOUT_MS: "45000",
      }),
      design,
      chat,
    });
    await claude.understand(understandInput);
    const edited = await claude.edit(editInput);
    const texts = await claude.platformTexts(textsInput);
    expect(sent.map((s) => [s.body.model, s.body.output_config.effort, s.options.timeout])).toEqual([
      ["claude-opus-5-6", "high", 45000],
      ["claude-sonnet-5-6", "medium", 45000],
      ["claude-haiku-5-5", "low", 45000],
    ]);
    expect(sent[1]?.body.output_config.format.schema.properties.designerBrief).toBeDefined();
    expect(sent[2]?.body.output_config.format.schema.properties.texts).toBeDefined();
    expect(edited.usage[0]).toMatchObject({ step: "edit", model: "claude-sonnet-5-6" });
    expect(texts.usage[0]).toMatchObject({ step: "texts", model: "claude-haiku-5-5" });
  });
});

describe("a finished reply", () => {
  it("gives the parsed output and one usage entry", async () => {
    const { client } = stub({});
    const result = await createClaude({ client, settings: settings(), design, chat }).understand(
      understandInput,
    );
    expect(result.output).toEqual(draft);
    expect(result.usage).toEqual([entry()]);
  });

  it("records the model that answered when a fallback served the request, and reads its answer", async () => {
    const { client } = stub({
      model: "claude-opus-4-8",
      content: [
        { type: "text", text: "I can't help with" },
        { type: "fallback", from: { model: "claude-opus-5-6" }, to: { model: "claude-opus-4-8" } },
        { type: "thinking", thinking: "" },
        { type: "text", text: JSON.stringify(draft) },
      ],
      usage: { cache_read_input_tokens: null, cache_creation_input_tokens: null },
    });
    const result = await createClaude({ client, settings: settings(), design, chat }).understand(
      understandInput,
    );
    expect(result.output).toEqual(draft);
    expect(result.usage).toEqual([
      entry({ servedModel: "claude-opus-4-8", cacheReadTokens: 0, cacheWriteTokens: 0 }),
    ]);
  });

  it("gives an edit that needs the designer as such", async () => {
    const { client } = stub({
      content: JSON.stringify({ ...draft, outcome: "needs_designer", designerBrief: "خلفية خضراء" }),
    });
    const result = await createClaude({ client, settings: settings(), design, chat }).edit(editInput);
    expect(result.output).toEqual({ outcome: "needs_designer", brief: "خلفية خضراء" });
  });

  it("gives an edit's draft without the designer's part", async () => {
    const { client } = stub({ content: JSON.stringify({ ...draft, designerBrief: null }) });
    expect(
      (await createClaude({ client, settings: settings(), design, chat }).edit(editInput)).output,
    ).toEqual(draft);
  });

  it("gives the platform texts as a list", async () => {
    const texts = [
      { platform: "x", text: "نص قصير" },
      { platform: "telegram", text: "نص كامل" },
    ];
    const { client } = stub({ content: JSON.stringify({ texts }) });
    const result = await createClaude({ client, settings: settings(), design, chat }).platformTexts(
      textsInput,
    );
    expect(result.output).toEqual(texts);
    expect(result.usage).toEqual([entry({ step: "texts" })]);
  });
});

describe("a reply that is not the output asked for", () => {
  it("is asked for once more when the schema could not be enforced", async () => {
    const { client, sent } = stub({ stop_reason: "schema_enforcement_failed", content: [] }, {});
    const result = await createClaude({ client, settings: settings(), design, chat }).understand(
      understandInput,
    );
    expect(sent).toHaveLength(2);
    expect(sent[1]?.body).toEqual(sent[0]?.body);
    expect(result.output).toEqual(draft);
    expect(result.usage).toEqual([entry({ stopReason: "schema_enforcement_failed" }), entry()]);
  });

  it("fails as bad output after the second failure, carrying what both requests used", async () => {
    const { client, sent } = stub(
      { stop_reason: "schema_enforcement_failed", content: [] },
      { stop_reason: "schema_enforcement_failed", content: [] },
      {},
    );
    const error = await caught(
      createClaude({ client, settings: settings(), design, chat }).understand(understandInput),
    );
    expect(sent).toHaveLength(2);
    expect(error.code).toBe("bad_output");
    expect(error.usage.map((u) => u.stopReason)).toEqual([
      "schema_enforcement_failed",
      "schema_enforcement_failed",
    ]);
  });

  for (const [name, content] of [
    ["text that is not JSON", "here is your answer"],
    ["JSON of another shape", '{"outcome":"proposal"}'],
    ["no text at all", []],
  ] as const) {
    it(`counts ${name} the same way`, async () => {
      const { client, sent } = stub({ content: content as string | unknown[] }, {});
      const result = await createClaude({ client, settings: settings(), design, chat }).understand(
        understandInput,
      );
      expect(sent).toHaveLength(2);
      expect(result.output).toEqual(draft);
      expect(result.usage).toHaveLength(2);
    });
  }

  it("is a refusal after one request when Claude declined", async () => {
    const { client, sent } = stub({ stop_reason: "refusal", content: "I can't help with that." }, {});
    const error = await caught(
      createClaude({ client, settings: settings(), design, chat }).understand(understandInput),
    );
    expect(sent).toHaveLength(1);
    expect(error.code).toBe("refused");
    expect(error.usage).toEqual([entry({ stopReason: "refusal" })]);
  });

  it("is bad output, without a second request, when the reply was cut at the token limit", async () => {
    const { client, sent } = stub({ stop_reason: "max_tokens", content: '{"outcome":"prop' }, {});
    const error = await caught(
      createClaude({ client, settings: settings(), design, chat }).understand(understandInput),
    );
    expect(sent).toHaveLength(1);
    expect(error.code).toBe("bad_output");
    expect(error.usage).toEqual([entry({ stopReason: "max_tokens" })]);
  });

  it("never reads the output of a reply that did not end its turn", async () => {
    // A complete, valid draft, but the reply was a refusal: it must not be used.
    const { client } = stub({ stop_reason: "refusal", content: JSON.stringify(draft) });
    expect(
      (await caught(createClaude({ client, settings: settings(), design, chat }).understand(understandInput)))
        .code,
    ).toBe("refused");
  });
});

describe("an error from the API", () => {
  for (const [Kind, status, code] of [
    [Anthropic.AuthenticationError, 401, "auth"],
    [Anthropic.PermissionDeniedError, 403, "auth"],
    [Anthropic.RateLimitError, 429, "unavailable"],
    [Anthropic.InternalServerError, 500, "unavailable"],
    [Anthropic.InternalServerError, 529, "unavailable"],
  ] as const) {
    it(`${Kind.name} (${status}) is "${code}"`, async () => {
      const { client, sent } = stub(apiError(Kind, status));
      const error = await caught(
        createClaude({ client, settings: settings(), design, chat }).understand(understandInput),
      );
      expect(sent).toHaveLength(1);
      expect(error.code).toBe(code);
      expect(error.usage).toEqual([]);
      expect(error.cause).toBeInstanceOf(Kind);
    });
  }

  it('a lost connection or a timeout is "unavailable"', async () => {
    for (const lost of [
      new Anthropic.APIConnectionError({ message: "socket hang up" }),
      new Anthropic.APIConnectionTimeoutError(),
    ]) {
      const { client } = stub(lost);
      expect(
        (
          await caught(
            createClaude({ client, settings: settings(), design, chat }).understand(understandInput),
          )
        ).code,
      ).toBe("unavailable");
    }
  });

  it("keeps what the first request used when the second one fails", async () => {
    const { client } = stub(
      { stop_reason: "schema_enforcement_failed", content: [] },
      apiError(Anthropic.RateLimitError, 429),
    );
    const error = await caught(
      createClaude({ client, settings: settings(), design, chat }).understand(understandInput),
    );
    expect(error.code).toBe("unavailable");
    expect(error.usage).toHaveLength(1);
  });

  it("any other error is passed on as it is", async () => {
    const bad = apiError(Anthropic.BadRequestError, 400);
    const { client } = stub(bad);
    await expect(
      createClaude({ client, settings: settings(), design, chat }).understand(understandInput),
    ).rejects.toBe(bad);
    const bug = new TypeError("boom");
    await expect(
      createClaude({ client: stub(bug).client, settings: settings(), design, chat }).understand(
        understandInput,
      ),
    ).rejects.toBe(bug);
  });

  it("says nothing of the request's content in its message", async () => {
    const { client } = stub({ stop_reason: "refusal", content: "no" });
    const error = await caught(
      createClaude({ client, settings: settings(), design, chat }).understand(understandInput),
    );
    expect(error.message).not.toContain("نص الخبر");
    expect(error.message).toMatch(/understand/);
  });
});

describe("the fake Claude", () => {
  it("answers each step with something the builder accepts, and records what it was given", async () => {
    const fake = new FakeClaude();
    const understood = await fake.understand(understandInput);
    expect(understood.output).toMatchObject({ outcome: "proposal", templateId: "news", language: "ar" });
    expect(understood.usage).toEqual([entry({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 0 })]);
    expect((await fake.understand({ ...understandInput, pinnedTemplateId: "quote" })).output).toMatchObject({
      templateId: "quote",
    });
    expect((await fake.edit(editInput)).output).toEqual(draft);
    expect((await fake.platformTexts(textsInput)).output.map((t) => t.platform)).toEqual(["x", "telegram"]);
    expect(fake.calls.map((c) => c.step)).toEqual(["understand", "understand", "edit", "texts"]);
    expect(fake.inputs("edit")[0]?.instruction).toBe("قصّر العنوان");
    expect(fake.inputs("understand")[1]?.pinnedTemplateId).toBe("quote");
  });

  it("answers from its script, in order, then falls back to its usual answers", async () => {
    const fake = new FakeClaude();
    const question: Draft = { ...draft, outcome: "question", question: "من القائل؟" };
    fake.reply("understand", question, (input) => ({ ...draft, language: input.exchange ? "tr" : "ar" }));
    fake.reply("edit", { outcome: "needs_designer", brief: "خلفية خضراء" });
    fake.reply("texts", [{ platform: "x", text: "نص" }]);
    expect((await fake.understand(understandInput)).output).toEqual(question);
    expect(
      (await fake.understand({ ...understandInput, exchange: { question: "q", answer: "a" } })).output
        .language,
    ).toBe("tr");
    expect((await fake.understand(understandInput)).output.outcome).toBe("proposal");
    expect((await fake.edit(editInput)).output).toEqual({ outcome: "needs_designer", brief: "خلفية خضراء" });
    expect((await fake.platformTexts(textsInput)).output).toEqual([{ platform: "x", text: "نص" }]);
  });

  it("can fail a step with a ClaudeError", async () => {
    const fake = new FakeClaude();
    fake.fail("understand", "unavailable");
    const error = await caught(fake.understand(understandInput));
    expect(error.code).toBe("unavailable");
    expect((await fake.understand(understandInput)).output.outcome).toBe("proposal");
    expect(fake.calls).toHaveLength(2);
  });

  it("can hold a step until released", async () => {
    const fake = new FakeClaude();
    const gate = fake.hold("edit");
    let done = false;
    const editing = fake.edit(editInput).then((result) => {
      done = true;
      return result;
    });
    await fake.held("edit");
    expect(done).toBe(false);
    // Other steps are not held.
    expect((await fake.understand(understandInput)).output.outcome).toBe("proposal");
    gate.release();
    expect((await editing).output).toEqual(draft);
  });
});
