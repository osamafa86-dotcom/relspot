import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { Bot } from "grammy";
import { describe, expect, it } from "vitest";
import { finalFileName, StatusMessage } from "../src/delivery.ts";
import { folderBytes, jobDir } from "../src/job-files.ts";
import { B, M } from "../src/messages.ts";
import { xLength } from "../src/platforms.ts";
import { Store } from "../src/store/store.ts";
import { makeApp } from "./helpers/app.ts";
import { FakeArchive } from "./helpers/fake-archive.ts";
import { FakeClock } from "./helpers/fake-clock.ts";
import { FakeTelegram } from "./helpers/fake-telegram.ts";
import {
  datas,
  delivered,
  documents,
  labels,
  last,
  now,
  ONE_SIZE,
  posts,
  previewed,
} from "./helpers/flow.ts";
import { clip, photo, repoRoot } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

const texts = (over: Record<string, string> = {}) =>
  Object.entries({
    x: "افتتاح الخط الجديد اليوم #النقل",
    instagram: "افتتاح الخط الجديد اليوم.\n\n#النقل",
    facebook: "افتتاح الخط الجديد اليوم، بحضور رئيس البلدية.",
    telegram: "افتتاح الخط الجديد اليوم.",
    ...over,
  }).map(([platform, text]) => ({ platform, text }));
const names = (messages: { files: { name: string }[] }[]): (string | undefined)[] =>
  messages.map((message) => message.files[0]?.name);
