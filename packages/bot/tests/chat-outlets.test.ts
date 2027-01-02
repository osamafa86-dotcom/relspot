import { describe, expect, it } from "vitest";
import { type ChatState, chatState } from "../src/chat/state.ts";
import { ClaudeError } from "../src/claude/client.ts";
import type { ChatInput } from "../src/claude/prompts.ts";
import type { Draft } from "../src/claude/schemas.ts";
import { B, M } from "../src/messages.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import { run, say } from "./helpers/chat.ts";
import type { FakeUser } from "./helpers/fake-telegram.ts";
import { labels, last, ONE_SIZE, previewed, usualDraft } from "./helpers/flow.ts";
import { GROUP_ID, linkedGroup } from "./helpers/group.ts";
import { addNorth, identityAnswer, northAndSouth } from "./helpers/outlets.ts";
import { photo, tiny } from "./helpers/paths.ts";

const CHAT = { ...ONE_SIZE, RELSPOT_CHAT: "on" };
const state = (t: TestApp, by: FakeUser = t.editor, chatId = by.id): ChatState =>
  chatState({ ...t, drive: undefined }, t.app.engine, {
    chatId,
    by: by.id,
    voice: false,
    workshop: t.app.workshop,
  });
const outletsOf = (t: TestApp): (string | undefined)[] =>
  t.store
    .listJobs({})
    .sort((a, b) => a.id - b.id)
    .map(({ outletId }) => (outletId === null ? undefined : t.store.outlet(outletId)?.profile.name));
const texts = (t: TestApp, user: FakeUser = t.editor): string[] =>
  t.tg.to(user.id).map((message) => message.text ?? "");
async function quiet(t: TestApp): Promise<void> {
  t.clock.advance(t.config.albumWaitMs);
  await t.app.settled();
}

const quote: Draft = {
  ...usualDraft,
  templateId: "quote",
  fields: [
    { key: "quote", value: "المدينة تستحق أفضل" },
    { key: "speaker", value: "رئيس البلدية" },
  ],
};

/** The bot with two pages, and a request of the editor's for the north at its preview. */
async function atPreview(env: Record<string, string> = ONE_SIZE): Promise<TestApp> {
  const t = await makeApp({ env });
  const { north } = northAndSouth(t.store);
  t.claude.reply("outlets", { outlets: [north.id] });
  await t.tg.photo(t.editor, { file: photo, caption: "خبر لصفحة الشمال" });
  await t.app.settled();
  await t.tg.press(t.editor, last(t, t.editor), B.go);
  await t.app.settled();
  return t;
}

describe("what a conversation knows of the pages", () => {
  it("is each with what it holds to, and nothing that is not set", async () => {
    const t = await makeApp();
    northAndSouth(t.store, {
      north: {
        language: "ar",
        banned: ["عاجل"],
        headlineMax: 50,
        sizes: ["9:16"],
        style: "قصير".repeat(200),
      },
    });
    const [south, north] = state(t).outlets;
    expect(north).toMatchObject({
      name: "الشمال بوست",
      aliases: ["الشمال", "North Post"],
      language: "ar",
      banned: ["عاجل"],
      headlineMax: 50,
      sizes: ["9:16"],
    });
    expect(north?.style?.length).toBeLessThan(400);
    expect(south).toEqual({
      name: "الجنوب",
      aliases: ["South"],
      colors: { primary: "#2B0606", accent: "#C8102E" },
    });
  });

  it("is which page a request is for, where there are several", async () => {
    const t = await atPreview();
    expect(state(t).requests[0]).toMatchObject({ outlet: "الشمال بوست" });
    expect(state(t).requests[0]?.can).toContain("outlet");
    const one = await previewed({ env: ONE_SIZE });
    expect(state(one).requests[0]).not.toHaveProperty("outlet");
    expect(state(one).requests[0]?.can).not.toContain("outlet");
  });

  it("is the page a group belongs to", async () => {
    const t = await makeApp();
    const { south } = northAndSouth(t.store);
    linkedGroup(t);
    expect(state(t, t.editor, GROUP_ID).group).not.toHaveProperty("outlet");
    for (const link of t.store.groups()) t.store.linkGroup({ ...link, outletId: south.id });
    expect(state(t, t.editor, GROUP_ID).group).toMatchObject({ outlet: "الجنوب" });
  });

  it("is that the bot asked which one, and waits for the answer", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    northAndSouth(t.store);
    await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
    await t.app.settled();
    expect(state(t).waitingFor).toEqual({ what: "outlet", jobId: 1 });
    expect(state(t).requests[0]?.can).toEqual(["outlet", "cancel"]);
  });
});

