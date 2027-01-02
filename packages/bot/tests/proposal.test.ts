import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { parseJobSpec } from "@relspot/core";
import { describe, expect, it } from "vitest";
import type { Draft } from "../src/claude/schemas.ts";
import { jobDir } from "../src/job-files.ts";
import { B, M } from "../src/messages.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import type { FakeUser, Sent } from "./helpers/fake-telegram.ts";
import { apart } from "./helpers/flow.ts";
import { clip, photo, tiny } from "./helpers/paths.ts";

const draft: Draft = {
  outcome: "proposal",
  question: null,
  language: "ar",
  templateId: "news",
  sizes: [],
  fields: [
    { key: "category", value: "عاجل" },
    { key: "headline", value: "افتتاح الخط الجديد" },
    { key: "highlight", value: "من المركز إلى المطار" },
  ],
  slideFields: [],
  placements: [],
};
const question: Draft = {
  ...draft,
  outcome: "question",
  question: "من القائل؟",
  templateId: null,
  fields: [],
};

const last = (t: TestApp, user: FakeUser = t.editor): Sent => {
  const message = t.tg.to(user.id).at(-1);
  if (!message) throw new Error("nothing was sent");
  return message;
};
const labels = (message: Sent): string[] => message.buttons.flat().map((b) => b.label);

/** A request sent and worked on until the bot has nothing more to do. */
async function requested(setup: (t: TestApp) => void = () => {}): Promise<TestApp & { card: Sent }> {
  const t = await makeApp();
  setup(t);
  await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
  await t.app.settled();
  return { ...t, card: last(t) };
}