const finalRenders = (t: { renderer: { renders: { quality: string }[] } }): number =>
  t.renderer.renders.filter((render) => render.quality === "final").length;
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("[اعتماد]", () => {
  it("delivers the finals as files, one for each size in order, never as photos", async () => {
    const t = await delivered();
    const docs = documents(t);
    expect(names(docs)).toEqual(["relspot-1-p1-9x16.jpg", "relspot-1-p1-1x1.jpg"]);
    expect(docs.map((d) => d.caption)).toEqual(["#1 · 9:16", "#1 · 1:1"]);
    expect(docs.map((d) => d.files[0]?.path)).toEqual([
      path.join(jobDir(t.dataDir, 1), "output/final/p1-9x16.jpg"),
      path.join(jobDir(t.dataDir, 1), "output/final/p1-1x1.jpg"),
    ]);
    expect(docs.flatMap((d) => d.buttons)).toEqual([]);
    expect(t.tg.calls("sendDocument").map((call) => call.disable_content_type_detection)).toEqual([
      true,
      true,
    ]);
    expect(t.tg.to(t.editor.id).filter((m) => m.method === "sendPhoto")).toEqual([]);
    expect(finalRenders(t)).toBe(1);

    expect(t.store.getJob(1)).toMatchObject({
      state: "delivered",
      round: 1,
      failure: null,
      pending: null,
      finishedAt: t.clock.now(),
    });
    expect(
      t.store
        .events(1)
        .map((e) => e.to)
        .slice(-4),
    ).toEqual(["final_queued", "rendering_final", "delivering", "delivered"]);
    expect(t.store.events(1).find((e) => e.to === "final_queued")?.actor).toBe(`user:${t.editor.id}`);
    expect(t.store.deliveredKeys(1, 1)).toEqual([
      "file:p1:9:16",
      "file:p1:1:1",
      "text:x",
      "text:instagram",
      "text:facebook",
      "text:telegram",
    ]);
    expect(t.store.messagesOf(1, "final").map((m) => m.messageId)).toEqual(
      [...docs, ...posts(t)].map((m) => m.id),
    );
    // The approved preview has done its part.
    expect(now(t, t.preview).buttons).toEqual([]);
  });

  it("numbers the slides of an album", async () => {
    const t = await delivered({ pictures: 2 });
    const docs = documents(t);
    expect(names(docs)).toEqual([
      "relspot-1-p1-9x16.jpg",
      "relspot-1-p1-1x1.jpg",
      "relspot-1-p2-9x16.jpg",
      "relspot-1-p2-1x1.jpg",
    ]);
    expect(docs.map((d) => d.caption)).toEqual([
      "#1 · 9:16 · شريحة 1",
      "#1 · 1:1 · شريحة 1",
      "#1 · 9:16 · شريحة 2",
      "#1 · 1:1 · شريحة 2",
    ]);
    expect(now(t, last(t, t.editor)).id).toBeGreaterThan(docs.at(-1)?.id ?? 0);
  });

  it("names a file after the job, the piece and the size", () => {
    expect(finalFileName(128, "p2", "9:16", "png")).toBe("relspot-128-p2-9x16.png");
    expect(finalFileName(7, "p1", "16:9", "jpg")).toBe("relspot-7-p1-16x9.jpg");
  });

  it("renders and delivers once when pressed twice", async () => {
    const t = await previewed();
    const gate = t.renderer.hold();
    expect(await t.tg.press(t.editor, t.preview, B.approve)).toBeUndefined();
    expect(await t.tg.press(t.editor, t.preview, B.approve)).toBe(M.stale);
    gate.release();
    await t.app.settled();
    expect(finalRenders(t)).toBe(1);
    expect(documents(t)).toHaveLength(2);
    expect(posts(t)).toHaveLength(4);
    expect(t.claude.inputs("texts")).toHaveLength(1);
  });

  it("refuses a revision that is not the newest, and queues nothing", async () => {
    const t = await previewed({ env: ONE_SIZE });
    expect(await t.tg.pressData(t.editor, t.preview.id, "j:1:ok:0")).toBe(M.stalePreview);
    expect(await t.tg.pressData(t.editor, t.preview.id, "j:1:ok:x")).toBe(M.stalePreview);
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
    expect(t.store.nextQueued()).toBeUndefined();
    expect(t.claude.inputs("texts")).toEqual([]);
  });

  it("is stale while the job is not at a preview", async () => {
    const t = await previewed({ env: ONE_SIZE });
    const gate = t.claude.hold("edit");
    await t.tg.text(t.editor, "اختصر العنوان", { replyTo: t.preview.id });
    expect(await t.tg.press(t.editor, t.preview, B.approve)).toBe(M.stale);
    gate.release();
    await t.app.settled();
    expect(finalRenders(t)).toBe(0);
  });

  it("closes a template menu that was open below the preview", async () => {
    const t = await previewed({ env: ONE_SIZE });
    await t.tg.press(t.editor, t.preview, B.otherTemplate);
    const menu = last(t);
    await t.tg.press(t.editor, t.preview, B.approve);
    await t.app.settled();
    expect(t.tg.to(t.editor.id).some((m) => m.id === menu.id)).toBe(false);
    expect(await t.tg.pressData(t.editor, menu.id, "j:1:set:quote")).toBe(M.stale);
    expect(t.store.getJob(1)?.state).toBe("delivered");
  });

  it("answers an edit sent after it that it comes too late", async () => {
    const t = await previewed({ env: ONE_SIZE });
    const gate = t.renderer.hold();
    await t.tg.press(t.editor, t.preview, B.approve);
    await t.renderer.held();
    await t.tg.text(t.editor, "اختصر العنوان", { replyTo: t.preview.id });
    expect(last(t).text).toBe(M.tooLate(1));
    gate.release();
    await t.app.settled();
    expect(t.claude.inputs("edit")).toEqual([]);
    expect(t.store.getJob(1)?.state).toBe("delivered");
  });
});

