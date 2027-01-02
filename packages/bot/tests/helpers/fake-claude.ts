import type { AiStep } from "../../src/ai/steps.ts";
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
import type { FootageInput, ListenInput, RecutInput, StoryInput } from "../../src/montage/prompts.ts";
import type {
  RawHeard,
  RawLook,
  RawScene,
  RawStory,
  RecutOutcome,
  StoryOutcome,
} from "../../src/montage/schemas.ts";
import type { Reading, ReadingInput } from "../../src/narration/reading.ts";
import { outletsNamedIn } from "../../src/outlets/names.ts";
import type { OutletProfileInput, OutletsInput } from "../../src/outlets/prompts.ts";
import type { OutletAnswer, OutletsMeant } from "../../src/outlets/schemas.ts";
import type { StepUsage } from "../../src/store/store.ts";
import type {
  LearnInput,
  LinesInput,
  ReviewInput,
  SpeechInput,
  TranslateInput,
  WishInput,
} from "../../src/translation/prompts.ts";
import type {
  RawLearned,
  RawLines,
  RawReview,
  RawSpeech,
  RawTranslation,
  RawWish,
} from "../../src/translation/schemas.ts";
import { termsIn } from "../../src/translation/terms.ts";
import { identityAnswer } from "./outlets.ts";

type Texts = { platform: string; text: string }[];
interface Steps {
  outlets: { input: OutletsInput; output: OutletsMeant };
  reading: { input: ReadingInput; output: Reading };
  outlet: { input: OutletProfileInput; output: OutletAnswer };
  understand: { input: UnderstandInput; output: Draft };
  edit: { input: EditInput; output: EditOutcome };
  texts: { input: TextsInput; output: Texts };
  design: { input: DesignInput; output: DesignOutcome };
  chat: { input: ChatInput; output: ChatAnswer };
  listen: { input: ListenInput; output: RawHeard };
  footage: { input: FootageInput; output: RawLook[] };
  story: { input: StoryInput; output: StoryOutcome };
  recut: { input: RecutInput; output: RecutOutcome };
  wish: { input: WishInput; output: RawWish };
  translate: { input: TranslateInput; output: RawTranslation };
  speech: { input: SpeechInput; output: RawSpeech };
  review: { input: ReviewInput; output: RawReview };
  lines: { input: LinesInput; output: RawLines };
  learn: { input: LearnInput; output: RawLearned };
}
/** The steps it answers. */
type FakeStep = keyof Steps;
type Answer<S extends FakeStep> =
  Steps[S]["output"] | ClaudeError | ((input: Steps[S]["input"]) => Steps[S]["output"]);

export type ClaudeCall = { [S in FakeStep]: { step: S; input: Steps[S]["input"] } }[FakeStep];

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

/** The shots a list of them names, with their seconds, as the log writes them. */
export const shotsListed = (text: string): { no: number; from: number; to: number }[] =>
  [...text.matchAll(/^- (\d+) \| \S+ \| (?:([\d.]+)–([\d.]+) s|picture)/gm)].map((match) => ({
    no: Number(match[1]),
    from: Number(match[2] ?? 0),
    to: Number(match[3] ?? 3),
  }));

export const plainScene = (shot: number, fromSec: number, toSec: number): RawScene => ({
  shot,
  fromSec,
  toSec,
  speed: 1,
  whole: false,
  join: "cut",
  sound: "low",
  voice: { file: "", fromSec: 0 },
  text: { kind: "none", text: "", detail: "" },
});

/** What is asked as a part of another step. */
const PART_OF: Record<Exclude<FakeStep, AiStep>, AiStep> = {
  outlets: "understand",
  outlet: "design",
  wish: "understand",
  speech: "translate",
  lines: "translate",
  learn: "review",
  reading: "understand",
};

/**
 * A text in another language, as far as the program can tell: in Latin letters, with the
 * figures of the original and the words of the glossary that it has.
 */
export function inOtherWords(text: string, to: string, terms: TranslateInput["terms"] = []): string {
  const kept = [
    ...termsIn(
      text,
      terms.map((term, id) => ({ id, ...term })),
    ).map(({ target }) => target),
    ...(text.match(/\d+(?:[.,]\d+)*/g) ?? []),
  ];
  const letters = [...text].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) % 26 ** 4, 7);
  // A word of its own for every text, without a figure that the original has not.
  const word = [0, 1, 2, 3]
    .map((i) => String.fromCharCode(97 + (Math.floor(letters / 26 ** i) % 26)))
    .join("");
  return [to.toUpperCase(), word, ...kept].join(" ");
}

