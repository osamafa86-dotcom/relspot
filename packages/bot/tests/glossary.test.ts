import { describe, expect, it } from "vitest";
import { COMMANDS } from "../src/commands.ts";
import { B, M } from "../src/messages.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import { run } from "./helpers/chat.ts";
import { inOtherWords } from "./helpers/fake-claude.ts";
import type { Sent } from "./helpers/fake-telegram.ts";
import { labels, last, now } from "./helpers/flow.ts";
import { lastIn, linkedGroup, salem } from "./helpers/group.ts";
import { clip, photo } from "./helpers/paths.ts";

const HEARS = {
  RELSPOT_AI_PROVIDER: "gemini",
  GEMINI_API_KEY: "made-up-key-for-tests",
  RELSPOT_DEFAULT_SIZES: "9:16",
};
const shown = (t: TestApp): string[] =>
  t.store.terms().map(({ source, target, status }) => `${source} = ${target} ${status}`);
/** What the admin was asked about the glossary. */
const asked = (t: TestApp): Sent[] =>
  t.tg.to(t.admin.id).filter((one) => labels(one).includes(B.approveTerm));

describe("a word for the glossary", () => {
  it("counts at once when an admin gives it, and takes the place of the one before", async () => {
    const t = await makeApp();
    const add = (text: string) => run(t, { do: "term", text, languages: ["tr"] }, { as: t.admin });
    expect(await add("بلدية التل الأخضر = Yeşiltepe Belediyesi")).toMatchObject({ done: true });
    expect(shown(t)).toEqual(["بلدية التل الأخضر = Yeşiltepe Belediyesi approved"]);
    await add("بلديه التل الاخضر = Yeşil Tepe Belediyesi");
    expect(shown(t)).toEqual(["بلديه التل الاخضر = Yeşil Tepe Belediyesi approved"]);
    expect(asked(t)).toHaveLength(0);
  });

  it("of an editor waits for an admin, who sees two buttons", async () => {
    const t = await makeApp();
    const done = await run(t, { do: "term", text: "حداد = Haddad", languages: ["tr"] });
    expect(done).toMatchObject({ done: true, result: expect.stringMatching(/admin/) });
    expect(t.store.terms({ status: "approved" })).toHaveLength(0);
    const [question] = asked(t);
    expect(question?.text).toContain("«حداد» = «Haddad»");
    expect(question?.text).toContain("التركية");
    expect(labels(question as Sent)).toEqual([B.approveTerm, B.refuseTerm]);
    // Said twice, it is asked once.
    await run(t, { do: "term", text: "حداد = Haddad", languages: ["tr"] });
    expect(asked(t)).toHaveLength(1);
    await t.tg.press(t.admin, question as Sent, B.approveTerm);
    expect(shown(t)).toEqual(["حداد = Haddad approved"]);
    expect(labels(now(t, question as Sent))).toEqual([]);
  });

  it("goes when it is refused, and only an admin's press decides", async () => {
    const t = await makeApp();
    await run(t, { do: "term", text: "حداد = Haddad", languages: ["tr"] });
    const [question] = asked(t) as [Sent];
    const id = t.store.terms()[0]?.id;
    expect(await t.tg.pressData(t.editor, question.id, `t:${id}:ok`)).toBe(M.adminsOnly);
    expect(shown(t)).toEqual(["حداد = Haddad proposed"]);
    await t.tg.press(t.admin, question, B.refuseTerm);
    expect(shown(t)).toEqual([]);
    // The other admin's copy of the question is out of date.
    expect(await t.tg.pressData(t.admin, question.id, `t:${id}:ok`)).toBe(M.stale);
  });

  it("needs both sides and a language, in the letters of that language", async () => {
    const t = await makeApp();
    for (const action of [
      { text: "حداد", languages: ["tr"] },
      { text: "حداد = ", languages: ["tr"] },
      { text: "حداد = Haddad", languages: [] },
      { text: "حداد = حدّاد", languages: ["tr"] },
      { text: `حداد = ${"x".repeat(300)}`, languages: ["tr"] },
    ]) {
      expect(await run(t, { do: "term", ...action }, { as: t.admin }), action.text).toMatchObject({
        done: false,
      });
    }
    expect(t.store.terms()).toEqual([]);
  });

  it("is taken out by an admin, however it is spelled, and by nobody else", async () => {
    const t = await makeApp();
    await run(t, { do: "term", text: "أحمد = Ahmet", languages: ["tr"] }, { as: t.admin });
    await run(t, { do: "term", text: "أحمد = Ahmed", languages: ["en"] }, { as: t.admin });
    expect(await run(t, { do: "remove_term", text: "احمد" })).toMatchObject({ done: false });
    expect(shown(t)).toHaveLength(2);
    expect(
      await run(t, { do: "remove_term", text: "احمد", languages: ["tr"] }, { as: t.admin }),
    ).toMatchObject({ done: true });
    expect(shown(t)).toEqual(["أحمد = Ahmed approved"]);
    expect(await run(t, { do: "remove_term", text: "سعاد" }, { as: t.admin })).toMatchObject({ done: false });
  });
});

