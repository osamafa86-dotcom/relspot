import { describe, expect, it } from "vitest";
import { callsBot, withoutCall } from "../src/groups.ts";
import { B, M } from "../src/messages.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import type { FakeGroup } from "./helpers/fake-telegram.ts";
import { labels, last, now } from "./helpers/flow.ts";
import { GROUP_ID, huda, lastIn, linkedGroup, salem } from "./helpers/group.ts";
import { photo } from "./helpers/paths.ts";

const news = (extra: Partial<FakeGroup> = {}): FakeGroup => ({ id: GROUP_ID, title: "أخبار", ...extra });
const nameOf = (t: TestApp, id: string): string =>
  t.renderer.templates().find((template) => template.manifest.id === id)?.manifest.name ?? "";
/** Nothing is left of what a stranger's group did. */
function untouched(t: TestApp): void {
  expect(t.store.getUser(salem.id)).toBeUndefined();
  expect(t.store.personName(salem.id)).toBeUndefined();
  expect(t.store.listJobs({})).toEqual([]);
  expect(t.tg.to(t.admin.id)).toEqual([]);
}

describe("adding the bot to a group", () => {
  it("offers every style when an admin of the bot added it", async () => {
    const t = await makeApp();
    const group = news();
    await t.tg.place(t.admin, group, "administrator");
    const offer = lastIn(t, group);
    expect(offer.text).toBe(M.groupChoose({ topic: false }));
    expect(labels(offer)).toEqual([
      ...t.renderer.templates().map((template) => template.manifest.name),
      B.anyTemplate,
    ]);
  });

  it("says once who can link it when someone else added it, and nothing after that", async () => {
    const t = await makeApp();
    const group = news();
    await t.tg.place(salem, group, "administrator");
    expect(t.tg.to(group.id).map((m) => m.text)).toEqual([M.groupNeedsAdmin]);
    await t.tg.text(salem, "مرحبا يا بوت", { chat: group });
    await t.tg.photo(salem, { chat: group, file: photo, caption: "خبر" });
    await t.tg.text(salem, "/status", { chat: group });
    await t.tg.text(salem, "وهذه؟", { chat: group, replyTo: lastIn(t, group).id });
    await t.app.settled();
    expect(t.tg.to(group.id)).toHaveLength(1);
    untouched(t);
  });

  it("says nothing of it in a private chat, where people block the bot and come back", async () => {
    const t = await makeApp();
    await t.app.bot.handleUpdate({
      update_id: 1,
      my_chat_member: {
        chat: { id: salem.id, type: "private", first_name: salem.first_name },
        from: { id: salem.id, is_bot: false, first_name: salem.first_name },
        date: 1,
        old_chat_member: { status: "kicked", user: t.tg.botInfo, until_date: 0 },
        new_chat_member: { status: "member", user: t.tg.botInfo },
      },
    } as never);
    untouched(t);
  });
});

describe("/link", () => {
  it("offers the styles to an admin of the bot, as a reply", async () => {
    const t = await makeApp();
    const group = news();
    const asked = await t.tg.text(t.admin, "/link", { chat: group });
    expect(lastIn(t, group)).toMatchObject({ text: M.groupChoose({ topic: false }), replyTo: asked });
    await t.tg.text(t.admin, `/link@${t.tg.botInfo.username}`, { chat: group });
    expect(t.tg.to(group.id)).toHaveLength(2);
    await t.tg.text(t.admin, "/link@another_bot", { chat: group });
    expect(t.tg.to(group.id)).toHaveLength(2);
  });

  it("is for the bot's admins, and an administrator who hides cannot be told to be one", async () => {
    const t = await makeApp();
    const group = news();
    await t.tg.text(salem, "/link", { chat: group });
    expect(lastIn(t, group).text).toBe(M.adminsOnly);
    await t.tg.text(t.admin, "/link", { chat: group, anonymous: true });
    expect(lastIn(t, group).text).toBe(M.linkNotAnonymous);
    untouched(t);
  });

  it("is written in the group itself", async () => {
    const t = await makeApp();
    await t.tg.text(t.admin, "/link");
    expect(last(t, t.admin).text).toBe(M.linkInGroup);
  });
});

