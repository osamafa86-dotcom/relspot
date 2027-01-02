import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { B, M } from "../src/messages.ts";
import { Store } from "../src/store/store.ts";
import { makeApp } from "./helpers/app.ts";
import { FakeClaude } from "./helpers/fake-claude.ts";
import {
  datas,
  delivered,
  documents,
  labels,
  last,
  ONE_SIZE,
  posts,
  previewed,
  requested,
  restarted,
  usualDraft,
  withHeadline,
} from "./helpers/flow.ts";
import { photo, repoRoot } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

const ONE_SLOT = { ...ONE_SIZE, RELSPOT_QUEUE_SLOTS: "1" };
const said = (t: {
  tg: { to(id: number): { text?: string }[] };
  editor: { id: number };
}): (string | undefined)[] => t.tg.to(t.editor.id).map((m) => m.text);
const photos = (t: { tg: { to(id: number): { method: string }[] }; editor: { id: number } }): number =>
  t.tg.to(t.editor.id).filter((m) => m.method === "sendPhoto").length;

describe("after a restart, a job whose work was cut off", () => {
  it("is understood again; the proposal arrives, and the editor reads that the bot is back", async () => {
    const old = await makeApp({ env: ONE_SIZE });
    old.claude.hold("understand");
    await old.tg.photo(old.editor, { file: photo, caption: "نص الخبر" });
    await old.claude.held("understand");
    expect(old.store.getJob(1)?.state).toBe("understanding");

    const t = await restarted(old);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(said(t).filter((text) => text === M.resumed(1))).toHaveLength(1);
    const card = t.tg.to(t.editor.id).find((m) => m.id === t.store.getJob(1)?.receiptMessageId);
    expect(labels(card as never)).toEqual([B.go, B.otherTemplate, B.newStyle, B.cancel]);
    expect(t.claude.inputs("understand")).toHaveLength(1);
    expect(M.resumed(1)).toContain("#1");
    // A reply to the note is a word about its job.
    const note = t.tg.to(t.editor.id).find((m) => m.text === M.resumed(1));
    expect(t.store.jobOfMessage(t.editor.id, note?.id ?? 0)).toMatchObject({ jobId: 1 });
  });

  it("gets its preview: the render that was under way is queued again, and one preview arrives", async () => {
    const old = await requested({ env: ONE_SIZE });
    old.renderer.hold();
    await old.tg.press(old.editor, old.card, B.go);
    await old.renderer.held();
    expect(old.store.getJob(1)?.state).toBe("previewing");

    const t = await restarted(old);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
    expect(photos(t)).toBe(1);
    expect(t.renderer.renders.map((r) => r.quality)).toEqual(["preview"]);
    expect(said(t)).toContain(M.resumed(1));
    const back = t.store.events(1).find((e) => e.from === "previewing" && e.to === "preview_queued");
    expect(back).toMatchObject({ actor: "bot", note: "resumed after a restart" });
    expect(labels(last(t))).toEqual([B.approve, B.edit, B.otherTemplate, B.newStyle]);
  });

  it("keeps its place in the queue", async () => {
    const old = await requested({ env: ONE_SLOT });
    await old.tg.photo(old.editor, { file: photo, caption: "خبر ثانٍ" });
    await old.app.settled();
    const second = last(old);
    old.renderer.hold();
    await old.tg.press(old.editor, old.card, B.go);
    await old.renderer.held();
    old.clock.advance(5000);
    await old.tg.press(old.editor, second, B.go);
    old.clock.advance(5000);
    expect([1, 2].map((id) => old.store.getJob(id)?.state)).toEqual(["previewing", "preview_queued"]);

    const t = await restarted(old);
    await t.app.settled();
    expect(t.renderer.renders.map((r) => path.basename(r.jobDir))).toEqual(["1", "2"]);
    expect([1, 2].map((id) => t.store.getJob(id)?.state)).toEqual(["preview_ready", "preview_ready"]);
    // Only the job that was being worked on is told so.
    expect(said(t)).toContain(M.resumed(1));
    expect(said(t)).not.toContain(M.resumed(2));
  });

  it("gets its files once: finals that were being rendered are queued again", async () => {
    const old = await previewed({ env: ONE_SIZE });
    old.renderer.hold();
    await old.tg.press(old.editor, old.preview, B.approve);
    await old.renderer.held();
    const status = old.store.getJob(1)?.statusMessageId;
    expect(old.store.getJob(1)?.state).toBe("rendering_final");

    const t = await restarted(old);
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "delivered", statusMessageId: status });
    expect(documents(t)).toHaveLength(1);
    expect(posts(t)).toHaveLength(4);
    expect(t.claude.inputs("texts")).toHaveLength(1);
    // The run goes on reporting in the status message it had.
    expect(t.tg.to(t.editor.id).find((m) => m.id === status)?.text).toBe(M.delivered(1, 1));
    expect(said(t)).toContain(M.resumed(1));
  });

  it("gets only what is missing of a delivery that was under way", async () => {
    const old = await previewed();
    const stuck = old.tg.hold("sendDocument", 1);
    await old.tg.press(old.editor, old.preview, B.approve);
    await stuck;
    expect(old.store.getJob(1)?.state).toBe("delivering");
    expect(documents(old).map((d) => d.files[0]?.name)).toEqual(["relspot-1-p1-9x16.jpg"]);

    const t = await restarted(old);
    await t.app.settled();
    expect(documents(t).map((d) => d.files[0]?.name)).toEqual([
      "relspot-1-p1-9x16.jpg",
      "relspot-1-p1-1x1.jpg",
    ]);
    expect(posts(t)).toHaveLength(4);
    expect(t.store.getJob(1)?.state).toBe("delivered");
    // Nothing was rendered again.
    expect(t.renderer.renders).toEqual([]);
    expect(said(t)).toContain(M.resumed(1));
  });

  it("gets only the clips that are missing of a delivery of four that was under way", async () => {
    const old = await previewed({ clip: true, pictures: 2 });
    const stuck = old.tg.hold("sendDocument", 1);
    await old.tg.press(old.editor, old.preview, B.approve);
    await stuck;
    expect(old.store.getJob(1)?.state).toBe("delivering");
    expect(documents(old).map((d) => d.files[0]?.name)).toEqual(["relspot-1-p1-9x16.mp4"]);

    const t = await restarted(old);
    await t.app.settled();
    expect(documents(t).map((d) => d.files[0]?.name)).toEqual([
      "relspot-1-p1-9x16.mp4",
      "relspot-1-p1-1x1.mp4",
      "relspot-1-p2-9x16.mp4",
      "relspot-1-p2-1x1.mp4",
    ]);
    expect(t.store.getJob(1)?.state).toBe("delivered");
    // Nothing was rendered again.
    expect(t.renderer.renders).toEqual([]);
  });

  it("asks Claude for no texts when all of them had arrived", async () => {
    const old = await delivered({ env: ONE_SIZE });
    // The record a crash right after the last text leaves: everything arrived, the job never moved on.
    for (const [from, to] of [
      ["delivered", "preview_queued"],
      ["preview_queued", "previewing"],
      ["previewing", "preview_ready"],
      ["preview_ready", "final_queued"],
      ["final_queued", "rendering_final"],
      ["rendering_final", "delivering"],
    ] as const) {
      old.store.moveJob(1, from, to, { actor: "test", now: old.clock.now() });
    }
    expect(old.store.getJob(1)?.state).toBe("delivering");
    expect(old.store.deliveredKeys(1, 1)).toHaveLength(5);

    const t = await restarted(old);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("delivered");
    expect(t.claude.inputs("texts")).toEqual([]);
    expect(documents(t)).toHaveLength(1);
    expect(posts(t)).toHaveLength(4);
  });

  it("has the stored instruction of its edit applied", async () => {
    const old = await previewed({ env: ONE_SIZE });
    old.claude.hold("edit");
    await old.tg.text(old.editor, "اختصر العنوان", { replyTo: old.preview.id });
    await old.claude.held("edit");
    expect(old.store.getJob(1)?.state).toBe("editing");

    const claude = new FakeClaude();
    claude.reply("edit", withHeadline("افتتاح الخط", usualDraft));
    const t = await restarted(old, { claude });
    await t.app.settled();
    expect(claude.inputs("edit").map((input) => input.instruction)).toEqual(["اختصر العنوان"]);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });
    expect(photos(t)).toBe(2);
    expect(datas(last(t))).toContain("j:1:ok:2");
    expect(said(t)).toContain(M.resumed(1));
  });

  it("is understood again when its proposal never reached Telegram", async () => {
    const old = await makeApp({ env: ONE_SIZE });
    old.tg.failNext("editMessageText", { code: 403, description: "Forbidden: bot was blocked by the user" });
    await old.tg.photo(old.editor, { file: photo, caption: "نص الخبر" });
    await old.app.settled();
    expect(old.store.getJob(1)?.state).toBe("understanding");
    expect(last(old).text).toBe(M.receiptWorking(1));

    const t = await restarted(old);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
    const card = t.tg.to(t.editor.id).find((m) => m.id === t.store.getJob(1)?.receiptMessageId);
    expect(labels(card as never)).toEqual([B.go, B.otherTemplate, B.newStyle, B.cancel]);
  });
});

