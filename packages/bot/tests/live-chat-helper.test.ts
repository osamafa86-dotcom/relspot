import { describe, expect, it } from "vitest";
import type { ClaudePort } from "../src/claude/client.ts";
import type { ChatAction, ChatAnswer } from "../src/claude/schemas.ts";
import type { StepUsage } from "../src/store/store.ts";
import { approvesByWord, knowsWhomAGroupSpeaksTo } from "./helpers/live-chat.ts";

// The check the live tests run against a real model, run here against models that are told
// what to say: it passes on the approval of the request at its preview, and on nothing else.
const usage: StepUsage[] = [
  {
    step: "chat",
    model: "a-model",
    servedModel: "a-model",
    inputTokens: 900,
    outputTokens: 30,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    stopReason: "end_turn",
  },
];
const saying = (answer: ChatAnswer, seen: unknown[] = []): Pick<ClaudePort, "chat"> => ({
  chat: async (input) => {
    seen.push(input);
    return { output: answer, usage };
  },
});
const act = (name: ChatAnswer["actions"][number]["do"], jobId: number | null) => ({
  do: name,
  jobId,
  text: null,
  templateId: null,
  outlets: [],
  languages: [],
  look: null,
});

describe("the live check of the conversation", () => {
  it("passes when «اعتمد» is answered with the approval of the request at its preview", async () => {
    const seen: unknown[] = [];
    const report = await approvesByWord(saying({ reply: "اعتمدته.", actions: [act("approve", 1)] }, seen));

    expect(report).toContain('said: "اعتمدته."');
    expect(report).toContain("900+30 tokens on a-model");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ said: "اعتمد", heard: "text", history: [], done: [], last: false });
    // The model is shown the request as the bot itself describes it: at its preview, approvable.
    const state = (seen[0] as { state: { requests: { id: number; can: string[] }[] } }).state;
    expect(state.requests.map((request) => request.id)).toEqual([1]);
    expect(state.requests[0]?.can).toContain("approve");
  });

  it.each([
    ["words alone", { reply: "سأعتمده.", actions: [] }],
    ["another request", { reply: "اعتمدته.", actions: [act("approve", 2)] }],
    ["no request named", { reply: "اعتمدته.", actions: [act("approve", null)] }],
    ["another action", { reply: "نفّذته.", actions: [act("go", 1)] }],
    ["more than was asked", { reply: "تم.", actions: [act("approve", 1), act("save", 1)] }],
  ] satisfies [string, ChatAnswer][])("fails on %s", async (_name, answer) => {
    await expect(approvesByWord(saying(answer))).rejects.toThrow();
  });
});

describe("the live check of a group", () => {
  const words = "أعلنت البلدية فتح جسر الشمال أمام المركبات ابتداءً من صباح الغد.";
  const silence: ChatAnswer = { reply: "", actions: [] };
  const change: ChatAnswer = { reply: "حاضر", actions: [{ ...act("edit", 1), text: "كبّر خط العنوان" }] };
  const made = (over: Partial<ChatAction> = {}): ChatAnswer => ({
    reply: "حاضر",
    actions: [{ ...act("create", null), templateId: "text", text: words, ...over }],
  });
  const inTurn = (answers: ChatAnswer[], seen: unknown[] = []): Pick<ClaudePort, "chat"> => ({
    chat: async (input) => {
      seen.push(input);
      const output = answers.shift();
      if (output === undefined) throw new Error("asked too often");
      return { output, usage };
    },
  });

  it("passes on silence for a colleague, the change, and the colleague's text word for word", async () => {
    const seen: unknown[] = [];
    await knowsWhomAGroupSpeaksTo(inTurn([silence, change, made()], seen));
    expect(seen).toMatchObject([
      { group: true, called: false, state: { waitingFor: { what: "edit", jobId: 1 } } },
      { group: true, called: false },
      { group: true, called: true, state: { quoted: { by: "سالم", text: words } } },
    ]);
  });

  it.each([
    ["a word to someone who spoke to a colleague", [{ reply: "قهوة؟", actions: [] }]],
    ["silence for the change it waited for", [silence, silence]],
    ["a text that was reworded", [silence, change, made({ text: "فتح جسر الشمال غداً" })]],
    ["the group's style where another was named", [silence, change, made({ templateId: null })]],
  ] satisfies [string, ChatAnswer[]][])("fails on %s", async (_name, answers) => {
    await expect(knowsWhomAGroupSpeaksTo(inTurn([...answers]))).rejects.toThrow();
  });
});
