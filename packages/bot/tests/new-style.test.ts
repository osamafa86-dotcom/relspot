import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DesignInput } from "../src/claude/prompts.ts";
import type { DesignOutcome } from "../src/claude/schemas.ts";
import { jobDir } from "../src/job-files.ts";
import { B, M } from "../src/messages.ts";
import type { TestApp } from "./helpers/app.ts";
import type { Sent } from "./helpers/fake-telegram.ts";
import { datas, labels, last, now, ONE_SIZE, previewed, requested, usualDraft } from "./helpers/flow.ts";
import { clip, photo, tiny } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

const picture = { mediaType: "image/jpeg", base64: readFileSync(tiny).toString("base64") };
/** A designer that gives the present template back with a rule of its own. */
const design = (input: DesignInput): DesignOutcome => ({
  outcome: "design",
  files: input.base.files.map((file) =>
    file.name === "style.css" ? { ...file, content: `${file.content}\n.band { color: teal; }\n` } : file,
  ),
  fields: input.current.fields,
  note: "",
});

type Previewed = TestApp & { card: Sent; preview: Sent };
const inputDir = (t: TestApp): string => path.join(jobDir(t.dataDir, 1), "input");
const references = (t: TestApp): string[] =>
  readdirSync(inputDir(t)).filter((name) => name.startsWith("reference."));
const photos = (t: TestApp): Sent[] =>
  t.tg.to(t.editor.id).filter((message) => message.method === "sendPhoto");

/** A previewed request whose editor pressed [نمط جديد]: the bot waits for the description. */
async function asked(script: (t: TestApp) => void = () => undefined): Promise<Previewed & { ask: Sent }> {
  const t = await previewed({
    env: ONE_SIZE,
    setup: (app) => {
      app.claude.reply("design", design);
      script(app);
    },
  });
  expect(await t.tg.press(t.editor, t.preview, B.newStyle)).toBeUndefined();
  await t.app.settled();
  return { ...t, ask: last(t) };
}

/** The design was made and previewed, and nothing else came of what was sent. */
function designed(t: Previewed): void {
  expect(t.store.getJob(1)).toMatchObject({
    state: "preview_ready",
    specRev: 2,
    draft: { templateId: "custom" },
  });
  expect(t.store.listJobs({})).toHaveLength(1);
  expect(t.store.listMedia(1)).toHaveLength(1);
  expect(t.store.awaiting(t.editor.id)).toBeUndefined();
  expect(photos(t)).toHaveLength(2);
}

