import { describe, expect, it } from "vitest";
import { ADMIN_COMMANDS, COMMANDS, GROUP_COMMANDS, sendTemplates } from "../src/commands.ts";
import { loadBotConfig } from "../src/config.ts";
import { JOB_STATES } from "../src/job-states.ts";
import { B, M } from "../src/messages.ts";
import type { TemplateInfo } from "../src/renderer-port.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import { FakeRenderer } from "./helpers/fake-renderer.ts";
import type { FakeUser, Sent } from "./helpers/fake-telegram.ts";
import {
  datas,
  delivered,
  documents,
  labels,
  last,
  now,
  ONE_SIZE,
  posts,
  previewed,
  requested,
  usualDraft,
  withHeadline,
} from "./helpers/flow.ts";
import { photo } from "./helpers/paths.ts";

const ONE_SLOT = { ...ONE_SIZE, RELSPOT_QUEUE_SLOTS: "1" };

/** One more request, worked on until its card shows the proposal. Nothing may be held meanwhile. */
async function another(t: TestApp, user: FakeUser = t.editor, caption = "خبر آخر"): Promise<Sent> {
  await t.tg.photo(user, { file: photo, caption });
  await t.app.settled();
  return last(t, user);
}

const command = async (t: TestApp, text: string, user: FakeUser = t.editor): Promise<Sent> => {
  await t.tg.text(user, text);
  return last(t, user);
};

describe("/templates", () => {
  it("shows every template with its picture, as one album", async () => {
    const t = await makeApp();
    await t.tg.text(t.editor, "/templates");
    const shown = t.tg.to(t.editor.id);
    const templates = t.renderer.templates();
    expect(templates).toHaveLength(7);
    expect(shown.map((m) => m.method)).toEqual(Array(7).fill("sendMediaGroup"));
    expect(t.tg.calls("sendMediaGroup")).toHaveLength(1);
    expect(shown.map((m) => m.files[0]?.path)).toEqual(templates.map((x) => x.previewFile));
    expect(shown.map((m) => m.caption)).toEqual(
      templates.map((x) => `«${x.manifest.name}» — ${x.manifest.description}`),
    );
    expect(shown.filter((m) => m.caption?.startsWith("«خبر» — "))).toHaveLength(1);
  });

  it("is what the bot sends when it is asked for the templates in any other way", async () => {
    const t = await makeApp();
    t.tg.open(t.editor);
    expect(await sendTemplates(t.app.bot.api, t.editor.id, t.renderer)).toBe(7);
    const shown = t.tg.to(t.editor.id);
    expect(shown.map((m) => m.method)).toEqual(Array(7).fill("sendMediaGroup"));
    expect(shown.map((m) => m.caption)).toEqual(
      t.renderer.templates().map((x) => `«${x.manifest.name}» — ${x.manifest.description}`),
    );
  });

  it("sends a lone picture as a photo, and lists the templates that have none", async () => {
    class OnePicture extends FakeRenderer {
      override templates(): TemplateInfo[] {
        return super.templates().map((template) => {
          if (template.manifest.id === "news") return template;
          const { previewFile: _, ...rest } = template;
          return rest;
        });
      }
    }
    const t = await makeApp({ renderer: new OnePicture() });
    await t.tg.text(t.editor, "/templates");
    const [picture, others, ...rest] = t.tg.to(t.editor.id);
    expect(rest).toEqual([]);
    expect(picture).toMatchObject({ method: "sendPhoto" });
    expect(picture?.caption).toMatch(/^«خبر» — /);
    expect(others?.method).toBe("sendMessage");
    expect(others?.text?.split("\n\n").map((line) => line.split(" — ")[0])).toEqual([
      "«عاجل»",
      "«إطار»",
      "«اقتباس»",
      "«حديث»",
      "«ترجمة فقط»",
      "«نص»",
    ]);
  });

  it("cuts a caption that is too long for Telegram", () => {
    const caption = M.templateCaption("خبر", "و".repeat(2000));
    expect(caption).toHaveLength(1024);
    expect(caption.endsWith("…")).toBe(true);
  });

  it("is for the allowed only", async () => {
    const t = await makeApp();
    await t.tg.text(t.stranger, "/templates");
    expect(last(t, t.stranger).text).toBe(M.notAllowed);
    expect(t.tg.calls("sendMediaGroup")).toEqual([]);
  });
});