describe("a request", () => {
  it("is acknowledged at once, and the receipt becomes the proposal", async () => {
    const t = await makeApp();
    const gate = t.claude.hold("understand");
    await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
    expect(last(t).text).toBe(M.receiptWorking(1));
    expect(last(t).buttons).toEqual([]);
    expect(t.store.getJob(1)?.state).toBe("understanding");

    await t.claude.held("understand");
    gate.release();
    await t.app.settled();
    const proposal = last(t);
    expect(proposal.text).toBe(
      "استلمت الطلب #1 · القالب المقترح: «خبر» · المقاسات: 9:16 و 1:1\nالعنوان على التصميم: «افتتاح الخط الجديد»\nالعبارة المميّزة: «من المركز إلى المطار»\nالتصنيف: «عاجل»",
    );
    expect(proposal.buttons.flat()).toEqual([
      { label: B.go, data: "j:1:go" },
      { label: B.otherTemplate, data: "j:1:tpl" },
      { label: B.newStyle, data: "j:1:style" },
      { label: B.cancel, data: "j:1:cancel" },
    ]);
    // The receipt was edited: no second message followed it.
    expect(t.tg.to(t.editor.id)).toHaveLength(1);
    expect(t.store.getJob(1)).toMatchObject({
      state: "proposed",
      specRev: 1,
      draft,
      pending: null,
      receiptMessageId: proposal.id,
    });
    expect(t.store.jobOfMessage(t.editor.id, proposal.id)).toMatchObject({ jobId: 1, role: "receipt" });

    const dir = jobDir(t.dataDir, 1);
    const spec = parseJobSpec(JSON.parse(readFileSync(path.join(dir, "job.json"), "utf8")));
    expect(spec.pieces).toHaveLength(1);
    expect(spec.pieces[0]).toMatchObject({ templateId: "news", sizes: ["9:16", "1:1"], lang: "ar" });
    expect(readFileSync(path.join(dir, "input", "m1.jpg")).equals(readFileSync(photo))).toBe(true);
    expect(t.store.listMedia(1)).toMatchObject([{ file: "m1.jpg", width: 1280, height: 853 }]);
    expect(t.store.events(1).map((e) => e.to)).toEqual(["collecting", "understanding", "proposed"]);
    expect(t.store.usageOf(1).map((u) => u.step)).toEqual(["understand"]);
  });

  it("gives Claude the editor's text, each picture as inspected, the templates and the default sizes", async () => {
    const t = await requested((app) => app.renderer.sizeOf("m1", 2000, 1500));
    expect(t.claude.inputs("understand")).toEqual([
      {
        editorText: "نص الخبر",
        media: [
          {
            id: "m1",
            kind: "image",
            width: 2000,
            height: 1500,
            sentAsFile: false,
            snapshot: { mediaType: "image/jpeg", base64: readFileSync(tiny).toString("base64") },
          },
        ],
        // Those for clips with subtitles are not offered to a request that asks for none.
        templates: t.renderer
          .templates()
          .map((info) => info.manifest)
          .filter((manifest) => manifest.subtitles?.only !== true),
        defaultSizes: ["9:16", "1:1"],
      },
    ]);
    expect(t.claude.inputs("understand")[0]?.templates.map((m) => m.id)).toEqual([
      "breaking",
      "frame",
      "news",
      "quote",
      "text",
    ]);
    expect(t.renderer.calls).toEqual([{ method: "inspect", jobDir: jobDir(t.dataDir, 1), media: ["m1"] }]);
  });

  it("proposes an album as slides", async () => {
    const t = await makeApp();
    for (const messageId of [3, 4, 5]) {
      await t.tg.photo(t.editor, {
        file: photo,
        groupId: "g",
        messageId,
        ...(messageId === 3 ? { caption: "نص" } : {}),
      });
    }
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    expect(last(t).text?.split("\n")[0]).toBe(
      "استلمت الطلب #1 · القالب المقترح: «خبر» · المقاسات: 9:16 و 1:1 · 3 شرائح",
    );
    expect(t.claude.inputs("understand")[0]?.media.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
    const spec = parseJobSpec(JSON.parse(readFileSync(path.join(jobDir(t.dataDir, 1), "job.json"), "utf8")));
    expect(spec.pieces.map((p) => [p.id, p.identityOnly === true])).toEqual([
      ["p1", false],
      ["p2", true],
      ["p3", true],
    ]);
  });

  it("does not make the next editor wait for Claude", async () => {
    const t = await makeApp();
    const gate = t.claude.hold("understand");
    await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
    await t.claude.held("understand");
    await t.tg.text(t.admin, "/help");
    expect(last(t, t.admin).text).toBe(M.help);
    gate.release();
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });

  it("sends the proposal as a new message when its receipt is gone", async () => {
    const t = await makeApp();
    const gate = t.claude.hold("understand");
    await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
    await t.claude.held("understand");
    await t.app.bot.api.deleteMessage(t.editor.id, last(t).id);
    gate.release();
    await t.app.settled();
    expect(t.tg.to(t.editor.id)).toHaveLength(1);
    expect(labels(last(t))).toEqual([B.go, B.otherTemplate, B.newStyle, B.cancel]);
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", receiptMessageId: last(t).id });
  });

  it("stays where it is when Telegram cannot be told, to be taken up again later", async () => {
    const t = await makeApp();
    const gate = t.claude.hold("understand");
    await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
    await t.claude.held("understand");
    t.tg.failNext("editMessageText", { code: 403, description: "Forbidden: bot was blocked by the user" });
    gate.release();
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("understanding");
    expect(t.logs.join("\n")).toContain("blocked by the user");
  });
});

describe("a request with a clip", () => {
  it("ends at a proposal that says it is a video", async () => {
    const t = await makeApp();
    await t.tg.video(t.editor, { file: clip, caption: "نص الخبر", seconds: 13 });
    await t.app.settled();
    expect(last(t).text).toBe(
      "استلمت الطلب #1 · القالب المقترح: «خبر» · المقاسات: 9:16 و 1:1 · فيديو\nالعنوان على التصميم: «افتتاح الخط الجديد»\nالعبارة المميّزة: «من المركز إلى المطار»\nالتصنيف: «عاجل»",
    );
    expect(labels(last(t))).toEqual([B.go, B.otherTemplate, B.newStyle, B.cancel]);
    expect(t.store.getJob(1)?.state).toBe("proposed");
    const dir = jobDir(t.dataDir, 1);
    const spec = parseJobSpec(JSON.parse(readFileSync(path.join(dir, "job.json"), "utf8")));
    expect(spec.media).toEqual([{ id: "m1", kind: "video", file: "m1.mp4" }]);
    expect(spec.pieces[0]?.media).toEqual({ main: [{ mediaId: "m1" }] });
    expect(readFileSync(path.join(dir, "input", "m1.mp4")).equals(readFileSync(clip))).toBe(true);
    // The size kept is the clip's own, as the renderer read it.
    expect(t.store.listMedia(1)).toMatchObject([{ file: "m1.mp4", width: 1280, height: 720 }]);
  });

  it("tells Claude it is a clip: its length, its sound, and three moments of it", async () => {
    const t = await makeApp();
    t.renderer.clipOf("m1", { durationSec: 21.5, hasAudio: false });
    await t.tg.document(t.editor, { file: clip, mime: "video/quicktime", name: "IMG_1.MOV", caption: "نص" });
    await t.app.settled();
    expect(t.claude.inputs("understand")[0]?.media).toEqual([
      {
        id: "m1",
        kind: "video",
        width: 1280,
        height: 720,
        sentAsFile: true,
        snapshot: { mediaType: "image/jpeg", base64: readFileSync(tiny).toString("base64") },
        durationSec: 21.5,
        hasAudio: false,
      },
    ]);
    expect(existsSync(path.join(jobDir(t.dataDir, 1), "input", "m1.mov"))).toBe(true);
  });

  it("counts the clips of an album of pictures and clips", async () => {
    const t = await makeApp();
    await t.tg.video(t.editor, { file: clip, groupId: "g", messageId: 3, caption: "نص" });
    await t.tg.photo(t.editor, { file: photo, groupId: "g", messageId: 4 });
    await t.tg.video(t.editor, { file: clip, groupId: "g", messageId: 5 });
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    await apart(t);
    expect(last(t).text?.split("\n")[0]).toBe(
      "استلمت الطلب #1 · القالب المقترح: «خبر» · المقاسات: 9:16 و 1:1 · 3 شرائح، منها 2 فيديو",
    );
  });

  it("is sent back once when Claude picks a template that takes pictures only", async () => {
    const t = await makeApp();
    t.claude.reply(
      "understand",
      {
        ...draft,
        templateId: "quote",
        fields: [
          { key: "quote", value: "قول" },
          { key: "speaker", value: "قائل" },
        ],
      },
      draft,
    );
    await t.tg.video(t.editor, { file: clip, caption: "نص الخبر" });
    await t.app.settled();
    expect(t.claude.inputs("understand")[1]?.problems).toEqual([
      'media "m1" is a clip and template "quote" takes pictures only',
    ]);
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });

  it("names the clip that cannot be read, with no retry button", async () => {
    const t = await makeApp();
    const broken = path.join(t.dataDir, "broken.mp4");
    await writeFile(broken, "this is not a clip");
    await t.tg.video(t.editor, { file: broken, caption: "نص" });
    await t.app.settled();
    expect(last(t).text).toBe(M.mediaProblem("corrupt", 1, "video"));
    expect(last(t).buttons).toEqual([]);
    expect(t.store.getJob(1)).toMatchObject({
      state: "failed",
      failure: { stage: "download", code: "corrupt" },
    });
    expect(M.mediaProblem("corrupt", 1, "video")).toContain("المقطع");
    expect(M.mediaProblem("corrupt", 1, "video")).not.toBe(M.mediaProblem("corrupt", 1));
    expect(M.mediaProblem("unsupported", 1, "video")).toMatch(/MP4/);
    expect(M.mediaProblem("too_large", 2, "video")).toContain("المقطع رقم 2");
  });
});

describe("a question", () => {
  async function asked(...script: Draft[]) {
    const t = await requested((app) => app.claude.reply("understand", question, ...script));
    return t;
  }

  it("is sent, and the job waits for the answer", async () => {
    const t = await asked();
    expect(t.card.text).toBe(M.question(1, "من القائل؟"));
    expect(t.card.text).toContain("من القائل؟");
    expect(labels(t.card)).toEqual([B.cancel]);
    expect(t.tg.to(t.editor.id)).toHaveLength(1);
    expect(t.store.getJob(1)?.state).toBe("asking");
    expect(t.store.awaiting(t.editor.id)).toEqual({ kind: "answer", jobId: 1 });
  });

  it("takes the editor's next text as the answer and gives Claude the exchange", async () => {
    const t = await asked();
    await t.tg.text(t.editor, "رئيس البلدية");
    expect(last(t).text).toBe(M.receiptWorking(1));
    await t.app.settled();

    expect(t.claude.inputs("understand")[1]).toMatchObject({
      editorText: "نص الخبر",
      exchange: { question: "من القائل؟", answer: "رئيس البلدية" },
    });
    // The proposal comes below the answer; the question above keeps its words and loses its button.
    const messages = t.tg.to(t.editor.id);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ text: M.question(1, "من القائل؟"), buttons: [] });
    expect(labels(last(t))).toEqual([B.go, B.otherTemplate, B.newStyle, B.cancel]);
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", editorText: "نص الخبر" });
    expect(t.store.awaiting(t.editor.id)).toBeUndefined();
    expect(t.store.events(1).map((e) => e.to)).toEqual([
      "collecting",
      "understanding",
      "asking",
      "understanding",
      "proposed",
    ]);
  });

  it("takes a reply to the question as the answer too", async () => {
    const t = await asked();
    t.store.setAwaiting(t.editor.id, null);
    await t.tg.text(t.editor, "رئيس البلدية", { replyTo: t.card.id });
    await t.app.settled();
    expect(t.claude.inputs("understand")[1]?.exchange?.answer).toBe("رئيس البلدية");
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });

  it("is not asked a second time: Claude is told so once, and gives a proposal", async () => {
    const t = await asked(question);
    await t.tg.text(t.editor, "رئيس البلدية");
    await t.app.settled();
    expect(t.claude.inputs("understand")).toHaveLength(3);
    expect(t.claude.inputs("understand")[2]?.problems?.join("\n")).toContain("a proposal is needed");
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });

  it("fails with a retry button when Claude keeps asking", async () => {
    const t = await asked(question, question);
    await t.tg.text(t.editor, "رئيس البلدية");
    await t.app.settled();
    expect(last(t).text).toBe(M.failed.understanding(1));
    expect(labels(last(t))).toEqual([B.retry]);
    expect(t.store.getJob(1)).toMatchObject({
      state: "failed",
      failure: { stage: "understanding", code: "second_question" },
    });
    expect(t.store.awaiting(t.editor.id)).toBeUndefined();

    // The retry keeps the exchange.
    await t.tg.press(t.editor, last(t), B.retry);
    await t.app.settled();
    expect(t.claude.inputs("understand")[3]?.exchange).toEqual({
      question: "من القائل؟",
      answer: "رئيس البلدية",
    });
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });
});

