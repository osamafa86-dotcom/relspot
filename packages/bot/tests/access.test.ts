import { describe, expect, it } from "vitest";
import { B, M } from "../src/messages.ts";
import { makeApp } from "./helpers/app.ts";

describe("who the bot answers", () => {
  it("gives a group chat no answer at all", async () => {
    const { tg, editor, admin } = await makeApp();
    await tg.text(editor, "مرحبا", { chat: { id: -100, title: "جروب", type: "group" } });
    await tg.text(admin, "/users", { chat: { id: -100, title: "جروب", type: "group" } });
    expect(tg.to(-100)).toEqual([]);
    expect(tg.calls("sendMessage")).toEqual([]);
  });

  it("apologises to a stranger and sends each admin one notice with the name, the id and two buttons", async () => {
    const { tg, store, admin, admin2, stranger } = await makeApp();
    await tg.text(stranger, "مرحبا");
    expect(tg.to(stranger.id).at(-1)?.text).toBe(M.notAllowed);
    for (const each of [admin, admin2]) {
      const notices = tg.to(each.id);
      expect(notices).toHaveLength(1);
      expect(notices[0]?.text).toContain(stranger.first_name);
      expect(notices[0]?.text).toContain(String(stranger.id));
      expect(notices[0]?.text).toContain(`@${stranger.username}`);
      expect(notices[0]?.buttons.flat()).toEqual([
        { label: B.allow, data: `u:${stranger.id}:allow` },
        { label: B.deny, data: `u:${stranger.id}:deny` },
      ]);
    }
    expect(store.getUser(stranger.id)).toMatchObject({ role: "editor", status: "pending" });

    await tg.text(stranger, "؟");
    expect(tg.to(admin.id)).toHaveLength(1);
    expect(tg.to(admin2.id)).toHaveLength(1);
  });

  it("apologises to a stranger again only after a minute, so a flood gets no flood back", async () => {
    const { tg, clock, stranger } = await makeApp();
    await tg.text(stranger, "١");
    await tg.text(stranger, "٢");
    await tg.text(stranger, "٣");
    expect(tg.to(stranger.id)).toHaveLength(1);
    clock.advance(60_000);
    await tg.text(stranger, "٤");
    expect(tg.to(stranger.id).map((m) => m.text)).toEqual([M.notAllowed, M.notAllowed]);
  });

  it("treats /start from a stranger like any other message", async () => {
    const { tg, admin, stranger } = await makeApp();
    await tg.text(stranger, "/start");
    expect(tg.to(stranger.id).map((m) => m.text)).toEqual([M.notAllowed]);
    expect(tg.to(admin.id)).toHaveLength(1);
  });

  it("still apologises, and tells the other admins, when one admin cannot be reached", async () => {
    // The third admin never started the bot, so Telegram refuses any message to them.
    const { tg, admin, admin2, stranger, logs } = await makeApp({
      env: { RELSPOT_ADMIN_IDS: "1001,1003,1002" },
    });
    await tg.text(stranger, "مرحبا");
    expect(tg.calls("sendMessage")).toHaveLength(4);
    expect(tg.to(1003)).toEqual([]);
    expect(tg.to(admin.id)).toHaveLength(1);
    expect(tg.to(admin2.id)).toHaveLength(1);
    expect(tg.to(stranger.id).map((m) => m.text)).toEqual([M.notAllowed]);
    expect(logs.join("\n")).toContain("can't initiate conversation");
  });

  it("[سماح] allows the user, tells them, and closes every admin's notice with who decided", async () => {
    const { tg, store, admin, admin2, stranger } = await makeApp();
    await tg.text(stranger, "مرحبا");
    const notice = tg.to(admin.id).at(-1);
    const notice2 = tg.to(admin2.id).at(-1);
    if (!notice || !notice2) throw new Error("no notice");

    expect(await tg.press(admin, notice, B.allow)).toBeUndefined();
    expect(store.getUser(stranger.id)?.status).toBe("allowed");
    expect(tg.to(stranger.id).at(-1)?.text).toBe(M.welcome);
    for (const each of [admin, admin2]) {
      const closed = tg.to(each.id).at(-1);
      expect(closed?.buttons).toEqual([]);
      expect(closed?.text).toContain(stranger.first_name);
      expect(closed?.text).toContain(admin.first_name);
      expect(closed?.text).toContain(B.allow);
    }

    // The other admin pressing an old button changes nothing.
    expect(await tg.pressData(admin2, notice2.id, `u:${stranger.id}:deny`)).toBe(M.alreadyDecided);
    expect(store.getUser(stranger.id)?.status).toBe("allowed");

    // The new editor is answered from now on.
    await tg.text(stranger, "/help");
    expect(tg.to(stranger.id).at(-1)?.text).toBe(M.help);
  });

  it("[رفض] denies: the user is told so on their next message and the admins hear nothing more", async () => {
    const { tg, store, clock, admin, stranger } = await makeApp();
    await tg.text(stranger, "مرحبا");
    const notice = tg.to(admin.id).at(-1);
    if (!notice) throw new Error("no notice");
    expect(await tg.press(admin, notice, B.deny)).toBeUndefined();
    expect(store.getUser(stranger.id)?.status).toBe("denied");
    expect(tg.to(admin.id).at(-1)?.text).toContain(B.deny);
    expect(tg.to(admin.id).at(-1)?.buttons).toEqual([]);
    // Nothing was sent to the user at the moment of the decision.
    expect(tg.to(stranger.id).map((m) => m.text)).toEqual([M.notAllowed]);

    clock.advance(60_000);
    await tg.text(stranger, "مرحبا");
    expect(tg.to(stranger.id).at(-1)?.text).toBe(M.denied);
    expect(tg.to(admin.id)).toHaveLength(1);
    expect(await tg.pressData(admin, notice.id, `u:${stranger.id}:allow`)).toBe(M.alreadyDecided);
    expect(store.getUser(stranger.id)?.status).toBe("denied");
  });

  it("refuses an editor who forges an admin's button", async () => {
    const { tg, store, editor, stranger } = await makeApp();
    await tg.text(stranger, "مرحبا");
    expect(await tg.pressData(editor, 1, `u:${stranger.id}:allow`)).toBe(M.adminsOnly);
    expect(await tg.pressData(editor, 1, `u:${editor.id}:remove`)).toBe(M.adminsOnly);
    expect(store.getUser(stranger.id)?.status).toBe("pending");
    expect(await tg.pressData(stranger, 1, `u:${stranger.id}:allow`)).toBe(M.notAllowed);
    expect(store.getUser(stranger.id)?.status).toBe("pending");
  });

  it("knows the admins from the settings: no row is needed, and one is written on first contact", async () => {
    const { tg, store, admin } = await makeApp();
    expect(store.getUser(admin.id)).toBeUndefined();
    await tg.text(admin, "/help");
    expect(tg.to(admin.id).at(-1)?.text).toBe(M.help);
    expect(store.getUser(admin.id)).toMatchObject({
      role: "admin",
      status: "allowed",
      name: admin.first_name,
    });
  });

  it("no longer takes for an admin someone the settings stopped naming", async () => {
    const first = await makeApp();
    await first.tg.text(first.admin2, "/help");
    const { tg, admin2 } = await makeApp({
      store: first.store,
      env: { RELSPOT_ADMIN_IDS: String(first.admin.id) },
    });
    await tg.text(admin2, "/users");
    expect(tg.to(admin2.id).at(-1)?.text).toBe(M.adminsOnly);
  });
});

