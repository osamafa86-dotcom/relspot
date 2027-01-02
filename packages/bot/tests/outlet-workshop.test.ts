import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { B, M } from "../src/messages.ts";
import { SESSION_IDLE_MS } from "../src/outlets/workshop.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import type { Sent } from "./helpers/fake-telegram.ts";
import { labels, last, now, ONE_SIZE, restarted } from "./helpers/flow.ts";
import { addNorth, identityAnswer } from "./helpers/outlets.ts";
import { clip, photo, tiny } from "./helpers/paths.ts";

/** What the bot sent an admin that is still in the chat. */
const shown = (t: TestApp): Sent[] => t.tg.to(t.admin.id).filter((message) => !message.deleted);
const said = (t: TestApp): string => last(t, t.admin).text ?? "";
/** The quiet after the last thing that was sent, and the work that follows it. */
async function quiet(t: TestApp): Promise<void> {
  t.clock.advance(t.config.albumWaitMs);
  await t.app.settled();
}
const files = {
  logo: { file: tiny, mime: "image/png", name: "logo.png" },
  font: { file: tiny, mime: "font/ttf", name: "North.ttf" },
};
const folder = (t: TestApp): string => path.join(t.dataDir, "jobs", `outlet-${t.admin.id}`);

/** An admin who has begun a new page, with the bot's own beside it. */
async function begun(opts: Parameters<typeof makeApp>[0] = {}): Promise<TestApp> {
  const t = await makeApp(opts);
  await t.tg.text(t.admin, "/outlets");
  await t.tg.press(t.admin, last(t, t.admin), B.newOutlet);
  return t;
}

/** The same, with a logo, a font, two posts and words, worked on until its sample is shown. */
async function sampled(opts: Parameters<typeof makeApp>[0] = {}): Promise<TestApp> {
  const t = await begun(opts);
  await t.tg.document(t.admin, files.logo);
  await t.tg.document(t.admin, files.font);
  await t.tg.photo(t.admin, { file: photo, groupId: "posts" });
  await t.tg.photo(t.admin, { file: photo, groupId: "posts" });
  await t.tg.text(t.admin, "صفحة الشمال بوست، كلها بالعربية");
  await quiet(t);
  t.claude.reply("outlet", identityAnswer({ logo: "f1", headingFont: "f2", headingWeight: 800 }));
  await t.tg.press(t.admin, last(t, t.admin), B.prepareOutlet);
  await t.app.settled();
  return t;
}