describe("/status", () => {
  it("says so when nothing is running", async () => {
    const t = await delivered({ env: ONE_SIZE });
    expect((await command(t, "/status")).text).toBe(M.noRunning);
  });

  it("gives each running job a line: its number, where it stands and its place in the queue", async () => {
    const t = await requested({ env: ONE_SLOT });
    const cards = [t.card];
    for (let i = 0; i < 4; i++) cards.push(await another(t));
    const gate = t.renderer.hold();
    await t.tg.press(t.editor, cards[0] as Sent, B.go);
    await t.renderer.held();
    for (const card of cards.slice(1, 4)) await t.tg.press(t.editor, card, B.go);

    const status = await command(t, "/status");
    expect(status.text?.split("\n")).toEqual([
      M.statusHead,
      "#1 · أجهّز المعاينة",
      "#2 · ينتظر دوره للمعاينة · الأول في الطابور",
      "#3 · ينتظر دوره للمعاينة · الثاني في الطابور",
      "#4 · ينتظر دوره للمعاينة · الثالث في الطابور",
      "#5 · بانتظار القرار على المقترح",
    ]);
    expect(status.buttons).toEqual([]);
    gate.release();
    await t.app.settled();
  });

  it("names the place in words up to the tenth, and in digits after it", () => {
    expect(M.statusLine({ jobId: 7, state: "final_queued", place: 10 })).toBe(
      "#7 · ينتظر دوره للإخراج النهائي · العاشر في الطابور",
    );
    expect(M.statusLine({ jobId: 7, state: "final_queued", place: 11 })).toContain("رقم 11 في الطابور");
  });

  it("shows an editor their own jobs, and an admin everyone's with the owner's name", async () => {
    const t = await requested({ env: ONE_SIZE });
    await another(t, t.admin);
    expect((await command(t, "/status")).text?.split("\n")).toEqual([
      M.statusHead,
      "#1 · بانتظار القرار على المقترح",
    ]);
    expect((await command(t, "/status", t.admin)).text?.split("\n")).toEqual([
      M.statusHead,
      "#1 · سلمى · بانتظار القرار على المقترح",
      "#2 · ريم · بانتظار القرار على المقترح",
    ]);
    expect((await command(t, "/status", t.admin2)).text?.split("\n")).toHaveLength(3);
  });

  it("has a name for every state", () => {
    for (const state of Object.keys(M.state)) expect(M.state[state as keyof typeof M.state]).not.toBe("");
    expect(Object.keys(M.state).sort()).toEqual([...JOB_STATES].sort());
  });

  it("shows the first thirty when there are more, and says how many it left out", async () => {
    const t = await makeApp();
    for (let i = 0; i < 33; i++)
      t.store.createJob({ ownerId: t.editor.id, chatId: t.editor.id, now: t.clock.now() });
    const lines = (await command(t, "/status")).text?.split("\n") ?? [];
    expect(lines).toHaveLength(32);
    expect(lines.at(-1)).toBe(M.andMore(3));
    expect(lines[1]).toMatch(/^#1 · /);
  });
});

describe("/history", () => {
  it("says so when there is nothing yet", async () => {
    const t = await makeApp();
    expect((await command(t, "/history")).text).toBe(M.noHistory);
  });

  it("lists the editor's jobs, newest first: number, template, state and date", async () => {
    const t = await delivered({ env: ONE_SIZE });
    await another(t);
    const { id: third } = t.store.createJob({
      ownerId: t.editor.id,
      chatId: t.editor.id,
      now: t.clock.now(),
    });
    t.store.moveJob(third, "collecting", "cancelled", { actor: "test", now: t.clock.now() });
    await another(t, t.admin);

    const history = await command(t, "/history");
    expect(history.text?.split("\n")).toEqual([
      M.historyHead,
      "#3 · — · أُلغي · 15/01/2027",
      "#2 · «خبر» · بانتظار القرار على المقترح · 15/01/2027",
      "#1 · «خبر» · سُلّم · 15/01/2027",
    ]);
    // Only a finished job that still has its design and its media can be opened again.
    expect(history.buttons).toEqual([[{ label: "إعادة فتح #1", data: "j:1:reopen" }]]);
    expect(labels(history)).toEqual([`${B.reopen} #1`]);
  });

  it("shows the date in the team's time zone", async () => {
    const t = await requested({ env: { RELSPOT_TIME_ZONE: "Pacific/Honolulu" } });
    expect((await command(t, "/history")).text).toContain("14/01/2027");
  });

  it("stops at the last ten", async () => {
    const t = await makeApp();
    for (let i = 0; i < 12; i++)
      t.store.createJob({ ownerId: t.editor.id, chatId: t.editor.id, now: t.clock.now() });
    const lines = (await command(t, "/history")).text?.split("\n") ?? [];
    expect(lines).toHaveLength(11);
    expect(lines[1]).toMatch(/^#12 · /);
    expect(lines.at(-1)).toMatch(/^#3 · /);
  });

  it("offers no reopening once the media is gone", async () => {
    const t = await delivered({ env: ONE_SIZE });
    t.store.patchJob(1, { mediaDeletedAt: t.clock.now() }, t.clock.now());
    const history = await command(t, "/history");
    expect(history.text).toContain("#1 · «خبر» · سُلّم");
    expect(history.buttons).toEqual([]);
  });
});

describe("[إعادة فتح]", () => {
  it("shows a new preview of the same design; approving it delivers a second set", async () => {
    const t = await delivered({ env: ONE_SIZE });
    const history = await command(t, "/history");
    expect(await t.tg.press(t.editor, history, `${B.reopen} #1`)).toBeUndefined();
    await t.app.settled();

    const preview = last(t);
    expect(preview).toMatchObject({ method: "sendPhoto", caption: M.preview(1, []) });
    expect(datas(preview)).toEqual(["j:1:ok:1", "j:1:edit", "j:1:tpl", "j:1:style"]);
    expect(t.store.getJob(1)).toMatchObject({
      state: "preview_ready",
      round: 2,
      specRev: 1,
      finishedAt: null,
    });
    expect(t.renderer.renders.map((r) => r.quality)).toEqual(["preview", "final", "preview"]);
    expect(t.renderer.renders[2]?.spec).toEqual(t.renderer.renders[0]?.spec);
    const reopened = t.store.events(1).find((e) => e.from === "delivered");
    expect(reopened).toMatchObject({ to: "preview_queued", actor: `user:${t.editor.id}` });
    // The list's button has done its part.
    expect(now(t, history).buttons).toEqual([]);
    expect(await t.tg.pressData(t.editor, history.id, "j:1:reopen")).toBe(M.stale);

    await t.tg.press(t.editor, preview, B.approve);
    await t.app.settled();
    expect(documents(t)).toHaveLength(2);
    expect(posts(t)).toHaveLength(8);
    expect(t.store.getJob(1)).toMatchObject({ state: "delivered", round: 2 });
    // The first set's records stay beside the second's.
    expect(t.store.deliveredKeys(1, 1)).toHaveLength(5);
    expect(t.store.deliveredKeys(1, 2)).toEqual(t.store.deliveredKeys(1, 1));
    // The second round reported in a status message of its own.
    const statuses = t.tg.to(t.editor.id).filter((m) => m.text === M.delivered(1, 1));
    expect(statuses).toHaveLength(2);
    expect(statuses[1]?.id).toBe(t.store.getJob(1)?.statusMessageId);
  });

  it("lets the reopened design be edited like any preview", async () => {
    const t = await delivered({ env: ONE_SIZE });
    await t.tg.pressData(t.editor, (await command(t, "/history")).id, "j:1:reopen");
    await t.app.settled();
    const preview = last(t);
    t.claude.reply("edit", withHeadline("افتتاح الخط", usualDraft));
    await t.tg.text(t.editor, "اختصر العنوان", { replyTo: preview.id });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2, round: 2 });
    expect(datas(last(t))).toContain("j:1:ok:2");
  });

  it("says that the media is gone when it was deleted, and changes nothing", async () => {
    const t = await delivered({ env: ONE_SIZE });
    const history = await command(t, "/history");
    t.store.patchJob(1, { mediaDeletedAt: t.clock.now() }, t.clock.now());
    expect(await t.tg.press(t.editor, history, `${B.reopen} #1`)).toBe(M.mediaGone);
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "delivered", round: 1 });
    expect(t.renderer.renders).toHaveLength(2);
    expect(now(t, history).buttons).toEqual([]);
  });

  it("opens a job that was cancelled after its proposal", async () => {
    const t = await requested({ env: ONE_SIZE });
    await t.tg.press(t.editor, t.card, B.cancel);
    const history = await command(t, "/history");
    expect(labels(history)).toEqual([`${B.reopen} #1`]);
    await t.tg.press(t.editor, history, `${B.reopen} #1`);
    await t.app.settled();
    expect(last(t).method).toBe("sendPhoto");
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", round: 2 });
  });

  it("does nothing for a job that is still running, or that never had a design", async () => {
    const t = await previewed({ env: ONE_SIZE });
    const { id } = t.store.createJob({ ownerId: t.editor.id, chatId: t.editor.id, now: t.clock.now() });
    t.store.moveJob(id, "collecting", "cancelled", { actor: "test", now: t.clock.now() });
    const history = await command(t, "/history");
    expect(history.buttons).toEqual([]);
    expect(await t.tg.pressData(t.editor, history.id, "j:1:reopen")).toBe(M.stale);
    expect(await t.tg.pressData(t.editor, history.id, `j:${id}:reopen`)).toBe(M.stale);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", round: 1 });
    expect(t.store.getJob(id)?.state).toBe("cancelled");
  });

  it("is for the owner and the admins", async () => {
    const t = await delivered({ env: ONE_SIZE });
    const history = await command(t, "/history");
    const other: FakeUser = { id: 2002, first_name: "هدى" };
    t.store.upsertUser({ telegramId: other.id, name: other.first_name, username: null });
    t.store.setUserStatus(other.id, "allowed", t.admin.id, t.clock.now());
    expect(await t.tg.pressData(other, history.id, "j:1:reopen")).toBe(M.notYours);
    expect(t.store.getJob(1)?.state).toBe("delivered");
  });
});