describe("the button for a new style", () => {
  it("is on the proposal, in a second row with the way out", async () => {
    const t = await requested({ env: ONE_SIZE });
    expect(t.card.buttons.map((row) => row.map((button) => button.label))).toEqual([
      [B.go, B.otherTemplate],
      [B.newStyle, B.cancel],
    ]);
    expect(B.newStyle).toBe("نمط جديد");
    expect(datas(t.card)).toEqual(["j:1:go", "j:1:tpl", "j:1:style", "j:1:cancel"]);
  });

  it("is under a preview, in a second row with the other templates", async () => {
    const t = await previewed({ env: ONE_SIZE });
    expect(t.preview.buttons.map((row) => row.map((button) => button.label))).toEqual([
      [B.approve, B.edit],
      [B.otherTemplate, B.newStyle],
    ]);
    expect(datas(t.preview)).toEqual(["j:1:ok:1", "j:1:edit", "j:1:tpl", "j:1:style"]);
  });

  it("asks for the description, in words or as a picture", async () => {
    const t = await asked();
    expect(t.ask.text).toBe(M.typeStyle(1));
    // The question can be taken back.
    expect(labels(t.ask)).toEqual([B.unask]);
    expect(datas(t.ask)).toEqual(["j:1:unask"]);
    expect(t.ask.text).toContain("صورة");
    expect(t.store.awaiting(t.editor.id)).toEqual({ kind: "style", jobId: 1 });
    // Nothing happened to the job yet.
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 1, draft: usualDraft });
    expect(t.claude.inputs("design")).toHaveLength(0);
  });

  it("asks from the proposal as well", async () => {
    const t = await requested({ env: ONE_SIZE, setup: (app) => app.claude.reply("design", design) });
    await t.tg.press(t.editor, t.card, B.newStyle);
    expect(last(t).text).toBe(M.typeStyle(1));
    await t.tg.text(t.editor, "بطاقة داكنة");
    await t.app.settled();
    expect(t.claude.inputs("design")[0]).toMatchObject({ brief: "بطاقة داكنة", base: { role: "example" } });
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });
  });

  it("takes its question back by the button under it: what is sent next is a request of its own", async () => {
    const t = await asked();
    expect(await t.tg.press(t.editor, t.ask, B.unask)).toBeUndefined();
    expect(t.store.awaiting(t.editor.id)).toBeUndefined();
    expect(t.tg.to(t.editor.id).some((message) => message.id === t.ask.id)).toBe(false);
    await t.tg.photo(t.editor, { file: photo, caption: "خبر آخر" });
    await t.app.settled();
    expect(t.store.listJobs({})).toHaveLength(2);
    expect(t.claude.inputs("design")).toHaveLength(0);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 1, draft: usualDraft });
    // A second press finds nothing to take back.
    expect(await t.tg.pressData(t.editor, t.ask.id, "j:1:unask")).toBe(M.stale);
  });

  it("asks no longer once the request has moved on by one of its buttons", async () => {
    const t = await requested({ env: ONE_SIZE, setup: (app) => app.claude.reply("design", design) });
    await t.tg.press(t.editor, t.card, B.newStyle);
    const ask = last(t);
    expect(t.store.awaiting(t.editor.id)).toEqual({ kind: "style", jobId: 1 });
    await t.tg.press(t.editor, t.card, B.go);
    await t.app.settled();
    expect(t.store.awaiting(t.editor.id)).toBeUndefined();
    expect(t.tg.to(t.editor.id).some((message) => message.id === ask.id)).toBe(false);
    // The next picture with its text is a request, not the style of the first.
    await t.tg.photo(t.editor, { file: photo, caption: "خبر آخر" });
    await t.app.settled();
    expect(t.store.listJobs({})).toHaveLength(2);
    expect(t.claude.inputs("design")).toHaveLength(0);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", draft: usualDraft });
  });

  it("asks no longer once another template was chosen", async () => {
    const t = await asked();
    expect(await t.app.engine.chooseTemplate(1, "quote", t.editor.id)).toBe(true);
    await t.app.settled();
    expect(t.store.awaiting(t.editor.id)).toBeUndefined();
    expect(t.tg.to(t.editor.id).some((message) => message.id === t.ask.id)).toBe(false);
  });

  it("stops waiting for the description after the time a picture waits for its text", async () => {
    const t = await asked();
    t.clock.advance(t.config.pendingTextMs - 1000);
    await t.app.settled();
    expect(t.store.awaiting(t.editor.id)).toEqual({ kind: "style", jobId: 1 });
    t.clock.advance(1000);
    await t.app.settled();
    expect(t.store.awaiting(t.editor.id)).toBeUndefined();
    expect(now(t, t.ask)).toMatchObject({ text: M.styleAskOver(1), buttons: [] });
    await t.tg.photo(t.editor, { file: photo, caption: "خبر آخر" });
    await t.app.settled();
    expect(t.store.listJobs({})).toHaveLength(2);
    expect(t.claude.inputs("design")).toHaveLength(0);
  });

  it("leaves a later question alone when the time of an earlier one runs out", async () => {
    const t = await asked();
    t.clock.advance(t.config.pendingTextMs - 1000);
    // Asked again: the wait starts over.
    await t.tg.press(t.editor, t.preview, B.newStyle);
    const again = last(t);
    t.clock.advance(2000);
    await t.app.settled();
    expect(t.store.awaiting(t.editor.id)).toEqual({ kind: "style", jobId: 1 });
    expect(now(t, again).text).toBe(M.typeStyle(1));
  });

  it("is of no use on a request that is finished", async () => {
    const t = await previewed({ env: ONE_SIZE });
    await t.app.engine.cancel(1, t.editor.id);
    expect(await t.tg.press(t.editor, t.preview, B.newStyle)).toBe(M.stale);
    expect(t.store.awaiting(t.editor.id)).toBeUndefined();
  });
});

