import { describe, expect, it } from "vitest";
import { ADMIN_COMMANDS, COMMANDS, GROUP_COMMANDS } from "../src/commands.ts";
import { B, LOOK_NAMES, M } from "../src/messages.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import type { Sent } from "./helpers/fake-telegram.ts";
import { labels, last, now } from "./helpers/flow.ts";
import { GROUP_ID, linkedGroup } from "./helpers/group.ts";
import { addNorth, addSouth, onlyNorth } from "./helpers/outlets.ts";
import { photo } from "./helpers/paths.ts";

async function listed(t: TestApp): Promise<Sent> {
  await t.tg.text(t.admin, "/outlets");
  return last(t, t.admin);
}

describe("/outlets", () => {
  it("is offered to the admins alone", () => {
    const named = (commands: { command: string }[]) => commands.map(({ command }) => command);
    expect(named(ADMIN_COMMANDS)).toContain("outlets");
    expect(named(COMMANDS)).not.toContain("outlets");
    expect(named(GROUP_COMMANDS)).not.toContain("outlets");
    expect(M.help).toContain("/outlets");
  });

  it("/help tells an editor how to name a page, once there is more than one", async () => {
    const t = await makeApp();
    await t.tg.text(t.editor, "/help");
    expect(last(t).text).not.toContain("لأكثر من منصة");
    addNorth(t.store);
    await t.tg.text(t.editor, "/help");
    expect(last(t).text).toContain("لأكثر من منصة");
    expect(last(t).text).toContain("«الشمال بوست»");
  });

  it("is refused to an editor, and so is every button of it", async () => {
    const t = await makeApp();
    const north = addNorth(t.store);
    await t.tg.text(t.editor, "/outlets");
    expect(last(t)).toMatchObject({ text: M.adminsOnly, buttons: [] });
    for (const data of [
      "o:new",
      "o:list",
      `o:show:${north.id}`,
      `o:edit:${north.id}`,
      `o:delok:${north.id}`,
      "o:ok",
    ]) {
      expect(await t.tg.pressData(t.editor, last(t).id, data), data).toBe(M.adminsOnly);
    }
    expect(t.store.outlets()).toHaveLength(2);
    expect(t.store.outletSession(t.editor.id)).toBeUndefined();
  });

  it("lists the pages, each with a button", async () => {
    const t = await makeApp();
    addNorth(t.store);
    const list = await listed(t);
    const [builtin] = t.store.outlets();
    expect(list.text).toBe(M.outlets([builtin?.profile.name ?? "", "الشمال بوست"]));
    expect(labels(list)).toEqual([builtin?.profile.name, "الشمال بوست", B.newOutlet]);
  });

  it("shows what a page holds to, and goes back", async () => {
    const t = await makeApp();
    addNorth(t.store, {
      banned: ["كارثة"],
      networks: ["x"],
      headlineMax: 60,
      sourceRequired: true,
      signature: "الشمال بوست",
      hashtags: ["#الشمال"],
      language: "ar",
      subtitleLook: "headline",
      notes: "ن".repeat(3000),
      style: "س".repeat(3000),
    });
    const list = await listed(t);
    await t.tg.press(t.admin, list, "الشمال بوست");
    const card = now(t, list);
    for (const part of ["كارثة", "#062B1C", "60", "#الشمال", "العربية", "North Post", LOOK_NAMES.headline]) {
      expect(card.text, part).toContain(part);
    }
    expect(card.text?.length).toBeLessThan(4096);
    expect(labels(card)).toEqual([B.editOutlet, B.deleteTemplate, B.back]);
    await t.tg.press(t.admin, card, B.back);
    expect(now(t, list).text).toBe(list.text);
  });

  it("deletes a page after asking, and its requests keep their look", async () => {
    const t = await makeApp();
    const north = addNorth(t.store);
    linkedGroup(t, { templateId: "news" });
    const link = t.store.groupOf({ chatId: GROUP_ID, threadId: 0 });
    if (link !== undefined) t.store.linkGroup({ ...link, outletId: north.id });
    await t.tg.photo(t.editor, { file: photo, caption: "اعمله للشمال بوست" });
    await t.app.settled();
    const list = await listed(t);
    await t.tg.press(t.admin, list, "الشمال بوست");
    await t.tg.press(t.admin, now(t, list), B.deleteTemplate);
    expect(now(t, list).text).toBe(M.confirmDeleteOutlet("الشمال بوست", 1));
    expect(t.store.outlets()).toHaveLength(2);
    await t.tg.press(t.admin, now(t, list), B.deleteTemplate);
    expect(now(t, list)).toMatchObject({ text: M.outletDeleted("الشمال بوست"), buttons: [] });
    expect(t.store.outlets()).toHaveLength(1);
    await t.tg.press(t.editor, last(t), B.go);
    await t.app.settled();
    expect(t.renderer.renders.at(-1)?.brand?.name).toBe("الشمال بوست");
  });

  it("keeps the last page there is", async () => {
    const t = await makeApp();
    const north = onlyNorth(t.store);
    const list = await listed(t);
    await t.tg.pressData(t.admin, list.id, `o:delok:${north.id}`);
    expect(t.store.outlets()).toHaveLength(1);
    expect(await t.tg.pressData(t.admin, list.id, `o:delok:${north.id}`)).toBe(M.lastOutlet);
  });

  it("says that a page is gone when an old button names it", async () => {
    const t = await makeApp();
    addNorth(t.store);
    const south = addSouth(t.store);
    const list = await listed(t);
    t.store.deleteOutlet(south.id, 1);
    expect(await t.tg.press(t.admin, list, "الجنوب")).toBe(M.outletGone);
  });
});
