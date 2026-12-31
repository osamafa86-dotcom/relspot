import {
  ClaudeError,
  type ClaudeErrorCode,
  type ClaudePort,
  type StepResult,
} from "../../src/claude/client.ts";
import type {
  ChatInput,
  DesignInput,
  EditInput,
  TextsInput,
  UnderstandInput,
} from "../../src/claude/prompts.ts";
import type { ChatAnswer, DesignOutcome, Draft, EditOutcome, FieldEntry } from "../../src/claude/schemas.ts";
import type { ClaudeStep } from "../../src/config.ts";
import type { StepUsage } from "../../src/store/store.ts";

type Texts = { platform: string; text: string }[];
interface Steps {
  understand: { input: UnderstandInput; output: Draft };
  edit: { input: EditInput; output: EditOutcome };
  texts: { input: TextsInput; output: Texts };
  design: { input: DesignInput; output: DesignOutcome };
  chat: { input: ChatInput; output: ChatAnswer };
}
type Answer<S extends ClaudeStep> =
  Steps[S]["output"] | ClaudeError | ((input: Steps[S]["input"]) => Steps[S]["output"]);

export type ClaudeCall = { [S in ClaudeStep]: { step: S; input: Steps[S]["input"] } }[ClaudeStep];

/** Text the built-in templates accept, so that a test needs a script only where the answer matters. */
const USUAL_FIELDS: Record<string, FieldEntry[]> = {
  news: [
    { key: "category", value: "عاجل" },
    { key: "headline", value: "افتتاح الخط الجديد" },
    { key: "highlight", value: "من المركز إلى المطار" },
  ],
  quote: [
    { key: "quote", value: "سنفتتح الخط الجديد هذا الشهر." },
    { key: "speaker", value: "رئيس البلدية" },
  ],
  frame: [],
  text: [{ key: "headline", value: "افتتاح الخط الجديد" }],
};

export const usageEntry = (step: ClaudeStep): StepUsage => ({
  step,
  model: "claude-opus-5-6",
  servedModel: "claude-opus-5-6",
  inputTokens: 100,
  outputTokens: 20,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  stopReason: "end_turn",
});

/**
 * Stands in for Claude. Each step answers from its script, in order; once the script is
 * used up it gives its usual answer: a news proposal (or the pinned template), the draft
 * unchanged for an edit, and one line for each platform. Its designer hands back the files
 * it was given with the draft's text, and keeps that design in a correction round. In a
 * conversation it says a word and does nothing.
 */
