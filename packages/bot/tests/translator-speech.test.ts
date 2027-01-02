import { describe, expect, it, vi } from "vitest";
import { ClaudeError } from "../src/claude/client.ts";
import type { Said } from "../src/montage/log.ts";
import { spokenOf } from "../src/translation/cues.ts";
import type { ReviewInput, SpeechInput } from "../src/translation/prompts.ts";
import type { RawReview, RawSpan, RawSpeech } from "../src/translation/schemas.ts";
import { type SpeechToTranslate, Translator } from "../src/translation/translator.ts";

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const says = (fromSec: number, text: string, speaker = "speaker 1"): Said => ({
  speaker,
  fromSec,
  toSec: fromSec + 4,
  text,
});
const span = (from: number, to: number, text: string, key = ""): RawSpan => ({ from, to, text, key });
const answer = (cues: RawSpan[], more: Partial<RawSpeech> = {}): RawSpeech => ({
  cues,
  speakers: [],
  names: [],
  doubts: [],
  ...more,
});
const nothing: RawReview = { texts: [], doubts: [] };
const queue = <I, O>(...answers: (O | Error)[]) =>
  vi.fn(async (_: I, _signal?: AbortSignal): Promise<O> => {
    const next = answers.shift();
    if (next === undefined) throw new Error("asked once too often");
    if (next instanceof Error) throw next;
    return next;
  });
const withAnswers = (speeches: (RawSpeech | Error)[], reviews: (RawReview | Error)[]) => {
  const speech = queue<SpeechInput, RawSpeech>(...speeches);
  const review = queue<ReviewInput, RawReview>(...reviews);
  const translate = queue<never, never>();
  return { speech, review, translator: new Translator({ translate, speech, review, log }) };
};

const job: SpeechToTranslate = {
  from: "ar",
  to: "tr",
  look: "line",
  // «أنا كمال حداد» are the words 1 to 3, «زرعنا 1500 شجرة هنا» 4 to 7.
  spoken: spokenOf([says(0, "أنا كمال حداد"), says(5, "زرعنا 1500 شجرة هنا")]),
  terms: [],
};
const good = [span(1, 3, "Ben Kemal Haddad"), span(4, 7, "Buraya 1.500 ağaç diktik")];