describe("adding a page", () => {
  it("is made of what the admin sends: a sample in two sizes, and a card of what was understood", async () => {
    const t = await begun();
    t.renderer.kitOf("f2.ttf", { family: "North Sans" } as never);
    expect(said(t)).toBe(M.outletOpened());
    expect(labels(last(t, t.admin))).toEqual([B.laterOutlet, B.cancel]);
    await t.tg.document(t.admin, files.logo);
    await t.tg.document(t.admin, files.font);
    await t.tg.photo(t.admin, { file: photo, groupId: "posts" });
    await t.tg.photo(t.admin, { file: photo, groupId: "posts" });
    await t.tg.text(t.admin, "صفحة الشمال بوست، كلها بالعربية");
    await quiet(t);
    // One card for all of it, with the button that goes on.
    expect(said(t)).toContain("3 صور");
    expect(said(t)).toContain("North.ttf");
    expect(labels(last(t, t.admin))).toEqual([B.prepareOutlet, B.laterOutlet, B.cancel]);
    expect(t.store.listJobs({})).toEqual([]);
    expect(t.claude.calls).toEqual([]);

    t.claude.reply("outlet", identityAnswer({ logo: "f1", headingFont: "f2", headingWeight: 800 }));
    await t.tg.press(t.admin, last(t, t.admin), B.prepareOutlet);
    await t.app.settled();
    const [input] = t.claude.inputs("outlet");
    expect(input?.now).toEqual(["صفحة الشمال بوست، كلها بالعربية"]);
    expect(input?.pictures.map(({ id, compressed }) => [id, compressed])).toEqual([
      ["f1", false],
      ["f3", true],
      ["f4", true],
    ]);
    expect(input?.fonts.map(({ id, name }) => [id, name])).toEqual([["f2", "North.ttf"]]);

    const render = t.renderer.renders.at(-1);
    expect(render?.brand).toMatchObject({
      name: "الشمال بوست",
      language: "ar",
      colors: { accent: "#0A7A4B" },
      logo: { file: "logo.png" },
      fonts: { heading: { file: "font-f2.ttf", weight: 800 } },
    });
    expect(render?.spec.pieces[0]).toMatchObject({ templateId: "news", lang: "ar", sizes: ["9:16", "1:1"] });
    // The sample is written in the page's own language.
    expect(render?.spec.pieces[0]?.fields.headline).toMatch(/[\u0600-\u06ff]/);

    const album = shown(t).filter((message) => message.method === "sendMediaGroup");
    expect(album).toHaveLength(2);
    const card = last(t, t.admin);
    expect(labels(card)).toEqual([B.approveOutlet, B.laterOutlet, B.cancel]);
    expect(card.text).toContain("الشمال بوست");
    expect(card.text).toContain("#0A7A4B");
    expect(card.text).toContain("North Sans");
    // What is not set is not spoken of.
    for (const unset of ["القوالب", "الهاشتاقات", "بلا اسم"]) expect(card.text).not.toContain(unset);
    // What the admin said stands apart from what was read off the files.
    const [mine, read] = (card.text ?? "").split(M.outletInferred);
    expect(mine).toContain("الشمال بوست");
    expect(mine).not.toContain("#0A7A4B");
    expect(read).toContain("#0A7A4B");
    expect(t.store.outlets()).toHaveLength(1);
  });

  it("is changed by words after the sample, and added when the admin approves", async () => {
    const t = await sampled();
    const first = last(t, t.admin);
    t.claude.reply("outlet", (input) => ({
      ...identityAnswer(),
      ...input.present,
      accent: "#C8102E",
      said: ["colors"],
    }));
    await t.tg.text(t.admin, "اجعل اللون المميز أحمر #C8102E");
    await quiet(t);
    const second = t.claude.inputs("outlet")[1];
    expect(second?.before).toEqual(["صفحة الشمال بوست، كلها بالعربية"]);
    expect(second?.now).toEqual(["اجعل اللون المميز أحمر #C8102E"]);
    expect(second?.present).toMatchObject({ name: "الشمال بوست", logo: "f1" });
    expect(now(t, first).buttons).toEqual([]);
    const card = last(t, t.admin);
    expect(card.text).toContain("#C8102E");

    expect(t.store.outlets()).toHaveLength(1);
    await t.tg.press(t.admin, card, B.approveOutlet);
    await t.app.settled();
    expect(now(t, card).buttons).toEqual([]);
    expect(said(t)).toBe(M.outletAdded("الشمال بوست"));
    const added = t.store.outlets().find(({ builtin }) => !builtin);
    expect(added?.profile).toMatchObject({
      name: "الشمال بوست",
      colors: { accent: "#C8102E" },
      fonts: { heading: { file: "font-f2.ttf" } },
    });
    expect(t.store.outletFile(added?.files["logo.png"] ?? "")?.length).toBeGreaterThan(0);
    expect(existsSync(folder(t))).toBe(false);

    // From here on the bot works for two pages, and asks which.
    await t.tg.photo(t.editor, { file: photo, caption: "افتتاح الخط الجديد" });
    await t.app.settled();
    expect(labels(last(t))).toEqual(expect.arrayContaining(["الشمال بوست"]));
    await t.tg.press(t.editor, last(t), "الشمال بوست");
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ outletId: added?.id });
    // The admin's own files go where they went before.
    await t.tg.photo(t.admin, { file: photo, caption: "خبر للشمال" });
    await t.app.settled();
    expect(t.store.getJob(2)).toMatchObject({ ownerId: t.admin.id });
  });

  it("begins at a word as well as at the button", async () => {
    const t = await begun();
    await t.tg.document(t.admin, { ...files.logo, caption: "الشمال بوست" });
    await t.tg.text(t.admin, "جهّزها");
    await t.app.settled();
    const [input] = t.claude.inputs("outlet");
    expect(input?.now).toEqual(["الشمال بوست"]);
    await t.tg.text(t.admin, "اعتمدها");
    await t.app.settled();
    expect(t.store.outlets()).toHaveLength(2);
  });

  it("has nothing to prepare before something has come", async () => {
    const t = await begun();
    await t.tg.text(t.admin, "جهّزها");
    await t.app.settled();
    expect(said(t)).toBe(M.outletEmpty);
    expect(t.claude.calls).toEqual([]);
  });

  it("is given up at a word or a button, and nothing of it stays", async () => {
    const t = await sampled();
    const card = last(t, t.admin);
    await t.tg.press(t.admin, card, B.cancel);
    await t.app.settled();
    expect(now(t, card).buttons).toEqual([]);
    expect(said(t)).toBe(M.outletCancelled);
    expect(t.store.outletSession(t.admin.id)).toBeUndefined();
    expect(existsSync(folder(t))).toBe(false);
    expect(await t.tg.pressData(t.admin, card.id, "o:ok")).toBe(M.stale);
    expect(t.store.outlets()).toHaveLength(1);
  });

  it("gives up what is being prepared as well", async () => {
    const t = await begun();
    await t.tg.document(t.admin, files.logo);
    await quiet(t);
    const gate = t.claude.hold("outlet");
    await t.tg.press(t.admin, last(t, t.admin), B.prepareOutlet);
    await t.claude.held("outlet");
    expect(said(t)).toBe(M.outletWorking);
    await t.tg.text(t.admin, "إلغاء");
    gate.release();
    await t.app.settled();
    expect(said(t)).toBe(M.outletCancelled);
    expect(t.renderer.renders).toEqual([]);
  });

  it("starts anew with what comes while it is prepared", async () => {
    const t = await begun();
    await t.tg.document(t.admin, files.logo);
    await quiet(t);
    const gate = t.claude.hold("outlet");
    await t.tg.press(t.admin, last(t, t.admin), B.prepareOutlet);
    await t.claude.held("outlet");
    await t.tg.text(t.admin, "اسمها الشمال بوست");
    gate.release();
    // What was being made is dropped at once, before the quiet that follows the last word.
    await t.app.settled();
    expect(t.renderer.renders).toEqual([]);
    await quiet(t);
    expect(t.claude.inputs("outlet").map((input) => input.now)).toEqual([[], ["اسمها الشمال بوست"]]);
    expect(t.renderer.renders).toHaveLength(1);
    expect(labels(last(t, t.admin))).toContain(B.approveOutlet);
  });
});