describe("/cancel", () => {
  it("says so when nothing is running", async () => {
    const t = await delivered({ env: ONE_SIZE });
    expect((await command(t, "/cancel")).text).toBe(M.nothingToCancel);
    // Someone else's job is not the editor's to cancel from here.
    await another(t, t.admin);
    expect((await command(t, "/cancel")).text).toBe(M.nothingToCancel);
    expect(t.store.getJob(2)?.state).toBe("proposed");
  });

  it("cancels the one running job", async () => {
    const t = await requested({ env: ONE_SIZE });
    const answer = await command(t, "/cancel");
    expect(answer.text).toBe(M.cancelled(1));
    expect(answer.id).toBeGreaterThan(t.card.id);
    expect(now(t, t.card)).toMatchObject({ text: M.cancelled(1), buttons: [] });
    expect(t.store.getJob(1)?.state).toBe("cancelled");
    expect(t.store.events(1).at(-1)).toMatchObject({ to: "cancelled", actor: `user:${t.editor.id}` });
  });

  it("says it once when the job had no card to say it on", async () => {
    const t = await previewed({ env: ONE_SIZE });
    const before = t.tg.to(t.editor.id).length;
    await t.tg.text(t.editor, "/cancel");
    const said = t.tg.to(t.editor.id).slice(before);
    expect(said.map((m) => m.text)).toEqual([M.cancelled(1)]);
    expect(now(t, t.preview).buttons).toEqual([]);
  });

  it("calls off a render that is under way, and its slot goes to the next job", async () => {
    const t = await requested({ env: ONE_SLOT });
    const adminCard = await another(t, t.admin);
    const gate = t.renderer.hold();
    await t.tg.press(t.editor, t.card, B.go);
    await t.renderer.held();
    await t.tg.press(t.admin, adminCard, B.go);
    expect([1, 2].map((id) => t.store.getJob(id)?.state)).toEqual(["previewing", "preview_queued"]);

    expect((await command(t, "/cancel")).text).toBe(M.cancelled(1));
    // The gate is still shut: only the cancellation can have ended the first render.
    await t.renderer.held();
    expect([1, 2].map((id) => t.store.getJob(id)?.state)).toEqual(["cancelled", "previewing"]);
    gate.release();
    await t.app.settled();
    expect(t.store.getJob(2)?.state).toBe("preview_ready");
    expect(t.tg.to(t.editor.id).filter((m) => m.method === "sendPhoto")).toEqual([]);
  });

  it("asks which one when several are running; a button cancels its job and goes", async () => {
    const t = await requested({ env: ONE_SIZE });
    const second = await another(t);
    const list = await command(t, "/cancel");
    expect(list.text).toBe(M.chooseCancel);
    expect(list.buttons).toEqual([
      [{ label: "إلغاء #1", data: "j:1:cancel" }],
      [{ label: "إلغاء #2", data: "j:2:cancel" }],
    ]);
    expect([1, 2].map((id) => t.store.getJob(id)?.state)).toEqual(["proposed", "proposed"]);

    expect(await t.tg.press(t.editor, list, "إلغاء #2")).toBeUndefined();
    expect([1, 2].map((id) => t.store.getJob(id)?.state)).toEqual(["proposed", "cancelled"]);
    expect(now(t, second).text).toBe(M.cancelled(2));
    expect(datas(now(t, list))).toEqual(["j:1:cancel"]);
    expect(await t.tg.pressData(t.editor, list.id, "j:2:cancel")).toBe(M.stale);
    // A job's own card keeps what the engine drew on it.
    expect(await t.tg.press(t.editor, t.card, B.cancel)).toBeUndefined();
    expect(now(t, t.card)).toMatchObject({ text: M.cancelled(1), buttons: [] });
  });
});