describe("a style described in words", () => {
  it("is designed and previewed", async () => {
    const t = await asked();
    await t.tg.text(t.editor, "  خلفية داكنة وعنوان كبير  ");
    await t.app.settled();
    const inputs = t.claude.inputs("design");
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toMatchObject({ brief: "خلفية داكنة وعنوان كبير", base: { role: "example" } });
    expect(inputs[0]?.reference).toBeUndefined();
    designed(t);
    // The new preview carries the buttons, and the old one none.
    expect(datas(last(t))).toEqual(["j:1:ok:2", "j:1:edit", "j:1:tpl", "j:1:style"]);
    expect(datas(now(t, t.preview))).toEqual([]);
  });

  it("is the description also when it answers the bot's question by a reply", async () => {
    const t = await asked();
    await t.tg.text(t.editor, "خلفية داكنة", { replyTo: t.ask.id });
    await t.app.settled();
    expect(t.claude.inputs("edit")).toHaveLength(0);
    expect(t.claude.inputs("design")[0]).toMatchObject({ brief: "خلفية داكنة" });
    designed(t);
  });

  it("leaves a reply to the preview what it was: a change to make", async () => {
    const t = await asked((app) =>
      app.claude.reply("edit", { ...usualDraft, outcome: "question", question: "أي عنوان؟" }),
    );
    await t.tg.text(t.editor, "غيّر العنوان", { replyTo: t.preview.id });
    await t.app.settled();
    expect(t.claude.inputs("edit")).toHaveLength(1);
    expect(t.claude.inputs("design")).toHaveLength(0);
  });
});

