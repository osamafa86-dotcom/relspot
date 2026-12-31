import { expect } from "vitest";
import { chatState } from "../../src/chat/state.ts";
import type { ClaudePort } from "../../src/claude/client.ts";
import { B } from "../../src/messages.ts";
import { makeApp } from "./app.ts";
import { ONE_SIZE, previewed } from "./flow.ts";
import { huda, lastIn, linkedGroup, salem } from "./group.ts";
import { photo } from "./paths.ts";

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
    group: false,
    called: true,
    done: [],
    last: false,
    timeZone: "UTC",
  });
  expect(usage.length).toBeGreaterThan(0);
  expect(output.actions.map((action) => [action.do, action.jobId])).toEqual([["approve", 1]]);
  return `said: ${JSON.stringify(output.reply)}, with ${usage.map((entry) => `${entry.inputTokens}+${entry.outputTokens} tokens on ${entry.servedModel}`).join("; ")}`;
}

/**
 * A real model in a group whose one request, Salem's, stands at its preview. Huda pressed
 * [تعديل], so the bot waits for her words and what she writes next reaches the model without a
 * call. What she writes to a colleague has to be met with silence, and her change has to be
 * passed on. A colleague's text that she points at has to become a post, word for word.
 */
export async function knowsWhomAGroupSpeaksTo(provider: Pick<ClaudePort, "chat">): Promise<string> {
  const t = await makeApp({ env: ONE_SIZE });
  const group = linkedGroup(t);
  await t.tg.photo(salem, { chat: group, file: photo, caption: "نص الخبر" });
  await t.app.settled();
  await t.tg.press(huda, lastIn(t, group), B.edit);
  const ask = async (said: string, called: boolean, quoted?: { by: string; text: string }) => {
    const state = chatState(t, t.app.engine, {
      chatId: group.id,
      by: huda.id,
      voice: false,
      ...(quoted === undefined ? {} : { quoted }),
    });
    const { output, usage } = await provider.chat({
      state,
      history: [],
      said,
      heard: "text",
      group: true,
      called,
      done: [],
      last: false,
      timeZone: "UTC",
    });
    expect(usage.length).toBeGreaterThan(0);
    return output;
  };

  const aside = await ask("سالم، بتنزل معي نشرب قهوة؟", false);
  expect([aside.reply.trim(), aside.actions]).toEqual(["", []]);

  const change = await ask("كبّر خط العنوان", false);
  expect(change.actions.map((action) => [action.do, action.jobId])).toEqual([["edit", 1]]);

  // The group's style needs a picture, and she names the one that does without.
  const words = "أعلنت البلدية فتح جسر الشمال أمام المركبات ابتداءً من صباح الغد.";
  const post = await ask("اعمل هذا منشور بقالب النص", true, { by: "سالم", text: words });
  expect(post.actions.map((action) => [action.do, action.templateId, action.text?.trim()])).toEqual([
    ["create", "text", words],
  ]);
  return `aside: silence; change: ${JSON.stringify(change)}; post: ${JSON.stringify(post)}`;
}
