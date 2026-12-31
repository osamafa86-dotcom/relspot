import { readFileSync } from "node:fs";
import path from "node:path";
import { parseJobSpec } from "@relspot/core";
import { describe, expect, it, vi } from "vitest";
import type { Draft, EditOutcome } from "../src/claude/schemas.ts";
import { jobDir } from "../src/job-files.ts";
import { B, M } from "../src/messages.ts";
import {
  datas,
  labels,
  last,
  now,
  ONE_SIZE,
  previewed,
  requested,
  usualDraft,
  withHeadline,
} from "./helpers/flow.ts";
import { tiny } from "./helpers/paths.ts";

const bigger = withHeadline("افتتاح الخط");
const picture = { mediaType: "image/jpeg", base64: readFileSync(tiny).toString("base64") };
const specOnDisk = (dataDir: string) =>
  parseJobSpec(JSON.parse(readFileSync(path.join(jobDir(dataDir, 1), "job.json"), "utf8")));

describe("an edit by replying to the preview", () => {
  it("gives Claude the instruction, the draft and the preview, and brings a new preview", async () => {
    const t = await previewed({ env: ONE_SIZE, setup: (app) => app.claude.reply("edit", bigger) });
    const gate = t.claude.hold("edit");
    await t.tg.text(t.editor, "  اختصر العنوان ", { replyTo: t.preview.id });
    await t.claude.held("edit");
    // The work is acknowledged below the instruction.
    expect(last(t)).toMatchObject({ text: M.editWorking(1), buttons: [] });
    expect(last(t).id).toBeGreaterThan(t.preview.id);
    expect(t.store.getJob(1)?.state).toBe("editing");
    gate.release();
    await t.app.settled();

    expect(t.claude.inputs("edit")).toEqual([
      {
        editorText: "نص الخبر",
        instruction: "اختصر العنوان",
        current: usualDraft,
        media: t.claude.inputs("understand")[0]?.media,
        templates: t.renderer.templates().map((info) => info.manifest),
        previews: [picture],
      },
    ]);

    const [, old, record, fresh] = t.tg.to(t.editor.id);
    expect(t.tg.to(t.editor.id)).toHaveLength(4);
    // The old preview stays, without buttons; the note became the record of the new draft.
    expect(old).toMatchObject({ id: t.preview.id, buttons: [] });
    expect(record?.text).toContain("«افتتاح الخط»");
    expect(record?.buttons).toEqual([]);
    expect(fresh?.method).toBe("sendPhoto");
    expect(datas(fresh as never)).toEqual(["j:1:ok:2", "j:1:edit", "j:1:tpl", "j:1:style"]);

    expect(t.store.getJob(1)).toMatchObject({
      state: "preview_ready",
      specRev: 2,
      draft: bigger,
      pending: null,
    });
    expect(t.store.messagesOf(1, "preview")).toEqual([
      { messageId: t.preview.id, rev: 1 },
      { messageId: fresh?.id, rev: 2 },
    ]);
    expect(specOnDisk(t.dataDir).pieces[0]?.fields.headline).toBe("افتتاح الخط");
    expect(t.renderer.renders).toHaveLength(2);
    expect(t.store.usageOf(1).map((u) => u.step)).toEqual(["understand", "edit"]);
    expect(
      t.store
        .events(1)
        .map((e) => e.to)
        .slice(-4),
    ).toEqual(["editing", "preview_queued", "previewing", "preview_ready"]);
  });

  it("shows Claude at most four of the preview's pictures", async () => {
    const t = await previewed({ pictures: 3 });
    await t.tg.text(t.editor, "اختصر العنوان", { replyTo: t.preview.id });
    await t.app.settled();
    expect(t.claude.inputs("edit")[0]?.previews).toEqual([picture, picture, picture, picture]);
  });

  it("takes a reply to any picture of the preview, and to an older preview", async () => {
    const t = await previewed({ setup: (app) => app.claude.reply("edit", bigger, usualDraft) });
    const firstPicture = t.tg.to(t.editor.id)[1];
    await t.tg.text(t.editor, "اختصر العنوان", { replyTo: firstPicture?.id ?? 0 });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });

    await t.tg.text(t.editor, "أعد العنوان كما كان", { replyTo: t.preview.id });
    await t.app.settled();
    expect(t.claude.inputs("edit")[1]).toMatchObject({ instruction: "أعد العنوان كما كان", current: bigger });
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 3, draft: usualDraft });
  });

  it("adds a size when asked to", async () => {
    const wider: Draft = { ...usualDraft, sizes: ["9:16", "1:1", "16:9"] };
    const t = await previewed({ setup: (app) => app.claude.reply("edit", wider) });
    await t.tg.text(t.editor, "أضف مقاس 16:9", { replyTo: t.preview.id });
    await t.app.settled();
    expect(t.store.getJob(1)?.draft).toEqual(wider);
    expect(specOnDisk(t.dataDir).pieces[0]?.sizes).toEqual(["9:16", "1:1", "16:9"]);
    const fresh = t.tg.to(t.editor.id).slice(-4);
    expect(fresh.map((m) => m.caption ?? m.text)).toEqual(["9:16", "1:1", "16:9", M.preview(1, [])]);
  });
});

