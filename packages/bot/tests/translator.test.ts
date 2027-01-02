import { describe, expect, it, vi } from "vitest";
import { ClaudeError } from "../src/claude/client.ts";
import type { TermRow } from "../src/store/store.ts";
import type { ReviewInput, TranslateInput } from "../src/translation/prompts.ts";
import type { RawReview, RawTranslation } from "../src/translation/schemas.ts";
import { type TextsToTranslate, Translator } from "../src/translation/translator.ts";

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const texts = (entries: Record<string, string>, doubts: string[] = []): RawTranslation => ({
  texts: Object.entries(entries).map(([id, text]) => ({ id, text })),
  doubts,
});
const changes = (entries: Record<string, string>, doubts: string[] = []): RawReview => ({
  texts: Object.entries(entries).map(([id, text]) => ({ id, text, key: "" })),
  doubts,
});
const council: TermRow = {
  id: 1,
  source: "بلدية التل",
  language: "tr",
  target: "Tel Belediyesi",
  status: "approved",
  byId: 1,
  jobId: null,
  createdAt: 1,
};
const job: TextsToTranslate = {
  from: "ar",
  to: "tr",
  units: [
    { id: "a", what: "العنوان", text: "وصل 1500 شخص", maxChars: 30 },
    { id: "b", what: "السطر الثاني", text: "قالت بلدية التل", maxChars: 30 },
  ],
  context: "وصل 1500 شخص، قالت بلدية التل. بالتركي",
  terms: [council, { ...council, id: 2, source: "القرية", target: "Köy" }],
  banned: ["felaket"],
};
const good = { a: "1.500 kişi geldi", b: "Tel Belediyesi açıkladı" };

/** Answers in turn. An error is thrown. */
const queue = <I, O>(...answers: (O | Error)[]) =>
  vi.fn(async (_: I, _signal?: AbortSignal): Promise<O> => {
    const next = answers.shift();
    if (next === undefined) throw new Error("asked once too often");
    if (next instanceof Error) throw next;
    return next;
  });
const withAnswers = (translations: (RawTranslation | Error)[], reviews: (RawReview | Error)[]) => {
  const translate = queue<TranslateInput, RawTranslation>(...translations);
  const review = queue<ReviewInput, RawReview>(...reviews);
  return { translate, review, translator: new Translator({ translate, review, log, speech: queue() }) };
};

describe("the texts of a post in another language", () => {
  it("are translated, and read by someone else against the original", async () => {
    const t = withAnswers([texts(good, ["كتابة «التل»"])], [changes({})]);
    const done = await t.translator.texts(job);
    expect(Object.fromEntries(done.texts)).toEqual(good);
    expect(done).toMatchObject({ doubts: ["كتابة «التل»"], problems: [], reviewed: true });
    expect(t.translate).toHaveBeenCalledOnce();
    // Only the words of the glossary that the texts have.
    expect(t.translate.mock.calls[0]?.[0].terms).toEqual([council]);
    expect(t.review.mock.calls[0]?.[0]).toMatchObject({
      to: "tr",
      units: [
        { id: "a", translation: good.a },
        { id: "b", translation: good.b },
      ],
      terms: [council],
    });
  });

  it("are asked for once more where something countable is wrong, and only that part is taken", async () => {
    const t = withAnswers(
      [
        texts({ a: "Binlerce kişi geldi", b: good.b }),
        texts({ a: good.a, b: "Tel Belediyesi yine açıkladı" }),
      ],
      [changes({})],
    );
    const done = await t.translator.texts(job);
    expect(Object.fromEntries(done.texts)).toEqual(good);
    const again = t.translate.mock.calls[1]?.[0].before;
    expect(again?.problems).toHaveLength(1);
    expect(again?.problems[0]).toMatch(/"a".*1500/);
    expect(again?.texts).toContainEqual({ id: "a", text: "Binlerce kişi geldi" });
  });

  it("keep what stays wrong after that, and say so", async () => {
    const wrong = { a: "Binlerce kişi geldi", b: "Belediye açıkladı" };
    const t = withAnswers([texts(wrong), texts(wrong)], [changes({})]);
    const done = await t.translator.texts(job);
    expect(t.translate).toHaveBeenCalledTimes(2);
    expect(Object.fromEntries(done.texts)).toEqual(wrong);
    expect(done.problems.map(({ unit, problem }) => [unit.id, problem.code])).toEqual([
      ["a", "figure"],
      ["b", "term"],
    ]);
  });

  it("are asked for a third time where one has no place to stand", async () => {
    const long = { a: "1.500 kişi sabahın erken saatlerinde geldi", b: good.b };
    const t = withAnswers([texts(long), texts(long), texts(good)], [changes({})]);
    const done = await t.translator.texts(job);
    expect(done.texts.get("a")).toBe(good.a);
    expect(done.problems).toEqual([]);
  });

  it("leave a text that never came out of what they return", async () => {
    const only = { b: good.b };
    const t = withAnswers([texts(only), texts(only), texts(only)], [changes({})]);
    const done = await t.translator.texts(job);
    expect([...done.texts.keys()]).toEqual(["b"]);
    expect(done.problems.map(({ unit, problem }) => [unit.id, problem.code])).toEqual([["a", "empty"]]);
  });

  it("take what the second reader corrects, but for what breaks a check", async () => {
    const t = withAnswers(
      [texts(good)],
      [changes({ a: "Binlerce kişi geldi", b: "Tel Belediyesi duyurdu", c: "?" }, ["كتابة «التل»"])],
    );
    const done = await t.translator.texts(job);
    expect(Object.fromEntries(done.texts)).toEqual({ a: good.a, b: "Tel Belediyesi duyurdu" });
    expect(done).toMatchObject({ reviewed: true, doubts: ["كتابة «التل»"], problems: [] });
  });

  it.each(["refused", "unavailable", "bad_output"] as const)(
    "stand as the translator wrote them when the second reader fails: %s",
    async (code) => {
      const t = withAnswers([texts(good)], [new ClaudeError(code, "no", [])]);
      const done = await t.translator.texts(job);
      expect(Object.fromEntries(done.texts)).toEqual(good);
      expect(done.reviewed).toBe(false);
    },
  );

  it("are not there when the translator fails, and a request that was given up ends", async () => {
    const down = withAnswers([new ClaudeError("unavailable", "down", [])], []);
    await expect(down.translator.texts(job)).rejects.toThrow("down");
    const given = new AbortController();
    const t = withAnswers([texts(good)], [new ClaudeError("unavailable", "cut off", [])]);
    given.abort();
    await expect(t.translator.texts({ ...job, signal: given.signal })).rejects.toThrow();
  });

  it("of a post without texts are nobody's work", async () => {
    const t = withAnswers([], []);
    expect(await t.translator.texts({ ...job, units: [] })).toMatchObject({ reviewed: true, problems: [] });
  });
});
