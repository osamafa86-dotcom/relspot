import { describe, expect, it, vi } from "vitest";
import type { Draft } from "../src/claude/schemas.ts";
import { B, LOOK_NAMES, M } from "../src/messages.ts";
import type { RawWish } from "../src/translation/schemas.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import { FakeClaude, inOtherWords } from "./helpers/fake-claude.ts";
import type { Sent } from "./helpers/fake-telegram.ts";
import {
  apart,
  documents,
  labels,
  last,
  now,
  posts,
  restarted,
  usualDraft,
  withHeadline,
} from "./helpers/flow.ts";
import { lastIn, linkedGroup, salem } from "./helpers/group.ts";
import { northAndSouth, onlyNorth } from "./helpers/outlets.ts";
import { clip, photo } from "./helpers/paths.ts";

/** A bot whose model hears what is said in a clip, in one size. */
const HEARS = {
  RELSPOT_AI_PROVIDER: "gemini",
  GEMINI_API_KEY: "made-up-key-for-tests",
  RELSPOT_DEFAULT_SIZES: "9:16",
};
const SAID = ["أنا كمال حداد", "هذا الطريق بناه أبي", "مع أهل القرية"] as const;
const heard = (texts: readonly string[] = SAID, language = "ar") => ({
  language,
  lines: texts.map((text, i) => ({ fromSec: i * 4, toSec: i * 4 + 3, speaker: "speaker 1", text })),
});
const tr = (text: string): string => inOtherWords(text, "tr");
const wish = (over: Partial<RawWish> = {}): RawWish => ({
  languages: ["tr"],
  subtitles: false,
  look: "",
  bare: false,
  material: true,
  ...over,
});
/** «سبتايتل تركي», and nothing else. */
const SUBTITLED = wish({ subtitles: true, material: false });

const job = (t: TestApp, id = 1) => t.store.getJob(id);
const draftOf = (t: TestApp, id = 1): Draft => job(t, id)?.draft as Draft;
const linesOf = (t: TestApp, id = 1) => draftOf(t, id).subtitles?.[0]?.lines ?? [];
const wordsOf = (message: Sent): string => message.text ?? message.caption ?? "";
const field = (draft: Draft, key: string): string | undefined =>
  draft.fields.find((entry) => entry.key === key)?.value;
const everSaid = (t: TestApp): string =>
  JSON.stringify([...t.tg.calls("sendMessage"), ...t.tg.calls("editMessageText")]);
const cues = (t: TestApp) => t.renderer.renders.at(-1)?.spec.pieces[0]?.subtitles;

interface Ask {
  clip?: boolean;
  env?: Record<string, string>;
  setup?(t: TestApp): void;
}
/** Sends a picture (or a clip) with these words, and lets the bot work on it. */
async function sent(text: string, { clip: isClip = false, env = HEARS, setup }: Ask = {}) {
  const t = await makeApp({ env });
  setup?.(t);
  if (isClip) await t.tg.video(t.editor, { file: clip, seconds: 13, caption: text });
  else await t.tg.photo(t.editor, { file: photo, caption: text });
  await t.app.settled();
  return { ...t, card: last(t) };
}
/** A clip with «سبتايتل تركي»: its proposal. */
const subtitled = ({ setup, ...opts }: Ask = {}) =>
  sent("سبتايتل تركي", {
    clip: true,
    ...opts,
    setup: (t) => {
      t.claude.reply("wish", SUBTITLED);
      t.claude.reply("listen", heard());
      setup?.(t);
    },
  });
async function press(t: TestApp, message: Sent, label: string): Promise<void> {
  await t.tg.press(t.editor, now(t, message), label);
  await t.app.settled();
}
async function change(t: TestApp, words: string): Promise<void> {
  await t.app.engine.requestEdit(1, words, t.editor.id);
  await t.app.settled();
}

