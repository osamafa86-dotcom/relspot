import { describe, expect, it } from "vitest";
import type { Draft } from "../src/claude/schemas.ts";
import { B, M } from "../src/messages.ts";
import type { ListenInput, RecutInput } from "../src/montage/prompts.ts";
import type { RecutOutcome } from "../src/montage/schemas.ts";
import type { TranslateInput } from "../src/translation/prompts.ts";
import type { RawTranslation, RawWish } from "../src/translation/schemas.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import { inOtherWords } from "./helpers/fake-claude.ts";
import type { Sent } from "./helpers/fake-telegram.ts";
import { documents, last, now, offeredStories, posts } from "./helpers/flow.ts";
import { rawScene, rawStory } from "./helpers/montage-log.ts";
import { onlyNorth } from "./helpers/outlets.ts";
import { clip } from "./helpers/paths.ts";
import { voiceServer } from "./helpers/voice-server.ts";

/** A bot whose model hears what is said in a clip, in one size. */
const HEARS = {
  RELSPOT_AI_PROVIDER: "gemini",
  GEMINI_API_KEY: "made-up-key-for-tests",
  RELSPOT_DEFAULT_SIZES: "9:16",
};
const TEXT = "افتتاح السوق، بالتركي مع سبتايتل";
const tr = (text: string): string => inOtherWords(text, "tr");
const wish = (over: Partial<RawWish> = {}): RawWish => ({
  languages: ["tr"],
  subtitles: true,
  look: "",
  bare: false,
  material: true,
  ...over,
});
const line = (fromSec: number, toSec: number, text: string) => ({
  ...{ fromSec, toSec, speaker: "speaker 1", text },
});
const FIRST = { language: "ar", lines: [line(0.5, 2.5, "فتحنا السوق"), line(5, 7, "عاد الباعة")] };
const SECOND = { language: "ar", lines: [line(0.5, 2.5, "نحن سعداء")] };
/** What is said in the clip the sound is from: two are heard at once, in no certain order. */
const heard = ({ sound }: ListenInput) =>
  Buffer.from(sound.base64, "base64").toString().endsWith("m1") ? FIRST : SECOND;

const job = (t: TestApp, id = 1) => t.store.getJob(id);
const draftOf = (t: TestApp, id = 1): Draft => job(t, id)?.draft as Draft;
const linesOf = (t: TestApp, id = 1) => draftOf(t, id).subtitles?.[0]?.lines ?? [];
const field = (draft: Draft, key: string): string | undefined =>
  draft.fields.find((entry) => entry.key === key)?.value;
const everSaid = (t: TestApp): string =>
  JSON.stringify([...t.tg.calls("sendMessage"), ...t.tg.calls("editMessageText")]);
const cues = (t: TestApp) => t.renderer.renders.at(-1)?.spec.pieces[0]?.subtitles?.cues ?? [];
const made = (t: TestApp): number => t.claude.inputs("translate").length + t.claude.inputs("speech").length;
/** The sentences of the last request for lines, each in its words. */
const spoken = (t: TestApp): string[] =>
  t.claude
    .inputs("speech")
    .at(-1)
    ?.spoken.map(({ words }) => words.map(({ text }) => text).join(" ")) ?? [];

interface Ask {
  text?: string;
  asked?: RawWish;
  env?: Record<string, string>;
  setup?(t: TestApp): void;
}
/** Two stories of all six shots, in which everything that is said is heard. */
const aloud = {
  question: null,
  askedSec: 0,
  stories: ["كما جرت", "من النهاية"].map((title) =>
    rawStory(
      [
        rawScene(1, 0, 3),
        rawScene(2, 4.4, 7.4),
        rawScene(3, 8.7, 11.7),
        rawScene(4, 0, 3),
        rawScene(5, 4.4, 7.4),
        rawScene(6, 8.7, 11.7),
      ],
      { title, fields: [{ key: "headline", value: "افتتاح الخط الجديد" }] },
    ),
  ),
};
/** Two clips in which somebody speaks, for a montage that is wanted in Turkish with subtitles. */
const told = ({ text = TEXT, asked = wish(), env = {}, setup }: Ask = {}) =>
  offeredStories({
    env: { ...HEARS, ...env },
    text,
    setup: (t) => {
      t.claude.reply("wish", asked);
      t.claude.reply("listen", heard, heard);
      setup?.(t);
      // Where the test has stories of its own, these are not asked for.
      t.claude.reply("story", aloud);
    },
  });
