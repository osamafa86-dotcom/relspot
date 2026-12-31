import { expect } from "vitest";
import { chatState } from "../../src/chat/state.ts";
import type { ClaudePort } from "../../src/claude/client.ts";
import { ONE_SIZE, previewed } from "./flow.ts";

/**
 * A real model is told «اعتمد» by an editor whose one request stands at its preview. The
 * state is what the bot itself builds for such a chat; the model has to answer with the
 * approval of that request and nothing else.
 */
export async function approvesByWord(provider: Pick<ClaudePort, "chat">): Promise<string> {
  const t = await previewed({ env: ONE_SIZE });
  const state = chatState(t, t.app.engine, { chatId: t.editor.id, by: t.editor.id, voice: false });
  expect(state.requests.map((request) => [request.id, request.can.includes("approve")])).toEqual([[1, true]]);

  const { output, usage } = await provider.chat({
    state,
    history: [],
    said: "اعتمد",
    heard: "text",
    done: [],
    last: false,
    timeZone: "UTC",
  });
  expect(usage.length).toBeGreaterThan(0);
  expect(output.actions.map((action) => [action.do, action.jobId])).toEqual([["approve", 1]]);
  return `said: ${JSON.stringify(output.reply)}, with ${usage.map((entry) => `${entry.inputTokens}+${entry.outputTokens} tokens on ${entry.servedModel}`).join("; ")}`;
}