describe("the status message", () => {
  it("is one message for the whole run: working, progress, sending, delivered", async () => {
    const t = await previewed({ env: ONE_SIZE });
    const gate = t.renderer.hold();
    await t.tg.press(t.editor, t.preview, B.approve);
    await t.renderer.held();
    const status = last(t);
    expect(status.id).toBeGreaterThan(t.preview.id);
    expect(status.text).toBe(M.finalWorking(1));
    expect(datas(status)).toEqual(["j:1:cancel"]);
    expect(t.store.getJob(1)).toMatchObject({ state: "rendering_final", statusMessageId: status.id });

    t.clock.advance(1000);
    gate.release();
    await t.app.settled();
    const edits = t.tg.calls("editMessageText").filter((call) => call.message_id === status.id);
    expect(edits.map((call) => call.text)).toEqual([
      M.finalProgress(1, 1, 1),
      M.delivering(1),
      M.delivered(1, 1),
    ]);
    expect(now(t, status)).toMatchObject({ text: M.delivered(1, 1), buttons: [] });
    expect(M.finalProgress(1, 1, 2)).toContain("1/2");
    // Nothing else in the chat reports on the run.
    const said = t.tg
      .to(t.editor.id)
      .filter((m) => m.method === "sendMessage" && !posts(t).some((p) => p.id === m.id));
    expect(said.map((m) => m.id)).toEqual([t.card.id, status.id]);
  });

  it("counts the files in Arabic", () => {
    expect(M.delivered(3, 1)).toContain("ملف واحد");
    expect(M.delivered(3, 2)).toContain("ملفان");
    expect(M.delivered(3, 4)).toContain("4 ملفات");
    expect(M.delivered(3, 12)).toContain("12 ملفاً");
  });

  it("says that the job waits when every slot is taken", async () => {
    const t = await previewed({ env: { ...ONE_SIZE, RELSPOT_QUEUE_SLOTS: "1" } });
    await t.tg.photo(t.editor, { file: photo, caption: "خبر ثانٍ" });
    await t.app.settled();
    await t.tg.press(t.editor, last(t), B.go);
    await t.app.settled();
    const second = last(t);

    const gate = t.renderer.hold();
    await t.tg.press(t.editor, t.preview, B.approve);
    await t.renderer.held();
    await t.tg.press(t.editor, second, B.approve);
    const waiting = last(t);
    expect(waiting.text).toBe(M.finalQueued(2, 0));
    expect(datas(waiting)).toEqual(["j:2:cancel"]);
    gate.release();
    await t.app.settled();
    expect(now(t, waiting).text).toBe(M.delivered(2, 1));
    expect([1, 2].map((id) => t.store.getJob(id)?.state)).toEqual(["delivered", "delivered"]);
  });

  it("can still be cancelled while the finals render: nothing is delivered", async () => {
    const t = await previewed({ env: ONE_SIZE });
    const gate = t.renderer.hold();
    await t.tg.press(t.editor, t.preview, B.approve);
    await t.renderer.held();
    const status = last(t);
    expect(await t.tg.press(t.editor, status, B.cancel)).toBeUndefined();
    gate.release();
    await t.app.settled();
    expect(now(t, status)).toMatchObject({ text: M.cancelled(1), buttons: [] });
    expect(documents(t)).toEqual([]);
    expect(posts(t)).toEqual([]);
    expect(t.store.getJob(1)?.state).toBe("cancelled");
  });
});