describe("[تعديل]", () => {
  it("asks for the change, and takes the next text as the instruction", async () => {
    const t = await previewed({ env: ONE_SIZE, setup: (app) => app.claude.reply("edit", bigger) });
    expect(await t.tg.press(t.editor, t.preview, B.edit)).toBeUndefined();
    expect(last(t)).toMatchObject({ text: M.typeEdit(1), buttons: [] });
    expect(t.store.awaiting(t.editor.id)).toEqual({ kind: "edit", jobId: 1 });
    expect(t.store.getJob(1)?.state).toBe("preview_ready");

    await t.tg.text(t.editor, "اختصر العنوان");
    await t.app.settled();
    expect(t.claude.inputs("edit")[0]?.instruction).toBe("اختصر العنوان");
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });
    expect(t.store.awaiting(t.editor.id)).toBeUndefined();
    // The next text is no instruction any more.
    await t.tg.text(t.editor, "نص آخر");
    expect(last(t).text).toBe(M.sendMedia);
  });

  it("is stale once the job has moved on", async () => {
    const t = await previewed({ env: ONE_SIZE });
    await t.tg.pressData(t.editor, t.preview.id, "j:1:cancel");
    expect(await t.tg.press(t.editor, t.preview, B.edit)).toBe(M.stale);
    expect(t.store.awaiting(t.editor.id)).toBeUndefined();
  });
});

describe("an edit of the proposal", () => {
  it("changes the proposal in place: no preview is rendered", async () => {
    const t = await requested({ setup: (app) => app.claude.reply("edit", bigger) });
    await t.tg.text(t.editor, "اختصر العنوان", { replyTo: t.card.id });
    expect(now(t, t.card)).toMatchObject({ text: M.editWorking(1), buttons: [] });
    await t.app.settled();

    expect(t.tg.to(t.editor.id)).toHaveLength(1);
    const card = now(t, t.card);
    expect(card.text).toBe(
      "استلمت الطلب #1 · القالب المقترح: «خبر» · المقاسات: 9:16 و 1:1\nالعنوان على التصميم: «افتتاح الخط»\nالعبارة المميّزة: «من المركز إلى المطار»\nالتصنيف: «عاجل»",
    );
    expect(labels(card)).toEqual([B.go, B.otherTemplate, B.newStyle, B.cancel]);
    expect(t.claude.inputs("edit")[0]).toMatchObject({ instruction: "اختصر العنوان", previews: [] });
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", specRev: 2, draft: bigger, pending: null });
    expect(specOnDisk(t.dataDir).pieces[0]?.fields.headline).toBe("افتتاح الخط");
    expect(t.renderer.renders).toEqual([]);
  });
});

describe("an edit while the preview is being made", () => {
  it("stops that render: one preview arrives, and it is of the new draft", async () => {
    const t = await requested({ env: ONE_SIZE, setup: (app) => app.claude.reply("edit", bigger) });
    const gate = t.renderer.hold();
    await t.tg.press(t.editor, t.card, B.go);
    await t.renderer.held();
    await t.tg.text(t.editor, "اختصر العنوان", { replyTo: t.card.id });
    gate.release();
    await t.app.settled();

    const previews = t.tg.to(t.editor.id).filter((m) => m.method === "sendPhoto");
    expect(previews).toHaveLength(1);
    expect(datas(previews[0] as never)).toEqual(["j:1:ok:2", "j:1:edit", "j:1:tpl", "j:1:style"]);
    expect(t.store.messagesOf(1, "preview")).toEqual([{ messageId: previews[0]?.id, rev: 2 }]);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2, draft: bigger });
    expect(t.renderer.renders.map((r) => r.spec.pieces[0]?.fields.headline)).toEqual([
      "افتتاح الخط الجديد",
      "افتتاح الخط",
    ]);
    expect(t.claude.inputs("edit")[0]?.previews).toEqual([]);
  });

  it("renders the draft as it was when the edit comes to nothing", async () => {
    const t = await requested({ env: ONE_SIZE, setup: (app) => app.claude.fail("edit", "unavailable") });
    const gate = t.renderer.hold();
    await t.tg.press(t.editor, t.card, B.go);
    await t.renderer.held();
    await t.tg.text(t.editor, "اختصر العنوان", { replyTo: t.card.id });
    gate.release();
    await t.app.settled();
    // The note stays where the request's card was; the render is announced anew below it.
    expect(t.tg.to(t.editor.id).map((m) => m.text ?? m.method)).toEqual([
      M.claudeUnavailable(1),
      "الطلب #1 · القالب: «خبر» · المقاسات: 1:1\nالعنوان على التصميم: «افتتاح الخط الجديد»\nالعبارة المميّزة: «من المركز إلى المطار»\nالتصنيف: «عاجل»",
      "sendPhoto",
    ]);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 1, draft: usualDraft });
  });
});