describe("the page a request is made for, said in a conversation", () => {
  it("goes with a post made of words alone, without another question to a model", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    northAndSouth(t.store);
    t.tg.open(t.editor);
    t.claude.reply("understand", quote);
    const done = await run(t, { do: "create", text: "نص الخبر", outlets: ["الجنوب"] });
    expect(done).toMatchObject({ done: true, jobId: 1 });
    await t.app.settled();
    expect(outletsOf(t)).toEqual(["الجنوب"]);
    expect(t.claude.inputs("outlets")).toEqual([]);
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });

  it("is taken in any of its names and spellings", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    northAndSouth(t.store);
    await run(t, { do: "create", text: "نص الخبر", outlets: ["north post"] });
    await t.app.settled();
    expect(outletsOf(t)).toEqual(["الشمال بوست"]);
  });

  it("goes with the text of a waiting picture, and makes a request for each of two", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    northAndSouth(t.store);
    await t.tg.photo(t.editor, { file: photo });
    await run(t, { do: "start", outlets: ["الجنوب", "الشمال بوست"] }, { said: "نص الخبر للصفحتين" });
    await t.app.settled();
    expect(outletsOf(t).sort()).toEqual(["الجنوب", "الشمال بوست"]);
    expect(t.claude.inputs("outlets")).toEqual([]);
  });

  it("can be said before the text has come", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    northAndSouth(t.store);
    await t.tg.photo(t.editor, { file: photo });
    expect(state(t).requests[0]?.can).toContain("outlet");
    expect(await run(t, { do: "outlet", jobId: 1, outlets: ["الشمال بوست"] })).toMatchObject({ done: true });
    await run(t, { do: "outlet", jobId: 1, outlets: ["الجنوب"] });
    expect(t.store.getJob(1)?.state).toBe("collecting");
    expect(state(t).requests[0]).toMatchObject({ outlet: "الجنوب" });
    await t.tg.text(t.editor, "نص الخبر");
    await t.app.settled();
    expect(outletsOf(t)).toEqual(["الجنوب"]);
  });

  it("goes with a montage that is opened", async () => {
    const t = await makeApp();
    northAndSouth(t.store);
    t.tg.open(t.editor);
    expect(await run(t, { do: "montage", outlets: ["الجنوب"] })).toMatchObject({ done: true });
    expect(state(t).requests[0]).toMatchObject({ outlet: "الجنوب" });
  });

  it("answers the bot's question, with what else was said", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    northAndSouth(t.store);
    await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
    await t.app.settled();
    const done = await run(
      t,
      { do: "outlet", jobId: 1, outlets: ["الجنوب"] },
      { said: "للجنوب وخلي العنوان قصير" },
    );
    expect(done.done).toBe(true);
    await t.app.settled();
    expect(outletsOf(t)).toEqual(["الجنوب"]);
    expect(JSON.stringify(t.claude.inputs("understand")[0])).toContain("وخلي العنوان قصير");
  });

  it("is changed at a preview, which is drawn anew", async () => {
    const t = await atPreview();
    const done = await run(t, { do: "outlet", jobId: 1, outlets: ["الجنوب"] });
    expect(done).toMatchObject({ done: true, jobId: 1 });
    await t.app.settled();
    expect(outletsOf(t)).toEqual(["الجنوب"]);
  });

  it("is taken again as it is now, when the page was changed since", async () => {
    const t = await atPreview();
    const north = t.store.outlet(t.store.getJob(1)?.outletId ?? 0);
    if (north === undefined) throw new Error("no outlet");
    t.store.changeOutlet(north.id, { profile: north.profile, files: north.files, by: t.admin.id }, 1);
    const done = await run(t, { do: "outlet", jobId: 1, outlets: ["الشمال"] });
    expect(done.done).toBe(true);
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ outletId: north.id, outletVersion: north.version + 1 });
  });

  it("is that of the request made just before it, when it names none", async () => {
    const t = await makeApp({ env: CHAT });
    northAndSouth(t.store);
    t.claude.reply("understand", quote, quote);
    t.claude.reply(
      "chat",
      say("للجنوب.", { do: "create", text: "نص الخبر" }, { do: "outlet", outlets: ["الجنوب"] }),
    );
    await t.tg.text(t.editor, "اعمله للجنوب: نص الخبر");
    await t.app.settled();
    expect(outletsOf(t)).toEqual(["الجنوب"]);
  });

  it("makes a request beside one that is delivered", async () => {
    const t = await atPreview();
    await t.tg.press(t.editor, last(t, t.editor), B.approve);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("delivered");
    const done = await run(t, { do: "outlet", jobId: 1, outlets: ["الجنوب"] });
    expect(done.done).toBe(true);
    expect(done.result).toContain("beside");
    await t.app.settled();
    expect(outletsOf(t)).toEqual(["الشمال بوست", "الجنوب"]);
  });

  it("is turned away when there is no such page, when none is named, and when it is that already", async () => {
    const t = await atPreview();
    const before = JSON.stringify(t.store.getJob(1));
    const unknown = await run(t, { do: "outlet", jobId: 1, outlets: ["الشرق"] });
    expect(unknown.done).toBe(false);
    expect(unknown.result).toContain("الجنوب");
    expect((await run(t, { do: "outlet", jobId: 1 })).done).toBe(false);
    expect((await run(t, { do: "outlet", jobId: 1, outlets: ["الشمال"] })).result).toContain("already");
    expect(JSON.stringify(t.store.getJob(1))).toBe(before);
    expect((await run(t, { do: "create", text: "خبر", outlets: ["الشرق"] })).done).toBe(false);
    expect(t.store.listJobs({})).toHaveLength(1);
  });
});