async function press(t: TestApp, message: Sent, label: string): Promise<void> {
  await t.tg.press(t.editor, now(t, message), label);
  await t.app.settled();
}
/** The same, from its first story. */
async function chosen(opts: Ask = {}) {
  const t = await told(opts);
  await press(t, t.card, B.story(1));
  return { ...t, preview: last(t) };
}
async function change(t: TestApp, words: string): Promise<void> {
  await t.app.engine.requestEdit(1, words, t.editor.id);
  await t.app.settled();
}
/** A recut that keeps these scenes, by their places. */
const only =
  (...places: number[]) =>
  ({ current }: RecutInput): RecutOutcome => ({
    ...{ outcome: "story", note: "" },
    story: { ...current, scenes: places.flatMap((place) => current.scenes[place] ?? []) },
  });

describe("a montage in another language, with what is said in it under it", () => {
  it("has its stories told in the editor's words, and costs no translation before one is chosen", async () => {
    const t = await told();
    const [asked] = t.claude.inputs("story");
    expect(asked).toMatchObject({ translatedTo: "tr", subtitled: true });
    expect(made(t)).toBe(0);
    expect(job(t)?.state).toBe("proposed");
    expect(t.card.text).toContain(M.storiesBecome({ languages: ["tr"], subtitles: true }));
    expect(t.card.text).toContain("كما جرت");
  });

  it("is translated and given its lines once its story is chosen, at the times of the finished video", async () => {
    const t = await chosen();
    expect(job(t)).toMatchObject({ state: "preview_ready", specRev: 1 });
    const draft = draftOf(t);
    expect(draft).toMatchObject({ language: "tr", translation: { from: "ar", to: "tr", reviewed: true } });
    expect(field(draft, "headline")).toBe(tr("افتتاح الخط الجديد"));
    expect(linesOf(t).map(({ text }) => text)).toEqual([
      tr("فتحنا السوق"),
      tr("عاد الباعة"),
      tr("نحن سعداء"),
    ]);
    const shown = cues(t);
    expect(shown).toHaveLength(3);
    const starts = (draft.cut?.scenes ?? []).map(({ mediaId, inSec }) => ({ mediaId, inSec }));
    expect(starts).toHaveLength(6);
    // The clip of the third line begins after the three scenes of the other.
    expect(shown[2]?.fromSec).toBeGreaterThan(8);
    expect(t.renderer.renders[0]?.spec.pieces[0]?.lang).toBe("tr");
    // Both are there to be compared.
    const record = now(t, t.card).text ?? "";
    for (const text of ["فتحنا السوق", tr("فتحنا السوق"), "افتتاح الخط الجديد", tr("افتتاح الخط الجديد")]) {
      expect(record).toContain(text);
    }
    expect(record).toMatch(/6 · 0:\d\d · لقطة 6/);
  });

  it("asks the model for nothing when a scene is taken out", async () => {
    const t = await chosen();
    const before = made(t);
    const was = linesOf(t);
    t.claude.reply("lines", { lines: [], rest: "احذف المشهد الأول", question: "" });
    t.claude.reply("recut", only(1, 2, 3, 4, 5));
    await change(t, "احذف المشهد الأول");
    expect(job(t)).toMatchObject({ state: "preview_ready", specRev: 2 });
    expect(made(t)).toBe(before);
    const lines = linesOf(t);
    expect(lines.map(({ text }) => text)).toEqual([tr("عاد الباعة"), tr("نحن سعداء")]);
    expect(lines[0]?.fromSec).toBeLessThan(was[1]?.fromSec ?? 0);
    expect(draftOf(t).translation).toBeDefined();
    // The model that cuts reads the editor's language.
    expect(t.claude.inputs("recut")[0]?.current.fields).toContainEqual({
      key: "headline",
      value: "افتتاح الخط الجديد",
    });
    expect(t.claude.inputs("recut")[0]?.translated?.language).toBe("tr");
  });

  it("has only what a scene brings in translated", async () => {
    const t = await chosen({
      setup: ({ claude }) =>
        claude.reply("story", () => {
          const scenes = [rawScene(1, 0, 3), rawScene(4, 0, 3)];
          return { question: null, askedSec: 0, stories: [rawStory(scenes), rawStory(scenes)] };
        }),
    });
    expect(spoken(t)).toEqual(["فتحنا السوق", "نحن سعداء"]);
    t.claude.reply("lines", { lines: [], rest: "أضف", question: "" });
    t.claude.reply("recut", (input) => ({
      ...{ outcome: "story", note: "" },
      story: {
        ...input.current,
        scenes: [...input.current.scenes, rawScene(2, 4.5, 7.5)],
      },
    }));
    await change(t, "أضف اللقطة الثانية في النهاية");
    expect(t.claude.inputs("speech")).toHaveLength(2);
    expect(spoken(t)).toEqual(["عاد الباعة"]);
    expect(t.claude.inputs("translate")).toHaveLength(1);
    expect(linesOf(t).map(({ text }) => text)).toEqual([
      tr("فتحنا السوق"),
      tr("نحن سعداء"),
      tr("عاد الباعة"),
    ]);
  });

  it("takes a line that is written out as it is, and keeps it when the video is cut anew", async () => {
    const t = await chosen();
    await change(t, "السطر 1: Çarşıyı açtık");
    expect(t.claude.inputs("recut")).toHaveLength(0);
    expect(linesOf(t)[0]?.text).toBe("Çarşıyı açtık");
    t.claude.reply("lines", { lines: [], rest: "أقصر", question: "" });
    t.claude.reply("recut", only(0, 1));
    await change(t, "أقصر");
    expect(linesOf(t).map(({ text }) => text)).toEqual(["Çarşıyı açtık", tr("عاد الباعة")]);
  });

  it("has the texts of its scenes translated too, and made shorter by the translator", async () => {
    const label = { kind: "statement", text: "عاد الباعة إلى السوق", detail: "" } as const;
    const t = await told({
      setup: ({ claude }) =>
        claude.reply("story", () => {
          const scenes = [
            rawScene(1, 0, 4),
            rawScene(2, 4.4, 8.4),
            rawScene(3, 8.7, 13, { text: label }),
            rawScene(4, 0, 4),
            rawScene(5, 4.4, 8.4),
          ];
          return { question: null, askedSec: 0, stories: [rawStory(scenes), rawStory(scenes)] };
        }),
    });
    t.renderer.failNext([
      {
        ...{ pieceId: "p1", size: "9:16", code: "overflow", message: "does not fit" },
        details: [{ field: "scene:s3", kind: "clipped", ratio: 1.3 }],
      },
    ]);
    const brief = (input: TranslateInput): RawTranslation => ({
      texts: input.units.map(({ id, maxChars = 99 }) => ({ id, text: "Çarşı açık".slice(0, maxChars) })),
      doubts: [],
    });
    t.claude.reply("translate", brief, brief);
    await press(t, t.card, B.story(1));
    expect(job(t)?.state).toBe("preview_ready");
    expect(t.claude.inputs("recut")).toHaveLength(0);
    const again = t.claude.inputs("translate").at(-1)?.units ?? [];
    expect(again.map(({ text }) => text)).toEqual([label.text]);
    expect(again[0]?.maxChars).toBeLessThan(10);
    const text = draftOf(t).cut?.scenes.find(({ text }) => text !== undefined)?.text?.text;
    expect(text).toBe("Çarşı açık".slice(0, again[0]?.maxChars));
    expect(now(t, t.card).text).toContain(label.text);
  });

  it("is made in one more language from the same video, without being read or told again", async () => {
    const t = await chosen();
    expect(await t.app.engine.inLanguages(1, ["en"], t.editor.id)).toBe("done");
    await t.app.settled();
    expect(job(t, 2)).toMatchObject({ kind: "montage", state: "preview_ready" });
    expect(draftOf(t, 2).language).toBe("en");
    expect(draftOf(t, 2).cut?.scenes.length).toBe(draftOf(t).cut?.scenes.length);
    expect(linesOf(t, 2)[0]?.text).toBe(inOtherWords("فتحنا السوق", "en"));
    expect(t.claude.inputs("story")).toHaveLength(1);
    expect(t.claude.inputs("listen")).toHaveLength(2);
    expect(draftOf(t).language).toBe("tr");
  });

  it("is a request for each language that was asked for, from the story that is chosen", async () => {
    const t = await chosen({ asked: wish({ languages: ["tr", "en"] }) });
    expect(draftOf(t).language).toBe("tr");
    expect(draftOf(t, 2).language).toBe("en");
    expect(t.claude.inputs("story")).toHaveLength(1);
    expect(job(t, 3)).toBeUndefined();
  });

  it("goes by the page's language: it is told in the editor's and translated", async () => {
    const t = await chosen({
      text: "افتتاح السوق",
      setup: ({ store }) => onlyNorth(store, { language: "tr" }),
    });
    expect(t.claude.inputs("wish")).toHaveLength(0);
    expect(t.claude.inputs("story")[0]).toMatchObject({ translatedTo: "tr" });
    expect(t.claude.inputs("story")[0]?.outlet ?? "").not.toContain("Turkish");
    expect(field(draftOf(t), "headline")).toBe(tr("افتتاح الخط الجديد"));
    expect(linesOf(t)).toEqual([]);
  });

  it("has the stories there still when the chosen one could not be translated", async () => {
    const t = await told();
    t.claude.fail("translate", "unavailable");
    await press(t, t.card, B.story(1));
    expect(job(t)).toMatchObject({ state: "proposed", draft: null });
    await press(t, last(t), B.story(1));
    expect(job(t)?.state).toBe("preview_ready");
    expect(draftOf(t).language).toBe("tr");
  });

  it("goes on without lines where nobody speaks in the chosen scenes, and says so", async () => {
    const t = await told({ setup: ({ claude }) => claude.reply("story", () => quiet) });
    await press(t, t.card, B.story(1));
    expect(job(t)?.state).toBe("preview_ready");
    expect(linesOf(t)).toEqual([]);
    expect(JSON.stringify(t.tg.to(t.editor.id))).toContain(M.noSpeechInVideo);
  });

  it("goes out with posts that were written in the editor's words and translated, and with its lines", async () => {
    const t = await chosen();
    await press(t, t.preview, B.approve);
    expect(job(t)?.state).toBe("delivered");
    expect(t.claude.inputs("texts")[0]?.editorText).toContain("افتتاح الخط الجديد");
    expect(t.claude.inputs("texts")[0]?.translatedTo).toBe("tr");
    expect(posts(t).every(({ text }) => text?.startsWith("TR"))).toBe(true);
    const srt = documents(t).flatMap(({ files }) => files.filter(({ name }) => name.endsWith(".srt")));
    expect(srt.map(({ name }) => name)).toEqual(["relspot-1-p1.tr.srt"]);
    expect(srt[0]?.text).toContain(tr("نحن سعداء"));
  });
});