describe("a post in another language", () => {
  const turkish = (opts: Ask = {}) =>
    sent("افتتاح الخط الجديد، بالتركي", {
      ...opts,
      setup: (t) => {
        t.claude.reply("wish", wish());
        opts.setup?.(t);
      },
    });

  it("is proposed in both, drawn in the one that was asked for, and its posts are in it", async () => {
    const t = await turkish();
    for (const { value } of usualDraft.fields) {
      expect(t.card.text).toContain(value);
      expect(t.card.text).toContain(tr(value));
    }
    expect(draftOf(t)).toMatchObject({
      language: "tr",
      translation: { from: "ar", to: "tr", reviewed: true },
    });
    expect(t.claude.inputs("translate")[0]?.context).toContain("افتتاح الخط الجديد");

    await press(t, t.card, B.go);
    expect(t.renderer.renders.at(-1)?.spec.pieces[0]).toMatchObject({
      lang: "tr",
      fields: { headline: tr("افتتاح الخط الجديد") },
    });
    await press(t, last(t), B.approve);
    expect(job(t)?.state).toBe("delivered");
    const written = posts(t).map((post) => post.text ?? "");
    expect(written.length).toBeGreaterThan(0);
    for (const text of written) expect(text).toMatch(/^TR /);
    // Whoever approves them reads what they say: in a message that is no post.
    const reading = t.tg.to(t.editor.id).filter((message) => message.text?.includes("نص إكس"));
    expect(reading).toHaveLength(1);
    expect(reading[0]?.buttons).toEqual([]);
  });

  it("is asked for once, and a post nobody asks it of costs nothing", async () => {
    const t = await turkish();
    expect(t.claude.inputs("wish")).toEqual([{ text: "افتتاح الخط الجديد، بالتركي", media: "pictures" }]);
    const plain = await sent("افتتاح الخط الجديد");
    expect(plain.claude.calls.map(({ step }) => step)).toEqual(["understand"]);
    expect(draftOf(plain)).toEqual(usualDraft);
  });

  it("is a request for each language, and one that fails leaves the other", async () => {
    const t = await sent("افتتاح الخط الجديد، بالتركي والإنجليزي", {
      setup: ({ claude }) => {
        claude.reply("wish", wish({ languages: ["tr", "en"] }));
        claude.reply("translate", (input) => {
          if (input.to === "tr") return { texts: [], doubts: [] };
          return {
            texts: input.units.map(({ id, text }) => ({ id, text: inOtherWords(text, "en") })),
            doubts: [],
          };
        });
        for (let i = 0; i < 5; i++) {
          claude.reply("translate", (input) => ({
            texts:
              input.to === "tr"
                ? []
                : input.units.map(({ id, text }) => ({ id, text: inOtherWords(text, "en") })),
            doubts: [],
          }));
        }
      },
    });
    const byLanguage = new Map([1, 2].map((id) => [job(t, id)?.wish?.language, job(t, id)]));
    expect(byLanguage.get("tr")).toMatchObject({
      state: "failed",
      failure: { stage: "understanding", code: "bad_translation" },
    });
    expect(byLanguage.get("en")).toMatchObject({ state: "proposed", draft: { language: "en" } });
    expect(t.claude.inputs("wish")).toHaveLength(1);
    expect(t.store.listJobs({})).toHaveLength(2);
  });

  it("goes by the page's language unless another was asked for", async () => {
    const page = ({ store }: TestApp): void => void onlyNorth(store, { language: "tr" });
    const t = await sent("افتتاح الخط الجديد", { setup: page });
    expect(t.claude.inputs("wish")).toHaveLength(0);
    expect(draftOf(t)).toMatchObject({ language: "tr", translation: { from: "ar" } });
    // The text itself is written in the editor's words, and then translated.
    expect(t.claude.inputs("understand")[0]?.outlet ?? "").not.toContain("(tr)");

    const english = await sent("افتتاح الخط الجديد بالإنجليزي", {
      setup: (app) => {
        page(app);
        app.claude.reply("wish", wish({ languages: ["en"] }));
      },
    });
    expect(draftOf(english).language).toBe("en");

    const same = await sent("افتتاح", { setup: ({ store }) => void onlyNorth(store, { language: "ar" }) });
    expect(same.claude.inputs("translate")).toHaveLength(0);
    expect(draftOf(same)).toEqual(usualDraft);
  });

  it("uses the words the team approved, and those only", async () => {
    const t = await turkish({
      setup: ({ store }) => {
        const term = { language: "tr", byId: 1001, jobId: null } as const;
        store.addTerm({ ...term, source: "المطار", target: "Havalimanı", status: "approved" }, 1000);
        store.addTerm({ ...term, source: "المركز", target: "Merkez", status: "proposed" }, 1000);
        store.addTerm({ ...term, language: "en", source: "الخط", target: "Line", status: "approved" }, 1000);
      },
    });
    expect(t.claude.inputs("translate")[0]?.terms.map(({ target }) => target)).toEqual(["Havalimanı"]);
    expect(field(draftOf(t), "highlight")).toContain("Havalimanı");
  });

  it("says what a person should check, and that nobody read it over", async () => {
    const t = await turkish({
      setup: ({ claude }) => {
        claude.reply("translate", (input) => ({
          texts: input.units.map(({ id, text }) => ({ id, text: tr(text) })),
          doubts: ["كتابة «المطار»"],
        }));
        claude.fail("review", "unavailable");
      },
    });
    expect(t.card.text).toContain("كتابة «المطار»");
    expect(t.card.text).toContain(M.notReviewed);
  });

  it("translates only what an edit changed, and takes words of the language as they are", async () => {
    const t = await turkish();
    await press(t, t.card, B.go);
    const before = draftOf(t);
    const source = { ...usualDraft, language: "ar" };
    t.claude.reply("edit", withHeadline("الخط الجديد يعمل", source));
    await change(t, "غيّر العنوان إلى: الخط الجديد يعمل");
    const [asked] = t.claude.inputs("edit");
    // The editor's words are about the text they can read; what it became is shown beside it.
    expect(field(asked?.current as Draft, "headline")).toBe("افتتاح الخط الجديد");
    expect(asked?.translated?.fields).toContainEqual({
      key: "headline",
      value: tr("افتتاح الخط الجديد"),
    });
    expect(field(draftOf(t), "headline")).toBe(tr("الخط الجديد يعمل"));
    expect(field(draftOf(t), "category")).toBe(field(before, "category"));
    expect(
      t.claude
        .inputs("translate")
        .at(-1)
        ?.units.map(({ id }) => id),
    ).not.toContain("field:category");

    t.claude.reply("edit", withHeadline("Yeni hat çalışıyor", withHeadline("الخط الجديد يعمل", source)));
    const translations = t.claude.inputs("translate").length;
    await change(t, "العنوان: Yeni hat çalışıyor");
    expect(field(draftOf(t), "headline")).toBe("Yeni hat çalışıyor");
    expect(draftOf(t).translation?.source["field:headline"]).toBe("الخط الجديد يعمل");
    expect(t.claude.inputs("translate")).toHaveLength(translations);
    expect(job(t)?.state).toBe("preview_ready");
  });

  it("changes nothing when an edit gives back the text as it was", async () => {
    const t = await turkish();
    t.claude.reply("edit", usualDraft);
    const before = draftOf(t);
    await change(t, "ممتاز");
    expect(draftOf(t)).toEqual(before);
    expect(last(t).text).toContain(M.editNoChange(1));
  });

  it("is shortened in its own language where it does not fit", async () => {
    const t = await turkish({
      setup: ({ renderer }) =>
        renderer.failNext([
          {
            pieceId: "p1",
            size: "9:16",
            code: "overflow",
            message: "too long",
            details: [{ field: "headline", kind: "clipped", ratio: 1.5 }],
          },
        ]),
    });
    const long = field(draftOf(t), "headline") ?? "";
    t.claude.reply("translate", (input) => ({
      texts: input.units.map(({ id }) => ({ id, text: id === "field:headline" ? "Hat" : "merkez" })),
      doubts: [],
    }));
    await press(t, t.card, B.go);
    expect(t.claude.inputs("edit")).toHaveLength(0);
    expect(field(draftOf(t), "headline")).toBe("Hat");
    const unit = t.claude
      .inputs("translate")
      .at(-1)
      ?.units.find(({ id }) => id === "field:headline");
    expect(unit).toMatchObject({ text: "افتتاح الخط الجديد" });
    expect(unit?.maxChars).toBeLessThan(long.length);
    expect(last(t).text ?? last(t).caption).toContain(M.shortened);
  });

  it("keeps its words in another template", async () => {
    const t = await turkish();
    const headline = field(draftOf(t), "headline");
    t.claude.reply("understand", {
      ...usualDraft,
      templateId: "quote",
      fields: [
        { key: "quote", value: "افتتاح الخط الجديد" },
        { key: "speaker", value: "كمال حداد" },
      ],
    });
    await t.app.engine.chooseTemplate(1, "quote", t.editor.id);
    await t.app.settled();
    expect(field(draftOf(t), "quote")).toBe(headline);
    expect(field(draftOf(t), "speaker")).toBe(tr("كمال حداد"));
    expect(
      t.claude
        .inputs("translate")
        .at(-1)
        ?.units.map(({ id }) => id),
    ).toEqual(["field:speaker"]);
  });

  it("is made in one more language from the same text", async () => {
    const t = await sent("افتتاح الخط الجديد");
    await press(t, t.card, B.go);
    expect(await t.app.engine.inLanguages(1, ["tr", "en"], t.editor.id)).toBe("done");
    await t.app.settled();
    expect(t.store.listJobs({})).toHaveLength(3);
    for (const id of [2, 3]) {
      expect(job(t, id)).toMatchObject({ state: "proposed" });
      expect(draftOf(t, id).translation?.source["field:headline"]).toBe("افتتاح الخط الجديد");
    }
    // Its text was agreed on: nobody is asked for another one.
    expect(t.claude.inputs("understand")).toHaveLength(1);
    expect(job(t, 1)).toMatchObject({ state: "preview_ready", draft: usualDraft });
    // Twice the same is asked for once.
    await t.app.engine.inLanguages(1, ["tr"], t.editor.id);
    await t.app.settled();
    expect(t.store.listJobs({})).toHaveLength(3);
  });
});

