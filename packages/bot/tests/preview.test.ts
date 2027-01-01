import { readFileSync } from "node:fs";
import path from "node:path";
import { parseJobSpec } from "@relspot/core";
import type { JobFailure } from "@relspot/renderer";
import { describe, expect, it, vi } from "vitest";
import { jobDir } from "../src/job-files.ts";
import { B, M } from "../src/messages.ts";
import { makeApp } from "./helpers/app.ts";
import {
  after,
  apart,
  datas,
  labels,
  last,
  now,
  ONE_SIZE,
  previewed,
  requested,
  restarted,
  usualDraft,
  withHeadline,
} from "./helpers/flow.ts";
import { clip, photo } from "./helpers/paths.ts";

const overflow = (ratio = 1.42): JobFailure => ({
  pieceId: "p1",
  size: "9:16",
  code: "overflow",
  message: "text does not fit: headline (clipped)",
  details: [{ field: "headline", kind: "clipped", ratio }],
});
const headlineOnDisk = (dataDir: string): unknown =>
  parseJobSpec(JSON.parse(readFileSync(path.join(jobDir(dataDir, 1), "job.json"), "utf8"))).pieces[0]?.fields
    .headline;

describe("[تنفيذ]", () => {
  it("gives a preview: one picture is one photo message with the buttons under it", async () => {
    const t = await previewed({ env: ONE_SIZE });
    expect(t.preview.method).toBe("sendPhoto");
    expect(t.preview.files[0]?.path).toMatch(/output\/preview\/p1-1x1\.jpg$/);
    expect(t.preview.caption).toBe(M.preview(1, []));
    expect(t.preview.caption).toContain("معاينة سريعة");
    expect(labels(t.preview)).toEqual([B.approve, B.edit, B.otherTemplate, B.newStyle]);
    expect(datas(t.preview)).toEqual(["j:1:ok:1", "j:1:edit", "j:1:tpl", "j:1:style"]);

    expect(t.store.getJob(1)).toMatchObject({
      state: "preview_ready",
      specRev: 1,
      pending: null,
      receiptMessageId: null,
    });
    expect(t.store.messagesOf(1, "preview")).toEqual([{ messageId: t.preview.id, rev: 1 }]);
    expect(
      t.store
        .events(1)
        .map((e) => e.to)
        .slice(-3),
    ).toEqual(["preview_queued", "previewing", "preview_ready"]);
    expect(t.renderer.renders.map((r) => r.quality)).toEqual(["preview"]);

    // The proposal stays above as a record of what the design says, without its buttons.
    expect(t.tg.to(t.editor.id).map((m) => m.id)).toEqual([t.card.id, t.preview.id]);
    const record = now(t, t.card);
    expect(record.buttons).toEqual([]);
    expect(record.text).toBe(
      "الطلب #1 · القالب: «خبر» · المقاسات: 1:1\nالعنوان على التصميم: «افتتاح الخط الجديد»\nالعبارة المميّزة: «من المركز إلى المطار»\nالتصنيف: «عاجل»",
    );
  });

  it("says that it is working, with a way to cancel, until the preview is there", async () => {
    const t = await requested({ env: ONE_SIZE });
    const gate = t.renderer.hold();
    expect(await t.tg.press(t.editor, t.card, B.go)).toBeUndefined();
    await t.renderer.held();
    expect(now(t, t.card)).toMatchObject({ text: M.previewWorking(1) });
    expect(datas(now(t, t.card))).toEqual(["j:1:cancel"]);
    expect(t.store.getJob(1)?.state).toBe("previewing");
    gate.release();
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
  });

  it("says that the job waits when every slot is taken, and that it started when its turn came", async () => {
    const t = await requested({ env: { ...ONE_SIZE, RELSPOT_QUEUE_SLOTS: "1" } });
    await t.tg.photo(t.editor, { file: photo, caption: "خبر ثانٍ" });
    await t.tg.photo(t.editor, { file: photo, caption: "خبر ثالث" });
    await t.app.settled();
    const [, second, third] = t.tg.to(t.editor.id);
    if (!second || !third) throw new Error("the proposals are missing");

    const gate = t.renderer.hold();
    await t.tg.press(t.editor, t.card, B.go);
    await t.renderer.held();
    await t.tg.press(t.editor, second, B.go);
    await t.tg.press(t.editor, third, B.go);
    expect(now(t, second).text).toBe(M.previewQueued(2, 0));
    expect(now(t, third).text).toBe(M.previewQueued(3, 1));
    expect(M.previewQueued(3, 1)).toContain("1");
    expect(t.store.getJob(3)?.state).toBe("preview_queued");

    gate.release();
    await t.app.settled();
    expect([1, 2, 3].map((id) => t.store.getJob(id)?.state)).toEqual([
      "preview_ready",
      "preview_ready",
      "preview_ready",
    ]);
    expect(t.renderer.renders.map((r) => path.basename(r.jobDir))).toEqual(["1", "2", "3"]);
  });

  it("sends several pictures as one album in piece then size order, then one message with the buttons", async () => {
    const t = await previewed({ pictures: 2 });
    const sent = t.tg.to(t.editor.id).slice(1);
    expect(sent.map((m) => m.method)).toEqual([
      "sendMediaGroup",
      "sendMediaGroup",
      "sendMediaGroup",
      "sendMediaGroup",
      "sendMessage",
    ]);
    expect(sent.slice(0, 4).map((m) => path.basename(m.files[0]?.path ?? ""))).toEqual([
      "p1-9x16.jpg",
      "p1-1x1.jpg",
      "p2-9x16.jpg",
      "p2-1x1.jpg",
    ]);
    expect(sent.slice(0, 4).map((m) => m.caption)).toEqual([
      M.pictureLabel("9:16", 1),
      M.pictureLabel("1:1", 1),
      M.pictureLabel("9:16", 2),
      M.pictureLabel("1:1", 2),
    ]);
    expect(sent.slice(0, 4).flatMap((m) => m.buttons)).toEqual([]);
    expect(t.preview.text).toBe(M.preview(1, []));
    expect(datas(t.preview)).toEqual(["j:1:ok:1", "j:1:edit", "j:1:tpl", "j:1:style"]);
    expect(t.tg.calls("sendMediaGroup")).toHaveLength(1);
    // Every message of the preview leads back to the job.
    expect(t.store.messagesOf(1, "preview").map((m) => m.messageId)).toEqual(sent.map((m) => m.id));
  });

  it("labels the pictures of a single design by size alone", async () => {
    const t = await previewed();
    expect(
      t.tg
        .to(t.editor.id)
        .slice(1, 3)
        .map((m) => m.caption),
    ).toEqual(["9:16", "1:1"]);
  });

  it("splits more than ten pictures into albums of ten", async () => {
    const t = await previewed({ pictures: 6 });
    const groups = t.tg.calls("sendMediaGroup").map((call) => (call.media as unknown[]).length);
    expect(groups).toEqual([10, 2]);
    expect(labels(t.preview)).toEqual([B.approve, B.edit, B.otherTemplate, B.newStyle]);
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
  });

  it("renders once when pressed twice", async () => {
    const t = await requested({ env: ONE_SIZE });
    const gate = t.renderer.hold();
    expect(await t.tg.press(t.editor, t.card, B.go)).toBeUndefined();
    expect(await t.tg.press(t.editor, t.card, B.go)).toBe(M.stale);
    gate.release();
    await t.app.settled();
    expect(t.renderer.renders).toHaveLength(1);
    expect(t.tg.calls("sendPhoto")).toHaveLength(1);
  });

  it("is refused to another editor", async () => {
    const t = await requested({ env: ONE_SIZE });
    const other = { id: 2002, first_name: "هدى" };
    t.store.upsertUser({ telegramId: other.id, name: other.first_name, username: null });
    t.store.setUserStatus(other.id, "allowed", t.admin.id, t.clock.now());
    expect(await t.tg.pressData(other, t.card.id, "j:1:go")).toBe(M.notYours);
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });
});