describe("a draft the catalog refuses", () => {
  const bad: Draft = { ...draft, templateId: "nosuch" };

  it("is sent back once with what was wrong", async () => {
    const t = await requested((app) => app.claude.reply("understand", bad));
    expect(t.claude.inputs("understand")).toHaveLength(2);
    expect(t.claude.inputs("understand")[1]?.problems?.join("\n")).toContain('there is no template "nosuch"');
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(t.store.usageOf(1)).toHaveLength(2);
  });

  it("fails the job when refused twice; the retry button runs understanding again", async () => {
    const t = await requested((app) => app.claude.reply("understand", bad, bad));
    expect(t.card.text).toBe(M.failed.understanding(1));
    expect(labels(t.card)).toEqual([B.retry]);
    expect(t.store.getJob(1)).toMatchObject({
      state: "failed",
      failure: { stage: "understanding", code: "bad_draft" },
    });
    expect(t.store.getJob(1)?.failure?.detail).toContain("nosuch");

    expect(await t.tg.press(t.editor, t.card, B.retry)).toBeUndefined();
    expect(last(t).text).toBe(M.receiptWorking(1));
    await t.app.settled();
    expect(last(t).id).toBe(t.card.id);
    expect(labels(last(t))).toEqual([B.go, B.otherTemplate, B.newStyle, B.cancel]);
    expect(t.claude.inputs("understand")).toHaveLength(3);
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", failure: null });

    // The same button pressed again does nothing.
    expect(await t.tg.press(t.editor, t.card, B.retry)).toBe(M.stale);
    expect(t.claude.inputs("understand")).toHaveLength(3);
  });
});

