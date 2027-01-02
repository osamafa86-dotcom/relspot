import { describe, expect, it } from "vitest";
import { GROUP_COMMANDS } from "../src/commands.ts";
import { B, M } from "../src/messages.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import type { FakeGroup, FakeUser, Sent } from "./helpers/fake-telegram.ts";
import { datas, labels, last, ONE_SIZE } from "./helpers/flow.ts";
import { huda, lastIn, linkedGroup, salem } from "./helpers/group.ts";
import { photo } from "./helpers/paths.ts";

/** What someone writes in the group, and what the bot says there after it. */
async function command(
  t: TestApp,
  group: FakeGroup,
  text: string,
  by: FakeUser = salem,
  threadId?: number,
): Promise<Sent & { asked: number }> {
  const asked = await t.tg.text(by, text, { chat: group, ...(threadId === undefined ? {} : { threadId }) });
  await t.app.settled();
  return { ...lastIn(t, group), asked };
}
/** A request with its preview, made in the group by this person. */
async function requested(t: TestApp, group: FakeGroup, by: FakeUser, threadId?: number): Promise<void> {
  await t.tg.photo(by, {
    chat: group,
    file: photo,
    caption: "نص الخبر",
    ...(threadId === undefined ? {} : { threadId }),
  });
  await t.app.settled();
}
const lines = (message: Sent): string[] => message.text?.split("\n") ?? [];

/** سالم asked for #1 in the group and هدى for #2; the editor asked for #3 there and for #4 alone with the bot. */
async function busy(): Promise<TestApp & { group: FakeGroup }> {
  const t = await makeApp({ env: ONE_SIZE });
  const group = linkedGroup(t);
  await requested(t, group, salem);
  await requested(t, group, huda);
  await requested(t, group, t.editor);
  await t.tg.photo(t.editor, { file: photo, caption: "خبر خاص" });
  await t.app.settled();
  return { ...t, group };
}

describe("/status in a group", () => {
  it("shows every request of the place with its owner, and none from elsewhere, to anyone there", async () => {
    const t = await busy();
    const status = await command(t, t.group, "/status", huda);
    expect(lines(status)).toEqual([
      M.statusHead,
      `#1 · سالم · ${M.state.preview_ready}`,
      `#2 · هدى · ${M.state.preview_ready}`,
      `#3 · سلمى · ${M.state.preview_ready}`,
    ]);
    expect(status.replyTo).toBe(status.asked);
    // An admin of the bot sees no more in a group than the others do.
    expect(lines(await command(t, t.group, "/status", t.admin))).toHaveLength(4);
  });

  it("speaks of the topic it is asked in", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t, { threadId: 7 });
    linkedGroup(t, { threadId: 8 });
    await requested(t, group, salem, 7);
    await requested(t, group, huda, 8);
    expect(lines(await command(t, group, "/status", huda, 7))).toEqual([
      M.statusHead,
      `#1 · سالم · ${M.state.preview_ready}`,
    ]);
    expect(lastIn(t, group).threadId).toBe(7);
  });

  it("names nobody's number when the name is not known", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t);
    t.store.createJob({ ownerId: 77123, chatId: group.id, now: t.clock.now() });
    const status = await command(t, group, "/status");
    expect(status.text).not.toContain("77123");
    expect(status.text).toContain(M.someone);
  });
});

describe("/history in a group", () => {
  it("lists the place's requests with their owners, newest first, and opens one again for anyone", async () => {
    const t = await busy();
    await t.tg.press(huda, t.tg.to(t.group.id).find((m) => datas(m).includes("j:1:ok:1")) as Sent, B.approve);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("delivered");
    const history = await command(t, t.group, "/history", huda);
    expect(lines(history).map((line) => line.split(" · ").slice(0, 4).join(" · "))).toEqual([
      M.placeHistoryHead,
      `#3 · سلمى · «خبر» · ${M.state.preview_ready}`,
      `#2 · هدى · «خبر» · ${M.state.preview_ready}`,
      `#1 · سالم · «خبر» · ${M.state.delivered}`,
    ]);
    expect(history.replyTo).toBe(history.asked);
    expect(labels(history)).toEqual([M.reopenButton(1)]);
    expect(await t.tg.press(huda, history, M.reopenButton(1))).toBeUndefined();
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
  });

  it("says so when there is nothing yet", async () => {
    const t = await makeApp();
    const group = linkedGroup(t);
    t.store.createJob({ ownerId: salem.id, chatId: salem.id, now: t.clock.now() });
    expect((await command(t, group, "/history")).text).toBe(M.noHistory);
  });
});