describe("a picture below the published size", () => {
  it("adds the advice to send it as a file when it came as a compressed photo", async () => {
    const t = await previewed({ env: ONE_SIZE, setup: (app) => app.renderer.markLowRes() });
    expect(t.preview.caption).toBe(M.preview(1, [M.sendAsFile]));
    expect(t.preview.caption?.split("\n").at(-1)).toBe("للحصول على أعلى جودة أرسلها كملف");
  });

  it("says that it is small when it already came as a file", async () => {
    const t = await requested({ env: ONE_SIZE });
    t.renderer.markLowRes();
    await t.tg.document(t.editor, { file: photo, mime: "image/jpeg", name: "small.jpg", caption: "خبر ثانٍ" });
    await t.app.settled();
    await t.tg.press(t.editor, last(t), B.go);
    await t.app.settled();
    expect(last(t).caption).toBe(M.preview(2, [M.lowResFile]));
  });
});

describe("text that does not fit", () => {
  it("is shortened by Claude, and the preview says so", async () => {
    const shorter = withHeadline("افتتاح الخط");
    const t = await previewed({
      setup: (app) => {
        app.renderer.failNext([overflow(1.42)]);
        app.claude.reply("edit", shorter);
      },
    });
    expect(t.preview.text).toBe(M.preview(1, [M.shortened]));
    expect(t.store.getJob(1)).toMatchObject({
      state: "preview_ready",
      specRev: 2,
      draft: shorter,
      pending: null,
    });
    expect(datas(t.preview)[0]).toBe("j:1:ok:2");
    expect(headlineOnDisk(t.dataDir)).toBe("افتتاح الخط");
    expect(t.renderer.renders).toHaveLength(2);

    // What Claude was asked: the field by key and label, the size, and by how much.
    const [asked] = t.claude.inputs("edit");
    expect(asked?.current).toEqual(usualDraft);
    expect(asked?.previews).toEqual([]);
    expect(asked?.instruction).toContain('"headline"');
    expect(asked?.instruction).toContain("العنوان");
    expect(asked?.instruction).toContain("9:16");
    expect(asked?.instruction).toContain("1.42");
    expect(t.store.usageOf(1).map((u) => u.step)).toEqual(["understand", "edit"]);
    // Only the shortened design was shown.
    expect(t.tg.to(t.editor.id).filter((m) => m.method === "sendMediaGroup")).toHaveLength(2);
    expect(now(t, t.card).text).toContain("«افتتاح الخط»");
  });

  it("goes back to the proposal with the text as it was when it is still too long after the rounds", async () => {
    const t = await previewed({
      setup: (app) => {
        app.renderer.failNext([overflow()], 3);
        app.claude.reply("edit", withHeadline("افتتاح الخط الجديد اليوم"), withHeadline("افتتاح الخط اليوم"));
      },
    });
    expect(t.claude.inputs("edit")).toHaveLength(2);
    expect(t.claude.inputs("edit")[1]?.current).toEqual(withHeadline("افتتاح الخط الجديد اليوم"));
    expect(t.renderer.renders).toHaveLength(3);

    const card = now(t, t.card);
    expect(card.text).toBe(`${M.overflow("العنوان", "9:16")}\n\n${t.card.text}`);
    expect(card.buttons).toEqual(t.card.buttons);
    expect(t.tg.to(t.editor.id)).toHaveLength(1);
    expect(t.store.getJob(1)).toMatchObject({
      state: "proposed",
      draft: usualDraft,
      pending: null,
      specRev: 4,
    });
    expect(headlineOnDisk(t.dataDir)).toBe("افتتاح الخط الجديد");
  });

  it("is not shortened when the setting allows no round", async () => {
    const t = await previewed({
      env: { RELSPOT_FIT_ATTEMPTS: "0" },
      setup: (app) => app.renderer.failNext([overflow()]),
    });
    expect(t.claude.inputs("edit")).toEqual([]);
    expect(now(t, t.card).text).toContain(M.overflow("العنوان", "9:16"));
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", specRev: 1 });
  });

  it("goes back to the proposal when Claude cannot shorten it", async () => {
    const t = await previewed({
      setup: (app) => {
        app.renderer.failNext([overflow()]);
        app.claude.fail("edit", "unavailable");
      },
    });
    expect(now(t, t.card).text).toContain(M.overflow("العنوان", "9:16"));
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", draft: usualDraft });
    expect(t.store.usageOf(1).map((u) => u.step)).toEqual(["understand", "edit"]);
  });
});