describe("/terms", () => {
  it("shows everyone the glossary by language, and the admin what waits", async () => {
    const t = await makeApp();
    expect(COMMANDS.map(({ command }) => command)).toContain("terms");
    await t.tg.text(t.editor, "/terms");
    expect(last(t).text).toBe(M.noTerms);
    await run(t, { do: "term", text: "حداد = Haddad", languages: ["tr"] }, { as: t.admin });
    await run(t, { do: "term", text: "حداد = Haddad", languages: ["en"] }, { as: t.admin });
    await run(t, { do: "term", text: "الساحل = Sahil", languages: ["tr"] });
    await t.tg.text(t.editor, "/terms");
    const text = last(t).text ?? "";
    expect(text).toMatch(/التركية[\s\S]*حداد = Haddad[\s\S]*الإنجليزية[\s\S]*حداد = Haddad/);
    expect(text).not.toContain("Sahil");
    const before = asked(t).length;
    await t.tg.text(t.admin, "/terms");
    expect(asked(t)).toHaveLength(before + 1);
    expect(asked(t).at(-1)?.text).toContain("Sahil");
  });

  it("comes in several messages when it is long", async () => {
    const t = await makeApp();
    for (let i = 0; i < 200; i++) {
      t.store.addTerm(
        {
          source: `اسم طويل لمكان رقمه ${i}`,
          language: "tr",
          target: `Uzun bir yerin adı ${i}`,
          status: "approved",
          byId: t.admin.id,
          jobId: null,
        },
        t.clock.now(),
      );
    }
    const before = t.tg.to(t.editor.id).length;
    await t.tg.text(t.editor, "/terms");
    const texts = t.tg
      .to(t.editor.id)
      .slice(before)
      .map((one) => one.text ?? "");
    expect(texts.length).toBeGreaterThan(1);
    expect(texts.every((text) => text.length <= 4096)).toBe(true);
    expect(texts.join("\n").match(/Uzun bir/g)).toHaveLength(200);
  });
});

describe("what a correction teaches", () => {
  const SAID = ["أنا كمال حداد", "هذا الطريق بناه أبي"];
  /** A clip in Turkish at its preview, whose second line was corrected. */
  async function corrected(t: TestApp, words: string): Promise<void> {
    t.claude.reply("wish", { languages: ["tr"], subtitles: true, look: "", bare: false, material: false });
    t.claude.reply("listen", {
      language: "ar",
      lines: SAID.map((text, i) => ({ fromSec: i * 4, toSec: i * 4 + 3, speaker: "speaker 1", text })),
    });
    await t.tg.video(t.editor, { file: clip, seconds: 13, caption: "سبتايتل تركي" });
    await t.app.settled();
    await t.app.engine.go(1, t.editor.id);
    await t.app.settled();
    if (words !== "") await t.app.engine.requestEdit(1, words, t.editor.id);
    await t.app.settled();
  }
  async function approve(t: TestApp): Promise<void> {
    await t.app.engine.approve(1, t.store.getJob(1)?.specRev ?? 0, t.editor.id);
    await t.app.settled();
  }

  it("is proposed to the admins once the request is approved, and once only", async () => {
    const t = await makeApp({ env: HEARS });
    await corrected(t, "السطر 1: Ben Kemal Haddad");
    expect(t.claude.inputs("learn")).toHaveLength(0);
    t.claude.reply("learn", {
      terms: [
        { source: "كمال حداد", target: "Kemal Haddad" },
        // In no correction: an invention.
        { source: "الساحل", target: "Sahil" },
      ],
    });
    await approve(t);
    expect(t.claude.inputs("learn")[0]).toMatchObject({
      from: "ar",
      to: "tr",
      corrections: [{ source: SAID[0], was: inOtherWords(SAID[0] as string, "tr"), now: "Ben Kemal Haddad" }],
    });
    expect(shown(t)).toEqual(["كمال حداد = Kemal Haddad proposed"]);
    expect(asked(t)).toHaveLength(1);
    expect(asked(t)[0]?.text).toContain("#1");
    await t.app.engine.reopen(1, t.editor.id);
    await t.app.settled();
    await approve(t);
    expect(t.claude.inputs("learn")).toHaveLength(1);
    expect(asked(t)).toHaveLength(1);
  });

  it("is nothing for a correction of style, and nobody is asked where nothing was corrected", async () => {
    const t = await makeApp({ env: HEARS });
    await corrected(t, "السطر 2: Bu yolu dedem yaptı");
    await approve(t);
    expect(t.claude.inputs("learn")).toHaveLength(1);
    expect(shown(t)).toEqual([]);
    const other = await makeApp({ env: HEARS });
    await corrected(other, "");
    await approve(other);
    expect(other.claude.inputs("learn")).toHaveLength(0);
  });

  it("is drawn from the texts of a design as well", async () => {
    const t = await makeApp({ env: HEARS });
    t.claude.reply("wish", { languages: ["tr"], subtitles: false, look: "", bare: false, material: true });
    await t.tg.photo(t.editor, { file: photo, caption: "بالتركي: افتتاح الخط الجديد" });
    await t.app.settled();
    t.claude.reply("edit", (input) => ({
      ...input.current,
      fields: input.current.fields.map((field) =>
        field.key === "headline" ? { ...field, value: "Haddad yeni hattı açtı" } : field,
      ),
    }));
    await t.app.engine.requestEdit(1, "العنوان: Haddad yeni hattı açtı", t.editor.id);
    await t.app.settled();
    await t.app.engine.go(1, t.editor.id);
    await t.app.settled();
    await approve(t);
    expect(t.claude.inputs("learn")[0]?.corrections).toEqual([
      expect.objectContaining({ now: "Haddad yeni hattı açtı" }),
    ]);
  });
});

describe("the glossary in a group", () => {
  it("takes a word of anyone for the admins to see, and shows the list there", async () => {
    const t = await makeApp();
    const group = linkedGroup(t, { templateId: "news" });
    const there = { chatId: group.id, as: salem };
    await run(t, { do: "term", text: "حداد = Haddad", languages: ["tr"] }, there);
    expect(asked(t)).toHaveLength(1);
    expect(await run(t, { do: "terms" }, there)).toMatchObject({ done: true });
    expect(lastIn(t, group).text).toBe(M.noTerms);
  });
});