describe("when Claude cannot help", () => {
  it("says Claude declined, with no retry button: the text has to change", async () => {
    const t = await requested((app) => app.claude.fail("understand", "refused"));
    expect(t.card.text).toBe(M.claudeRefused(1));
    expect(t.card.buttons).toEqual([]);
    expect(t.store.getJob(1)).toMatchObject({
      state: "failed",
      failure: { stage: "understanding", code: "refused" },
    });
    // What the failed request used is recorded.
    expect(t.store.usageOf(1)).toHaveLength(1);
  });

  it("says Claude is unreachable, with a retry button", async () => {
    const t = await requested((app) => app.claude.fail("understand", "unavailable"));
    expect(t.card.text).toBe(M.claudeUnavailable(1));
    expect(labels(t.card)).toEqual([B.retry]);
    expect(t.tg.to(t.admin.id)).toEqual([]);
  });

  it("names the provider in use to the editor", async () => {
    const env = { RELSPOT_AI_PROVIDER: "gemini", GEMINI_API_KEY: "k" };
    const t = await makeApp({ env });
    t.claude.fail("understand", "refused");
    t.claude.fail("understand", "unavailable");
    t.claude.fail("understand", "auth");
    for (const caption of ["خبر ١", "خبر ٢", "خبر ٣"]) {
      await t.tg.photo(t.editor, { file: photo, caption });
      await t.app.settled();
    }
    const told = t.tg.to(t.editor.id).map((m) => m.text);
    expect(told).toEqual([
      M.claudeRefused(1, "Gemini"),
      M.claudeUnavailable(2, "Gemini"),
      M.claudeUnavailable(3, "Gemini"),
    ]);
    expect(told.join("\n")).not.toContain("Claude");
    expect(M.claudeRefused(1, "Gemini")).toContain("Gemini");
    expect(t.tg.to(t.admin.id).map((m) => m.text)).toEqual([M.adminProvider("auth", "Gemini")]);
    expect(M.editRefused(1, "Gemini")).toContain("Gemini");
    expect(M.editRefused(1)).toContain("Claude");
  });

  it("tells the admins once of a refused key, however many jobs hit it, and again after it worked", async () => {
    const t = await makeApp();
    t.claude.fail("understand", "auth");
    t.claude.fail("understand", "auth");
    await t.tg.photo(t.editor, { file: photo, caption: "خبر ١" });
    await t.tg.photo(t.editor, { file: photo, caption: "خبر ٢" });
    await t.app.settled();
    expect(t.tg.to(t.editor.id).map((m) => m.text)).toEqual([M.claudeUnavailable(1), M.claudeUnavailable(2)]);
    for (const admin of [t.admin, t.admin2]) {
      expect(t.tg.to(admin.id).map((m) => m.text)).toEqual([M.adminProvider("auth", "Claude")]);
    }

    await t.tg.photo(t.editor, { file: photo, caption: "خبر ٣" });
    await t.app.settled();
    t.claude.fail("understand", "auth");
    await t.tg.photo(t.editor, { file: photo, caption: "خبر ٤" });
    await t.app.settled();
    expect(t.tg.to(t.admin.id)).toHaveLength(2);
  });

  it("fails with a retry button when the reply is not what was asked for", async () => {
    const t = await requested((app) => app.claude.fail("understand", "bad_output"));
    expect(t.card.text).toBe(M.failed.understanding(1));
    expect(labels(t.card)).toEqual([B.retry]);
  });

  it("fails with a retry button, and logs why, when something unforeseen breaks", async () => {
    const t = await requested((app) =>
      app.claude.reply("understand", () => {
        throw new Error("the connection pool is gone");
      }),
    );
    expect(t.card.text).toBe(M.failed.understanding(1));
    expect(labels(t.card)).toEqual([B.retry]);
    expect(t.store.getJob(1)?.failure).toMatchObject({ code: "internal" });
    expect(t.logs.join("\n")).toContain("the connection pool is gone");
  });
});