describe("after a restart, a job that waits for its editor", () => {
  it("gets its proposal when none is on screen", async () => {
    const old = await requested({ env: ONE_SIZE });
    old.store.patchJob(1, { receiptMessageId: null }, old.clock.now());
    const before = old.tg.to(old.editor.id).length;

    const t = await restarted(old);
    await t.app.settled();
    const sent = t.tg.to(t.editor.id).slice(before);
    expect(sent).toHaveLength(1);
    expect(labels(sent[0] as never)).toEqual([B.go, B.otherTemplate, B.newStyle, B.cancel]);
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", receiptMessageId: sent[0]?.id });
    await t.tg.press(t.editor, sent[0] as never, B.go);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
  });

  it("gets its question when none is on screen", async () => {
    const old = await makeApp({ env: ONE_SIZE });
    old.claude.reply("understand", { ...usualDraft, outcome: "question", question: "ما العنوان؟" });
    await old.tg.photo(old.editor, { file: photo, caption: "نص الخبر" });
    await old.app.settled();
    old.store.patchJob(1, { receiptMessageId: null }, old.clock.now());
    const before = old.tg.to(old.editor.id).length;

    const t = await restarted(old);
    await t.app.settled();
    const sent = t.tg.to(t.editor.id).slice(before);
    expect(sent.map((m) => m.text)).toEqual([M.question(1, "ما العنوان؟")]);
    expect(t.store.getJob(1)).toMatchObject({ state: "asking", receiptMessageId: sent[0]?.id });
  });

  it("gets its preview when the record says ready and nothing was sent", async () => {
    const old = await requested({ env: ONE_SIZE });
    for (const [from, to] of [
      ["proposed", "preview_queued"],
      ["preview_queued", "previewing"],
      ["previewing", "preview_ready"],
    ] as const) {
      old.store.moveJob(1, from, to, { actor: "test", now: old.clock.now() });
    }

    const t = await restarted(old);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
    expect(photos(t)).toBe(1);
    expect(t.store.messagesOf(1, "preview")).toHaveLength(1);
  });

  it("is left as it is when its message is there, and goes on from it", async () => {
    const old = await previewed({ env: ONE_SIZE });
    await old.tg.photo(old.editor, { file: photo, caption: "خبر ثانٍ" });
    await old.app.settled();
    const second = last(old);
    const before = said(old);

    const t = await restarted(old);
    await t.app.settled();
    expect(said(t)).toEqual(before);
    expect([1, 2].map((id) => t.store.getJob(id)?.state)).toEqual(["preview_ready", "proposed"]);
    expect(t.renderer.renders).toEqual([]);
    // The buttons sent by the old process work in the new one.
    await t.tg.press(t.editor, old.preview, B.approve);
    await t.tg.press(t.editor, second, B.cancel);
    await t.app.settled();
    expect([1, 2].map((id) => t.store.getJob(id)?.state)).toEqual(["delivered", "cancelled"]);
  });

  it("can still answer the question it was asked", async () => {
    const old = await makeApp({ env: ONE_SIZE });
    old.claude.reply("understand", { ...usualDraft, outcome: "question", question: "ما العنوان؟" });
    await old.tg.photo(old.editor, { file: photo, caption: "نص الخبر" });
    await old.app.settled();
    expect(old.store.getJob(1)?.state).toBe("asking");

    const t = await restarted(old);
    await t.app.settled();
    await t.tg.text(t.editor, "افتتاح الخط الجديد");
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(t.claude.inputs("understand")).toHaveLength(1);
  });

  it("leaves a finished job alone", async () => {
    const old = await delivered({ env: ONE_SIZE });
    const before = said(old);
    const t = await restarted(old);
    await t.app.settled();
    expect(said(t)).toEqual(before);
    expect(t.store.getJob(1)?.state).toBe("delivered");
  });
});