describe("the news of an admin whose page is not finished", () => {
  const news = "افتتحت البلدية الحديقة العامة اليوم بعد أعمال استمرت شهرين.";
  const pictures = (t: TestApp) =>
    t.store.outletSession(t.admin.id)?.files.filter(({ kind }) => kind === "picture").length;

  it("is a request of its own once the sample is there: a picture with its text, an album, a clip", async () => {
    const t = await sampled({ env: ONE_SIZE });
    const before = t.store.outletSession(t.admin.id);
    await t.tg.photo(t.admin, { file: photo, caption: news });
    await t.app.settled();
    await t.tg.photo(t.admin, { file: photo, caption: news, groupId: "news" });
    await t.tg.photo(t.admin, { file: photo, groupId: "news" });
    await quiet(t);
    await t.tg.video(t.admin, { file: clip, caption: news });
    await t.app.settled();
    expect(t.store.listJobs({}).map(({ id, editorText }) => [id, editorText])).toEqual(
      expect.arrayContaining([
        [1, news],
        [2, news],
        [3, news],
      ]),
    );
    expect(t.store.listMedia(2)).toHaveLength(2);
    // Nothing of it reached the page, whose sample can still be approved.
    expect(t.store.outletSession(t.admin.id)).toEqual(before);
    expect(t.claude.inputs("outlet")).toHaveLength(1);
  });

  it("is told from a better logo: by an answer to the card, by words on the logo, or by no words at all", async () => {
    const t = await sampled();
    const card = last(t, t.admin);
    await t.tg.photo(t.admin, { file: photo, caption: news, replyTo: card.id });
    expect(pictures(t)).toBe(4);
    await quiet(t);
    await t.tg.photo(t.admin, { file: photo, caption: "هذا الشعار الصحيح" });
    expect(pictures(t)).toBe(5);
    await quiet(t);
    await t.tg.document(t.admin, files.logo);
    expect(pictures(t)).toBe(6);
    await quiet(t);
    expect(t.store.listJobs({})).toEqual([]);
  });

  it("is a request when the page was left for half an hour, and a font file still goes to the page", async () => {
    const t = await begun({ env: ONE_SIZE });
    await t.tg.document(t.admin, files.logo);
    await quiet(t);
    t.clock.advance(SESSION_IDLE_MS + 1);
    await t.tg.photo(t.admin, { file: photo, caption: news });
    await t.app.settled();
    expect(t.store.listJobs({})).toHaveLength(1);
    expect(pictures(t)).toBe(1);
    await t.tg.document(t.admin, files.font);
    expect(t.store.outletSession(t.admin.id)?.files.map(({ kind }) => kind)).toEqual(["picture", "font"]);
  });

  it("is a request at once when the page is put aside, which keeps what it has until it is taken up", async () => {
    const t = await begun({ env: ONE_SIZE });
    await t.tg.document(t.admin, files.logo);
    await t.tg.press(t.admin, last(t, t.admin), B.laterOutlet);
    await quiet(t);
    expect(said(t)).toBe(M.outletAside);
    expect(labels(last(t, t.admin))).toEqual([B.resumeOutlet, B.cancel]);
    const aside = last(t, t.admin);
    await t.tg.photo(t.admin, { file: photo, caption: news });
    await t.app.settled();
    expect(t.store.listJobs({})).toHaveLength(1);
    expect(pictures(t)).toBe(1);
    await t.tg.press(t.admin, aside, B.resumeOutlet);
    await t.tg.photo(t.admin, { file: photo });
    expect(pictures(t)).toBe(2);
    expect(t.store.listJobs({})).toHaveLength(1);
  });

  it("is not in the way of /cancel, which gives up a page where there is no request", async () => {
    const t = await begun({ env: ONE_SIZE });
    await t.tg.document(t.admin, files.logo);
    await quiet(t);
    await t.tg.text(t.admin, "/cancel");
    await t.app.settled();
    expect(said(t)).toBe(M.outletCancelled);
    expect(t.store.outletSession(t.admin.id)).toBeUndefined();
    await t.tg.text(t.admin, "/cancel");
    expect(said(t)).toBe(M.nothingToCancel);
  });

  it("makes /cancel ask which of them is meant", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    await t.tg.photo(t.admin, { file: photo, caption: news });
    await t.app.settled();
    await t.tg.text(t.admin, "/outlets");
    await t.tg.press(t.admin, last(t, t.admin), B.newOutlet);
    await t.tg.text(t.admin, "/cancel");
    expect(said(t)).toBe(M.chooseCancel);
    expect(labels(last(t, t.admin))).toEqual([M.cancelButton(1), B.cancelOutlet]);
    await t.tg.press(t.admin, last(t, t.admin), B.cancelOutlet);
    expect(t.store.outletSession(t.admin.id)).toBeUndefined();
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });
});

