import { describe, expect, it } from "vitest";
import type { Draft } from "../src/claude/schemas.ts";
import { B, M } from "../src/messages.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import { documents, labels, last, ONE_SIZE } from "./helpers/flow.ts";

const NEWS = `أقرّ مجلس البلدية اليوم خطة النقل الجديدة بعد جلسة استمرت ست ساعات.
تتضمن الخطة افتتاح ثلاثة خطوط جديدة.`;

const SAID = "قال رئيس البلدية: سنفتتح الخط الجديد هذا الشهر.";
const quote: Draft = {
  outcome: "proposal",
  question: null,
  language: "ar",
  templateId: "quote",
  sizes: [],
  fields: [
    { key: "quote", value: "سنفتتح الخط الجديد هذا الشهر." },
    { key: "speaker", value: "رئيس البلدية" },
  ],
  slideFields: [],
  placements: [],
};

/** The bot, and an editor who has written to it before: it may write to them first. */
async function ready(env?: Record<string, string>): Promise<TestApp> {
  const t = await makeApp(env === undefined ? {} : { env });
  t.tg.open(t.editor);
  return t;
}

describe("a request made of text alone", () => {
  it("is a job with no media that shows its receipt and reaches a proposal", async () => {
    const t = await ready();
    t.claude.reply("understand", quote);
    expect(await t.app.engine.fromText(t.editor.id, t.editor.id, `  ${SAID}\n`)).toBe(1);
    expect(last(t).text).toBe(M.receiptWorking(1));
    expect(t.store.getJob(1)).toMatchObject({ ownerId: t.editor.id, chatId: t.editor.id, editorText: SAID });
    expect(t.store.listMedia(1)).toEqual([]);

    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", draft: { templateId: "quote" } });
    expect(labels(last(t))).toContain(B.go);
    expect(last(t).text).toContain("سنفتتح الخط الجديد هذا الشهر.");
    const [input] = t.claude.inputs("understand");
    expect(input).toMatchObject({ editorText: SAID, media: [] });
    expect(input?.pinnedTemplateId).toBeUndefined();
    // The renderer has nothing to read.
    expect(t.renderer.calls.filter((call) => call.method === "inspect")).toEqual([]);
  });

  it("is rendered and delivered by the buttons of any request", async () => {
    const t = await ready(ONE_SIZE);
    t.claude.reply("understand", quote);
    await t.app.engine.fromText(t.editor.id, t.editor.id, SAID);
    await t.app.settled();
    await t.tg.press(t.editor, last(t), B.go);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
    await t.tg.press(t.editor, last(t), B.approve);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("delivered");
    expect(documents(t)).toHaveLength(1);
  });

  it("is made in the template the editor named", async () => {
    const t = await ready();
    expect(await t.app.engine.fromText(t.editor.id, t.editor.id, SAID, "quote")).toBe(1);
    await t.app.settled();
    expect(t.claude.inputs("understand")[0]?.pinnedTemplateId).toBe("quote");
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", draft: { templateId: "quote" } });
  });

  it("is made in the template for text alone, which draws it with no picture", async () => {
    const t = await ready(ONE_SIZE);
    expect(await t.app.engine.fromText(t.editor.id, t.editor.id, NEWS, "text")).toBe(1);
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", draft: { templateId: "text" } });
    expect(last(t).text).toContain("القالب المقترح: «نص»");
    // The model was offered the template, with no media place in it.
    const offered = t.claude.inputs("understand")[0]?.templates.find((manifest) => manifest.id === "text");
    expect(offered).toMatchObject({ name: "نص", media: [] });

    await t.tg.press(t.editor, last(t), B.go);
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", failure: null });
    expect(t.renderer.renders.at(-1)?.spec).toMatchObject({
      media: [],
      pieces: [{ id: "p1", templateId: "text", media: {}, sizes: ["1:1"] }],
    });
  });

  it("is proposed in that template when the model chooses it for a news text", async () => {
    const t = await ready();
    t.claude.reply("understand", {
      ...quote,
      templateId: "text",
      fields: [
        { key: "label", value: "عاجل" },
        { key: "headline", value: "مجلس البلدية يقرّ خطة النقل الجديدة" },
        { key: "body", value: "تتضمن الخطة افتتاح ثلاثة خطوط جديدة." },
      ],
    });
    expect(await t.app.engine.fromText(t.editor.id, t.editor.id, NEWS)).toBe(1);
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", draft: { templateId: "text" } });
    const card = last(t).text ?? "";
    expect(card).toContain("القالب المقترح: «نص»");
    expect(card).toContain("مجلس البلدية يقرّ خطة النقل الجديدة");
    expect(card).toContain("تتضمن الخطة افتتاح ثلاثة خطوط جديدة.");
  });

  it("makes nothing of a blank text", async () => {
    const t = await ready();
    expect(await t.app.engine.fromText(t.editor.id, t.editor.id, " \n ")).toBe("empty");
    expect(t.store.listJobs({})).toEqual([]);
    expect(t.tg.to(t.editor.id)).toEqual([]);
  });

  it("makes nothing in a template that does not exist, or in one that needs a picture", async () => {
    const t = await ready();
    expect(await t.app.engine.fromText(t.editor.id, t.editor.id, SAID, "poster")).toBe("no_template");
    expect(await t.app.engine.fromText(t.editor.id, t.editor.id, SAID, "news")).toBe("needs_picture");
    expect(t.store.listJobs({})).toEqual([]);
    expect(t.tg.to(t.editor.id)).toEqual([]);
  });

  it("makes nothing while the disk has no room", async () => {
    const t = await ready();
    t.disk.freeBytes = 0;
    expect(await t.app.engine.fromText(t.editor.id, t.editor.id, SAID)).toBe("no_room");
    expect(t.store.listJobs({})).toEqual([]);
  });
});
