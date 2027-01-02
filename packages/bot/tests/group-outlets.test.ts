import { describe, expect, it } from "vitest";
import { B, M } from "../src/messages.ts";
import type { OutletProfile } from "../src/outlets/profile.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import type { FakeGroup, Sent } from "./helpers/fake-telegram.ts";
import { labels, last, now, ONE_SIZE } from "./helpers/flow.ts";
import { GROUP_ID, lastIn, linkedGroup, salem } from "./helpers/group.ts";
import { northAndSouth, onlyNorth } from "./helpers/outlets.ts";
import { photo } from "./helpers/paths.ts";

const NORTH = 2;
const SOUTH = 3;
const group: FakeGroup = { id: GROUP_ID, title: "أخبار" };
const styleName = (t: TestApp, id: string): string =>
  t.renderer.templates().find((template) => template.manifest.id === id)?.manifest.name ?? "";

/** A bot that works for two pages, and what /link shows an admin in the group. */
async function offered(
  opts: { threadId?: number; setup?(t: TestApp): void; south?: Partial<OutletProfile> } = {},
): Promise<TestApp & { offer: Sent }> {
  const t = await makeApp({ env: ONE_SIZE });
  northAndSouth(t.store, opts.south === undefined ? {} : { south: opts.south });
  opts.setup?.(t);
  const { threadId } = opts;
  const chat = threadId === undefined ? group : { ...group, forum: true };
  await t.tg.text(t.admin, "/link", { chat, ...(threadId === undefined ? {} : { threadId }) });
  return { ...t, offer: lastIn(t, chat) };
}

describe("linking a group to a page", () => {
  it("offers the pages above the styles", async () => {
    const t = await offered();
    expect(t.offer.text).toBe(M.groupChoose({ topic: false, outlets: true }));
    expect(labels(t.offer).slice(0, 3)).toEqual(["الجنوب", "الشمال بوست", styleName(t, "breaking")]);
    // Two pages share a row, a style has one of its own.
    expect(t.offer.buttons.slice(0, 2).map((row) => row.length)).toEqual([2, 1]);
  });

  it("offers none while there is one page", async () => {
    const t = await makeApp();
    onlyNorth(t.store);
    await t.tg.text(t.admin, "/link", { chat: group });
    expect(lastIn(t, group).text).toBe(M.groupChoose({ topic: false }));
    expect(labels(lastIn(t, group))).not.toContain("الشمال بوست");
  });

  it("links the group to the page that is pressed, and the styles stay open to choose from", async () => {
    const t = await offered();
    expect(await t.tg.press(salem, t.offer, "الشمال بوست")).toBe(M.adminsOnly);
    expect(t.store.groups()).toEqual([]);
    await t.tg.press(t.admin, t.offer, "الشمال بوست");
    expect(t.store.groups()).toMatchObject([{ outletId: NORTH, templateId: null, linkedBy: t.admin.id }]);
    const card = now(t, t.offer);
    expect(labels(card)).toContain("✓ الشمال بوست");
    expect(labels(card)).toContain(B.unlink);
    expect(card.text).toContain("الشمال بوست");
    expect(card.text).toContain(M.anyStyle);
    await t.tg.press(t.admin, card, styleName(t, "quote"));
    expect(t.store.groups()).toMatchObject([{ outletId: NORTH, templateId: "quote" }]);
    const said = now(t, t.offer);
    expect(said.buttons).toEqual([]);
    expect(said.text).toBe(
      M.groupLinked({
        topic: false,
        style: styleName(t, "quote"),
        outlet: "الشمال بوست",
        username: "relspot_test_bot",
      }),
    );
  });

  it("keeps the style when the page is changed", async () => {
    const t = await offered({ setup: (app) => void linkedGroup(app, { templateId: "frame" }) });
    await t.tg.press(t.admin, t.offer, "الجنوب");
    expect(t.store.groups()).toMatchObject([{ outletId: SOUTH, templateId: "frame" }]);
  });

  it("says what the bot cannot see even when no style is chosen after the page", async () => {
    const t = await makeApp();
    northAndSouth(t.store);
    await t.tg.place(t.admin, group, "member");
    await t.tg.press(t.admin, lastIn(t, group), "الجنوب");
    expect(lastIn(t, group).text).toContain(M.groupMakeAdmin);
  });

  it("refuses a page that is gone", async () => {
    const t = await offered();
    t.store.deleteOutlet(SOUTH, 5000);
    expect(await t.tg.press(t.admin, t.offer, "الجنوب")).toBe(M.outletGone);
    expect(t.store.groups()).toEqual([]);
  });

  it("lets a topic be for another page, in the group's style until it has one of its own", async () => {
    const t = await offered({
      threadId: 7,
      setup: (app) => {
        linkedGroup(app, { templateId: "quote", group: { forum: true } });
        const link = app.store.groupOf({ chatId: GROUP_ID, threadId: 0 });
        if (link !== undefined) app.store.linkGroup({ ...link, outletId: NORTH });
      },
    });
    await t.tg.press(t.admin, t.offer, "الجنوب");
    expect(t.store.groupOf({ chatId: GROUP_ID, threadId: 7 })).toMatchObject({
      threadId: 7,
      outletId: SOUTH,
      templateId: "quote",
    });
    expect(t.store.groupOf({ chatId: GROUP_ID, threadId: 0 })).toMatchObject({ outletId: NORTH });
  });

  it("gives a topic that gets a style of its own the group's page", async () => {
    const t = await offered({
      threadId: 7,
      setup: (app) => {
        linkedGroup(app, { templateId: "quote", group: { forum: true } });
        const link = app.store.groupOf({ chatId: GROUP_ID, threadId: 0 });
        if (link !== undefined) app.store.linkGroup({ ...link, outletId: NORTH });
      },
    });
    await t.tg.press(t.admin, t.offer, styleName(t, "frame"));
    const topic = { chatId: GROUP_ID, threadId: 7 };
    expect(t.store.groupOf(topic)).toMatchObject({ threadId: 7, templateId: "frame" });
    expect(t.store.outletOf(topic)?.id).toBe(NORTH);
    // It goes along when the group's page is changed, as it has chosen none itself.
    const whole = t.store.groupOf({ chatId: GROUP_ID, threadId: 0 });
    if (whole !== undefined) t.store.linkGroup({ ...whole, outletId: SOUTH });
    expect(t.store.outletOf(topic)?.id).toBe(SOUTH);
  });

  it("makes what is sent there in the page's look, without a question", async () => {
    const t = await offered();
    t.tg.settle(group);
    await t.tg.press(t.admin, t.offer, "الجنوب");
    await t.tg.photo(salem, { chat: group, file: photo, caption: "افتتاح الخط الجديد" });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", outletId: SOUTH });
    expect(t.renderer.renders.at(-1)?.brand?.name).toBe("الجنوب");
  });
});