describe("after a restart, a request that was still arriving", () => {
  it("begins once its quiet period has passed: an album that was whole", async () => {
    const old = await makeApp({ env: ONE_SIZE });
    for (let i = 0; i < 2; i++) {
      await old.tg.photo(old.editor, {
        file: photo,
        groupId: "album",
        ...(i === 0 ? { caption: "نص الخبر" } : {}),
      });
    }
    expect(old.store.getJob(1)?.state).toBe("collecting");

    const t = await restarted(old);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("collecting");
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(t.claude.inputs("understand")[0]?.media).toHaveLength(2);
  });

  it("takes its text when that comes in time", async () => {
    const old = await makeApp({ env: ONE_SIZE });
    await old.tg.photo(old.editor, { file: photo });
    expect(said(old)).toEqual([M.sendText(1)]);

    const t = await restarted(old);
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    // It was asked for its text before the restart: once is enough.
    expect(said(t)).toEqual([M.sendText(1)]);
    await t.tg.text(t.editor, "نص الخبر");
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });

  it("is asked for its text when the restart came before the question", async () => {
    const old = await makeApp({ env: ONE_SIZE });
    // Neither the question nor the word that something went wrong got through.
    old.tg.failNext("sendMessage", { code: 403, description: "Forbidden: bot was blocked by the user" }, 2);
    await old.tg.photo(old.editor, { file: photo });
    expect(said(old)).toEqual([]);

    const t = await restarted(old);
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    expect(said(t)).toEqual([M.sendText(1)]);
  });

  it("is expired, silently, when it has waited for its text longer than it may", async () => {
    const old = await makeApp({ env: ONE_SIZE });
    await old.tg.photo(old.editor, { file: photo });
    old.clock.advance(old.config.pendingTextMs + 1);

    const t = await restarted(old);
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("expired");
    expect(t.store.events(1).at(-1)).toMatchObject({ to: "expired", actor: "bot" });
    expect(said(t)).toEqual([M.sendText(1)]);
    // The next text is a text without a picture, not this job's.
    await t.tg.text(t.editor, "نص متأخر");
    expect(t.store.getJob(1)?.state).toBe("expired");
  });
});