describe("/cancel in a group", () => {
  it("is for one's own requests there", async () => {
    const t = await busy();
    const before = t.tg.to(t.group.id).length;
    // Said once, under what سالم had sent for it.
    expect(await command(t, t.group, "/cancel", salem)).toMatchObject({ text: M.cancelled(1), replyTo: 1 });
    expect(t.tg.to(t.group.id)).toHaveLength(before + 1);
    expect([1, 2, 3, 4].map((id) => t.store.getJob(id)?.state)).toEqual([
      "cancelled",
      "preview_ready",
      "preview_ready",
      "proposed",
    ]);
    const none = await command(t, t.group, "/cancel", salem);
    expect(none).toMatchObject({ text: M.nothingToCancel, replyTo: none.asked });
    // The editor's own request in their private chat is not named here.
    expect((await command(t, t.group, "/cancel", t.editor)).text).toBe(M.cancelled(3));
    expect(t.store.getJob(4)?.state).toBe("proposed");
  });

  it("asks which one when several are running", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t);
    await requested(t, group, salem);
    await requested(t, group, salem);
    await requested(t, group, huda);
    const which = await command(t, group, "/cancel");
    expect(which).toMatchObject({ text: M.chooseCancel, replyTo: which.asked });
    expect(labels(which)).toEqual([M.cancelButton(1), M.cancelButton(2)]);
  });
});

describe("the other commands in a group", () => {
  it("/help says what is done there: the style, how to call the bot, and the place's commands", async () => {
    const t = await makeApp();
    const group = linkedGroup(t);
    for (const text of ["/help", "/start"]) {
      const help = await command(t, group, text);
      expect(help.replyTo).toBe(help.asked);
      expect(help.text).toContain("«خبر»");
      expect(help.text).toContain(`@${t.tg.botInfo.username}`);
      for (const { command: name } of GROUP_COMMANDS) {
        if (name !== "help") expect(help.text).toContain(`/${name}`);
      }
      expect(help.text).not.toContain("/users");
    }
  });

  it("/users, /deltemplate, /outlets and /groups are for the private chat, whoever asks", async () => {
    const t = await makeApp();
    const group = linkedGroup(t);
    for (const text of ["/users", "/deltemplate", "/outlets", "/groups"]) {
      for (const by of [salem, t.admin]) {
        const said = await command(t, group, text, by);
        expect(said).toMatchObject({ text: M.privateOnly, replyTo: said.asked, buttons: [] });
      }
    }
  });

  it("the group's menu says that its history is the place's", () => {
    const named = Object.fromEntries(GROUP_COMMANDS.map((c) => [c.command, c.description]));
    expect(Object.keys(named)).toEqual([
      "help",
      "montage",
      "templates",
      "names",
      "terms",
      "status",
      "history",
      "cancel",
      "link",
    ]);
    expect(named.history).toBe(M.commands.placeHistory);
  });
});

describe("a private chat, of the requests someone made in groups", () => {
  it("/status and /history name the group", async () => {
    const t = await busy();
    await t.tg.text(t.editor, "/status");
    expect(lines(last(t, t.editor))).toEqual([
      M.statusHead,
      `#3 · جروب «أخبار» · ${M.state.preview_ready}`,
      `#4 · ${M.state.proposed}`,
    ]);
    await t.tg.text(t.admin, "/status");
    expect(lines(last(t, t.admin))).toEqual([
      M.statusHead,
      `#1 · سالم · جروب «أخبار» · ${M.state.preview_ready}`,
      `#2 · هدى · جروب «أخبار» · ${M.state.preview_ready}`,
      `#3 · سلمى · جروب «أخبار» · ${M.state.preview_ready}`,
      `#4 · سلمى · ${M.state.proposed}`,
    ]);
    await t.tg.text(t.editor, "/history");
    const history = lines(last(t, t.editor));
    expect(history[1]).toContain("#4 · «خبر»");
    expect(history[2]).toContain("#3 · جروب «أخبار» · «خبر»");
  });

  it("/cancel calls one off in its group and says so in both", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t);
    await requested(t, group, t.editor);
    await t.tg.text(t.editor, "/cancel");
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("cancelled");
    expect(last(t, t.editor).text).toBe(M.cancelled(1));
    expect(t.tg.to(group.id).filter((m) => m.text?.includes(M.cancelled(1)))).toHaveLength(1);
  });

  it("offers no reopening in a group the bot no longer serves", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t);
    await requested(t, group, t.editor);
    await t.tg.press(t.editor, lastIn(t, group), B.approve);
    await t.app.settled();
    await t.tg.text(t.editor, "/history");
    const before = last(t, t.editor);
    expect(labels(before)).toEqual([M.reopenButton(1)]);
    await t.tg.place(t.admin, group, "left");
    await t.tg.text(t.editor, "/history");
    expect(last(t, t.editor).text).toContain(M.groupGone);
    expect(labels(last(t, t.editor))).toEqual([]);
    // The button of before does nothing either.
    expect(await t.tg.press(t.editor, before, M.reopenButton(1))).toBe(M.stale);
    expect(t.store.getJob(1)?.state).toBe("delivered");
  });
});