describe("choosing the style", () => {
  it("links the group, and the offer becomes the word of it", async () => {
    const t = await makeApp();
    const group = news();
    await t.tg.place(t.admin, group, "administrator");
    const offer = lastIn(t, group);
    expect(await t.tg.press(salem, offer, nameOf(t, "news"))).toBe(M.adminsOnly);
    expect(t.store.groups()).toEqual([]);
    expect(await t.tg.press(t.admin, offer, nameOf(t, "news"))).toBeUndefined();
    expect(t.store.groups()).toEqual([
      {
        chatId: group.id,
        threadId: 0,
        templateId: "news",
        title: "أخبار",
        topic: null,
        linkedBy: t.admin.id,
        linkedAt: t.clock.now(),
      },
    ]);
    const said = now(t, offer);
    expect(said.buttons).toEqual([]);
    expect(said.text).toBe(
      M.groupLinked({ topic: false, style: nameOf(t, "news"), username: "relspot_test_bot" }),
    );
    expect(said.text).not.toContain(M.groupMakeAdmin);
  });

  it("can leave the choice to the bot", async () => {
    const t = await makeApp();
    const group = news();
    await t.tg.place(t.admin, group, "administrator");
    await t.tg.press(t.admin, lastIn(t, group), B.anyTemplate);
    expect(t.store.groups()).toMatchObject([{ templateId: null }]);
    expect(lastIn(t, group).text).toContain(M.anyStyle);
  });

  it("says what is missing: the bot is no administrator, or the group is open to anyone", async () => {
    const t = await makeApp();
    const closed = news();
    await t.tg.place(t.admin, closed, "member");
    await t.tg.press(t.admin, lastIn(t, closed), nameOf(t, "news"));
    expect(lastIn(t, closed).text).toContain(M.groupMakeAdmin);
    expect(lastIn(t, closed).text).not.toContain(M.groupPublic);
    const open = news({ id: -1002000, username: "newsroom" });
    await t.tg.place(t.admin, open, "administrator");
    await t.tg.press(t.admin, lastIn(t, open), nameOf(t, "news"));
    expect(lastIn(t, open).text).toContain(M.groupPublic);
  });

  it("refuses a style that is no longer there", async () => {
    const t = await makeApp();
    const group = news();
    await t.tg.place(t.admin, group, "administrator");
    expect(await t.tg.pressData(t.admin, lastIn(t, group).id, "g:0:set:team-9", group.id)).toBe(M.stale);
    expect(t.store.groups()).toEqual([]);
  });

  it("links one topic when it is asked for there, and the thread of a reply is no topic", async () => {
    const t = await makeApp();
    const group = news({ forum: true });
    await t.tg.text(t.admin, "/link", { chat: group, threadId: 7 });
    const offer = lastIn(t, group);
    expect(offer).toMatchObject({ threadId: 7, text: M.groupChoose({ topic: true }) });
    await t.tg.press(t.admin, offer, nameOf(t, "quote"));
    // The topic is known by the name Telegram gave with the first message in it.
    expect(t.store.groups()).toMatchObject([{ threadId: 7, templateId: "quote", topic: "موضوع 7" }]);

    const flat = news({ id: -1003000 });
    const earlier = await t.tg.text(t.admin, "شيء", { chat: flat });
    await t.tg.text(t.admin, "/link", { chat: flat, replyTo: earlier });
    await t.tg.press(t.admin, lastIn(t, flat), nameOf(t, "news"));
    expect(t.store.groupOf({ chatId: flat.id, threadId: 0 })).toMatchObject({ threadId: 0 });
  });

  it("can be changed and taken back with the same command", async () => {
    const t = await makeApp();
    const group = linkedGroup(t);
    await t.tg.text(t.admin, "/link", { chat: group });
    const offer = lastIn(t, group);
    expect(offer.text).toBe(M.groupChoose({ topic: false, current: nameOf(t, "news") }));
    expect(labels(offer).at(-1)).toBe(B.unlink);
    await t.tg.press(t.admin, offer, nameOf(t, "frame"));
    expect(t.store.groups()).toMatchObject([{ templateId: "frame" }]);
    await t.tg.text(t.admin, "/link", { chat: group });
    await t.tg.press(t.admin, lastIn(t, group), B.unlink);
    expect(t.store.groups()).toEqual([]);
    expect(lastIn(t, group)).toMatchObject({ text: M.groupUnlinked(), buttons: [] });
    // A button of the time before says so, and does nothing.
    expect(await t.tg.pressData(salem, lastIn(t, group).id, "j:1:ok:1", group.id)).toBe(M.groupNotLinked);
    untouched(t);
  });

  it("a topic whose own link is taken back follows the group's", async () => {
    const t = await makeApp();
    const group = linkedGroup(t, { group: { forum: true } });
    linkedGroup(t, { threadId: 7, templateId: "quote" });
    await t.tg.text(t.admin, "/link", { chat: group, threadId: 7 });
    await t.tg.press(t.admin, lastIn(t, group), B.unlink);
    expect(lastIn(t, group).text).toBe(M.groupUnlinked({ follows: nameOf(t, "news") }));
    expect(t.store.groups()).toMatchObject([{ threadId: 0 }]);
  });
});