describe("start()", () => {
  it("tells each admin that the bot is up, with its version", async () => {
    const t = await makeApp();
    await t.app.start();
    const version = JSON.parse(
      readFileSync(path.join(repoRoot, "packages/bot/package.json"), "utf8"),
    ).version;
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect([t.admin, t.admin2].map((a) => t.tg.to(a.id).map((m) => m.text))).toEqual([
      [M.started(version)],
      [M.started(version)],
    ]);
    expect(M.started(version)).toContain(version);
    expect(t.tg.to(t.editor.id)).toEqual([]);
    await t.app.stop();
  });

  it("recovers before it listens", async () => {
    const old = await makeApp({ env: ONE_SIZE });
    old.claude.hold("understand");
    await old.tg.photo(old.editor, { file: photo, caption: "نص الخبر" });
    await old.claude.held("understand");
    const t = await restarted(old);
    const resumed = t.logs.findIndex((line) => line.includes("jobs were resumed"));
    const listening = t.logs.findIndex((line) => line.includes("the bot is listening"));
    expect(resumed).toBeGreaterThanOrEqual(0);
    expect(listening).toBeGreaterThan(resumed);
    expect(JSON.parse(t.logs[resumed] ?? "{}")).toMatchObject({ jobs: [1] });
  });

  it("starts although an admin cannot be reached", async () => {
    const t = await makeApp();
    t.tg.failNext("sendMessage", {
      code: 403,
      description: "Forbidden: bot can't initiate conversation with a user",
    });
    await t.app.start();
    expect(t.tg.to(t.admin2.id).map((m) => m.text)).toHaveLength(1);
    expect(t.logs.join("\n")).toContain("can't initiate conversation");
    await t.app.stop();
  });
});