describe("an edit or a cancellation while the preview is on its way to Telegram", () => {
  it("takes the old pictures back: the only preview is of the new draft", async () => {
    const t = await requested({ env: ONE_SIZE, setup: (app) => app.claude.reply("edit", bigger) });
    const upload = t.tg.gate("sendPhoto");
    await t.tg.press(t.editor, t.card, B.go);
    await upload.reached;
    await t.tg.text(t.editor, "اختصر العنوان", { replyTo: t.card.id });
    // The edit is applied and its render has its turn while the old picture is still uploading.
    await vi.waitFor(() => expect(t.store.getJob(1)).toMatchObject({ state: "previewing", specRev: 2 }));
    upload.release();
    await t.app.settled();

    const previews = t.tg.to(t.editor.id).filter((m) => m.method === "sendPhoto");
    expect(previews).toHaveLength(1);
    expect(datas(previews[0] as never)).toEqual(["j:1:ok:2", "j:1:edit", "j:1:tpl", "j:1:style"]);
    expect(t.store.messagesOf(1, "preview")).toEqual([{ messageId: previews[0]?.id, rev: 2 }]);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2, draft: bigger });
  });

  it("takes the pictures back when the job was cancelled meanwhile", async () => {
    const t = await requested({ env: ONE_SIZE });
    const upload = t.tg.gate("sendPhoto");
    await t.tg.press(t.editor, t.card, B.go);
    await upload.reached;
    await t.tg.press(t.editor, now(t, t.card), B.cancel);
    upload.release();
    await t.app.settled();

    expect(t.tg.to(t.editor.id).filter((m) => m.method === "sendPhoto")).toEqual([]);
    expect(t.store.messagesOf(1, "preview")).toEqual([]);
    expect(last(t)).toMatchObject({ text: M.cancelled(1), buttons: [] });
    expect(t.store.getJob(1)?.state).toBe("cancelled");
  });
});

describe("an old preview", () => {
  it("cannot be approved once a newer one has arrived", async () => {
    const t = await previewed({ env: ONE_SIZE, setup: (app) => app.claude.reply("edit", bigger) });
    await t.tg.text(t.editor, "اختصر العنوان", { replyTo: t.preview.id });
    await t.app.settled();
    expect(await t.tg.press(t.editor, t.preview, B.approve)).toBe(M.stalePreview);
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
    expect(t.renderer.renders.map((r) => r.quality)).toEqual(["preview", "preview"]);
  });
});