describe("a clip with what is said in it under it", () => {
  it("needs no text but that: its lines are proposed with what was said", async () => {
    const t = await subtitled();
    expect(t.claude.inputs("understand")).toHaveLength(0);
    expect(t.renderer.calls.some((call) => call.method === "scout")).toBe(true);
    expect(draftOf(t)).toMatchObject({ templateId: "speech", language: "tr", fields: [] });
    expect(t.card.text).toContain("سبتايتل بالتركية");
    expect(t.card.text).toContain(LOOK_NAMES.line);
    for (const [i, said] of SAID.entries()) {
      expect(t.card.text).toContain(`${i + 1}. 0:0${i * 4}`);
      expect(t.card.text).toContain(said);
      expect(t.card.text).toContain(tr(said));
    }
    await press(t, t.card, B.go);
    expect(cues(t)).toMatchObject({ look: "line", cues: SAID.map((said) => ({ text: tr(said) })) });
    await press(t, last(t), B.approve);
    const files = documents(t);
    const srt = files.at(-1);
    expect(srt?.files[0]?.name).toMatch(/^relspot-1-.*tr\.srt$/);
    expect(srt?.files[0]?.text).toContain(tr(SAID[1]));
    expect(files.filter((message) => message.files[0]?.name.endsWith(".srt"))).toHaveLength(1);
  });

  it("carries the news that came with it, in a template that shows them", async () => {
    const t = await sent("كمال حداد يروي قصة الطريق، سبتايتل تركي", {
      clip: true,
      setup: ({ claude }) => {
        claude.reply("wish", wish({ subtitles: true }));
        claude.reply("listen", heard());
        claude.reply("understand", {
          ...usualDraft,
          templateId: "speech",
          fields: [{ key: "headline", value: "قصة الطريق" }],
        });
      },
    });
    const [input] = t.claude.inputs("understand");
    expect(input?.templates.every(({ subtitles }) => subtitles !== undefined)).toBe(true);
    expect(input?.said).toContain(SAID[1]);
    expect(field(draftOf(t), "headline")).toBe(tr("قصة الطريق"));
    expect(linesOf(t)).toHaveLength(3);
    expect(t.card.text).toContain("قصة الطريق");
  });

  it("is in the words of its speaker when no other language is asked for", async () => {
    const t = await subtitled({
      setup: ({ claude }) => claude.reply("wish", { ...SUBTITLED, languages: [] }),
    });
    // The first wish was scripted by the helper: a second request takes this one.
    await t.tg.video(t.editor, { file: clip, seconds: 13, caption: "سبتايتل" });
    t.claude.reply("listen", heard());
    await t.app.settled();
    expect(linesOf(t, 2).map(({ text }) => text)).toEqual([...SAID]);
    expect(t.claude.inputs("review")).toHaveLength(1);
  });

  it("with an English speaker is in the language of whoever asks", async () => {
    const t = await sent("سبتايتل", {
      clip: true,
      setup: ({ claude }) => {
        claude.reply("wish", { ...SUBTITLED, languages: [] });
        claude.reply("listen", heard(["My father built this road"], "en"));
      },
    });
    expect(t.claude.inputs("speech")[0]).toMatchObject({ from: "en", to: "ar" });
  });

  it("is a request for each language, and heard once", async () => {
    const t = await sent("سبتايتل تركي وإنجليزي", {
      clip: true,
      setup: ({ claude }) => {
        claude.reply("wish", { ...SUBTITLED, languages: ["tr", "en"] });
        claude.reply("listen", heard());
      },
    });
    expect([1, 2].map((id) => draftOf(t, id).language).sort()).toEqual(["en", "tr"]);
    expect(t.claude.inputs("listen")).toHaveLength(1);
    expect(t.tg.calls("getFile")).toHaveLength(1);
  });

  it("says so when nobody speaks in it, and can be sent with a text", async () => {
    const t = await sent("سبتايتل تركي", {
      clip: true,
      setup: ({ claude }) => claude.reply("wish", SUBTITLED),
    });
    expect(job(t)).toMatchObject({ state: "failed", failure: { code: "no_speech" } });
    expect(t.card.text).toContain(M.noSpeech(1));
    expect(labels(t.card)).not.toContain(B.retry);

    const withText = await sent("افتتاح الخط الجديد، سبتايتل تركي", {
      clip: true,
      setup: ({ claude }) => claude.reply("wish", wish({ subtitles: true })),
    });
    expect(job(withText)).toMatchObject({ state: "proposed", draft: { templateId: "news", language: "tr" } });
    expect(withText.card.text).toContain(M.noSpeechGoesOn);
  });

  it("is tried again when it could not be heard", async () => {
    const t = await sent("سبتايتل تركي", {
      clip: true,
      setup: ({ claude }) => {
        claude.reply("wish", SUBTITLED);
        claude.fail("listen", "unavailable");
      },
    });
    expect(job(t)).toMatchObject({ state: "failed", failure: { code: "unheard" } });
    t.claude.reply("listen", heard());
    await press(t, t.card, B.retry);
    expect(job(t)?.state).toBe("proposed");
    expect(linesOf(t)).toHaveLength(3);
  });

  it("is told that nothing here can hear, where nothing can", async () => {
    const t = await sent("سبتايتل تركي", {
      clip: true,
      env: { RELSPOT_AI_PROVIDER: "claude", ANTHROPIC_API_KEY: "made-up-key-for-tests" },
      setup: ({ claude }) => claude.reply("wish", SUBTITLED),
    });
    expect(job(t)).toMatchObject({ state: "failed", failure: { code: "no_ears" } });
  });

  it("has nothing of a design where the subtitles alone are asked for", async () => {
    const t = await sent("سبتايتل تركي فقط بدون قالب", {
      clip: true,
      env: { ...HEARS, RELSPOT_DEFAULT_SIZES: "1:1,4:5" },
      setup: ({ claude, renderer }) => {
        claude.reply("wish", { ...SUBTITLED, bare: true });
        claude.reply("listen", heard());
        renderer.sizeOf("m1", 1080, 1920);
      },
    });
    // In the shape of the clip itself: nothing of it is cut away.
    expect(draftOf(t)).toMatchObject({ templateId: "subtitles", sizes: ["9:16"] });
  });

  it("keeps the words in the other look", async () => {
    const t = await subtitled();
    expect(labels(t.card)).toContain(B.look("headline"));
    const before = linesOf(t);
    await press(t, t.card, B.look("headline"));
    expect(now(t, t.card).text).toContain(LOOK_NAMES.headline);
    expect(linesOf(t)).toEqual(before);
    await press(t, t.card, B.go);
    expect(cues(t)?.look).toBe("headline");
    const preview = last(t);
    await press(t, preview, B.look("line"));
    expect(cues(t)).toMatchObject({ look: "line", cues: SAID.map((said) => ({ text: tr(said) })) });
    expect(t.claude.inputs("speech")).toHaveLength(1);
    expect(await t.app.engine.setLook(1, "line", t.editor.id)).toBe("same");
  });

  it("takes a line that is written out as it is, and asks nobody", async () => {
    const t = await subtitled();
    const asked = t.claude.calls.length;
    const before = linesOf(t);
    await change(t, "السطر 2: Bu yolu dedem yaptı");
    expect(t.claude.calls).toHaveLength(asked);
    expect(linesOf(t).map(({ text }) => text)).toEqual([
      before[0]?.text,
      "Bu yolu dedem yaptı",
      before[2]?.text,
    ]);
    expect(now(t, t.card).text).toContain("Bu yolu dedem yaptı");
    await change(t, "السطر 9: Hiç");
    expect(t.claude.inputs("lines")).toHaveLength(1);
  });

  it("changes the lines words speak of, and no other", async () => {
    const t = await subtitled();
    await press(t, t.card, B.go);
    const before = linesOf(t);
    t.claude.reply("lines", {
      lines: [
        { no: 2, text: "Bu yolu dedem yaptı", key: "" },
        { no: 77, text: "Yok", key: "" },
      ],
      rest: "",
      question: "",
    });
    await change(t, "في السطر الثاني المقصود الجد لا الأب");
    expect(t.claude.inputs("lines")[0]).toMatchObject({
      look: "line",
      instruction: "في السطر الثاني المقصود الجد لا الأب",
      lines: SAID.map((source, i) => ({ no: i + 1, source, text: tr(source) })),
    });
    expect(t.claude.inputs("edit")).toHaveLength(0);
    expect(linesOf(t)).toEqual([
      before[0],
      { ...before[1], text: "Bu yolu dedem yaptı", was: before[1]?.text },
      before[2],
    ]);
    expect(job(t)?.state).toBe("preview_ready");
    expect(cues(t)?.cues[1]?.text).toBe("Bu yolu dedem yaptı");
  });

  it("leaves what is not about its lines to whoever edits the design", async () => {
    const t = await subtitled();
    t.claude.reply("edit", {
      ...usualDraft,
      templateId: "speech",
      fields: [{ key: "headline", value: "قصة الطريق" }],
    });
    await change(t, "أضف عنواناً: قصة الطريق");
    expect(t.claude.inputs("edit")[0]?.instruction).toBe("أضف عنواناً: قصة الطريق");
    expect(field(draftOf(t), "headline")).toBe(tr("قصة الطريق"));
    expect(linesOf(t)).toHaveLength(3);
  });

  it("asks when it cannot tell what is meant", async () => {
    const t = await subtitled();
    t.claude.reply("lines", { lines: [], rest: "", question: "أي سطر تقصد؟" });
    await change(t, "هذا غلط");
    expect(now(t, t.card).text).toContain("أي سطر تقصد؟");
    expect(job(t)?.state).toBe("proposed");
  });

  it("comes as a file as well where a message is too short for its lines", async () => {
    const many = Array.from({ length: 90 }, (_, i) => `جملة رقم ${i + 1} عن الطريق الذي يمر من هنا كل يوم`);
    const t = await sent("سبتايتل تركي", {
      clip: true,
      setup: ({ claude, renderer }) => {
        renderer.clipOf("m1", { durationSec: 400 });
        claude.reply("wish", SUBTITLED);
        claude.reply("listen", heard(many));
      },
    });
    const files = () => documents(t).filter((message) => message.files[0]?.name.endsWith(".txt"));
    const [card] = t.tg.to(t.editor.id).filter((message) => message.text?.includes("سبتايتل بالتركية"));
    expect(card?.text?.length).toBeLessThanOrEqual(4096);
    expect(card?.text).toContain("في الملف");
    expect(card?.text).toContain(many[0]);
    expect(files()).toHaveLength(1);
    expect(files()[0]?.files[0]?.text).toContain(many[89]);
    // The preview says the same: the file is not sent again until a line of it changes.
    await t.app.engine.go(1, t.editor.id);
    await t.app.settled();
    expect(files()).toHaveLength(1);
    await change(t, "السطر 90: Son cümle budur");
    expect(files()).toHaveLength(2);
    expect(files()[1]?.files[0]?.text).toContain("Son cümle budur");
  });

  it("goes on after a restart in the middle of hearing, and is not fetched again", async () => {
    const t = await makeApp({ env: HEARS });
    t.claude.reply("wish", SUBTITLED);
    t.claude.hold("listen");
    await t.tg.video(t.editor, { file: clip, seconds: 13, caption: "سبتايتل تركي" });
    await t.claude.held("listen");
    const claude = new FakeClaude();
    claude.reply("listen", heard());
    const next = await restarted(t, { claude });
    await next.app.settled();
    expect(job(next)?.state).toBe("proposed");
    expect(next.claude.inputs("wish")).toHaveLength(0);
    expect(next.tg.calls("getFile")).toHaveLength(1);
  });

  it("stops at once when it is cancelled", async () => {
    const t = await makeApp({ env: HEARS });
    t.claude.reply("wish", SUBTITLED);
    t.claude.hold("listen");
    await t.tg.video(t.editor, { file: clip, seconds: 13, caption: "سبتايتل تركي" });
    await t.claude.held("listen");
    await vi.waitFor(() => expect(labels(last(t))).toContain(B.cancel));
    await t.tg.press(t.editor, last(t), B.cancel);
    expect(job(t)?.state).toBe("cancelled");
    expect(last(t).text).toContain(M.cancelled(1));
  });

  it("is divided by the program where a line has no room", async () => {
    const t = await subtitled({
      setup: ({ claude, renderer }) => {
        claude.reply("speech", {
          cues: [
            { from: 1, to: 3, text: "Ben Kemal Haddad, bu köydenim", key: "" },
            { from: 4, to: 7, text: "Bu yolu babam yaptı", key: "" },
            { from: 8, to: 10, text: "köylülerle birlikte", key: "" },
          ],
          speakers: [],
          names: [],
          doubts: [],
        });
        renderer.failNext([
          {
            pieceId: "p1",
            size: "9:16",
            code: "overflow",
            message: "too long",
            details: [{ field: "cue:c1", kind: "clipped", ratio: 1.3 }],
          },
        ]);
      },
    });
    await press(t, t.card, B.go);
    expect(job(t)?.state).toBe("preview_ready");
    expect(linesOf(t).map(({ text }) => text)).toEqual([
      "Ben Kemal Haddad,",
      "bu köydenim",
      "Bu yolu babam yaptı",
      "köylülerle birlikte",
    ]);
    expect(t.claude.inputs("edit")).toHaveLength(0);
  });

  it("names the line that has a letter the fonts lack", async () => {
    const t = await subtitled({
      setup: ({ renderer }) =>
        renderer.failNext([
          {
            pieceId: "p1",
            size: "9:16",
            code: "missing_glyphs",
            message: "no such letter",
            details: [{ field: "subtitles", characters: ["☃"] }],
          },
        ]),
    });
    await press(t, t.card, B.go);
    expect(now(t, last(t)).text).toContain(M.missingGlyphs(M.subtitlesText, ["☃"]));
  });

  it("numbers the lines of several clips through", async () => {
    const t = await makeApp({ env: HEARS });
    for (let i = 0; i < 2; i++) {
      await t.tg.video(t.editor, {
        file: clip,
        seconds: 13,
        groupId: "album",
        ...(i === 0 ? { caption: "سبتايتل تركي" } : {}),
      });
    }
    t.claude.reply("listen", heard(["الأول هنا"]), heard(["الثاني هنا"]));
    // A montage of them is told first, and the wish holds for that as well. In English too it is a request of its own.
    t.claude.reply("wish", { ...SUBTITLED, languages: ["tr", "en"] });
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    await apart(t);
    expect(draftOf(t, 2)).toMatchObject({ subtitles: [{ language: "en" }, { language: "en" }] });
    // What was heard for a montage of them is not listened to again.
    expect(t.claude.inputs("listen")).toHaveLength(2);
    expect(draftOf(t).subtitles?.map(({ mediaId }) => mediaId)).toEqual(["m1", "m2"]);
    await change(t, "السطر 2: İkincisi burada");
    expect(draftOf(t).subtitles?.[1]?.lines[0]?.text).toBe("İkincisi burada");
    await press(t, last(t), B.go);
    await press(t, last(t), B.approve);
    expect(documents(t).filter((message) => message.files[0]?.name.endsWith(".srt"))).toHaveLength(2);
  });
});

