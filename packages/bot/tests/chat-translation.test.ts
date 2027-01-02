import { describe, expect, it } from "vitest";
import { chatState } from "../src/chat/state.ts";
import { ClaudeError } from "../src/claude/client.ts";
import type { Draft } from "../src/claude/schemas.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import { run, say } from "./helpers/chat.ts";
import { inOtherWords } from "./helpers/fake-claude.ts";
import { last, previewed, usualDraft } from "./helpers/flow.ts";
import { lastIn, linkedGroup, salem } from "./helpers/group.ts";
import { onlyNorth } from "./helpers/outlets.ts";
import { clip } from "./helpers/paths.ts";

const HEARS = {
  RELSPOT_AI_PROVIDER: "gemini",
  GEMINI_API_KEY: "made-up-key-for-tests",
  RELSPOT_DEFAULT_SIZES: "9:16",
};
const NEWS = "افتتحت بلدية التل الأخضر 3 حدائق جديدة";
const SAID = ["أنا كمال حداد", "هذا الطريق بناه أبي"];
const texts = (t: TestApp): string[] => t.tg.to(t.editor.id).map(({ text }) => text ?? "");
const draftOf = (t: TestApp, id: number): Draft => t.store.getJob(id)?.draft as Draft;
const request = (t: TestApp, id = 1) =>
  chatState(t, t.app.engine, { chatId: t.editor.id, by: t.editor.id, voice: false }).requests.find(
    (one) => one.id === id,
  );

/** A bot whose editor has opened it. */
async function opened(env?: Record<string, string>): Promise<TestApp> {
  const t = await makeApp(env === undefined ? {} : { env });
  t.tg.open(t.editor);
  return t;
}

/** A clip with a text of its own, at its preview, in which two things are said. */
async function clipPreviewed(): Promise<TestApp> {
  const t = await makeApp({ env: HEARS });
  await t.tg.video(t.editor, { file: clip, seconds: 13, caption: "نص الخبر" });
  await t.app.settled();
  await t.app.engine.go(1, t.editor.id);
  await t.app.settled();
  t.claude.reply("listen", {
    language: "ar",
    lines: SAID.map((text, i) => ({ fromSec: i * 4, toSec: i * 4 + 3, speaker: "speaker 1", text })),
  });
  return t;
}

describe("words alone in another language", () => {
  it("come back by themselves, one message a language, reviewed and with the glossary", async () => {
    const t = await opened();
    await run(
      t,
      { do: "term", text: "بلدية التل الأخضر = Yeşiltepe Belediyesi", languages: ["tr"] },
      { as: t.admin },
    );
    const done = await run(t, { do: "translate", text: NEWS, languages: ["tr", "en"] });
    expect(done).toMatchObject({ done: true, jobId: null });
    const [terms] = t.claude.inputs("translate").map((input) => input.terms);
    expect(terms).toEqual([expect.objectContaining({ target: "Yeşiltepe Belediyesi" })]);
    expect(texts(t)).toEqual([
      inOtherWords(NEWS, "tr", [{ source: "بلدية التل الأخضر", target: "Yeşiltepe Belediyesi" }]),
      inOtherWords(NEWS, "en"),
    ]);
    expect(t.claude.inputs("review")).toHaveLength(2);
    expect(t.store.listJobs({})).toEqual([]);
  });

  it("are followed by what is to be checked in them, in a message of its own", async () => {
    const t = await opened();
    t.claude.reply("translate", ({ units }) => ({
      texts: units.map(({ id }) => ({ id, text: "3 yeni park açıldı" })),
      doubts: ["لم أجد كتابة معتمدة لاسم البلدية"],
    }));
    await run(t, { do: "translate", text: NEWS, languages: ["tr"] });
    expect(texts(t)[0]).toBe("3 yeni park açıldı");
    expect(texts(t)[1]).toContain("لم أجد كتابة معتمدة لاسم البلدية");
  });

  it("hold to the one page there is, and need no language where the page has one", async () => {
    const t = await opened();
    onlyNorth(t.store, { language: "tr", banned: ["felaket"] });
    t.claude.reply("translate", ({ units }) => ({
      texts: units.map(({ id }) => ({ id, text: "3 felaket park" })),
      doubts: [],
    }));
    expect(await run(t, { do: "translate", text: NEWS })).toMatchObject({ done: true });
    expect(t.claude.inputs("translate")[0]?.to).toBe("tr");
    // The word the page never uses sent it back once.
    expect(t.claude.inputs("translate")).toHaveLength(2);
  });

  it("are not translated without a language, without words, or into their own", async () => {
    const t = await opened();
    for (const action of [
      { text: NEWS, languages: [] },
      { text: NEWS, languages: ["not a language"] },
      { text: " ", languages: ["tr"] },
      { text: NEWS, languages: ["ar"] },
    ]) {
      expect(await run(t, { do: "translate", ...action })).toMatchObject({ done: false });
    }
    expect(t.claude.inputs("translate")).toEqual([]);
    expect(texts(t)).toEqual([]);
  });

  it("that could not be had in one language are sent in the others, and it is said", async () => {
    const t = await opened();
    t.claude.reply("translate", new ClaudeError("unavailable", "busy", []));
    const done = await run(t, { do: "translate", text: NEWS, languages: ["tr", "en"] });
    expect(done.done).toBe(false);
    expect(done.result).toMatch(/Sent in: en\b/);
    expect(done.result).toMatch(/not sent in: tr\b/);
    expect(texts(t)).toHaveLength(1);
  });

  it("are paid for with the turn that asked for them", async () => {
    const t = await opened({ RELSPOT_CHAT: "on" });
    t.claude.reply("chat", say("", { do: "translate", text: NEWS, languages: ["tr"] }));
    await t.tg.text(t.editor, `ترجم للتركية: ${NEWS}`);
    await t.app.settled();
    const steps = t.store.turns({ chatId: t.editor.id, threadId: 0 }, 1)[0]?.usage.map(({ step }) => step);
    expect(steps?.length).toBeGreaterThanOrEqual(3);
  });
});