describe("the buttons and the files of a session", () => {
  it("do not add what an older sample showed", async () => {
    const t = await sampled();
    const first = last(t, t.admin);
    const data = first.buttons.flat().find(({ label }) => label === B.approveOutlet)?.data ?? "";
    await t.tg.text(t.admin, "اجعل اللون المميز أحمر #C8102E");
    await quiet(t);
    expect(await t.tg.pressData(t.admin, first.id, data)).toBe(M.stale);
    expect(t.store.outlets()).toHaveLength(1);
  });

  it("are taken once, also when taking one broke halfway and Telegram delivers it again", async () => {
    const t = await begun();
    const save = t.store.saveOutletSession.bind(t.store);
    let broken = false;
    t.store.saveOutletSession = (...args) => {
      save(...args);
      if (broken) return;
      broken = true;
      throw new Error("disk full");
    };
    await t.tg.document(t.admin, files.logo);
    await t.tg.redeliver();
    expect(t.store.outletSession(t.admin.id)?.files.map(({ id }) => id)).toEqual(["f1"]);
    await quiet(t);
    expect(labels(last(t, t.admin))).toEqual([B.prepareOutlet, B.laterOutlet, B.cancel]);
  });

  it("leave an answer to a request's message to that request", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    await t.tg.photo(t.admin, { file: photo, caption: "نص الخبر" });
    await t.app.settled();
    const proposal = last(t, t.admin);
    await t.tg.pressData(t.admin, proposal.id, "o:new");
    await t.tg.text(t.admin, "اجعل العنوان أقصر", { replyTo: proposal.id });
    await t.app.settled();
    expect(t.claude.inputs("edit")).toHaveLength(1);
    expect(t.store.outletSession(t.admin.id)?.words).toEqual([]);
  });

  it("are shown after a restart that came before they were", async () => {
    const t = await begun();
    await t.tg.document(t.admin, files.logo);
    const next = await restarted(t);
    await quiet(next);
    expect(labels(last(next, next.admin))).toContain(B.prepareOutlet);
  });
});