describe("a page added in a conversation", () => {
  const files = { logo: { file: tiny, mime: "image/png", name: "logo.png" } };

  it("is opened, told of, drawn and approved by words", async () => {
    const t = await makeApp({ env: CHAT });
    const shownTo = (input: ChatInput | undefined) => (input?.state as ChatState | undefined)?.workshop;
    t.claude.reply("chat", say("يلا نبدأ.", { do: "outlet_open" }, { do: "outlet_tell" }));
    await t.tg.text(t.admin, "بدي أضيف صفحة الشمال بوست، كلها بالعربية");
    await t.app.settled();
    expect(t.store.outletSession(t.admin.id)?.words).toEqual([
      { text: "بدي أضيف صفحة الشمال بوست، كلها بالعربية" },
    ]);
    await t.tg.document(t.admin, files.logo);
    await quiet(t);

    t.claude.reply("outlet", identityAnswer({ logo: "f1" }));
    t.claude.reply("chat", say("", { do: "outlet_prepare" }));
    await t.tg.text(t.admin, "تمام، ورجيني كيف بتطلع");
    await t.app.settled();
    expect(shownTo(t.claude.inputs("chat").at(-1))).toMatchObject({
      outlet: null,
      live: true,
      material: { pictures: 1, fonts: [], documents: 0, words: 1 },
      can: ["outlet_tell", "outlet_prepare", "outlet_later", "outlet_cancel"],
    });
    expect(labels(last(t, t.admin))).toContain(B.approveOutlet);

    t.claude.reply("chat", say("", { do: "outlet_approve" }));
    await t.tg.text(t.admin, "حلوة، اعتمدها");
    await t.app.settled();
    expect(shownTo(t.claude.inputs("chat").at(-1))).toMatchObject({
      identity: { name: "الشمال بوست", language: "ar" },
      can: ["outlet_tell", "outlet_approve", "outlet_later", "outlet_cancel"],
    });
    expect(t.store.outlets().map(({ profile }) => profile.name)).toContain("الشمال بوست");
    expect(texts(t, t.admin)).toContain(M.outletAdded("الشمال بوست"));
  });

  it("is changed from the page it is, and given up by words", async () => {
    const t = await makeApp();
    addNorth(t.store);
    expect(await run(t, { do: "outlet_open", outlets: ["الشمال"] }, { as: t.admin })).toMatchObject({
      done: true,
    });
    expect(state(t, t.admin).workshop).toMatchObject({ outlet: "الشمال بوست" });
    // A word about it may come along; another page has to wait.
    await run(t, { do: "outlet_tell" }, { as: t.admin, said: "غيّر اللون" });
    expect((await run(t, { do: "outlet_open" }, { as: t.admin })).done).toBe(false);
    expect((await run(t, { do: "outlet_open", outlets: ["الشمال"] }, { as: t.admin })).done).toBe(true);
    // Put aside, it waits with what it has, and what comes next is not for it.
    expect((await run(t, { do: "outlet_later" }, { as: t.admin })).done).toBe(true);
    expect(texts(t, t.admin).at(-1)).toBe(M.outletAside);
    expect(state(t, t.admin).workshop).toMatchObject({ live: false, material: { words: 1 } });
    expect(state(t, t.admin).workshop?.can).not.toContain("outlet_later");
    expect((await run(t, { do: "outlet_open", outlets: ["الشمال"] }, { as: t.admin })).done).toBe(true);
    expect(state(t, t.admin).workshop).toMatchObject({ live: true });
    expect((await run(t, { do: "outlet_cancel" }, { as: t.admin })).done).toBe(true);
    expect(state(t, t.admin)).not.toHaveProperty("workshop");
    expect((await run(t, { do: "outlet_cancel" }, { as: t.admin })).done).toBe(false);
  });

  it("is taken up again by words when it is a new one that was put aside", async () => {
    const t = await makeApp();
    await run(t, { do: "outlet_open" }, { as: t.admin });
    await run(t, { do: "outlet_tell" }, { as: t.admin, said: "اسمها الشمال بوست" });
    await run(t, { do: "outlet_later" }, { as: t.admin });
    const again = await run(t, { do: "outlet_open" }, { as: t.admin });
    expect(again).toMatchObject({ done: true });
    expect(again.result).toContain("not finished");
    expect(state(t, t.admin).workshop).toMatchObject({ outlet: null, live: true, material: { words: 1 } });
  });

  it("is approved only as the admin had it before them when they wrote", async () => {
    const t = await makeApp({ env: CHAT });
    t.claude.reply("chat", say("", { do: "outlet_open" }, { do: "outlet_tell" }, { do: "outlet_prepare" }));
    await t.tg.text(t.admin, "صفحة اسمها الشمال بوست");
    await t.app.settled();
    await t.tg.document(t.admin, files.logo);
    t.claude.reply("outlet", identityAnswer({ logo: "f1" }));
    await quiet(t);
    expect(labels(last(t, t.admin))).toContain(B.approveOutlet);
    const seen = await run(t, { do: "outlet_approve" }, { as: t.admin });
    expect(seen.done).toBe(false);
    expect(t.store.outlets()).toHaveLength(1);
    const rev = t.store.outletSession(t.admin.id)?.rev ?? -1;
    const older = await run(t, { do: "outlet_approve" }, { as: t.admin, sample: rev - 1 });
    expect(older.result).toContain("after the person wrote");
    expect((await run(t, { do: "outlet_approve" }, { as: t.admin, sample: rev })).done).toBe(true);
    expect(t.store.outlets()).toHaveLength(2);
  });

  it("is the admins' alone, in their own chat", async () => {
    const t = await makeApp();
    for (const act of [
      "outlet_open",
      "outlet_tell",
      "outlet_prepare",
      "outlet_approve",
      "outlet_later",
      "outlet_cancel",
    ] as const) {
      expect((await run(t, { do: act })).result).toContain("admin");
      expect((await run(t, { do: act }, { as: t.admin, chatId: GROUP_ID })).result).toContain("private chat");
    }
    expect(t.store.outletSession(t.editor.id)).toBeUndefined();
    expect(t.store.outletSession(t.admin.id)).toBeUndefined();
    // And what an admin is at is not told where others read along.
    linkedGroup(t);
    await run(t, { do: "outlet_open" }, { as: t.admin });
    expect(state(t, t.admin)).toHaveProperty("workshop");
    expect(state(t, t.admin, GROUP_ID)).not.toHaveProperty("workshop");
  });

  it("leaves words that are for something else to the conversation", async () => {
    const t = await makeApp({ env: CHAT });
    await run(t, { do: "outlet_open" }, { as: t.admin });
    t.claude.reply("chat", say("عندك طلب واحد قيد العمل."));
    await t.tg.text(t.admin, "شو صار بطلب سلمى؟");
    await t.app.settled();
    expect(t.store.outletSession(t.admin.id)?.words).toEqual([]);
    expect(texts(t, t.admin).at(-1)).toBe("عندك طلب واحد قيد العمل.");
  });

  it("takes words as they are when the conversation's model cannot be asked", async () => {
    const t = await makeApp({ env: CHAT });
    await run(t, { do: "outlet_open" }, { as: t.admin });
    t.claude.reply("chat", new ClaudeError("unavailable", "down", []));
    await t.tg.text(t.admin, "اسمها الشمال بوست");
    await t.app.settled();
    expect(t.store.outletSession(t.admin.id)?.words).toEqual([{ text: "اسمها الشمال بوست" }]);
  });

  it("does not open links: it says so, also while there is a conversation", async () => {
    const t = await makeApp({ env: CHAT });
    await run(t, { do: "outlet_open" }, { as: t.admin });
    await t.tg.text(t.admin, "https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz");
    await t.app.settled();
    expect(texts(t, t.admin)).toContain(M.outletNoLinks);
    expect(t.claude.inputs("chat")).toEqual([]);
    expect(t.store.listJobs({})).toEqual([]);
  });
});