describe("a preview that cannot be made", () => {
  it("names the characters the brand's fonts lack, and goes back to the proposal", async () => {
    const t = await previewed({
      setup: (app) =>
        app.renderer.failNext([
          {
            pieceId: "p1",
            size: "9:16",
            code: "missing_glyphs",
            message: "the brand's fonts cannot draw every character",
            details: [{ field: "headline", characters: ["С", "★"], drawnWith: ["DejaVu Sans"] }],
          },
        ]),
    });
    const card = now(t, t.card);
    expect(card.text).toBe(`${M.missingGlyphs("العنوان", ["С", "★"])}\n\n${t.card.text}`);
    expect(M.missingGlyphs("العنوان", ["С", "★"])).toContain("С ★");
    expect(card.buttons).toEqual(t.card.buttons);
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", specRev: 1 });
    expect(t.claude.inputs("edit")).toEqual([]);
  });

  it("fails with a retry button for any other reason; the button queues the preview again", async () => {
    const t = await previewed({
      env: ONE_SIZE,
      setup: (app) =>
        app.renderer.failNext([
          { pieceId: "p1", size: "1:1", code: "template_error", message: "the page broke" },
        ]),
    });
    const card = now(t, t.card);
    expect(card.text).toBe(M.failed.preview(1));
    expect(labels(card)).toEqual([B.retry]);
    expect(t.store.getJob(1)).toMatchObject({
      state: "failed",
      failure: { stage: "preview", code: "template_error", detail: "the page broke" },
    });
    expect(t.logs.join("\n")).toContain("the page broke");

    expect(await t.tg.press(t.editor, card, B.retry)).toBeUndefined();
    await t.app.settled();
    expect(last(t).method).toBe("sendPhoto");
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", failure: null });
    expect(await t.tg.press(t.editor, card, B.retry)).toBe(M.stale);
  });

  it("fails with a retry button when the renderer breaks", async () => {
    const t = await previewed({
      env: ONE_SIZE,
      setup: (app) => app.renderer.throwNext(new Error("the browser is gone")),
    });
    expect(now(t, t.card).text).toBe(M.failed.preview(1));
    expect(labels(now(t, t.card))).toEqual([B.retry]);
    expect(t.store.getJob(1)?.failure).toMatchObject({ stage: "preview", code: "internal" });
    expect(t.logs.join("\n")).toContain("the browser is gone");
  });

  it("fails rather than shortens when a text box leaves the picture", async () => {
    const t = await previewed({
      env: ONE_SIZE,
      setup: (app) =>
        app.renderer.failNext([
          {
            pieceId: "p1",
            size: "1:1",
            code: "overflow",
            message: "outside",
            details: [{ field: "headline", kind: "outside" }],
          },
        ]),
    });
    expect(now(t, t.card).text).toBe(M.failed.preview(1));
    expect(t.claude.inputs("edit")).toEqual([]);
  });

  it("fails with a retry button when Telegram does not take the preview", async () => {
    const t = await requested({ env: ONE_SIZE });
    t.tg.failNext("sendPhoto", { code: 400, description: "Bad Request: PHOTO_INVALID_DIMENSIONS" });
    await t.tg.press(t.editor, t.card, B.go);
    await t.app.settled();
    expect(now(t, t.card).text).toBe(M.failed.preview(1));
    expect(t.store.getJob(1)).toMatchObject({
      state: "failed",
      failure: { stage: "preview", code: "telegram" },
    });
    expect(t.logs.join("\n")).toContain("PHOTO_INVALID_DIMENSIONS");

    await t.tg.press(t.editor, now(t, t.card), B.retry);
    await t.app.settled();
    expect(last(t).method).toBe("sendPhoto");
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
  });

  it("stays where it is when Telegram takes nothing at all, to be taken up again later", async () => {
    const t = await requested({ env: ONE_SIZE });
    const gate = t.renderer.hold();
    await t.tg.press(t.editor, t.card, B.go);
    await t.renderer.held();
    const blocked = { code: 403, description: "Forbidden: bot was blocked by the user" };
    t.tg.failNext("sendPhoto", blocked);
    t.tg.failNext("editMessageText", blocked);
    gate.release();
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("previewing");
    expect(t.logs.join("\n")).toContain("blocked by the user");
  });
});