describe("stop()", () => {
  it("waits for a running render, starts no other, then closes the renderer and the store", async () => {
    const t = await requested({ env: ONE_SLOT });
    await t.tg.photo(t.editor, { file: photo, caption: "خبر ثانٍ" });
    await t.app.settled();
    const second = last(t);
    await t.app.start();
    const gate = t.renderer.hold();
    await t.tg.press(t.editor, t.card, B.go);
    await t.renderer.held();
    await t.tg.press(t.editor, second, B.go);

    let stopped = false;
    const stopping = t.app.stop().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(stopped).toBe(false);
    expect(t.renderer.closed).toBe(false);
    expect([1, 2].map((id) => t.store.getJob(id)?.state)).toEqual(["previewing", "preview_queued"]);

    gate.release();
    await stopping;
    expect(t.renderer.closed).toBe(true);
    // The render in hand was finished and shown; the one that waited was left for the next start.
    expect(t.renderer.renders).toHaveLength(1);
    expect(t.tg.to(t.editor.id).filter((m) => m.method === "sendPhoto")).toHaveLength(1);
    expect(() => t.store.getJob(1)).toThrow(/not open/);
  });

  it("leaves what waited in the queue for the next start", async () => {
    const file = path.join(await tempDir(), "relspot.db");
    const old = await makeApp({ env: ONE_SLOT, store: new Store(file) });
    for (const caption of ["خبر أول", "خبر ثانٍ"]) {
      await old.tg.photo(old.editor, { file: photo, caption });
      await old.app.settled();
    }
    const [first, second] = old.tg.to(old.editor.id);
    await old.app.start();
    const gate = old.renderer.hold();
    await old.tg.press(old.editor, first as never, B.go);
    await old.renderer.held();
    await old.tg.press(old.editor, second as never, B.go);
    const stopping = old.app.stop();
    gate.release();
    await stopping;

    const store = new Store(file);
    expect([1, 2].map((id) => store.getJob(id)?.state)).toEqual(["preview_ready", "preview_queued"]);
    const t = await makeApp({ env: ONE_SLOT, store, dataDir: old.dataDir, tg: old.tg, clock: old.clock });
    await t.app.start();
    await t.app.settled();
    expect(store.getJob(2)?.state).toBe("preview_ready");
    // It only waited: there is nothing to say about it.
    expect(said(t)).not.toContain(M.resumed(2));
    await t.app.stop();
  });

  it("lets no handler run after it, and can be called again", async () => {
    const t = await makeApp();
    await t.app.start();
    await t.app.stop();
    await t.tg.text(t.editor, "/help");
    await t.tg.photo(t.editor, { file: photo, caption: "نص" });
    expect(t.tg.to(t.editor.id)).toEqual([]);
    await t.app.stop();
  });

  it("drops the waits of requests still arriving: they are taken up at the next start", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    await t.app.start();
    for (let i = 0; i < 2; i++) {
      await t.tg.photo(t.editor, { file: photo, groupId: "album", ...(i === 0 ? { caption: "نص" } : {}) });
    }
    expect(t.clock.pending).toBeGreaterThan(0);
    await t.app.stop();
    expect(t.clock.pending).toBe(0);
  });
});