describe("what is said in a clip, in another language", () => {
  it("comes as lines with their times, read by someone else against what was said", async () => {
    const t = withAnswers(
      [
        answer(good, {
          speakers: [{ speaker: "speaker 1", name: "Kemal Haddad", role: "çiftçi" }],
          doubts: ["كتابة «حداد»"],
        }),
      ],
      [nothing],
    );
    const done = await t.translator.speech(job);
    expect(done.lines).toEqual([
      { fromSec: 0, toSec: 4, source: "أنا كمال حداد", text: "Ben Kemal Haddad" },
      {
        fromSec: 5,
        toSec: 9,
        source: "زرعنا 1500 شجرة هنا",
        text: "Buraya 1.500 ağaç diktik",
        speaker: "Kemal Haddad, çiftçi",
      },
    ]);
    expect(done).toMatchObject({ doubts: ["كتابة «حداد»"], problems: [], reviewed: true });
    expect(t.review.mock.calls[0]?.[0]).toMatchObject({
      speech: true,
      units: [
        { text: "أنا كمال حداد", translation: "Ben Kemal Haddad", maxChars: 64 },
        { translation: "Buraya 1.500 ağaç diktik" },
      ],
    });
  });

  it("is asked for once more when lines do not cover the words, or a figure is gone", async () => {
    const t = withAnswers([answer([good[0] as RawSpan, span(4, 6, "Ağaç diktik")]), answer(good)], [nothing]);
    const done = await t.translator.speech(job);
    expect(done.lines[1]?.text).toBe("Buraya 1.500 ağaç diktik");
    const problems = t.speech.mock.calls[1]?.[0].before?.problems.join("\n");
    expect(problems).toMatch(/word 7 has no line/);
    expect(problems).toMatch(/line 2.*1500/);
  });

  it("does not miss a figure that stands a line earlier or later than it is said", async () => {
    const spread = [
      span(1, 3, "Ben Kemal Haddad"),
      span(4, 5, "Buraya diktiğimiz"),
      span(6, 7, "1.500 ağaç var"),
    ];
    const t = withAnswers([answer(spread)], [nothing]);
    expect((await t.translator.speech(job)).problems).toEqual([]);
  });

  it("is kept with what stays wrong, which is told by the number of its line", async () => {
    const wrong = [good[0] as RawSpan, span(4, 7, "Çok ağaç diktik")];
    const t = withAnswers([answer(wrong), answer(wrong)], [nothing]);
    const done = await t.translator.speech(job);
    expect(done.lines.map(({ text }) => text)).toEqual(["Ben Kemal Haddad", "Çok ağaç diktik"]);
    expect(done.problems).toEqual([{ no: 2, problem: { code: "figure", figure: "1500" } }]);
  });

  it("says which sentences have no line at all", async () => {
    const half = answer([good[0] as RawSpan]);
    const t = withAnswers([half, half], [nothing]);
    const done = await t.translator.speech(job);
    expect(done.lines[1]).toMatchObject({ source: "زرعنا 1500 شجرة هنا", text: "…" });
    expect(done.problems).toEqual([{ no: 2, problem: { code: "empty" } }]);
  });

  it("takes the second reader's lines, each with an end set apart where the look shows one", async () => {
    const t = withAnswers(
      [
        answer([
          span(1, 3, "Ben Kemal Haddad", "Kemal Haddad"),
          span(4, 7, "Buraya 1.500 ağaç diktik", "ağaç diktik"),
        ]),
      ],
      [
        {
          texts: [
            { id: "l1", text: "Adım Kemal Haddad", key: "başka" },
            { id: "l2", text: "Çok ağaç diktik", key: "diktik" },
          ],
          doubts: [],
        },
      ],
    );
    const done = await t.translator.speech({ ...job, look: "headline" });
    expect(done.lines.map(({ text, key }) => [text, key])).toEqual([
      ["Adım Kemal Haddad", "Adım Kemal Haddad"],
      // This one would have lost its figure.
      ["Buraya 1.500 ağaç diktik", "ağaç diktik"],
    ]);
  });

  it("stands as it is when nobody can read it over", async () => {
    const t = withAnswers([answer(good)], [new ClaudeError("unavailable", "down", [])]);
    expect(await t.translator.speech(job)).toMatchObject({ reviewed: false, problems: [] });
  });

  it("goes part by part when it is long, and each part knows the names of those before", async () => {
    const long = spokenOf(Array.from({ length: 120 }, (_, i) => says(i * 5, "زرعنا شجرة")));
    const speech = vi.fn(async ({ spoken }: SpeechInput) =>
      answer(
        spoken.map(({ words }) => span(words[0]?.no ?? 0, words.at(-1)?.no ?? 0, "Ağaç diktik")),
        { names: [`شجرة ${spoken[0]?.words[0]?.no} = ağaç`] },
      ),
    );
    const progress: [number, number][] = [];
    const translator = new Translator({ translate: queue(), speech, review: async () => nothing, log });
    const done = await translator.speech({ ...job, spoken: long, onProgress: (...at) => progress.push(at) });
    expect(done.lines).toHaveLength(120);
    expect(done.lines.at(-1)?.fromSec).toBe(595);
    const parts = speech.mock.calls.length;
    expect(parts).toBeGreaterThan(2);
    expect(speech.mock.calls[0]?.[0].earlier).toBeUndefined();
    expect(speech.mock.calls[2]?.[0].earlier?.names).toHaveLength(2);
    expect(speech.mock.calls[1]?.[0].earlier?.last).toEqual(["Ağaç diktik", "Ağaç diktik", "Ağaç diktik"]);
    expect(progress.at(-1)).toEqual([parts, parts]);
  });

  it("is what they said, word for word, where their own language is wanted, and needs no second reader", async () => {
    const own = [span(1, 3, "أنا كمال حداد،"), span(4, 7, "زرعنا 1500 شجرة هنا.")];
    const t = withAnswers(
      [answer([own[0] as RawSpan, span(4, 7, "لقد قمنا بزراعة أشجار كثيرة")]), answer(own)],
      [],
    );
    const done = await t.translator.speech({ ...job, to: "ar" });
    expect(done.lines.map(({ text }) => text)).toEqual(["أنا كمال حداد،", "زرعنا 1500 شجرة هنا."]);
    expect(t.speech.mock.calls[1]?.[0].before?.problems.join("\n")).toMatch(/line 2.*what is said/);
    expect(t.review).not.toHaveBeenCalled();
    expect(done.reviewed).toBe(true);
  });
});