describe("the bot's place in a linked group", () => {
  it("tells that it sees everything once it is an administrator, and that it does not when it is not", async () => {
    const t = await makeApp();
    const group = news();
    await t.tg.place(t.admin, group, "member");
    await t.tg.press(t.admin, lastIn(t, group), nameOf(t, "news"));
    await t.tg.place(salem, group, "administrator");
    expect(lastIn(t, group).text).toBe(M.groupSeesAll);
    await t.tg.place(salem, group, "member");
    expect(lastIn(t, group).text).toBe(M.groupMakeAdmin);
  });

  it("loses the link when it is put out", async () => {
    const t = await makeApp();
    const group = linkedGroup(t);
    linkedGroup(t, { threadId: 7 });
    await t.tg.place(salem, group, "kicked");
    expect(t.store.groups()).toEqual([]);
    expect(t.tg.to(group.id)).toEqual([]);
  });

  it("knows the group by its new name", async () => {
    const t = await makeApp();
    const group = linkedGroup(t);
    await t.tg.rename(salem, group, "عاجل");
    expect(t.store.groups()).toMatchObject([{ title: "عاجل" }]);
    expect(t.tg.to(group.id)).toEqual([]);
  });
});

describe("side talk in a linked group", () => {
  it("leaves nothing behind: no answer, no name, no line in the log", async () => {
    const t = await makeApp({ env: { RELSPOT_CHAT: "on" } });
    const group = linkedGroup(t);
    const logged = t.logs.length;
    const first = await t.tg.text(salem, "شفتوا المباراة أمس؟", { chat: group });
    await t.tg.text(huda, "أي والله", { chat: group, replyTo: first });
    await t.tg.text(salem, "البوت هذا حلو", { chat: group });
    await t.tg.text(salem, "/start@another_bot", { chat: group });
    await t.tg.voice(salem, { chat: group });
    await t.tg.message(salem, { sticker: { file_id: "s", file_unique_id: "s" } }, { chat: group });
    await t.app.settled();
    expect(t.tg.to(group.id)).toEqual([]);
    expect(t.claude.calls).toEqual([]);
    expect(t.logs.slice(logged)).toEqual([]);
    expect(t.store.turns({ chatId: group.id, threadId: 0 }, 10)).toEqual([]);
    untouched(t);
  });
});