describe("/start, /help and /users", () => {
  it("answers /start and /help with the short guide", async () => {
    const { tg, editor } = await makeApp();
    await tg.text(editor, "/start");
    await tg.text(editor, "/help");
    expect(tg.to(editor.id).map((m) => m.text)).toEqual([M.help, M.help]);
    expect(M.help).toContain("/templates");
    expect(M.help).toContain("/users");
  });

  it("refuses /users to an editor", async () => {
    const { tg, editor } = await makeApp();
    await tg.text(editor, "/users");
    expect(tg.to(editor.id).at(-1)?.text).toBe(M.adminsOnly);
  });

  it("lists the allowed editors to an admin, each with [إزالة], and removes the one pressed", async () => {
    const { tg, store, admin, editor, stranger } = await makeApp();
    await tg.text(admin, "/users");
    const list = tg.to(admin.id).at(-1);
    if (!list) throw new Error("no list");
    expect(list.text).toContain(editor.first_name);
    expect(list.text).toContain(String(editor.id));
    // Admins come from the settings: they are not in the list and cannot be removed.
    expect(list.text).not.toContain(String(admin.id));
    expect(list.text).not.toContain(String(stranger.id));
    expect(list.buttons.flat()).toEqual([
      { label: M.removeButton(editor.first_name), data: `u:${editor.id}:remove` },
    ]);
    expect(M.removeButton(editor.first_name)).toContain(B.remove);

    expect(await tg.press(admin, list, M.removeButton(editor.first_name))).toBe(M.removed(editor.first_name));
    expect(store.getUser(editor.id)?.status).toBe("removed");
    const after = tg.to(admin.id).at(-1);
    expect(after?.id).toBe(list.id);
    expect(after?.text).not.toContain(editor.first_name);
    expect(after?.buttons).toEqual([]);

    expect(await tg.press(admin, list, M.removeButton(editor.first_name))).toBe(M.alreadyDecided);
    expect(await tg.pressData(admin, list.id, `u:${admin.id}:remove`)).toBe(M.adminsStay);
    expect(store.getUser(admin.id)?.status).toBe("allowed");
  });

  it("checks a removed editor on buttons too, and lets them ask again by writing", async () => {
    const { tg, store, admin, editor } = await makeApp();
    await tg.text(admin, "/users");
    const list = tg.to(admin.id).at(-1);
    if (!list) throw new Error("no list");
    await tg.press(admin, list, M.removeButton(editor.first_name));

    expect(await tg.pressData(editor, 1, "j:1:go")).toBe(M.notAllowed);
    expect(tg.to(editor.id)).toEqual([]);
    expect(store.getUser(editor.id)?.status).toBe("removed");

    const before = tg.to(admin.id).length;
    await tg.text(editor, "مرحبا");
    expect(tg.to(editor.id).at(-1)?.text).toBe(M.notAllowed);
    expect(store.getUser(editor.id)?.status).toBe("pending");
    const notice = tg.to(admin.id).at(-1);
    expect(tg.to(admin.id)).toHaveLength(before + 1);
    expect(notice?.buttons.flat().map((b) => b.label)).toEqual([B.allow, B.deny]);
  });

  it("shows waiting requests again with /users, and lets a denial be taken back", async () => {
    const { tg, store, clock, admin, stranger } = await makeApp();
    // Both notices are lost: nobody could be reached.
    tg.failNext("sendMessage", { code: 403, description: "Forbidden: bot was blocked by the user" }, 3);
    await tg.text(stranger, "مرحبا");
    expect(tg.to(admin.id)).toEqual([]);

    await tg.text(admin, "/users");
    const notice = tg.to(admin.id).at(-1);
    if (!notice) throw new Error("no notice");
    expect(notice.text).toContain(stranger.first_name);
    await tg.press(admin, notice, B.deny);
    expect(store.getUser(stranger.id)?.status).toBe("denied");

    await tg.text(admin, "/users");
    const list = tg.to(admin.id).at(-1);
    if (!list) throw new Error("no list");
    expect(list.text).toContain(stranger.first_name);
    expect(await tg.press(admin, list, M.removeButton(stranger.first_name))).toBe(
      M.removed(stranger.first_name),
    );
    expect(store.getUser(stranger.id)?.status).toBe("removed");

    clock.advance(60_000);
    await tg.text(stranger, "مرحبا");
    expect(store.getUser(stranger.id)?.status).toBe("pending");
    expect(
      tg
        .to(admin.id)
        .at(-1)
        ?.buttons.flat()
        .map((b) => b.label),
    ).toEqual([B.allow, B.deny]);
  });
});