describe("StatusMessage", () => {
  const setup = async () => {
    const tg = new FakeTelegram({ dir: await tempDir() });
    const bot = new Bot(tg.token, { botInfo: tg.botInfo });
    tg.attach(bot);
    const user = { id: 7, first_name: "سلمى" };
    tg.open(user);
    const store = new Store(":memory:");
    const clock = new FakeClock();
    const { id } = store.createJob({ ownerId: user.id, chatId: user.id, now: clock.now() });
    const sent = await bot.api.sendMessage(user.id, "البداية");
    store.patchJob(id, { statusMessageId: sent.message_id }, clock.now());
    const job = store.getJob(id);
    if (!job) throw new Error("no job");
    const shown = (): string | undefined => tg.to(user.id).at(-1)?.text;
    return { tg, api: bot.api, store, clock, job, user, shown };
  };

  it("edits at most once a second, and shows the newest text when its turn comes", async () => {
    const h = await setup();
    const status = new StatusMessage(h.api, h.store, h.clock, h.job);
    await status.set("1/4");
    await status.set("2/4");
    expect(h.shown()).toBe("البداية");
    h.clock.advance(999);
    await tick();
    expect(h.shown()).toBe("البداية");
    h.clock.advance(1);
    await tick();
    expect(h.shown()).toBe("2/4");

    await status.set("3/4");
    await status.set("4/4");
    expect(h.shown()).toBe("2/4");
    h.clock.advance(1000);
    await tick();
    expect(h.shown()).toBe("4/4");
    expect(h.tg.calls("editMessageText").map((call) => call.text)).toEqual(["2/4", "4/4"]);
    expect(h.tg.to(h.user.id)).toHaveLength(1);
  });

  it("edits at once when a second has passed since the last edit", async () => {
    const h = await setup();
    const status = new StatusMessage(h.api, h.store, h.clock, h.job);
    h.clock.advance(1500);
    await status.set("1/2");
    expect(h.shown()).toBe("1/2");
  });

  it("shows nothing more once stopped", async () => {
    const h = await setup();
    const status = new StatusMessage(h.api, h.store, h.clock, h.job);
    await status.set("1/2");
    await status.stop();
    h.clock.advance(5000);
    await tick();
    await status.set("2/2");
    expect(h.shown()).toBe("البداية");
    expect(h.clock.pending).toBe(0);
  });

  it("makes its message when the job has none, and edits that one afterwards", async () => {
    const h = await setup();
    h.store.patchJob(h.job.id, { statusMessageId: null }, h.clock.now());
    const job = h.store.getJob(h.job.id);
    if (!job) throw new Error("no job");
    const status = new StatusMessage(h.api, h.store, h.clock, job);
    h.clock.advance(1000);
    await status.set("1/2");
    const made = h.tg.to(h.user.id).at(-1);
    expect(made).toMatchObject({ text: "1/2", method: "sendMessage" });
    expect(h.store.getJob(job.id)?.statusMessageId).toBe(made?.id);
    expect(h.store.jobOfMessage(h.user.id, made?.id ?? 0)).toMatchObject({ jobId: job.id, role: "status" });
    h.clock.advance(1000);
    await status.set("2/2");
    expect(h.tg.to(h.user.id)).toHaveLength(2);
    expect(h.shown()).toBe("2/2");
  });

  it("keeps the buttons it is given", async () => {
    const h = await setup();
    const { InlineKeyboard } = await import("grammy");
    const status = new StatusMessage(h.api, h.store, h.clock, h.job, {
      buttons: new InlineKeyboard().text("إلغاء", "j:1:cancel"),
    });
    h.clock.advance(1000);
    await status.set("1/2");
    expect(h.tg.to(h.user.id).at(-1)?.buttons).toEqual([[{ label: "إلغاء", data: "j:1:cancel" }]]);
  });

  it("does not break the work when Telegram refuses an edit", async () => {
    const h = await setup();
    const problems: unknown[] = [];
    const status = new StatusMessage(h.api, h.store, h.clock, h.job, {
      onError: (error) => problems.push(error),
    });
    h.clock.advance(1000);
    h.tg.failNext("editMessageText", { code: 400, description: "Bad Request: message to edit not found" });
    await status.set("1/2");
    expect(problems).toHaveLength(1);
    await status.set("1/2");
    expect(h.tg.calls("editMessageText")).toHaveLength(1);
  });
});