/** Two stories of what nobody speaks in. */
const quiet = {
  question: null,
  askedSec: 0,
  stories: [1, 2].map(() => rawStory([rawScene(3, 9, 12), rawScene(6, 9, 12)])),
};

describe("subtitles for a montage that has none", () => {
  const plain = (opts: Ask = {}) => chosen({ text: "افتتاح السوق", ...opts });

  it("come to the video as it is, in its own language or another", async () => {
    const t = await plain();
    const scenes = draftOf(t).cut?.scenes;
    expect(cues(t)).toEqual([]);
    expect(await t.app.engine.addSubtitles(1, { languages: ["tr"] }, t.editor.id)).toBe("done");
    await t.app.settled();
    expect(job(t)).toMatchObject({ state: "preview_ready", specRev: 2 });
    expect(draftOf(t).cut?.scenes.map(({ id, inSec }) => [id, inSec])).toEqual(
      scenes?.map(({ id, inSec }) => [id, inSec]),
    );
    expect(linesOf(t)).toHaveLength(3);
    expect(t.claude.inputs("recut")).toHaveLength(0);
    expect(t.claude.inputs("listen")).toHaveLength(2);
  });

  it("are kept in mind until a story is chosen", async () => {
    const t = await told({ text: "افتتاح السوق" });
    expect(await t.app.engine.addSubtitles(1, { look: "headline" }, t.editor.id)).toBe("done");
    await t.app.settled();
    expect(job(t)).toMatchObject({ state: "proposed", wish: { subtitles: true, look: "headline" } });
    await press(t, t.card, B.story(1));
    expect(linesOf(t).map(({ text }) => text)).toEqual(["فتحنا السوق", "عاد الباعة", "نحن سعداء"]);
  });

  it("make a montage like one that was approved", async () => {
    const t = await plain();
    await press(t, t.preview, B.approve);
    expect(await t.app.engine.addSubtitles(1, {}, t.editor.id)).toBe("done");
    await t.app.settled();
    expect(linesOf(t)).toEqual([]);
    expect(job(t, 2)?.state).toBe("preview_ready");
    expect(linesOf(t, 2)).toHaveLength(3);
    expect(t.claude.inputs("story")).toHaveLength(1);
  });

  it("are not promised where nobody speaks, or where the template has no place for them", async () => {
    const silent = await offeredStories({ env: HEARS, text: "افتتاح السوق" });
    expect(await silent.app.engine.addSubtitles(1, {}, silent.editor.id)).toBe("no_speech");
    const t = await plain({
      setup: ({ claude }) =>
        claude.reply("story", () => ({
          ...quiet,
          stories: [1, 2].map(() => rawStory([rawScene(1, 0, 4)], { templateId: "frame", fields: [] })),
        })),
    });
    expect(await t.app.engine.addSubtitles(1, {}, t.editor.id)).toBe("no_place");
    expect(job(t)).toMatchObject({ state: "preview_ready", specRev: 1 });
  });

  it("change their look with the words as they are", async () => {
    const t = await chosen();
    const before = made(t);
    expect(await t.app.engine.setLook(1, "headline", t.editor.id)).toBe("done");
    await t.app.settled();
    expect(t.renderer.renders.at(-1)?.spec.pieces[0]?.subtitles?.look).toBe("headline");
    expect(made(t)).toBe(before);
    expect(everSaid(t)).toContain("سبتايتل");
  });
});