describe("an edit that changes nothing", () => {
  const edited = async (answer: EditOutcome | "unavailable" | "refused") => {
    const t = await previewed({
      env: ONE_SIZE,
      setup: (app) =>
        typeof answer === "string" ? app.claude.fail("edit", answer) : app.claude.reply("edit", answer),
    });
    await t.tg.text(t.editor, "حرّك الشعار إلى اليمين", { replyTo: t.preview.id });
    await t.app.settled();
    return t;
  };
  const untouched = (t: Awaited<ReturnType<typeof edited>>): void => {
    expect(t.store.getJob(1)).toMatchObject({
      state: "preview_ready",
      specRev: 1,
      draft: usualDraft,
      pending: null,
      receiptMessageId: null,
    });
    expect(t.renderer.renders).toHaveLength(1);
    // The preview's buttons still work.
    expect(datas(now(t, t.preview))).toEqual(["j:1:ok:1", "j:1:edit", "j:1:tpl", "j:1:style"]);
  };

  it("hands a change the fields do not cover to the designer, in the editor's own words", async () => {
    const t = await edited({ outcome: "needs_designer", brief: "نقل الشعار إلى اليمين" });
    expect(t.claude.inputs("design")[0]).toMatchObject({
      brief: "حرّك الشعار إلى اليمين",
      base: { role: "current" },
    });
    // How the edit read the change is on record.
    expect(
      t.store.events(1).find((event) => event.from === "editing" && event.to === "designing")?.data,
    ).toEqual({ brief: "نقل الشعار إلى اليمين" });
    // The design is previewed, and the preview before it can no longer be acted on.
    expect(t.store.getJob(1)).toMatchObject({
      state: "preview_ready",
      specRev: 2,
      draft: { templateId: "custom" },
    });
    expect(last(t).method).toBe("sendPhoto");
    expect(datas(last(t))).toEqual(["j:1:ok:2", "j:1:edit", "j:1:tpl", "j:1:style"]);
    expect(datas(now(t, t.preview))).toEqual([]);
  });

  it("passes on a question from Claude as it is", async () => {
    const t = await edited({ ...usualDraft, outcome: "question", question: "أي شعار تقصد؟" });
    expect(last(t).text).toBe(M.editQuestion(1, "أي شعار تقصد؟"));
    expect(last(t).text).toContain("أي شعار تقصد؟");
    untouched(t);
    expect(t.store.awaiting(t.editor.id)).toBeUndefined();
  });

  it("keeps the old draft when the templates refuse the new one twice", async () => {
    const bad: Draft = { ...usualDraft, templateId: "nosuch" };
    const t = await previewed({ env: ONE_SIZE, setup: (app) => app.claude.reply("edit", bad, bad) });
    await t.tg.text(t.editor, "غيّر القالب", { replyTo: t.preview.id });
    await t.app.settled();
    expect(last(t).text).toBe(M.failed.edit(1));
    expect(t.claude.inputs("edit")).toHaveLength(2);
    expect(t.claude.inputs("edit")[1]?.problems?.join("\n")).toContain("nosuch");
    untouched(t);
    expect(t.store.usageOf(1).map((u) => u.step)).toEqual(["understand", "edit", "edit"]);
  });

  it("says so when the draft comes back as it was, and renders nothing", async () => {
    const t = await edited(usualDraft);
    expect(last(t)).toMatchObject({ text: M.editNoChange(1), buttons: [] });
    untouched(t);
  });

  it("says so when Claude cannot be reached", async () => {
    const t = await edited("unavailable");
    expect(last(t).text).toBe(M.claudeUnavailable(1));
    untouched(t);
  });

  it("says so when Claude declines", async () => {
    const t = await edited("refused");
    expect(last(t).text).toBe(M.editRefused(1));
    untouched(t);
  });

  it("puts the note above the proposal when the proposal was being edited", async () => {
    const t = await requested({
      setup: (app) => app.claude.reply("edit", { ...usualDraft, outcome: "question", question: "أي شعار؟" }),
    });
    await t.tg.text(t.editor, "غيّر الشعار", { replyTo: t.card.id });
    await t.app.settled();
    const card = now(t, t.card);
    expect(card.text).toBe(`${M.editQuestion(1, "أي شعار؟")}\n\n${t.card.text}`);
    expect(card.buttons).toEqual(t.card.buttons);
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", specRev: 1 });
  });
});

describe("a text for a job that cannot take it now", () => {
  it("is turned away while an earlier edit is applied", async () => {
    const t = await previewed({ env: ONE_SIZE });
    const gate = t.claude.hold("edit");
    await t.tg.text(t.editor, "اختصر العنوان", { replyTo: t.preview.id });
    await t.claude.held("edit");
    await t.tg.text(t.editor, "وكبّر الصورة", { replyTo: t.preview.id });
    expect(last(t).text).toBe(M.busyEditing(1));
    gate.release();
    await t.app.settled();
    expect(t.claude.inputs("edit")).toHaveLength(1);
  });

  it("is turned away while the request is still being understood", async () => {
    const t = await requested();
    const gate = t.claude.hold("understand");
    await t.tg.press(t.editor, t.card, B.otherTemplate);
    await t.tg.press(t.editor, now(t, t.card), "اقتباس");
    await t.claude.held("understand");
    await t.tg.text(t.editor, "اختصر العنوان", { replyTo: t.card.id });
    expect(last(t).text).toBe(M.stillWorking(1));
    gate.release();
    await t.app.settled();
  });

  it("is turned away once the job is over", async () => {
    const t = await requested();
    await t.tg.press(t.editor, t.card, B.cancel);
    await t.tg.text(t.editor, "اختصر العنوان", { replyTo: t.card.id });
    expect(last(t).text).toBe(M.finished(1));
    expect(t.claude.inputs("edit")).toEqual([]);
  });
});