describe("what a page cannot be added with", () => {
  it("is asked for: a name and a logo", async () => {
    const t = await begun();
    await t.tg.photo(t.admin, { file: photo });
    await quiet(t);
    t.claude.reply("outlet", identityAnswer({ name: "", logo: "" }));
    await t.tg.press(t.admin, last(t, t.admin), B.prepareOutlet);
    await t.app.settled();
    expect(labels(last(t, t.admin))).toEqual([B.laterOutlet, B.cancel]);
    expect(said(t)).toContain(M.outletLacks("name"));
    expect(said(t)).toContain(M.outletLacks("logo"));
    await t.tg.text(t.admin, "اعتمدها");
    await t.app.settled();
    expect(t.store.outlets()).toHaveLength(1);
  });

  it("is a name another page has", async () => {
    const t = await begun();
    addNorth(t.store);
    await t.tg.document(t.admin, files.logo);
    await quiet(t);
    t.claude.reply("outlet", identityAnswer({ logo: "f1" }));
    await t.tg.press(t.admin, last(t, t.admin), B.prepareOutlet);
    await t.app.settled();
    expect(said(t)).toContain(M.outletLacks("taken"));
    expect(labels(last(t, t.admin))).not.toContain(B.approveOutlet);
  });

  it("is looked at again when it is approved: another admin may have taken the name", async () => {
    const t = await sampled();
    const card = last(t, t.admin);
    addNorth(t.store);
    await t.tg.press(t.admin, card, B.approveOutlet);
    await t.app.settled();
    expect(said(t)).toContain(M.outletLacks("taken"));
    expect(t.store.outlets()).toHaveLength(2);
    expect(t.store.outletSession(t.admin.id)).toBeDefined();
  });
});