describe("the page of a topic", () => {
  it("is not taken from the group when the topic's own is gone", async () => {
    const t = await offered({ setup: (app) => void linkedGroup(app) });
    await t.tg.press(t.admin, t.offer, "الشمال بوست");
    const topic = { chatId: GROUP_ID, threadId: 7 };
    const whole = t.store.groupOf({ chatId: GROUP_ID, threadId: 0 });
    if (whole !== undefined) t.store.linkGroup({ ...whole, ...topic, outletId: SOUTH });
    expect(t.store.outletOf(topic)?.id).toBe(SOUTH);
    t.store.deleteOutlet(SOUTH, 5000);
    expect(t.store.outletOf(topic)).toBeUndefined();
    expect(t.store.outletOf({ chatId: GROUP_ID, threadId: 0 })?.id).toBe(NORTH);
  });
});

describe("what is said of a linked group", () => {
  async function linked(): Promise<TestApp> {
    const t = await offered();
    await t.tg.press(t.admin, t.offer, "الشمال بوست");
    return t;
  }

  it("names its page in /groups and in /help", async () => {
    const t = await linked();
    await t.tg.text(t.admin, "/groups");
    expect(last(t, t.admin).text).toContain("الشمال بوست");
    await t.tg.text(salem, "/help", { chat: group });
    expect(lastIn(t, group).text).toContain("الشمال بوست");
  });

  it("names none once the page is gone, or is the only one", async () => {
    const t = await linked();
    t.store.deleteOutlet(SOUTH, 5000);
    await t.tg.text(salem, "/help", { chat: group });
    expect(lastIn(t, group).text).not.toContain("الشمال بوست");
  });
});