describe("the subtitles of a group and of a page", () => {
  it("are previewed at once with their lines, in the group's style without a word about them", async () => {
    const t = await makeApp({ env: HEARS });
    const group = linkedGroup(t, { templateId: "speech" });
    t.claude.reply("listen", heard());
    t.claude.reply("understand", { ...usualDraft, templateId: "speech", fields: [] });
    onlyNorth(t.store, { language: "tr" });
    await t.tg.video(salem, { chat: group, file: clip, seconds: 13, caption: "كمال حداد يروي القصة" });
    await t.app.settled();
    expect(job(t)?.state).toBe("preview_ready");
    expect(labels(lastIn(t, group))).toContain(B.approve);
    const shown = t.tg.to(group.id).map(wordsOf).join("\n");
    for (const said of SAID) {
      expect(shown).toContain(said);
      expect(shown).toContain(tr(said));
    }
    expect(everSaid(t)).not.toContain("j:1:go");
  });

  it("come in the page's look, and go with the request to another page", async () => {
    const t = await subtitled({
      setup: ({ store }) => {
        const { south } = northAndSouth(store, {
          north: { subtitleLook: "headline" },
          south: { subtitleLook: "line" },
        });
        expect(south.profile.subtitleLook).toBe("line");
      },
    });
    const outlets = t.store.outlets();
    const north = outlets.find(({ profile }) => profile.subtitleLook === "headline")?.id ?? 0;
    const south = outlets.find(({ profile }) => profile.subtitleLook === "line")?.id ?? 0;
    await t.app.engine.chooseOutlets(1, [north], t.editor.id);
    await t.app.settled();
    expect(t.claude.inputs("speech")[0]?.look).toBe("headline");
    await t.app.engine.chooseOutlets(1, [south], t.editor.id);
    await t.app.settled();
    expect(job(t)).toMatchObject({ state: "proposed", outletId: south });
    await press(t, last(t), B.go);
    expect(cues(t)?.look).toBe("line");
    expect(t.claude.inputs("speech")).toHaveLength(1);
  });

  it("go as they were corrected to the request made for a page beside this one", async () => {
    const t = await subtitled({ setup: ({ store }) => void northAndSouth(store) });
    const ids = t.store.outlets().map(({ id }) => id);
    await t.app.engine.chooseOutlets(1, ids.slice(0, 1), t.editor.id);
    await t.app.settled();
    await change(t, "السطر 2: Bu yolu dedem yaptı");
    await t.app.engine.chooseOutlets(1, ids, t.editor.id);
    await t.app.settled();
    expect(draftOf(t, 2).subtitles?.[0]?.lines[1]?.text).toBe("Bu yolu dedem yaptı");
    expect(t.claude.inputs("speech")).toHaveLength(1);
  });

  it("are translated anew for a page of another language, from what was heard", async () => {
    const t = await sent("سبتايتل", {
      clip: true,
      setup: ({ store, claude }) => {
        const { north } = northAndSouth(store, { north: { language: "tr" }, south: { language: "en" } });
        claude.reply("wish", { ...SUBTITLED, languages: [] });
        claude.reply("outlets", { outlets: [north.id] });
        claude.reply("listen", heard());
      },
    });
    const ids = t.store.outlets().map(({ id }) => id);
    await t.app.engine.chooseOutlets(1, ids.slice(0, 1), t.editor.id);
    await t.app.settled();
    const first = draftOf(t).language;
    await t.app.engine.chooseOutlets(1, ids, t.editor.id);
    await t.app.settled();
    expect(new Set([first, draftOf(t, 2).language])).toEqual(new Set(["tr", "en"]));
    expect(t.claude.inputs("listen")).toHaveLength(1);
  });
});