describe("files as people send them", () => {
  it("takes a logo that came as a photo, and says what it lacks", async () => {
    const t = await begun();
    t.renderer.kitOf("f1.jpg", { transparent: false });
    await t.tg.photo(t.admin, { file: photo, caption: "شعار الشمال بوست" });
    await quiet(t);
    t.claude.reply("outlet", identityAnswer({ logo: "f1" }));
    await t.tg.press(t.admin, last(t, t.admin), B.prepareOutlet);
    await t.app.settled();
    expect(said(t)).toContain(M.outletKitNotice({ code: "logo_solid" }));
    expect(labels(last(t, t.admin))).toContain(B.approveOutlet);
  });

  it("names a font that is none, and goes on without it", async () => {
    const t = await begun();
    t.renderer.kitOf("f2.ttf", { ok: false, message: "holds no typeface" } as never);
    await t.tg.document(t.admin, files.logo);
    await t.tg.document(t.admin, files.font);
    await quiet(t);
    t.claude.reply("outlet", identityAnswer({ logo: "f1", headingFont: "f2" }));
    await t.tg.press(t.admin, last(t, t.admin), B.prepareOutlet);
    await t.app.settled();
    expect(said(t)).toContain(M.outletKitNotice({ code: "font_broken", name: "North.ttf" }));
    expect(t.renderer.renders.at(-1)?.brand).not.toHaveProperty("fonts");
  });

  it("reads a document of the page's rules as words", async () => {
    const t = await begun();
    const rules = path.join(t.dataDir, "rules.txt");
    await writeFile(rules, "لا تستعمل كلمة كارثة");
    await t.tg.document(t.admin, { file: rules, mime: "text/plain", name: "قواعد.txt" });
    await quiet(t);
    await t.tg.press(t.admin, last(t, t.admin), B.prepareOutlet);
    await t.app.settled();
    expect(t.claude.inputs("outlet")[0]?.now).toEqual(["لا تستعمل كلمة كارثة"]);
  });

  it("turns away what is no part of an identity, and begins no request with it", async () => {
    const t = await begun();
    await t.tg.video(t.admin, { file: clip });
    expect(said(t)).toBe(M.outletFileUnknown);
    await t.tg.document(t.admin, { ...files.font, name: "fonts.zip", mime: "application/zip" });
    expect(said(t)).toBe(M.outletFileUnknown);
    await t.tg.document(t.admin, { ...files.logo, bytes: 80 * 1024 * 1024 });
    expect(said(t)).toBe(M.outletFileTooBig(20));
    expect(t.store.listJobs({})).toEqual([]);
    expect(t.store.outletSession(t.admin.id)?.files).toEqual([]);
  });

  it("says so when a file can no longer be fetched, and goes on with the rest", async () => {
    const t = await begun();
    await t.tg.document(t.admin, files.logo);
    const gone = path.join(t.dataDir, "gone.ttf");
    await writeFile(gone, "a font");
    await t.tg.document(t.admin, { ...files.font, file: gone });
    await rm(gone);
    await quiet(t);
    t.claude.reply("outlet", identityAnswer({ logo: "f1" }));
    await t.tg.press(t.admin, last(t, t.admin), B.prepareOutlet);
    await t.app.settled();
    expect(said(t)).toContain(M.outletKitNotice({ code: "file_lost", name: "North.ttf" }));
  });
});