describe("a montage that is read aloud in Arabic, and wanted in another language", () => {
  const SCRIPT = "اقتحمت قوات الاحتلال بلدة قباطية فجر اليوم. وانسحبت بعد ساعتين.";

  it("has what the voice says written under it, without anybody writing the sound out", async () => {
    const server = await voiceServer();
    // Nobody hears here: what was read aloud is known to the letter.
    const t = await makeApp({
      voiceKey: "sk-test-of-a-narration",
      env: { RELSPOT_ELEVENLABS_BASE_URL: server.url, RELSPOT_DEFAULT_SIZES: "9:16" },
    });
    t.store.setVoice({ name: "مراسل الشمال", voiceId: "voice-1", by: 1001 }, 1);
    t.claude.reply("reading", { script: SCRIPT, names: [] });
    t.claude.reply("wish", wish());
    await t.tg.video(t.editor, {
      file: clip,
      caption: `فيديو بالتركي مع سبتايتل، بصوت مراسل الشمال:\n${SCRIPT}`,
    });
    await t.app.settled();
    await press(t, last(t), B.approveVoice);
    if (job(t)?.state === "proposed") await press(t, last(t), B.story(1));
    expect(job(t)).toMatchObject({ state: "preview_ready", wish: { language: "tr", subtitles: true } });
    const draft = draftOf(t);
    expect(draft).toMatchObject({ language: "tr", cut: { generatedVoice: true } });
    expect(linesOf(t).map(({ source }) => source)).toEqual([
      "اقتحمت قوات الاحتلال بلدة قباطية فجر اليوم.",
      "وانسحبت بعد ساعتين.",
    ]);
    expect(cues(t)).toHaveLength(2);
    expect(cues(t).every(({ speaker }) => speaker === undefined)).toBe(true);
    expect(t.renderer.renders.at(-1)?.spec.pieces[0]?.lang).toBe("tr");
  });
});