describe("a style shown by a picture", () => {
  it("takes the picture as the reference, and starts no request with it", async () => {
    const t = await asked();
    await t.tg.photo(t.editor, { file: photo, caption: "بهذه الألوان" });
    await t.app.settled();
    const first = t.claude.inputs("design")[0];
    expect(first).toMatchObject({ brief: "بهذه الألوان", reference: picture, base: { role: "example" } });
    expect(references(t)).toEqual(["reference.jpg"]);
    expect(readFileSync(path.join(inputDir(t), "reference.jpg")).equals(readFileSync(photo))).toBe(true);
    designed(t);
    // The reference is no picture of the request.
    expect(t.renderer.renders.at(-1)?.spec.media.map((item) => item.id)).toEqual(["m1"]);
    expect(first?.media.map((item) => item.id)).toEqual(["m1"]);
  });

  it("goes on listening while the picture is on its way from Telegram", async () => {
    const t = await asked();
    const gate = t.tg.gate("getFile");
    const sent = t.tg.photo(t.editor, { file: photo, caption: "بهذه الألوان" });
    await gate.reached;
    // The update is done with before the file has come: the next one is not kept waiting.
    const handled = await Promise.race([
      sent.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 300)),
    ]);
    expect(handled).toBe(true);
    await t.tg.text(t.editor, "/help");
    expect(last(t).text).toBe(M.help);
    expect(t.claude.inputs("design")).toHaveLength(0);

    gate.release();
    await t.app.settled();
    expect(t.claude.inputs("design")[0]).toMatchObject({ brief: "بهذه الألوان", reference: picture });
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", draft: { templateId: "custom" } });
  });

  it("is one picture: what follows it while it is on its way is a request of its own", async () => {
    const t = await asked();
    const gate = t.tg.gate("getFile");
    const sent = t.tg.photo(t.editor, { file: photo });
    await gate.reached;
    await Promise.race([sent, new Promise((resolve) => setTimeout(resolve, 300))]);
    expect(t.store.awaiting(t.editor.id)).toBeUndefined();
    gate.release();
    await t.app.settled();
    await t.tg.photo(t.editor, { file: photo, caption: "خبر آخر" });
    await t.app.settled();
    expect(t.store.listJobs({})).toHaveLength(2);
    expect(references(t)).toEqual(["reference.jpg"]);
  });

  it("says that it took the picture as the reference", async () => {
    const t = await asked();
    const gate = t.claude.hold("design");
    await t.tg.photo(t.editor, { file: photo });
    await t.claude.held("design");
    expect(last(t).text).toBe(`${M.designWorking(1)}\n${M.styleFromPicture}`);
    gate.release();
    await t.app.settled();
  });

  it("needs no words with it", async () => {
    const t = await asked();
    await t.tg.photo(t.editor, { file: photo });
    await t.app.settled();
    expect(t.claude.inputs("design")[0]).toMatchObject({
      brief: "Follow the style of the reference picture.",
      reference: picture,
    });
    designed(t);
  });

  it("takes a picture sent as a file, whatever its kind", async () => {
    const t = await asked();
    const dir = await tempDir();
    const png = path.join(dir, "look.png");
    writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
    await t.tg.document(t.editor, { file: png, mime: "image/png", name: "look.png", caption: "هكذا" });
    await t.app.settled();
    expect(references(t)).toEqual(["reference.png"]);
    // What the designer sees is the small copy the renderer made of it.
    expect(t.claude.inputs("design")[0]).toMatchObject({ brief: "هكذا", reference: picture });
    expect(t.renderer.calls.filter((call) => call.method === "inspect").at(-1)).toMatchObject({
      media: ["reference"],
    });
    designed(t);
  });

  it("makes one reference of an album, with the words of whichever picture carries them", async () => {
    const t = await asked();
    await t.tg.photo(t.editor, { file: photo, groupId: "look" });
    await t.tg.photo(t.editor, { file: tiny, groupId: "look", caption: "مثل هذه" });
    await t.tg.photo(t.editor, { file: tiny, groupId: "look" });
    // Nothing starts before the album is whole.
    await t.app.settled();
    expect(t.claude.inputs("design")).toHaveLength(0);
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    expect(t.claude.inputs("design")[0]).toMatchObject({ brief: "مثل هذه", reference: picture });
    expect(references(t)).toEqual(["reference.jpg"]);
    expect(readFileSync(path.join(inputDir(t), "reference.jpg")).equals(readFileSync(photo))).toBe(true);
    designed(t);
    // The other pictures were not asked about, and are no request of their own.
    expect(t.tg.to(t.editor.id).map((message) => message.text)).not.toContain(M.sendText(2));
  });

  it("drops a picture of the reference's album that comes after the album was taken", async () => {
    const t = await asked();
    await t.tg.photo(t.editor, { file: photo, groupId: "look", caption: "مثل هذه" });
    await t.tg.photo(t.editor, { file: tiny, groupId: "look" });
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    designed(t);
    const said = t.tg.to(t.editor.id).length;
    // Telegram hands the last picture over late: it belongs to the reference, and begins nothing.
    await t.tg.photo(t.editor, { file: tiny, groupId: "look" });
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    expect(t.store.listJobs({})).toHaveLength(1);
    expect(t.tg.to(t.editor.id)).toHaveLength(said);
    // An album of its own, later, is a request like any other.
    await t.tg.photo(t.editor, { file: photo, groupId: "news", caption: "خبر آخر" });
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    expect(t.store.listJobs({})).toHaveLength(2);
  });

  it("refuses a clip, and goes on waiting", async () => {
    const t = await asked();
    await t.tg.video(t.editor, { file: clip, seconds: 1 });
    await t.app.settled();
    expect(last(t).text).toBe(M.styleNeedsPicture);
    expect(t.store.awaiting(t.editor.id)).toEqual({ kind: "style", jobId: 1 });
    expect(t.store.listJobs({})).toHaveLength(1);
    expect(t.claude.inputs("design")).toHaveLength(0);
    // The picture that follows is taken.
    await t.tg.photo(t.editor, { file: photo });
    await t.app.settled();
    designed(t);
  });

  it("refuses an album without a picture once, and goes on waiting", async () => {
    const t = await asked();
    const before = t.tg.to(t.editor.id).length;
    await t.tg.video(t.editor, { file: clip, seconds: 1, groupId: "clips" });
    await t.tg.video(t.editor, { file: clip, seconds: 1, groupId: "clips" });
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    expect(
      t.tg
        .to(t.editor.id)
        .slice(before)
        .map((message) => message.text),
    ).toEqual([M.styleNeedsPicture]);
    expect(t.store.awaiting(t.editor.id)).toEqual({ kind: "style", jobId: 1 });
    expect(t.store.listJobs({})).toHaveLength(1);
  });

  it("says so when the picture cannot be read, and goes on waiting", async () => {
    const t = await asked();
    const dir = await tempDir();
    const bad = path.join(dir, "bad.jpg");
    writeFileSync(bad, "this is no picture");
    await t.tg.document(t.editor, { file: bad, mime: "image/jpeg", name: "bad.jpg" });
    await t.app.settled();
    expect(last(t).text).toBe(M.referenceUnreadable);
    expect(t.store.awaiting(t.editor.id)).toEqual({ kind: "style", jobId: 1 });
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 1, draft: usualDraft });
    expect(t.claude.inputs("design")).toHaveLength(0);
    expect(references(t)).toEqual([]);
  });

  it("refuses a file far larger than a picture is, before it is fetched", async () => {
    const t = await asked();
    await t.tg.document(t.editor, {
      file: photo,
      mime: "image/png",
      name: "huge.png",
      bytes: 80 * 1024 * 1024,
    });
    await t.app.settled();
    expect(last(t).text).toBe(M.referenceTooBig(20));
    expect(t.store.awaiting(t.editor.id)).toEqual({ kind: "style", jobId: 1 });
    expect(existsSync(path.join(inputDir(t), "reference.png"))).toBe(false);
  });

  it("is a request like any other once the bot no longer waits for a style", async () => {
    const t = await asked();
    await t.tg.text(t.editor, "خلفية داكنة");
    await t.app.settled();
    await t.tg.photo(t.editor, { file: photo, caption: "خبر آخر" });
    await t.app.settled();
    expect(t.store.listJobs({})).toHaveLength(2);
  });

  it("is turned away when the request can no longer take a style", async () => {
    const t = await asked();
    await t.app.engine.cancel(1, t.editor.id);
    // The cancel ended the wait; a wait that outlived its request is ended by the picture.
    t.store.setAwaiting(t.editor.id, { kind: "style", jobId: 1 });
    await t.tg.photo(t.editor, { file: photo });
    await t.app.settled();
    expect(last(t).text).toBe(M.finished(1));
    expect(t.store.awaiting(t.editor.id)).toBeUndefined();
    expect(t.store.listJobs({})).toHaveLength(1);
  });
});

describe("the buttons of a request that is being designed", () => {
  it("say that the design is on its way, and change nothing", async () => {
    const t = await asked();
    const gate = t.claude.hold("design");
    await t.tg.text(t.editor, "خلفية داكنة");
    await t.claude.held("design");
    for (const label of [B.newStyle, B.edit, B.otherTemplate, B.approve]) {
      expect(await t.tg.press(t.editor, t.preview, label)).toBe(M.designingNow);
    }
    expect(M.designingNow).toContain("جارٍ");
    expect(t.store.getJob(1)).toMatchObject({ state: "designing", specRev: 1 });
    expect(t.store.awaiting(t.editor.id)).toBeUndefined();
    expect(labels(now(t, t.preview))).toContain(B.newStyle);
    gate.release();
    await t.app.settled();
    designed(t);
  });
});