describe("[إلغاء] while a preview is made", () => {
  it("stops the render, and nothing arrives afterwards", async () => {
    const t = await requested({ env: ONE_SIZE });
    const gate = t.renderer.hold();
    await t.tg.press(t.editor, t.card, B.go);
    await t.renderer.held();
    expect(await t.tg.press(t.editor, now(t, t.card), B.cancel)).toBeUndefined();
    gate.release();
    await t.app.settled();
    expect(t.tg.to(t.editor.id)).toHaveLength(1);
    expect(last(t)).toMatchObject({ text: M.cancelled(1), buttons: [] });
    expect(t.store.getJob(1)?.state).toBe("cancelled");
  });
});

describe("a preview of a clip", () => {
  const MB = 1024 * 1024;

  it("is a still, then the moving preview, then the message with the buttons", async () => {
    const t = await previewed({ env: ONE_SIZE, clip: true });
    const sent = after(t);
    expect(sent.map((m) => m.method)).toEqual(["sendPhoto", "sendVideo", "sendMessage"]);
    const [still, moving, closing] = sent;
    expect(still?.files[0]?.path).toMatch(/output\/preview\/p1-1x1\.jpg$/);
    expect(still).toMatchObject({ caption: M.pictureLabel("1:1"), buttons: [] });
    expect(moving?.files[0]?.path).toMatch(/output\/preview\/p1-1x1\.mp4$/);
    expect(moving).toMatchObject({
      caption: M.previewClip(1),
      buttons: [],
      video: { width: 1080, height: 1080, duration: 13, streaming: true },
    });
    expect(M.previewClip(1)).toContain("#1");
    expect(M.previewClip(1, 2)).toContain("شريحة 2");
    // The buttons are under the last message, and nothing follows them.
    expect(closing).toMatchObject({ id: t.preview.id, text: M.preview(1, []) });
    expect(datas(t.preview)).toEqual(["j:1:ok:1", "j:1:edit", "j:1:tpl", "j:1:style"]);
    // Every message of the preview leads back to the job.
    expect(t.store.messagesOf(1, "preview").map((m) => m.messageId)).toEqual(sent.map((m) => m.id));
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
    // The record above says that it is a video.
    expect(now(t, t.card).text?.split("\n")[0]).toBe("الطلب #1 · القالب: «خبر» · المقاسات: 1:1 · فيديو");
  });

  /** The request's preview is being made: its stills are in the chat, its clip is half way. */
  async function halfWay(opts: Parameters<typeof requested>[0] = {}) {
    const t = await requested({ env: ONE_SIZE, clip: true, ...opts });
    const gate = t.renderer.holdClips();
    await t.tg.press(t.editor, t.card, B.go);
    await t.renderer.held();
    await vi.waitFor(() => expect(t.store.messagesOf(1, "still")).not.toEqual([]));
    return { ...t, gate, still: last(t) };
  }

  it("shows the stills while the clip is still being made, and how far that has come", async () => {
    const t = await halfWay();
    expect(after(t).map((m) => m.method)).toEqual(["sendPhoto"]);
    expect(t.still).toMatchObject({ caption: M.pictureLabel("1:1"), buttons: [] });
    expect(t.store.getJob(1)?.state).toBe("previewing");
    t.clock.advance(1000);
    await vi.waitFor(() =>
      expect(now(t, t.card)).toMatchObject({ text: M.previewProgress(1, 0.5, { shown: true }) }),
    );
    expect(M.previewProgress(1, 0.5, { shown: true })).toContain("50٪");
    expect(datas(now(t, t.card))).toEqual(["j:1:cancel"]);

    t.gate.release();
    await t.app.settled();
    // The still is not sent a second time, and it is of the preview that can now be approved.
    const sent = after(t);
    expect(sent.map((m) => m.method)).toEqual(["sendPhoto", "sendVideo", "sendMessage"]);
    expect(t.store.messagesOf(1, "preview").map((m) => m.messageId)).toEqual(sent.map((m) => m.id));
    expect(t.store.messagesOf(1, "still")).toEqual([]);
    expect(now(t, t.card).text?.split("\n")[0]).toBe("الطلب #1 · القالب: «خبر» · المقاسات: 1:1 · فيديو");
    t.clock.advance(5000);
    await t.app.settled();
    expect(now(t, t.card).text).not.toContain("٪");
  });

  it("says that the stills are there before the clip has begun: it may wait for another's", async () => {
    const t = await requested({ env: ONE_SIZE, clip: true });
    const gate = t.renderer.holdClips({ before: true });
    await t.tg.press(t.editor, t.card, B.go);
    await t.renderer.held();
    await vi.waitFor(() => expect(t.store.messagesOf(1, "still")).not.toEqual([]));
    t.clock.advance(1000);
    await vi.waitFor(() => expect(now(t, t.card).text).toBe(M.previewProgress(1, 0, { shown: true })));
    gate.release();
    await t.app.settled();
  });

  it("names the clip in hand when a request has several", async () => {
    const t = await halfWay({ pictures: 2 });
    t.clock.advance(1000);
    await vi.waitFor(() =>
      expect(now(t, t.card).text).toBe(M.previewProgress(1, 0.5, { shown: true, clip: 1, clips: 2 })),
    );
    expect(M.previewProgress(1, 0.5, { shown: true, clip: 1, clips: 2 })).toContain("1/2");
    t.gate.release();
    await t.app.settled();
  });

  it("takes an edit in reply to a still, without waiting for the clip", async () => {
    const bigger = withHeadline("عنوان أقصر");
    const t = await halfWay({ setup: (app) => app.claude.reply("edit", bigger) });
    t.gate.release();
    const again = t.renderer.holdClips();
    await t.tg.text(t.editor, "اختصر العنوان", { replyTo: t.still.id });
    again.release();
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2, draft: bigger });
    // What the editor answered stays where it is; the clip of the first draft never comes.
    expect(now(t, t.still).id).toBe(t.still.id);
    expect(after(t).filter((m) => m.method === "sendPhoto")).toHaveLength(2);
    expect(after(t).filter((m) => m.method === "sendVideo")).toHaveLength(1);
    expect(datas(last(t))).toContain("j:1:ok:2");
  });

  it("is cancelled while the clip is made: the card says so and nothing more arrives", async () => {
    const t = await halfWay();
    await t.tg.press(t.editor, now(t, t.card), B.cancel);
    t.gate.release();
    await t.app.settled();
    t.clock.advance(5000);
    await t.app.settled();
    expect(after(t).map((m) => m.method)).toEqual(["sendPhoto"]);
    expect(now(t, t.card)).toMatchObject({ text: M.cancelled(1), buttons: [] });
  });

  it("does not send the stills again when the clip failed and is tried once more", async () => {
    const t = await requested({ env: ONE_SIZE, clip: true, setup: (app) => app.renderer.failNextClip() });
    await t.tg.press(t.editor, t.card, B.go);
    await t.app.settled();
    expect(now(t, t.card).text).toBe(M.failed.preview(1));
    await t.tg.press(t.editor, now(t, t.card), B.retry);
    await t.app.settled();
    expect(after(t).map((m) => m.method)).toEqual(["sendPhoto", "sendVideo", "sendMessage"]);
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
  });

  it("does not send them again after a restart in the middle of the clip", async () => {
    const old = await halfWay();
    const t = await restarted(old);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
    expect(t.tg.to(t.editor.id).filter((m) => m.method === "sendPhoto")).toHaveLength(1);
    expect(t.store.messagesOf(1, "preview")).toHaveLength(3);
  });

  it("sends them with the clip when Telegram did not take them before", async () => {
    const t = await requested({ env: ONE_SIZE, clip: true });
    t.tg.failNext("sendPhoto", { code: 500, description: "Internal Server Error" });
    await t.tg.press(t.editor, t.card, B.go);
    await t.app.settled();
    expect(after(t).map((m) => m.method)).toEqual(["sendPhoto", "sendVideo", "sendMessage"]);
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
  });

  it("takes stills back that were on their way when an edit came", async () => {
    const bigger = withHeadline("عنوان أقصر");
    const t = await requested({
      env: ONE_SIZE,
      clip: true,
      setup: (app) => app.claude.reply("edit", bigger),
    });
    const upload = t.tg.gate("sendPhoto");
    await t.tg.press(t.editor, t.card, B.go);
    await upload.reached;
    await t.tg.text(t.editor, "اختصر العنوان", { replyTo: t.card.id });
    await vi.waitFor(() => expect(t.store.getJob(1)).toMatchObject({ specRev: 2 }));
    upload.release();
    await t.app.settled();
    expect(after(t).map((m) => m.method)).toEqual(["sendPhoto", "sendVideo", "sendMessage"]);
    expect(t.store.messagesOf(1, "preview").every((m) => m.rev === 2)).toBe(true);
    expect(t.store.messagesOf(1, "still")).toEqual([]);
  });

  it("leaves one line in the log for each render, with how long it took", async () => {
    const t = await previewed({ env: ONE_SIZE, clip: true });
    const lines = t.logs.filter((line) => line.includes("a render ended"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"quality":"preview"');
    expect(lines[0]).toContain('"seconds":0');
  });

  it("sends the stills of several sizes as an album, and one moving preview of the first size", async () => {
    const t = await previewed({ clip: true });
    const sent = after(t);
    expect(sent.map((m) => m.method)).toEqual([
      "sendMediaGroup",
      "sendMediaGroup",
      "sendVideo",
      "sendMessage",
    ]);
    expect(sent.slice(0, 3).map((m) => path.basename(m.files[0]?.path ?? ""))).toEqual([
      "p1-9x16.jpg",
      "p1-1x1.jpg",
      "p1-9x16.mp4",
    ]);
    expect(sent.slice(0, 2).map((m) => m.caption)).toEqual([M.pictureLabel("9:16"), M.pictureLabel("1:1")]);
    expect(sent[2]).toMatchObject({ caption: M.previewClip(1), video: { width: 1080, height: 1920 } });
    expect(labels(t.preview)).toEqual([B.approve, B.edit, B.otherTemplate, B.newStyle]);
  });

  it("keeps the pictures together and names the slide of each moving preview", async () => {
    const t = await makeApp();
    await t.tg.video(t.editor, { file: clip, groupId: "g", messageId: 3, caption: "نص" });
    await t.tg.photo(t.editor, { file: photo, groupId: "g", messageId: 4 });
    await t.tg.video(t.editor, { file: clip, groupId: "g", messageId: 5 });
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    await apart(t);
    const card = last(t);
    await t.tg.press(t.editor, card, B.go);
    await t.app.settled();
    const sent = after({ ...t, card });
    expect(sent.map((m) => path.basename(m.files[0]?.path ?? m.method))).toEqual([
      "p1-9x16.jpg",
      "p1-1x1.jpg",
      "p2-9x16.jpg",
      "p2-1x1.jpg",
      "p3-9x16.jpg",
      "p3-1x1.jpg",
      "p1-9x16.mp4",
      "p3-9x16.mp4",
      "sendMessage",
    ]);
    expect(sent.filter((m) => m.method === "sendVideo").map((m) => m.caption)).toEqual([
      M.previewClip(1, 1),
      M.previewClip(1, 3),
    ]);
    expect(t.tg.calls("sendMediaGroup")).toHaveLength(1);
  });

  it("is rendered under what Telegram lets a bot send", async () => {
    const t = await previewed({ env: ONE_SIZE, clip: true });
    expect(t.renderer.renders.map((r) => [r.quality, r.maxFileBytes])).toEqual([["preview", 49 * MB]]);
  });

  it("says so, with no retry button, when the clip is too long for a file Telegram takes", async () => {
    const t = await requested({ env: ONE_SIZE, clip: true });
    t.renderer.failNext([
      {
        pieceId: "p1",
        size: "1:1",
        code: "media_error",
        message:
          'media "m1": the clip is 2400 s long: a file of at most 51 MB leaves its picture under 150 kbit/s',
        details: { mediaId: "m1", code: "too_large" },
      },
    ]);
    await t.tg.press(t.editor, t.card, B.go);
    await t.app.settled();
    expect(now(t, t.card)).toMatchObject({ text: M.clipTooLong(1, 50), buttons: [] });
    expect(M.clipTooLong(1, 50)).toContain("50");
    expect(t.store.getJob(1)).toMatchObject({
      state: "failed",
      failure: { stage: "preview", code: "too_large" },
    });
  });

  it("says how long a clip the limit takes, by the size that takes the least", async () => {
    const t = await requested({ clip: true });
    const refused = (size: "9:16" | "1:1", maxSec: number) => ({
      pieceId: "p1",
      size,
      code: "media_error" as const,
      message: `media "m1": the clip is 300 s long: a file of at most 51 MB takes ${maxSec} s of it`,
      details: { mediaId: "m1", code: "too_large", maxSec },
    });
    t.renderer.failNext([refused("1:1", 250), refused("9:16", 146)]);
    await t.tg.press(t.editor, t.card, B.go);
    await t.app.settled();
    expect(now(t, t.card)).toMatchObject({ text: M.clipTooLong(1, 50, 146), buttons: [] });
    // Rounded down to what an editor can cut to.
    expect(M.clipTooLong(1, 50, 146)).toContain("دقيقتين و25 ثانية");
    expect(M.clipTooLong(1, 50, 59)).toContain("55 ثانية");
    expect(M.clipTooLong(1, 50, 4)).toContain("4 ثوانٍ");
    expect(M.clipTooLong(1, 50, 0)).toBe(M.clipTooLong(1, 50));
  });
});