describe("the platform texts", () => {
  it("come one message for each platform, in the order of the setting, after the files", async () => {
    const answer = texts();
    const t = await delivered({ setup: (app) => app.claude.reply("texts", [...answer].reverse()) });
    const sent = posts(t);
    expect(sent.map((p) => p.buttons[0]?.[0]?.label.split(" · ")[0])).toEqual([
      "إكس",
      "إنستغرام",
      "فيسبوك",
      "تيليجرام",
    ]);
    // The body is the post and nothing else.
    expect(sent.map((p) => p.text)).toEqual(answer.map((entry) => entry.text));
    expect(sent[0]?.buttons).toEqual([[{ label: `إكس · ${xLength(answer[0]?.text ?? "")}/280`, data: "n" }]]);
    expect(sent[1]?.buttons[0]?.[0]?.label).toBe(`إنستغرام · ${answer[1]?.text.length}/2200`);
    expect(sent[0]?.id).toBeGreaterThan(documents(t).at(-1)?.id ?? 0);
    expect(
      t.tg.calls("sendMessage").filter((call) => call.text === answer[0]?.text)[0]?.link_preview_options,
    ).toEqual({
      is_disabled: true,
    });
    // The button does nothing.
    expect(await t.tg.pressData(t.editor, sent[0]?.id ?? 0, "n")).toBeUndefined();
    expect(t.store.getJob(1)?.state).toBe("delivered");
  });

  it("are asked of Claude once, with the editor's text, the style guide and the platforms", async () => {
    const t = await delivered();
    expect(t.claude.inputs("texts")).toEqual([
      {
        editorText: "نص الخبر",
        voice: readFileSync(path.join(repoRoot, "brand/voice.md"), "utf8"),
        platforms: t.config.platforms,
      },
    ]);
    expect(t.store.usageOf(1).map((u) => u.step)).toEqual(["understand", "texts"]);
  });

  it("follow the platforms setting", async () => {
    const t = await delivered({ env: { RELSPOT_PLATFORMS: "telegram,x" } });
    expect(posts(t).map((p) => p.buttons[0]?.[0]?.label.split(" · ")[0])).toEqual(["تيليجرام", "إكس"]);
    expect(t.claude.inputs("texts")[0]?.platforms.map((p) => p.id)).toEqual(["telegram", "x"]);
  });

  it("are sent back once when one is over its limit or missing", async () => {
    const long = "ك".repeat(310);
    const t = await delivered({
      setup: (app) =>
        app.claude.reply(
          "texts",
          texts({ x: long }).filter((entry) => entry.platform !== "facebook"),
          texts(),
        ),
    });
    const asked = t.claude.inputs("texts");
    expect(asked).toHaveLength(2);
    expect(asked[0]?.problems).toBeUndefined();
    const problems = asked[1]?.problems?.join("\n") ?? "";
    expect(problems).toContain('"x"');
    expect(problems).toContain("310");
    expect(problems).toContain("280");
    expect(problems).toContain('"facebook"');
    expect(posts(t).map((p) => p.text)).toEqual(texts().map((entry) => entry.text));
    expect(t.store.usageOf(1).map((u) => u.step)).toEqual(["understand", "texts", "texts"]);
  });

  it("are delivered with a warning on the button when one is still over its limit", async () => {
    const long = "ك".repeat(310);
    const t = await delivered({
      setup: (app) => app.claude.reply("texts", texts({ x: long }), texts({ x: long })),
    });
    expect(posts(t)).toHaveLength(4);
    expect(posts(t)[0]).toMatchObject({ text: long, buttons: [[{ label: "إكس · ⚠️ 310/280", data: "n" }]] });
    expect(t.claude.inputs("texts")).toHaveLength(2);
    expect(t.tg.to(t.editor.id).some((m) => m.text === M.textsFailed(1))).toBe(false);
  });

  it("do not hold the files back when the step fails; the button runs the texts alone", async () => {
    const t = await delivered({ setup: (app) => app.claude.fail("texts", "unavailable") });
    expect(documents(t)).toHaveLength(2);
    expect(posts(t)).toEqual([]);
    expect(t.store.getJob(1)?.state).toBe("delivered");
    const notice = last(t);
    expect(notice.text).toBe(M.textsFailed(1));
    expect(labels(notice)).toEqual([B.retry]);
    expect(datas(notice)).toEqual(["j:1:texts"]);
    expect(t.store.usageOf(1).map((u) => u.step)).toEqual(["understand", "texts"]);
    expect(t.logs.join("\n")).toContain("scripted failure: unavailable");

    expect(await t.tg.press(t.editor, notice, B.retry)).toBeUndefined();
    await t.app.settled();
    expect(posts(t)).toHaveLength(4);
    expect(documents(t)).toHaveLength(2);
    expect(finalRenders(t)).toBe(1);
    // The notice has done its part.
    expect(t.tg.to(t.editor.id).some((m) => m.id === notice.id)).toBe(false);
    expect(await t.tg.press(t.editor, notice, B.retry)).toBe(M.stale);
    expect(posts(t)).toHaveLength(4);
  });

  it("deliver what there is when a platform is still missing, and the button brings the rest", async () => {
    const partial = texts().filter((entry) => entry.platform !== "facebook");
    const t = await delivered({ setup: (app) => app.claude.reply("texts", partial, partial) });
    expect(posts(t).map((p) => p.buttons[0]?.[0]?.label.split(" · ")[0])).toEqual([
      "إكس",
      "إنستغرام",
      "تيليجرام",
    ]);
    const notice = last(t);
    expect(notice.text).toBe(M.textsFailed(1));

    await t.tg.press(t.editor, notice, B.retry);
    await t.app.settled();
    expect(posts(t).map((p) => p.buttons[0]?.[0]?.label.split(" · ")[0])).toEqual([
      "إكس",
      "إنستغرام",
      "تيليجرام",
      "فيسبوك",
    ]);
    expect(t.store.deliveredKeys(1, 1).filter((key) => key.startsWith("text:"))).toEqual([
      "text:x",
      "text:instagram",
      "text:telegram",
      "text:facebook",
    ]);
  });

  it("keep the notice when the texts fail again", async () => {
    const t = await delivered({
      setup: (app) => {
        app.claude.fail("texts", "unavailable");
        app.claude.fail("texts", "refused");
      },
    });
    const notice = last(t);
    const gate = t.claude.hold("texts");
    expect(await t.tg.press(t.editor, notice, B.retry)).toBeUndefined();
    await t.claude.held("texts");
    expect(now(t, notice)).toMatchObject({ text: M.textsWorking(1), buttons: [] });
    // A second press while the texts are written starts nothing.
    expect(await t.tg.press(t.editor, notice, B.retry)).toBe(M.stale);
    gate.release();
    await t.app.settled();
    expect(now(t, notice).text).toBe(M.textsFailed(1));
    expect(labels(now(t, notice))).toEqual([B.retry]);
    expect(t.claude.inputs("texts")).toHaveLength(2);
  });
});