describe("when something fails", () => {
  it("says that the sample could not be drawn, and keeps the session", async () => {
    const t = await begun();
    await t.tg.document(t.admin, files.logo);
    await quiet(t);
    t.renderer.throwNext(new Error("the browser is gone"));
    await t.tg.press(t.admin, last(t, t.admin), B.prepareOutlet);
    await t.app.settled();
    expect(said(t)).toBe(M.outletNotDrawn);
    expect(labels(last(t, t.admin))).toEqual([B.retry, B.cancel]);
    expect(t.logs.join("\n")).toContain("the browser is gone");
    // The model need not be asked again for what it has answered.
    await t.tg.press(t.admin, last(t, t.admin), B.retry);
    await t.app.settled();
    expect(t.claude.inputs("outlet")).toHaveLength(1);
    expect(labels(last(t, t.admin))).toContain(B.approveOutlet);
  });

  it("says that the model cannot be reached, and can be asked again", async () => {
    const t = await begun();
    await t.tg.text(t.admin, "الشمال بوست");
    await quiet(t);
    t.claude.fail("outlet", "unavailable");
    await t.tg.press(t.admin, last(t, t.admin), B.prepareOutlet);
    await t.app.settled();
    expect(said(t)).toBe(M.outletModelDown("Claude"));
    await t.tg.press(t.admin, last(t, t.admin), B.retry);
    await t.app.settled();
    expect(t.claude.inputs("outlet")[1]?.now).toEqual(["الشمال بوست"]);
    expect(t.renderer.renders).toHaveLength(1);
  });

  it("keeps what each answer of the model cost", async () => {
    const t = await sampled();
    expect(t.store.usageSince(0).reduce((sum, row) => sum + row.requests, 0)).toBe(1);
  });
});

describe("a session", () => {
  it("survives a restart with what it has, and its sample can be approved", async () => {
    const t = await sampled();
    const card = last(t, t.admin);
    const next = await restarted(t);
    await next.tg.press(next.admin, card, B.approveOutlet);
    await next.app.settled();
    expect(next.store.outlets()).toHaveLength(2);
  });

  it("goes on preparing what a restart cut off", async () => {
    const t = await begun();
    await t.tg.document(t.admin, files.logo);
    await quiet(t);
    const gate = t.claude.hold("outlet");
    await t.tg.press(t.admin, last(t, t.admin), B.prepareOutlet);
    await t.claude.held("outlet");
    onTestFinished(() => gate.release());
    const next = await restarted(t);
    await next.app.settled();
    expect(labels(last(next, next.admin))).toContain(B.approveOutlet);
  });

  it("fetches its files again when the folder is gone", async () => {
    const t = await sampled();
    await rm(folder(t), { recursive: true });
    await t.tg.press(t.admin, last(t, t.admin), B.approveOutlet);
    await t.app.settled();
    // What was shown can no longer be written down: it is prepared once more.
    expect(t.store.outlets()).toHaveLength(1);
    expect(labels(last(t, t.admin))).toContain(B.approveOutlet);
    await t.tg.press(t.admin, last(t, t.admin), B.approveOutlet);
    await t.app.settled();
    expect(t.store.outlets()).toHaveLength(2);
  });

  it("lets go of what is sent hours later, and can be taken up again", async () => {
    const t = await begun();
    await t.tg.document(t.admin, files.logo);
    await quiet(t);
    t.clock.advance(4 * 3_600_000);
    await t.tg.photo(t.admin, { file: photo, caption: "خبر جديد" });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ ownerId: t.admin.id });
    await t.tg.text(t.admin, "/outlets");
    await t.tg.press(t.admin, last(t, t.admin), B.resumeOutlet);
    await t.tg.photo(t.admin, { file: photo });
    await quiet(t);
    expect(t.store.outletSession(t.admin.id)?.files).toHaveLength(2);
    expect(t.store.getJob(2)).toBeUndefined();
  });

  it("is one at a time: a second page waits for the first", async () => {
    const t = await begun();
    await t.tg.document(t.admin, files.logo);
    await quiet(t);
    await t.tg.pressData(t.admin, last(t, t.admin).id, "o:new");
    expect(t.store.outletSession(t.admin.id)?.files).toHaveLength(1);
    expect(said(t)).toContain(M.outletUnfinished());
  });

  it("leaves a montage that was opened after it its files", async () => {
    const t = await begun({ env: ONE_SIZE });
    t.clock.advance(1000);
    await t.tg.text(t.admin, "/montage");
    await t.tg.video(t.admin, { file: clip });
    await t.tg.photo(t.admin, { file: photo });
    await quiet(t);
    expect(t.store.listMedia(1)).toHaveLength(2);
    expect(t.store.outletSession(t.admin.id)?.files).toEqual([]);
  });

  it("is an admin's own: an editor's files and the other admin's go where they went", async () => {
    const t = await begun();
    await t.tg.photo(t.editor, { file: photo, caption: "خبر" });
    await t.tg.photo(t.admin2, { file: photo, caption: "خبر" });
    await t.app.settled();
    expect(t.store.listJobs({})).toHaveLength(2);
  });
});