describe("media that cannot be used", () => {
  it("names the picture that cannot be read, with no retry button", async () => {
    const t = await makeApp();
    const broken = path.join(t.dataDir, "broken.jpg");
    await writeFile(broken, "this is not a picture");
    await t.tg.photo(t.editor, { file: photo, groupId: "g", caption: "نص" });
    await t.tg.document(t.editor, { file: broken, mime: "image/jpeg", name: "b.jpg", groupId: "g" });
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    expect(last(t).text).toBe(M.mediaProblem("corrupt", 2));
    expect(last(t).buttons).toEqual([]);
    expect(t.store.getJob(1)).toMatchObject({
      state: "failed",
      failure: { stage: "download", code: "corrupt" },
    });
    expect(t.claude.calls).toEqual([]);
    expect(M.mediaProblem("corrupt", 2)).toContain("2");
    expect(M.mediaProblem("unsupported", 1)).toMatch(/JPEG.*PNG/);
  });

  it("offers a retry when the download fails, and the retry downloads again", async () => {
    const t = await requested((app) =>
      app.tg.failNext("getFile", {
        code: 400,
        description: "Bad Request: wrong file_id or the file is temporarily unavailable",
      }),
    );
    expect(t.card.text).toBe(M.failed.download(1));
    expect(labels(t.card)).toEqual([B.retry]);
    expect(t.store.getJob(1)).toMatchObject({
      state: "failed",
      failure: { stage: "download", code: "gone" },
    });

    await t.tg.press(t.editor, t.card, B.retry);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(existsSync(path.join(jobDir(t.dataDir, 1), "input", "m1.jpg"))).toBe(true);
  });

  it("says so, with no retry button, when Telegram will not hand out a file that large", async () => {
    const t = await requested((app) =>
      app.tg.failNext("getFile", { code: 400, description: "Bad Request: file is too big" }),
    );
    expect(t.card.text).toBe(M.tooBig(1));
    expect(t.card.buttons).toEqual([]);
  });

  it("does not download again what is already there", async () => {
    const t = await requested((app) => app.claude.fail("understand", "unavailable"));
    await t.tg.press(t.editor, t.card, B.retry);
    await t.app.settled();
    expect(t.tg.calls("getFile")).toHaveLength(1);
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });
});