describe("a final that cannot be made", () => {
  it("fails with a retry button on the status message; the button queues the final again", async () => {
    const t = await previewed();
    t.renderer.failNext([{ pieceId: "p1", size: "9:16", code: "template_error", message: "the page broke" }]);
    await t.tg.press(t.editor, t.preview, B.approve);
    await t.app.settled();
    const status = last(t);
    expect(status.text).toBe(M.failed.final(1));
    expect(labels(status)).toEqual([B.retry]);
    expect(documents(t)).toEqual([]);
    expect(posts(t)).toEqual([]);
    expect(t.store.getJob(1)).toMatchObject({
      state: "failed",
      failure: { stage: "final", code: "template_error", detail: "the page broke" },
      statusMessageId: status.id,
    });
    expect(t.logs.join("\n")).toContain("the page broke");

    expect(await t.tg.press(t.editor, status, B.retry)).toBeUndefined();
    await t.app.settled();
    expect(documents(t)).toHaveLength(2);
    expect(posts(t)).toHaveLength(4);
    expect(now(t, status).text).toBe(M.delivered(1, 2));
    expect(t.store.getJob(1)).toMatchObject({ state: "delivered", failure: null });
    expect(finalRenders(t)).toBe(2);
    // The texts were written once: the first run's are used.
    expect(t.claude.inputs("texts")).toHaveLength(1);
  });

  it("fails with a retry button when the renderer breaks", async () => {
    const t = await previewed({ env: ONE_SIZE });
    t.renderer.throwNext(new Error("the browser is gone"));
    await t.tg.press(t.editor, t.preview, B.approve);
    await t.app.settled();
    expect(last(t).text).toBe(M.failed.final(1));
    expect(t.store.getJob(1)?.failure).toMatchObject({ stage: "final", code: "internal" });
    expect(t.logs.join("\n")).toContain("the browser is gone");
  });
});

describe("Telegram failing in the middle of a delivery", () => {
  it("is asked again after a flood wait, and every file arrives once", async () => {
    const t = await previewed();
    t.tg.failNext(
      "sendDocument",
      { code: 429, description: "Too Many Requests: retry after 0", retryAfter: 0 },
      1,
      { after: 1 },
    );
    await t.tg.press(t.editor, t.preview, B.approve);
    await t.app.settled();
    expect(names(documents(t))).toEqual(["relspot-1-p1-9x16.jpg", "relspot-1-p1-1x1.jpg"]);
    expect(t.tg.calls("sendDocument")).toHaveLength(3);
    expect(t.store.getJob(1)?.state).toBe("delivered");
  });

  it("fails the job at the delivery; the button sends only what is missing", async () => {
    const t = await previewed();
    t.tg.failNext("sendDocument", { code: 400, description: "Bad Request: wrong file identifier" }, 1, {
      after: 1,
    });
    await t.tg.press(t.editor, t.preview, B.approve);
    await t.app.settled();
    expect(names(documents(t))).toEqual(["relspot-1-p1-9x16.jpg"]);
    expect(posts(t)).toEqual([]);
    expect(t.store.getJob(1)).toMatchObject({
      state: "failed",
      failure: { stage: "delivery", code: "telegram" },
    });
    expect(t.store.deliveredKeys(1, 1)).toEqual(["file:p1:9:16"]);
    const status = t.tg.to(t.editor.id).find((m) => m.id === t.store.getJob(1)?.statusMessageId);
    expect(status?.text).toBe(M.failed.delivery(1));
    expect(labels(status as never)).toEqual([B.retry]);
    expect(t.logs.join("\n")).toContain("wrong file identifier");

    expect(await t.tg.press(t.editor, status as never, B.retry)).toBeUndefined();
    await t.app.settled();
    expect(names(documents(t))).toEqual(["relspot-1-p1-9x16.jpg", "relspot-1-p1-1x1.jpg"]);
    expect(t.tg.calls("sendDocument")).toHaveLength(3);
    expect(posts(t)).toHaveLength(4);
    expect(finalRenders(t)).toBe(1);
    expect(t.claude.inputs("texts")).toHaveLength(1);
    expect(t.store.getJob(1)).toMatchObject({ state: "delivered", failure: null });
    expect(now(t, status as never).text).toBe(M.delivered(1, 2));
  });
});