export class FakeClaude implements ClaudePort {
  readonly calls: ClaudeCall[] = [];
  /** The signal each designer request came with, call by call. */
  readonly designSignals: (AbortSignal | undefined)[] = [];
  #script: { [S in ClaudeStep]: Answer<S>[] } = {
    understand: [],
    edit: [],
    texts: [],
    design: [],
    chat: [],
  };
  #gates = new Map<ClaudeStep, Promise<void>>();
  #waiting = new Map<ClaudeStep, number>();
  #heldWaiters = new Map<ClaudeStep, (() => void)[]>();
  /** Gates for single messages of a conversation, by the words of the message. */
  #saidGates = new Map<string, { open: Promise<void>; reached(): void }>();

  /** Queues answers for a step: an output, a function of the input, or a ClaudeError to throw. */
  reply<S extends ClaudeStep>(step: S, ...answers: Answer<S>[]): void {
    (this.#script[step] as Answer<S>[]).push(...answers);
  }

  /** The step's next call fails with this code. */
  fail(step: ClaudeStep, code: ClaudeErrorCode): void {
    (this.#script[step] as ClaudeError[]).push(
      new ClaudeError(code, `scripted failure: ${code}`, [usageEntry(step)]),
    );
  }

  /** What the step was given, call by call. */
  inputs<S extends ClaudeStep>(step: S): Steps[S]["input"][] {
    return this.calls.filter((call) => call.step === step).map((call) => call.input) as Steps[S]["input"][];
  }

  /** Calls to this step wait until the returned gate is released. */
  hold(step: ClaudeStep): { release(): void } {
    let open: () => void = () => {};
    this.#gates.set(
      step,
      new Promise<void>((resolve) => {
        open = resolve;
      }),
    );
    return {
      release: () => {
        this.#gates.delete(step);
        open();
      },
    };
  }

  /**
   * The conversation's request for a message with exactly these words waits until the
   * gate is released; requests for other messages go on. `reached` resolves once it waits.
   */
  holdSaid(said: string): { release(): void; reached: Promise<void> } {
    let release: () => void = () => {};
    let reached: () => void = () => {};
    const open = new Promise<void>((resolve) => {
      release = resolve;
    });
    const arrived = new Promise<void>((resolve) => {
      reached = resolve;
    });
    this.#saidGates.set(said, { open, reached });
    return {
      release: () => {
        this.#saidGates.delete(said);
        release();
      },
      reached: arrived,
    };
  }

  /** Resolves once a call to this step is waiting at its gate. */
  held(step: ClaudeStep): Promise<void> {
    if ((this.#waiting.get(step) ?? 0) > 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.#heldWaiters.set(step, [...(this.#heldWaiters.get(step) ?? []), resolve]);
    });
  }

  understand(input: UnderstandInput): Promise<StepResult<Draft>> {
    return this.#answer("understand", input, () => {
      const templateId = input.pinnedTemplateId ?? "news";
      return {
        outcome: "proposal",
        question: null,
        language: "ar",
        templateId,
        sizes: [],
        fields: USUAL_FIELDS[templateId] ?? [],
        slideFields: [],
        placements: [],
      };
    });
  }

  edit(input: EditInput): Promise<StepResult<EditOutcome>> {
    return this.#answer("edit", input, () => input.current);
  }

  platformTexts(input: TextsInput): Promise<StepResult<Texts>> {
    return this.#answer("texts", input, () =>
      input.platforms.map((platform) => ({ platform: platform.id, text: `نص ${platform.name}` })),
    );
  }

  /**
   * Like a provider whose answer is on its way: it comes even when nobody waits for it any
   * more. What each request was given to be called off by is kept in `designSignals`.
   */
  design(input: DesignInput, signal?: AbortSignal): Promise<StepResult<DesignOutcome>> {
    this.designSignals.push(signal);
    return this.#answer("design", input, () =>
      input.review
        ? { outcome: "keep" }
        : { outcome: "design", files: input.base.files, fields: input.current.fields, note: "تصميم جديد" },
    );
  }

  chat(input: ChatInput): Promise<StepResult<ChatAnswer>> {
    return this.#answer(
      "chat",
      input,
      () => ({ reply: "حاضر", actions: [] }),
      this.#saidGates.get(input.said),
    );
  }

  async #answer<S extends ClaudeStep>(
    step: S,
    input: Steps[S]["input"],
    usual: () => Steps[S]["output"],
    held?: { open: Promise<void>; reached(): void },
  ): Promise<StepResult<Steps[S]["output"]>> {
    this.calls.push({ step, input } as ClaudeCall);
    const gate = this.#gates.get(step);
    if (gate) {
      this.#waiting.set(step, (this.#waiting.get(step) ?? 0) + 1);
      for (const wake of this.#heldWaiters.get(step) ?? []) wake();
      this.#heldWaiters.delete(step);
      await gate;
      this.#waiting.set(step, (this.#waiting.get(step) ?? 1) - 1);
    }
    if (held !== undefined) {
      held.reached();
      await held.open;
    }
    const next = (this.#script[step] as Answer<S>[]).shift();
    if (next instanceof ClaudeError) throw next;
    const output =
      next === undefined
        ? usual()
        : typeof next === "function"
          ? (next as (input: Steps[S]["input"]) => Steps[S]["output"])(input)
          : next;
    return { output, usage: [usageEntry(step)] };
  }
}