describe("[قالب آخر]", () => {
  it("offers every template that can carry the request, and a way back", async () => {
    const t = await requested();
    expect(await t.tg.press(t.editor, t.card, B.otherTemplate)).toBeUndefined();
    const menu = last(t);
    expect(menu.id).toBe(t.card.id);
    expect(menu.text).toBe(M.chooseTemplate(1));
    // Two to a row, and the way back on a row of its own. The request has a picture, and the
    // template for text alone has no place for one: it is not offered.
    expect(t.renderer.templates().map((info) => info.manifest.id)).toContain("text");
    expect(menu.buttons.map((row) => row.length)).toEqual([2, 2, 1]);
    expect(menu.buttons.flat()).toEqual([
      { label: "عاجل", data: "j:1:set:breaking" },
      { label: "إطار", data: "j:1:set:frame" },
      { label: "خبر", data: "j:1:set:news" },
      { label: "اقتباس", data: "j:1:set:quote" },
      { label: B.back, data: "j:1:back" },
    ]);
    expect(t.store.getJob(1)?.state).toBe("proposed");

    expect(await t.tg.press(t.editor, menu, B.back)).toBeUndefined();
    expect(last(t)).toMatchObject({ id: t.card.id, text: t.card.text, buttons: t.card.buttons });
    expect(t.claude.inputs("understand")).toHaveLength(1);
  });

  it("takes no template that has no place for the request's picture or clip", async () => {
    const t = await requested();
    await t.tg.press(t.editor, t.card, B.otherTemplate);
    // A button that no menu shows: the choice is checked again when it is made.
    expect(await t.tg.pressData(t.editor, last(t).id, "j:1:set:text")).toBe(M.stale);
    expect(await t.app.engine.chooseTemplate(1, "text", t.editor.id)).toBe(false);
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(t.claude.inputs("understand")).toHaveLength(1);
  });

  it("offers a clip only the templates that take clips", async () => {
    const t = await makeApp();
    await t.tg.video(t.editor, { file: clip, caption: "نص الخبر", seconds: 13 });
    await t.app.settled();
    await t.tg.press(t.editor, last(t), B.otherTemplate);
    expect(
      last(t)
        .buttons.flat()
        .map((button) => button.data),
    ).toEqual(["j:1:set:breaking", "j:1:set:frame", "j:1:set:news", "j:1:back"]);
    expect(await t.app.engine.chooseTemplate(1, "quote", t.editor.id)).toBe(false);
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });

  it("asks Claude again with the template the editor chose, and updates the proposal", async () => {
    const t = await requested();
    await t.tg.press(t.editor, t.card, B.otherTemplate);
    await t.tg.press(t.editor, last(t), "اقتباس");
    expect(last(t).text).toBe(M.receiptWorking(1));
    await t.app.settled();

    expect(t.claude.inputs("understand")[1]?.pinnedTemplateId).toBe("quote");
    const proposal = last(t);
    expect(proposal.id).toBe(t.card.id);
    expect(proposal.text).toContain("القالب المقترح: «اقتباس»");
    expect(proposal.text).toContain("نص القول على التصميم: «سنفتتح الخط الجديد هذا الشهر.»");
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", specRev: 2 });
    const spec = parseJobSpec(JSON.parse(readFileSync(path.join(jobDir(t.dataDir, 1), "job.json"), "utf8")));
    expect(spec.pieces[0]?.templateId).toBe("quote");
  });

  it("refuses a template that does not exist", async () => {
    const t = await requested();
    expect(await t.tg.pressData(t.editor, t.card.id, "j:1:set:nosuch")).toBe(M.stale);
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });
});