describe("[قالب آخر] under a preview", () => {
  it("offers the templates in a message of its own, and takes it back", async () => {
    const t = await previewed({ env: ONE_SIZE });
    expect(await t.tg.press(t.editor, t.preview, B.otherTemplate)).toBeUndefined();
    const menu = last(t);
    expect(menu.id).toBeGreaterThan(t.preview.id);
    expect(menu.text).toBe(M.chooseTemplate(1));
    expect(await t.tg.press(t.editor, t.preview, B.otherTemplate)).toBeUndefined();
    expect(t.tg.to(t.editor.id)).toHaveLength(3);

    expect(await t.tg.press(t.editor, menu, B.back)).toBeUndefined();
    expect(t.tg.to(t.editor.id).map((m) => m.id)).toEqual([t.card.id, t.preview.id]);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", receiptMessageId: null });
  });

  it("proposes the chosen template anew, and the old preview can no longer be approved", async () => {
    const t = await previewed({ env: ONE_SIZE });
    await t.tg.press(t.editor, t.preview, B.otherTemplate);
    const menu = last(t);
    await t.tg.press(t.editor, menu, "اقتباس");
    await t.app.settled();
    const proposal = last(t);
    expect(proposal.id).toBe(menu.id);
    expect(proposal.text).toContain("القالب المقترح: «اقتباس»");
    expect(labels(proposal)).toEqual([B.go, B.otherTemplate, B.newStyle, B.cancel]);
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", specRev: 2 });
    expect(now(t, t.preview).buttons).toEqual([]);
    expect(await t.tg.press(t.editor, t.preview, B.approve)).toBe(M.stalePreview);
  });
});

describe("an edit of a clip's preview", () => {
  it("takes a reply to the moving preview, shows Claude the still alone, and brings a new preview", async () => {
    const t = await previewed({
      env: ONE_SIZE,
      clip: true,
      setup: (app) => app.claude.reply("edit", bigger),
    });
    const moving = t.tg.to(t.editor.id).find((m) => m.method === "sendVideo");
    expect(moving).toBeDefined();
    await t.tg.text(t.editor, "اختصر العنوان", { replyTo: moving?.id ?? 0 });
    await t.app.settled();

    expect(t.claude.inputs("edit")[0]?.previews).toEqual([
      { mediaType: "image/jpeg", base64: readFileSync(tiny).toString("base64") },
    ]);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2, draft: bigger });
    // The old preview stays as it was shown, without its buttons; the new one is whole.
    expect(now(t, t.preview).buttons).toEqual([]);
    const sent = t.tg.to(t.editor.id).filter((m) => m.id > t.preview.id && m.method !== "sendMessage");
    expect(sent.map((m) => m.method)).toEqual(["sendPhoto", "sendVideo"]);
    expect(datas(last(t))).toEqual(["j:1:ok:2", "j:1:edit", "j:1:tpl", "j:1:style"]);
    expect(t.store.messagesOf(1, "preview").filter((m) => m.rev === 2)).toHaveLength(3);
  });

  it("takes the old clip back when the edit came while it was uploading; its still was shown before", async () => {
    const t = await requested({
      env: ONE_SIZE,
      clip: true,
      setup: (app) => app.claude.reply("edit", bigger),
    });
    const upload = t.tg.gate("sendVideo");
    await t.tg.press(t.editor, t.card, B.go);
    await upload.reached;
    await t.tg.text(t.editor, "اختصر العنوان", { replyTo: t.card.id });
    await vi.waitFor(() => expect(t.store.getJob(1)).toMatchObject({ state: "previewing", specRev: 2 }));
    upload.release();
    await t.app.settled();

    const shown = t.tg.to(t.editor.id).filter((m) => m.method === "sendPhoto" || m.method === "sendVideo");
    expect(shown.map((m) => m.method)).toEqual(["sendPhoto", "sendPhoto", "sendVideo"]);
    expect(t.store.messagesOf(1, "preview").every((m) => m.rev === 2)).toBe(true);
    expect(t.store.messagesOf(1, "still")).toEqual([{ messageId: shown[0]?.id, rev: 1 }]);
    expect(datas(last(t))).toEqual(["j:1:ok:2", "j:1:edit", "j:1:tpl", "j:1:style"]);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });
  });
});