describe("a request in more languages", () => {
  it("is made beside the one there is, from its texts as they stand", async () => {
    const t = await previewed();
    expect(request(t)?.can).toContain("languages");
    const done = await run(t, { do: "languages", jobId: 1, languages: ["en"] });
    expect(done).toMatchObject({ done: true, jobId: 1 });
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
    expect(draftOf(t, 2).language).toBe("en");
    expect(request(t, 2)).toMatchObject({ language: "en" });
    expect(t.claude.inputs("understand")).toHaveLength(1);
    expect(await run(t, { do: "languages", jobId: 1, languages: ["ar"] })).toMatchObject({ done: false });
  });

  it("begins in the language that was named for a text alone, and in each of several", async () => {
    const t = await opened();
    t.claude.reply("understand", { ...usualDraft, templateId: "text" });
    const done = await run(t, { do: "create", text: NEWS, templateId: "text", languages: ["tr", "en"] });
    expect(done.done).toBe(true);
    await t.app.settled();
    expect([1, 2].map((id) => draftOf(t, id).language)).toEqual(["tr", "en"]);
  });

  it("is only a group's own to ask for", async () => {
    const t = await previewed();
    const group = linkedGroup(t);
    const there = { chatId: group.id, as: salem };
    expect(await run(t, { do: "languages", jobId: 1, languages: ["en"] }, there)).toMatchObject({
      done: false,
    });
    expect(await run(t, { do: "subtitles", jobId: 1 }, there)).toMatchObject({ done: false });
    expect(t.store.listJobs({})).toHaveLength(1);
    await run(t, { do: "translate", text: NEWS, languages: ["tr"] }, { ...there, messageId: 5 });
    expect(lastIn(t, group).text).toBe(inOtherWords(NEWS, "tr"));
  });
});

describe("subtitles for a request there is", () => {
  it("are written under its clip, and its texts stay as they were corrected", async () => {
    const t = await clipPreviewed();
    const before = draftOf(t, 1).fields;
    expect(request(t)?.can).toContain("subtitles");
    const done = await run(t, { do: "subtitles", jobId: 1, look: "headline" });
    expect(done).toMatchObject({ done: true });
    await t.app.settled();
    expect(t.claude.inputs("understand")).toHaveLength(1);
    expect(draftOf(t, 1).fields).toEqual(before);
    expect(draftOf(t, 1).subtitles?.[0]?.lines.map(({ text }) => text)).toEqual(SAID);
    expect(request(t)).toMatchObject({ subtitles: { language: "ar", look: "headline", lines: 2 } });
  });

  it("change their look, and come in another language with a request of its own", async () => {
    const t = await clipPreviewed();
    await run(t, { do: "subtitles", jobId: 1, languages: ["tr"] });
    await t.app.settled();
    expect(draftOf(t, 1).subtitles?.[0]?.language).toBe("tr");
    expect(await run(t, { do: "subtitles", jobId: 1, look: "headline" })).toMatchObject({ done: true });
    await t.app.settled();
    expect(request(t)).toMatchObject({ subtitles: { look: "headline" } });
    expect(await run(t, { do: "subtitles", jobId: 1, look: "headline" })).toMatchObject({ done: false });
    expect(await run(t, { do: "subtitles", jobId: 1, languages: ["en"] })).toMatchObject({ done: true });
    await t.app.settled();
    expect(draftOf(t, 2).subtitles?.[0]?.language).toBe("en");
  });

  it("go into a request of its own where the one there is was approved already", async () => {
    const t = await clipPreviewed();
    await t.app.engine.approve(1, t.store.getJob(1)?.specRev ?? 0, t.editor.id);
    await t.app.settled();
    expect(await run(t, { do: "subtitles", jobId: 1, languages: ["tr"] })).toMatchObject({ done: true });
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("delivered");
    expect(draftOf(t, 2).subtitles?.[0]?.language).toBe("tr");
  });

  it("are not for a picture", async () => {
    const t = await previewed();
    expect(request(t)?.can).not.toContain("subtitles");
    expect(await run(t, { do: "subtitles", jobId: 1 })).toMatchObject({ done: false });
    expect(last(t)).toEqual(t.preview);
  });
});