describe("a command the bot does not know", () => {
  it("is answered with the help", async () => {
    const t = await makeApp();
    expect((await command(t, "/nosuch")).text).toBe(M.help);
    expect((await command(t, "/help")).text).toBe(M.help);
    expect(t.store.listJobs({})).toEqual([]);
  });
});

describe("the command menu", () => {
  it("lists the editors' commands, and /outlets, /groups, /users, /deltemplate, /voices, /signature and /ai for the admins only", () => {
    expect(COMMANDS.map((c) => c.command)).toEqual([
      "start",
      "help",
      "montage",
      "templates",
      "names",
      "terms",
      "status",
      "history",
      "cancel",
    ]);
    expect(ADMIN_COMMANDS.map((c) => c.command)).toEqual([
      ...COMMANDS.map((c) => c.command),
      "outlets",
      "groups",
      "users",
      "deltemplate",
      "voices",
      "signature",
      "ai",
    ]);
    // Everyone in a group sees its menu: /link stands there, and nothing of the admins' own chat.
    expect(GROUP_COMMANDS.map((c) => c.command)).toEqual([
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
    for (const { description } of [...ADMIN_COMMANDS, ...GROUP_COMMANDS])
      expect(description).toMatch(/[\u0600-\u06FF]/);
  });

  it("is given to Telegram at start: once for everyone, and once for each admin", async () => {
    const t = await makeApp();
    await t.app.start();
    await t.app.stop();
    expect(t.tg.calls("setMyCommands")).toEqual([
      { commands: COMMANDS },
      { commands: GROUP_COMMANDS, scope: { type: "all_group_chats" } },
      { commands: ADMIN_COMMANDS, scope: { type: "chat", chat_id: t.admin.id } },
      { commands: ADMIN_COMMANDS, scope: { type: "chat", chat_id: t.admin2.id } },
    ]);
  });

  it("does not keep the bot from starting when Telegram refuses it", async () => {
    const t = await makeApp();
    t.tg.failNext("setMyCommands", { code: 400, description: "Bad Request: chat not found" }, 1, {
      after: 1,
    });
    await t.app.start();
    await t.app.stop();
    expect(t.tg.calls("setMyCommands")).toHaveLength(4);
    expect(t.logs.join("\n")).toContain("chat not found");
  });
});

describe("RELSPOT_TIME_ZONE", () => {
  const env = { RELSPOT_BOT_TOKEN: "1:a", RELSPOT_ADMIN_IDS: "1" };
  const machine = { renderConcurrency: 2 };

  it("is the machine's zone unless set", () => {
    expect(loadBotConfig(env, machine).timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(loadBotConfig({ ...env, RELSPOT_TIME_ZONE: "Asia/Riyadh" }, machine).timeZone).toBe("Asia/Riyadh");
  });

  it("must be a zone the machine knows", () => {
    expect(() => loadBotConfig({ ...env, RELSPOT_TIME_ZONE: "Mars/Olympus" }, machine)).toThrow(
      /RELSPOT_TIME_ZONE/,
    );
  });
});