describe("changing a page", () => {
  it("keeps what was not named, and writes a new version of it", async () => {
    const t = await makeApp();
    const north = addNorth(t.store, { banned: ["كارثة"], signature: "الشمال" });
    await t.tg.text(t.admin, "/outlets");
    await t.tg.press(t.admin, last(t, t.admin), "الشمال بوست");
    await t.tg.press(t.admin, last(t, t.admin), B.editOutlet);
    expect(said(t)).toBe(M.outletOpened("الشمال بوست"));
    t.claude.reply("outlet", (input) => ({
      ...identityAnswer(),
      ...input.present,
      accent: "#C8102E",
      said: ["colors"],
    }));
    await t.tg.text(t.admin, "اللون المميز أحمر");
    await quiet(t);
    const [input] = t.claude.inputs("outlet");
    expect(input?.present).toMatchObject({
      name: "الشمال بوست",
      banned: ["كارثة"],
      logo: "k1",
      logoOnDark: "k2",
    });
    await t.tg.press(t.admin, last(t, t.admin), B.approveOutlet);
    await t.app.settled();
    expect(said(t)).toBe(M.outletChanged("الشمال بوست"));
    const changed = t.store.outlet(north.id);
    expect(changed).toMatchObject({ version: 2, profile: { banned: ["كارثة"], signature: "الشمال" } });
    expect(changed?.profile.colors.accent).toBe("#C8102E");
    expect(Object.keys(changed?.files ?? {}).sort()).toEqual(["logo-on-dark.png", "logo.png"]);
    expect(t.store.outlets()).toHaveLength(2);
  });

  it("changes the identity the bot came with too, which needs no logo", async () => {
    const t = await makeApp();
    const [own] = t.store.outlets();
    await t.tg.pressData(t.admin, 1, `o:edit:${own?.id}`);
    t.claude.reply("outlet", (input) => ({ ...identityAnswer(), ...input.present, signature: "فريقنا" }));
    await t.tg.text(t.admin, "أضف التوقيع: فريقنا");
    await quiet(t);
    // Nothing of its look is set, so nothing is laid over the brand that is there.
    expect(t.renderer.renders.at(-1)?.brand).toBeUndefined();
    await t.tg.press(t.admin, last(t, t.admin), B.approveOutlet);
    await t.app.settled();
    expect(t.store.outlet(own?.id ?? 0)?.profile).toMatchObject({
      signature: "فريقنا",
      logo: null,
      colors: {},
    });
  });

  it("says so when the page was deleted meanwhile", async () => {
    const t = await makeApp();
    const north = addNorth(t.store);
    await t.tg.pressData(t.admin, 1, `o:edit:${north.id}`);
    await t.tg.text(t.admin, "غيّر الاسم");
    await quiet(t);
    t.store.deleteOutlet(north.id, t.clock.now());
    await t.tg.press(t.admin, last(t, t.admin), B.approveOutlet);
    await t.app.settled();
    expect(said(t)).toBe(M.outletGone);
    expect(t.store.outletSession(t.admin.id)).toBeUndefined();
  });
});