describe("/groups", () => {
  it("lists the linked groups to an admin in private, each with a way to unlink it", async () => {
    const t = await makeApp();
    await t.tg.text(t.admin, "/groups");
    expect(last(t, t.admin).text).toBe(M.noGroups);
    const group = linkedGroup(t);
    linkedGroup(t, { threadId: 7, templateId: null });
    await t.tg.text(t.admin, "/groups");
    const list = last(t, t.admin);
    expect(list.text).toContain(`«${nameOf(t, "news")}»`);
    expect(list.text).toContain(M.anyStyle);
    expect(list.buttons).toHaveLength(2);
    await t.tg.press(t.admin, list, M.unlinkButton("أخبار"));
    expect(t.store.groups()).toMatchObject([{ threadId: 7 }]);
    expect(now(t, list).buttons).toHaveLength(1);
    // The people of the group are not left to wonder.
    expect(lastIn(t, group).text).toBe(M.groupUnlinked());
  });

  it("is for admins: an editor gets the help, a stranger the apology", async () => {
    const t = await makeApp();
    linkedGroup(t);
    await t.tg.text(t.editor, "/groups");
    expect(last(t).text).toBe(M.help);
    await t.tg.text(t.stranger, "/groups");
    expect(last(t, t.stranger).text).toBe(M.notAllowed);
    expect(await t.tg.pressData(t.editor, 1, `gx:${GROUP_ID}:0`)).toBe(M.stale);
    expect(t.store.groups()).toHaveLength(1);
  });
});

describe("who a message is for", () => {
  const me = { id: 7, username: "relspot_test_bot" };
  const names = ["يا بوت"];
  const said = (text: string, extra: Record<string, unknown> = {}): never =>
    ({ message_id: 1, date: 1, chat: { id: -1, type: "supergroup" }, text, ...extra }) as never;

  it("is the bot when it is named, however it is named", () => {
    for (const text of [
      "@relspot_test_bot كبّر العنوان",
      "كبّر العنوان @Relspot_Test_Bot",
      "يا بوت كبّر العنوان",
      "طيب يا  بوت، كبّره",
    ]) {
      expect(callsBot(said(text), me, names), text).toBe(true);
    }
    for (const text of ["@relspot_test_bot2 مرحبا", "البوت حلو", "يا بوتات", "mail@relspot_test_bot.com"]) {
      expect(callsBot(said(text), me, names), text).toBe(false);
    }
    expect(callsBot(said("", { text: undefined, caption: "يا بوت خبر" }), me, names)).toBe(true);
  });

  it("is the bot when it replies to the bot, and not when it only stands in a topic the bot opened", () => {
    const from = { id: 7, is_bot: true, first_name: "Relspot" };
    expect(callsBot(said("تمام", { reply_to_message: { message_id: 3, from } }), me, names)).toBe(true);
    expect(
      callsBot(
        said("تمام", { reply_to_message: { message_id: 3, from, forum_topic_created: { name: "x" } } }),
        me,
        names,
      ),
    ).toBe(false);
    expect(callsBot(said("تمام", { reply_to_message: { message_id: 3, from: { id: 9 } } }), me, names)).toBe(
      false,
    );
  });

  it("the call is no part of what is said", () => {
    expect(withoutCall("@relspot_test_bot كبّر العنوان", me.username, names)).toBe("كبّر العنوان");
    expect(withoutCall("يا بوت، كبّر العنوان", me.username, names)).toBe("كبّر العنوان");
    expect(withoutCall("كبّر العنوان يا بوت", me.username, names)).toBe("كبّر العنوان");
    expect(withoutCall("سطر\n@relspot_test_bot\nسطر", me.username, names)).toBe("سطر\n\nسطر");
    // Nothing but the call: it stays, as all there is.
    expect(withoutCall("@relspot_test_bot", me.username, names)).toBe("@relspot_test_bot");
    expect(withoutCall("نص عادي", me.username, names)).toBe("نص عادي");
  });
});