describe("after a delivery", () => {
  it("the working files are gone, the inputs and the finals stay, and the job knows its size", async () => {
    const t = await delivered();
    const dir = jobDir(t.dataDir, 1);
    expect(existsSync(path.join(dir, "work"))).toBe(false);
    expect(existsSync(path.join(dir, "input"))).toBe(true);
    expect(existsSync(path.join(dir, "output/final/p1-9x16.jpg"))).toBe(true);
    expect(existsSync(path.join(dir, "job.json"))).toBe(true);
    const bytes = await folderBytes(dir);
    expect(bytes).toBeGreaterThan(0);
    expect(t.store.getJob(1)?.bytes).toBe(bytes);
  });
});

describe("the finals of a clip", () => {
  const MB = 1024 * 1024;

  it("are delivered as files, one clip for each size, never as videos", async () => {
    const t = await delivered({ clip: true });
    expect(names(documents(t))).toEqual(["relspot-1-p1-9x16.mp4", "relspot-1-p1-1x1.mp4"]);
    expect(documents(t).map((d) => d.caption)).toEqual([M.fileCaption(1, "9:16"), M.fileCaption(1, "1:1")]);
    expect(documents(t)[0]?.files[0]?.path).toMatch(/output\/final\/p1-9x16\.mp4$/);
    for (const call of t.tg.calls("sendDocument")) expect(call.disable_content_type_detection).toBe(true);
    // The only video message is the moving preview.
    expect(t.tg.to(t.editor.id).filter((m) => m.method === "sendVideo")).toHaveLength(1);
    expect(t.store.getJob(1)?.state).toBe("delivered");
    expect(posts(t)).toHaveLength(4);
  });

  it("are rendered under what Telegram's cloud lets a bot send: 50 MB, less one for the envelope", async () => {
    const t = await delivered({ env: ONE_SIZE, clip: true });
    expect(t.renderer.renders.map((r) => [r.quality, r.maxFileBytes])).toEqual([
      ["preview", 49 * MB],
      ["final", 49 * MB],
    ]);
  });

  it("are rendered under 2000 MB through a local Bot API server", async () => {
    const dataDir = await tempDir();
    const tg = new FakeTelegram({ dir: dataDir, apiRoot: "http://tg-api:8081", local: true });
    const t = await makeApp({
      tg,
      dataDir,
      env: { ...ONE_SIZE, RELSPOT_TG_API_ROOT: tg.apiRoot, RELSPOT_TG_FILES_DIR: tg.filesDir },
    });
    await t.tg.video(t.editor, { file: clip, caption: "نص الخبر", bytes: 300 * MB });
    await t.app.settled();
    await t.tg.press(t.editor, last(t), B.go);
    await t.app.settled();
    await t.tg.press(t.editor, last(t), B.approve);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("delivered");
    expect(t.renderer.renders.map((r) => [r.quality, r.maxFileBytes])).toEqual([
      ["preview", 1999 * MB],
      ["final", 1999 * MB],
    ]);
  });

  it("say once, after the files, that a clip was held under Telegram's limit", async () => {
    const t = await previewed({ clip: true, setup: (app) => app.renderer.limitClips() });
    await t.tg.press(t.editor, t.preview, B.approve);
    await t.app.settled();
    const sent = t.tg.to(t.editor.id).filter((m) => m.id > t.preview.id);
    const notes = sent.filter((m) => m.text === M.fileLimited(50));
    expect(notes).toHaveLength(1);
    const files = documents(t).map((d) => d.id);
    expect(notes[0]?.id).toBeGreaterThan(Math.max(...files));
    expect(notes[0]?.id).toBeLessThan(Math.min(...posts(t).map((p) => p.id)));
    expect(M.fileLimited(50)).toContain("50");
    expect(t.store.getJob(1)?.state).toBe("delivered");
  });

  it("say nothing of a limit when no clip was held", async () => {
    const t = await delivered({ clip: true });
    expect(t.tg.to(t.editor.id).map((m) => m.text)).not.toContain(M.fileLimited(50));
  });

  it("do not repeat the note when the delivery is tried again", async () => {
    const t = await previewed({ env: ONE_SIZE, clip: true, setup: (app) => app.renderer.limitClips() });
    // The first platform text is refused: the files and the note are out by then.
    t.tg.failNext("sendMessage", { code: 400, description: "Bad Request: message text is empty" }, 1, {
      after: 2,
    });
    await t.tg.press(t.editor, t.preview, B.approve);
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "failed", failure: { stage: "delivery" } });
    expect(t.store.deliveredKeys(1, 1)).toEqual(["file:p1:1:1", "note:limited"]);
    const status = t.tg.to(t.editor.id).find((m) => m.id === t.store.getJob(1)?.statusMessageId);
    await t.tg.press(t.editor, status as never, B.retry);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("delivered");
    expect(t.tg.to(t.editor.id).filter((m) => m.text === M.fileLimited(50))).toHaveLength(1);
    expect(documents(t)).toHaveLength(1);
  });

  it("show on the status how far the clip in hand has come", async () => {
    const t = await previewed({ env: ONE_SIZE, clip: true });
    const gate = t.renderer.hold();
    await t.tg.press(t.editor, t.preview, B.approve);
    await t.renderer.held();
    const status = last(t);
    t.clock.advance(1000);
    gate.release();
    await t.app.settled();
    const edits = t.tg.calls("editMessageText").filter((call) => call.message_id === status.id);
    expect(edits.map((call) => call.text)).toEqual([
      M.finalProgress(1, 0, 1, 0.5),
      M.delivering(1),
      M.delivered(1, 1),
    ]);
    // The step in hand and how far it is.
    expect(M.finalProgress(7, 1, 4, 0.37)).toBe("الطلب #7 · الإخراج النهائي 2/4 · 37٪");
    expect(M.finalProgress(7, 0, 4, 0)).toBe("الطلب #7 · الإخراج النهائي 1/4 · 0٪");
    expect(M.finalProgress(7, 3, 4, 0.999)).toBe("الطلب #7 · الإخراج النهائي 4/4 · 99٪");
    expect(M.finalProgress(7, 2, 4)).toBe("الطلب #7 · الإخراج النهائي 2/4");
  });

  it("say so, with no retry button, when the clip is too long for a file Telegram takes", async () => {
    const t = await previewed({ env: ONE_SIZE, clip: true });
    t.renderer.failNext([
      {
        pieceId: "p1",
        size: "1:1",
        code: "media_error",
        message: 'media "m1": the clip could not be brought under 51 MB',
        details: { mediaId: "m1", code: "too_large" },
      },
    ]);
    await t.tg.press(t.editor, t.preview, B.approve);
    await t.app.settled();
    expect(last(t)).toMatchObject({ text: M.clipTooLong(1, 50), buttons: [] });
    expect(t.store.getJob(1)).toMatchObject({
      state: "failed",
      failure: { stage: "final", code: "too_large" },
    });
    expect(documents(t)).toEqual([]);
  });

  it("go to the archive under their own names", async () => {
    const archive = new FakeArchive();
    await delivered({ env: ONE_SIZE, clip: true, archive });
    expect(archive.keys("jobs/1/")).toEqual([
      "jobs/1/final/round-1/relspot-1-p1-1x1.mp4",
      "jobs/1/input/m1.mp4",
    ]);
  });
});
