import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { UnderstandInput } from "../src/claude/prompts.ts";
import { loadBotConfig } from "../src/config.ts";
import { createGemini } from "../src/gemini/client.ts";
import { post } from "../src/gemini/post.ts";
import { builtinManifests } from "./helpers/catalog.ts";

/** A server on this machine that answers as `handle` says. Closed when the test ends. */
async function server(handle: (req: IncomingMessage, res: ServerResponse, body: string) => void) {
  const made = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => handle(req, res, Buffer.concat(chunks).toString("utf8")));
  });
  await new Promise<void>((resolve) => made.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    made.closeAllConnections();
    made.close();
  });
  return `http://127.0.0.1:${(made.address() as AddressInfo).port}`;
}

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
/** Gemini's reply that carries the draft. */
const reply = JSON.stringify({
  candidates: [{ content: { parts: [{ text: JSON.stringify(draft) }] }, finishReason: "STOP" }],
  usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 8 },
  modelVersion: "gemini-test-001",
});
const input: UnderstandInput = {
  editorText: "نص الخبر",
  media: [],
  templates: builtinManifests(),
  defaultSizes: ["9:16", "1:1"],
};
const settings = (baseUrl: string, env: Record<string, string> = {}) =>
  loadBotConfig(
    {
      RELSPOT_BOT_TOKEN: "t",
      RELSPOT_ADMIN_IDS: "1",
      RELSPOT_AI_PROVIDER: "gemini",
      GEMINI_API_KEY: "AIza-TEST-key",
      RELSPOT_GEMINI_MODEL: "gemini-test",
      RELSPOT_GEMINI_BASE_URL: baseUrl,
      ...env,
    },
    { renderConcurrency: 1 },
  ).gemini;

describe("one request over node's own client", () => {
  it("sends the method, the headers and the body, and gives back the status, the headers and the body", async () => {
    const seen: { method?: string; url?: string; key?: string; body?: string }[] = [];
    const url = await server((req, res, body) => {
      seen.push({ method: req.method, url: req.url, key: String(req.headers["x-goog-api-key"]), body });
      res.writeHead(200, { "content-type": "application/json", "x-request": "r1" });
      res.end(JSON.stringify({ ok: true, نص: "عربي" }));
    });
    const response = await post(`${url}/v1beta/models/m:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": "k" },
      body: JSON.stringify({ سؤال: "ما الجديد؟" }),
    });
    expect(seen).toEqual([
      {
        method: "POST",
        url: "/v1beta/models/m:generateContent",
        key: "k",
        body: JSON.stringify({ سؤال: "ما الجديد؟" }),
      },
    ]);
    expect(response.status).toBe(200);
    expect(response.ok).toBe(true);
    expect(response.headers.get("x-request")).toBe("r1");
    expect(await response.json()).toEqual({ ok: true, نص: "عربي" });
  });

  it("gives back a refusal as a reply, not as a failure", async () => {
    const url = await server((_req, res) => {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED" } }));
    });
    const response = await post(url, { method: "POST", body: "{}" });
    expect(response.ok).toBe(false);
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: { status: "RESOURCE_EXHAUSTED" } });
  });

  it("is called off by its signal while no answer has begun", async () => {
    const url = await server(() => {
      // Takes the request, and never answers it.
    });
    const started = Date.now();
    const error = await post(url, { method: "POST", body: "{}", signal: AbortSignal.timeout(80) }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("is called off by its signal while the answer is still coming", async () => {
    const url = await server((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"candidates":');
    });
    const error = await post(url, { method: "POST", body: "{}", signal: AbortSignal.timeout(80) }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
  });

  it("sends nothing when its signal has already ended", async () => {
    let asked = 0;
    const url = await server((_req, res) => {
      asked += 1;
      res.end("{}");
    });
    const error = await post(url, { method: "POST", body: "{}", signal: AbortSignal.abort() }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect(asked).toBe(0);
  });

  it("fails when nothing listens at the address", async () => {
    const error = await post("http://127.0.0.1:9/", { method: "POST", body: "{}" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
  });
});

describe("what the Gemini client sends its requests with", () => {
  it("is not node's fetch, which gives a request up after five minutes whatever time it was allowed", async () => {
    const url = await server((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(reply);
    });
    // Anything that went through fetch would fail here.
    vi.stubGlobal("fetch", () => Promise.reject(new Error("fetch was used")));
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const port = createGemini({
      apiKey: "AIza-TEST-key",
      settings: settings(url),
      design: { timeoutMs: 600_000 },
      chat: { timeoutMs: 60_000 },
    });
    expect((await port.understand(input)).output).toEqual(draft);
  });

  // Five minutes and more of waiting: run by hand with RELSPOT_SLOW_TESTS=1.
  it.runIf(process.env.RELSPOT_SLOW_TESTS === "1")(
    "waits for an answer that begins after more than five minutes",
    async () => {
      const url = await server((_req, res) => {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(reply);
        }, 310_000);
      });
      const port = createGemini({
        apiKey: "AIza-TEST-key",
        settings: settings(url, { RELSPOT_GEMINI_TIMEOUT_MS: "400000" }),
        design: { timeoutMs: 400_000 },
        chat: { timeoutMs: 60_000 },
      });
      const started = Date.now();
      expect((await port.understand(input)).output).toEqual(draft);
      expect(Date.now() - started).toBeGreaterThan(305_000);
    },
    420_000,
  );
});