export const usageEntry = (step: FakeStep): StepUsage => ({
  step: step in PART_OF ? PART_OF[step as keyof typeof PART_OF] : (step as AiStep),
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
  /** The same for the requests of a translation: translating, the lines of a clip, the second reader. */
  readonly translateSignals: (AbortSignal | undefined)[] = [];
  #script: { [S in FakeStep]: Answer<S>[] } = {
    outlets: [],
    reading: [],
    outlet: [],
    understand: [],
    edit: [],
    texts: [],
    design: [],
    chat: [],
    listen: [],
    footage: [],
    story: [],
    recut: [],
    wish: [],
    translate: [],
    speech: [],
    review: [],
    lines: [],
    learn: [],
  };
  #gates = new Map<FakeStep, Promise<void>>();
  #waiting = new Map<FakeStep, number>();
  #heldWaiters = new Map<FakeStep, (() => void)[]>();
  /** Gates for single messages of a conversation, by the words of the message. */
  #saidGates = new Map<string, { open: Promise<void>; reached(): void }>();

  /** Queues answers for a step: an output, a function of the input, or a ClaudeError to throw. */
  reply<S extends FakeStep>(step: S, ...answers: Answer<S>[]): void {
    (this.#script[step] as Answer<S>[]).push(...answers);
  }

  /** The step's next call fails with this code. */
  fail(step: FakeStep, code: ClaudeErrorCode): void {
    (this.#script[step] as ClaudeError[]).push(
      new ClaudeError(code, `scripted failure: ${code}`, [usageEntry(step)]),
    );
  }

  /** What the step was given, call by call. */
  inputs<S extends FakeStep>(step: S): Steps[S]["input"][] {
    return this.calls.filter((call) => call.step === step).map((call) => call.input) as Steps[S]["input"][];
  }

  /** Calls to this step wait until the returned gate is released. */
  hold(step: FakeStep): { release(): void } {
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
  held(step: FakeStep): Promise<void> {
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

  /** Every outlet the text names is meant, unless a test says otherwise. */
  outletsMeant(input: OutletsInput): Promise<StepResult<OutletsMeant>> {
    return this.#answer("outlets", input, () => ({ outlets: outletsNamedIn(input.text, input.outlets) }));
  }

  /** All of the text is read aloud, and no name in it is hard, unless a test says otherwise. */
  reading(input: ReadingInput): Promise<StepResult<Reading>> {
    return this.#answer("reading", input, () => ({ script: input.text, names: [] }));
  }

  /** The identity as it stands, else a whole one whose logo is the first picture that was sent. */
  outletProfile(input: OutletProfileInput): Promise<StepResult<OutletAnswer>> {
    return this.#answer(
      "outlet",
      input,
      () => input.present ?? identityAnswer({ logo: input.pictures[0]?.id ?? "" }),
    );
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

  /** Nobody speaks, unless a test says what is said. */
  listen(input: ListenInput): Promise<StepResult<RawHeard>> {
    return this.#answer("listen", input, () => ({ language: "", lines: [] }));
  }

  /** Every shot of the list, seen and usable. */
  footage(input: FootageInput): Promise<StepResult<RawLook[]>> {
    return this.#answer("footage", input, () =>
      shotsListed(input.shots).map(({ no }) => ({
        shot: no,
        seen: `لقطة رقم ${no}`,
        use: "usable",
        whole: false,
        focus: [{ picture: 1, x: 0.5, y: 0.5 }],
      })),
    );
  }

  /** Two stories: the shots as they come, and the other way round. */
  story(input: StoryInput): Promise<StepResult<StoryOutcome>> {
    return this.#answer("story", input, () => {
      const scenes = shotsListed(input.material)
        .slice(0, 8)
        .map(({ no, from, to }) => plainScene(no, from, Math.min(to, from + 3)));
      const templateId = input.pinnedTemplateId ?? "news";
      const story = (title: string, order: RawScene[]): RawStory => ({
        title,
        summary: `تبدأ باللقطة ${order[0]?.shot ?? "؟"}.`,
        language: "ar",
        templateId,
        sizes: [],
        fields: USUAL_FIELDS[templateId] ?? [],
        scenes: order,
        music: { file: "", fromSec: 0, level: 1 },
      });
      return {
        question: null,
        stories: [story("كما جرت", scenes), story("من النهاية", [...scenes].reverse())],
      };
    });
  }

  /** The video as it is. */
  recut(input: RecutInput): Promise<StepResult<RecutOutcome>> {
    return this.#answer("recut", input, () => ({ outcome: "story", story: input.current, note: "" }));
  }

  /** Nothing is asked of language or subtitles, unless a test says so. */
  wish(input: WishInput): Promise<StepResult<RawWish>> {
    return this.#answer("wish", input, () => ({
      languages: [],
      subtitles: false,
      look: "",
      bare: false,
      material: true,
    }));
  }

  translate(input: TranslateInput, signal?: AbortSignal): Promise<StepResult<RawTranslation>> {
    this.translateSignals.push(signal);
    return this.#answer("translate", input, () => ({
      texts: input.units.map(({ id, text }) => ({ id, text: inOtherWords(text, input.to, input.terms) })),
      doubts: [],
    }));
  }

  /** A line for each sentence; the words themselves where no other language is asked for. */
  translateSpeech(input: SpeechInput, signal?: AbortSignal): Promise<StepResult<RawSpeech>> {
    this.translateSignals.push(signal);
    return this.#answer("speech", input, () => ({
      cues: input.spoken.map(({ words }) => {
        const said = words.map(({ text }) => text).join(" ");
        const text = input.from === input.to ? said : inOtherWords(said, input.to, input.terms);
        return {
          from: words[0]?.no ?? 0,
          to: words.at(-1)?.no ?? 0,
          text,
          key: input.look === "headline" ? (text.split(" ").at(-1) ?? "") : "",
        };
      }),
      speakers: [],
      names: [],
      doubts: [],
    }));
  }

  /** Nothing to correct. */
  review(input: ReviewInput, signal?: AbortSignal): Promise<StepResult<RawReview>> {
    this.translateSignals.push(signal);
    return this.#answer("review", input, () => ({ texts: [], doubts: [] }));
  }

  /** Nothing of the lines is meant. */
  lines(input: LinesInput): Promise<StepResult<RawLines>> {
    return this.#answer("lines", input, () => ({ lines: [], rest: input.instruction, question: "" }));
  }

  learn(input: LearnInput): Promise<StepResult<RawLearned>> {
    return this.#answer("learn", input, () => ({ terms: [] }));
  }

  async #answer<S extends FakeStep>(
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
