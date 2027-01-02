import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { onTestFinished } from "vitest";

/** One call a stand-in received. Header names are in lower case. */
export interface AiCall {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

/** What a stand-in answers a call with, when the test wants something else than success. */
export type Answer = { status: number; body: unknown };

async function listen(
  handle: (call: AiCall) => Answer,
): Promise<{ url: string; calls: AiCall[]; unplug(): void }> {
  const calls: AiCall[] = [];
  let unplugged = false;
  const read = (req: IncomingMessage): Promise<string> =>
    new Promise((resolve) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });
  const server: Server = createServer((req, res) => {
    if (unplugged) {
      req.socket.destroy();
      return;
    }
    void read(req).then((raw) => {
      let body: unknown;
      try {
        body = raw === "" ? undefined : JSON.parse(raw);
      } catch {
        body = raw;
      }
      const call: AiCall = {
        method: req.method ?? "GET",
        path: req.url ?? "/",
        headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)])),
        body,
      };
      calls.push(call);
      const answer = handle(call);
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    unplug() {
      unplugged = true;
      server.closeAllConnections();
    },
  };
}

const TEXTS = JSON.stringify({ texts: [{ platform: "x", text: "جاهز" }] });

/**
 * Claude's API on this machine, as far as a check needs it: it knows every model unless
 * told otherwise, and answers a message with a text for one platform.
 */
export async function claudeServer() {
  let models: Answer | undefined;
  const refused = new Map<string, Answer>();
  let messages: Answer | undefined;
  const error = (status: number, type: string, message: string): Answer => ({
    status,
    body: { type: "error", error: { type, message } },
  });
  const started = await listen((call) => {
    if (call.path.startsWith("/v1/models/")) {
      const id = decodeURIComponent(call.path.slice("/v1/models/".length).split("?")[0] ?? "");
      return (
        models ??
        refused.get(id) ?? {
          status: 200,
          body: { type: "model", id, display_name: id, created_at: "2026-01-01T00:00:00Z" },
        }
      );
    }
    if (call.path.startsWith("/v1/messages")) {
      const model = (call.body as { model?: string } | undefined)?.model ?? "claude-test";
      return (
        messages ?? {
          status: 200,
          body: {
            id: "msg_doctor",
            type: "message",
            role: "assistant",
            model,
            content: [{ type: "text", text: TEXTS }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 40, output_tokens: 8 },
          },
        }
      );
    }
    return error(404, "not_found_error", `nothing at ${call.path}`);
  });
  return {
    url: started.url,
    calls: started.calls,
    /** From now on every question about a model is answered with this error. */
    refuseModels(status: number, type: string, message: string): void {
      models = error(status, type, message);
    },
    /** From now on a question about this one model is answered with this error. */
    refuseModel(id: string, status: number, type: string, message: string): void {
      refused.set(id, error(status, type, message));
    },
    /** From now on every message is answered with this error. */
    refuseMessages(status: number, type: string, message: string): void {
      messages = error(status, type, message);
    },
    /** From now on nothing is answered: the connection is cut under each call. */
    unplug: started.unplug,
  };
}

/** Gemini's API on this machine, as far as a check needs it. */
export async function geminiServer(opts: { known?: string[] } = {}) {
  const known = opts.known ?? ["gemini-flash-latest", "gemini-pro-latest"];
  let all: Answer | undefined;
  let generate: Answer | undefined;
  const error = (status: number, state: string, message: string): Answer => ({
    status,
    body: { error: { code: status, status: state, message } },
  });
  const started = await listen((call) => {
    if (all !== undefined) return all;
    const [route = ""] = call.path.split("?");
    if (call.method === "POST" && route.endsWith(":generateContent")) {
      return (
        generate ?? {
          status: 200,
          body: {
            candidates: [{ content: { parts: [{ text: TEXTS }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 8 },
            modelVersion: "gemini-test-001",
          },
        }
      );
    }
    if (route === "/v1beta/models") {
      return {
        status: 200,
        body: {
          models: [
            ...known.map((id) => ({ name: `models/${id}`, supportedGenerationMethods: ["generateContent"] })),
            { name: "models/embedding-001", supportedGenerationMethods: ["embedContent"] },
          ],
        },
      };
    }
    if (route.startsWith("/v1beta/models/")) {
      const id = decodeURIComponent(route.slice("/v1beta/models/".length));
      if (!known.includes(id)) {
        return error(404, "NOT_FOUND", `models/${id} is not found for API version v1beta.`);
      }
      return {
        status: 200,
        body: {
          name: `models/${id}`,
          displayName: "Gemini Test",
          supportedGenerationMethods: ["generateContent"],
        },
      };
    }
    return error(404, "NOT_FOUND", `nothing at ${call.path}`);
  });
  return {
    url: started.url,
    calls: started.calls,
    /** From now on every call is answered with this error. */
    refuse(status: number, state: string, message: string): void {
      all = error(status, state, message);
    },
    /** From now on a request for content is answered with this error. */
    refuseContent(status: number, state: string, message: string): void {
      generate = error(status, state, message);
    },
  };
}

/** A service that takes OpenAI's form of a request, on this machine, as far as a check needs it. */
export async function openAiServer(opts: { known?: string[] } = {}) {
  const known = opts.known ?? ["maker/good", "maker/better"];
  let all: Answer | undefined;
  const started = await listen((call) => {
    if (all !== undefined) return all;
    if (call.path === "/v1/models") return { status: 200, body: { data: known.map((id) => ({ id })) } };
    if (call.path === "/v1/chat/completions") {
      return {
        status: 200,
        body: {
          model: (call.body as { model?: string } | undefined)?.model,
          choices: [{ finish_reason: "stop", message: { content: TEXTS } }],
          usage: { prompt_tokens: 40, completion_tokens: 8 },
        },
      };
    }
    return { status: 404, body: { error: { message: `nothing at ${call.path}` } } };
  });
  return {
    url: `${started.url}/v1`,
    calls: started.calls,
    /** From now on every call is answered with this error. */
    refuse(status: number, message: string): void {
      all = { status, body: { error: { message } } };
    },
  };
}