describe("[إلغاء] and who may press", () => {
  it("cancels: the message says so and loses its buttons, and its old buttons are stale", async () => {
    const t = await requested();
    expect(await t.tg.press(t.editor, t.card, B.cancel)).toBeUndefined();
    expect(last(t)).toMatchObject({ id: t.card.id, text: M.cancelled(1), buttons: [] });
    expect(t.store.getJob(1)?.state).toBe("cancelled");
    expect(await t.tg.press(t.editor, t.card, B.go)).toBe(M.stale);
    expect(await t.tg.press(t.editor, t.card, B.cancel)).toBe(M.stale);
    expect(await t.tg.press(t.editor, t.card, B.otherTemplate)).toBe(M.stale);
  });

  it("cancels a job Claude is still working on, and the late answer changes nothing", async () => {
    const t = await makeApp();
    const gate = t.claude.hold("understand");
    await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
    await t.claude.held("understand");
    expect(await t.tg.pressData(t.editor, last(t).id, "j:1:cancel")).toBeUndefined();
    gate.release();
    await t.app.settled();
    expect(last(t)).toMatchObject({ text: M.cancelled(1), buttons: [] });
    expect(t.tg.to(t.editor.id)).toHaveLength(1);
    expect(t.store.getJob(1)?.state).toBe("cancelled");
  });

  it("cancels a job that waits for an answer, and the next text is not taken for one", async () => {
    const t = await requested((app) => app.claude.reply("understand", question));
    await t.tg.press(t.editor, t.card, B.cancel);
    await t.tg.text(t.editor, "رئيس البلدية");
    await t.app.settled();
    expect(last(t).text).toBe(M.sendMedia);
    expect(t.claude.inputs("understand")).toHaveLength(1);
  });

  it("refuses another editor, and lets an admin", async () => {
    const t = await requested();
    const other: FakeUser = { id: 2002, first_name: "هدى" };
    t.store.upsertUser({ telegramId: other.id, name: other.first_name, username: null });
    t.store.setUserStatus(other.id, "allowed", t.admin.id, t.clock.now());

    expect(await t.tg.pressData(other, 1, "j:1:cancel")).toBe(M.notYours);
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(await t.tg.pressData(t.admin, 1, "j:1:cancel")).toBeUndefined();
    expect(t.store.getJob(1)?.state).toBe("cancelled");
    // The owner's chat says that it was not the owner.
    expect(last(t)).toMatchObject({ id: t.card.id, text: `${M.byAdmin}\n${M.cancelled(1)}` });
  });

  it("answers a button of a job that does not exist, or an action it does not know, as stale", async () => {
    const t = await requested();
    expect(await t.tg.pressData(t.editor, t.card.id, "j:99:cancel")).toBe(M.stale);
    expect(await t.tg.pressData(t.editor, t.card.id, "j:1:explode")).toBe(M.stale);
    expect(await t.tg.pressData(t.editor, t.card.id, "whatever")).toBe(M.stale);
  });
});