describe("when something breaks", () => {
  it("logs the error without the token and tells the editor in Arabic", async () => {
    const { tg, store, admin, logs, config } = await makeApp();
    store.listUsers = () => {
      throw new Error(`cannot reach https://api.telegram.org/bot${config.token}/sendMessage`);
    };
    await tg.text(admin, "/users");
    expect(tg.to(admin.id).at(-1)?.text).toBe(M.unexpected);
    const line = logs.find((l) => l.includes("cannot reach"));
    expect(line).toBeDefined();
    expect(line).not.toContain(config.token);
    expect(JSON.parse(line ?? "{}")).toMatchObject({ level: "error" });
  });

  it("answers a button press whose handler broke", async () => {
    const { tg, store, admin, stranger } = await makeApp();
    await tg.text(stranger, "مرحبا");
    const notice = tg.to(admin.id).at(-1);
    if (!notice) throw new Error("no notice");
    store.setUserStatus = () => {
      throw new Error("disk full");
    };
    expect(await tg.press(admin, notice, B.allow)).toBe(M.unexpected);
  });

  it("keeps every answer short enough for a button press", () => {
    for (const text of [
      M.notAllowed,
      M.adminsOnly,
      M.alreadyDecided,
      M.unexpected,
      M.adminsStay,
      M.removed("ن".repeat(64)),
    ]) {
      expect(text.length).toBeLessThanOrEqual(200);
    }
  });
});

describe("the frame", () => {
  it("waits for background work in settled()", async () => {
    const { app } = await makeApp();
    let done = false;
    app.track(
      new Promise<void>((resolve) => setTimeout(resolve, 20)).then(() => {
        app.track(
          new Promise<void>((resolve) => setTimeout(resolve, 20)).then(() => {
            done = true;
          }),
        );
      }),
    );
    await app.settled();
    expect(done).toBe(true);
  });

  it("logs background work that fails instead of losing it", async () => {
    const { app, logs } = await makeApp();
    app.track(Promise.reject(new Error("render exploded")));
    await app.settled();
    expect(logs.join("\n")).toContain("render exploded");
  });

  it("polls after start() and stops with stop()", async () => {
    const { app, tg } = await makeApp();
    await app.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(tg.calls("getUpdates").length).toBeGreaterThan(0);
    await app.stop();
    const polls = tg.calls("getUpdates").length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(tg.calls("getUpdates").length).toBe(polls);
  });
});
