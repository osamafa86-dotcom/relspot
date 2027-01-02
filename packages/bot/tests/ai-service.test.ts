import { describe, expect, it } from "vitest";
import { createAi } from "../src/ai/service.ts";
import { loadBotConfig } from "../src/config.ts";
import { Store } from "../src/store/store.ts";

const env = {
  RELSPOT_BOT_TOKEN: "1:made-up",
  RELSPOT_ADMIN_IDS: "1",
  RELSPOT_DATA_DIR: "/tmp/made-up",
  GEMINI_API_KEY: "made-up-gemini",
  OPENAI_API_KEY: "made-up-other",
  RELSPOT_OPENAI_MODEL: "openai/gpt-6.2-sol",
};
const platforms = loadBotConfig(env, { renderConcurrency: 1 }).platforms.slice(0, 1);
const texts = { editorText: "خبر", voice: "", platforms };
const answer = { texts: [{ platform: "x", text: "نص" }] };

/** Both services behind one fetch: who was asked, for which model. */
function services(down: string[] = []) {
  const asked: string[] = [];
  const answerTo = async (url: unknown, init?: RequestInit): Promise<Response> => {
    const address = String(url);
    const gemini = address.includes("generativelanguage");
    const model = gemini ? /models\/([^:]+):/.exec(address)?.[1] : JSON.parse(String(init?.body)).model;
    asked.push(`${gemini ? "gemini" : "openai"} ${model}`);
    if (down.includes(gemini ? "gemini" : "openai")) {
      return Response.json({ error: { message: "Invalid API key" } }, { status: 401 });
    }
    return gemini
      ? Response.json({
          candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(answer) }] } }],
        })
      : Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(answer) } }] });
  };
  return { asked, fetch: answerTo as typeof fetch };
}

describe("the providers of the settings", () => {
  const made = (extra: Record<string, string>, down?: string[]) => {
    const all = { ...env, ...extra };
    const store = new Store(":memory:");
    const { asked, fetch } = services(down);
    const ai = createAi({ config: loadBotConfig(all, { renderConcurrency: 1 }), env: all, store, fetch });
    return { ai, asked, store };
  };

  it("are asked as the settings and the admin's choice say, from one request to the next", async () => {
    const { ai, asked, store } = made({ RELSPOT_AI_PROVIDER: "gemini" });
    await ai.port.platformTexts(texts);
    store.setMeta("ai-preset", "strong");
    await ai.port.platformTexts(texts);
    store.setMeta("ai-preset", "");
    await ai.port.platformTexts(texts);
    expect(asked).toEqual([
      "gemini gemini-flash-latest",
      "gemini gemini-pro-latest",
      "gemini gemini-flash-latest",
    ]);
  });

  it("stand in for each other without being told to, and say so", async () => {
    const { ai, asked } = made({ RELSPOT_AI_PROVIDER: "gemini" }, ["gemini"]);
    const told: string[] = [];
    ai.onFallback((event) => told.push(`${event.from.provider} ${event.code} ${event.to.provider}`));
    const { output } = await ai.port.platformTexts(texts);
    expect(output).toEqual(answer.texts);
    expect(asked).toEqual(["gemini gemini-flash-latest", "openai openai/gpt-6.2-sol"]);
    expect(told).toEqual(["gemini auth openai"]);
  });

  it("do not stand in for each other when the settings forbid it", async () => {
    const { ai } = made({ RELSPOT_AI_PROVIDER: "gemini", RELSPOT_AI_FALLBACK: "off" }, ["gemini"]);
    await expect(ai.port.platformTexts(texts)).rejects.toMatchObject({ code: "auth", by: "Gemini" });
  });
});
