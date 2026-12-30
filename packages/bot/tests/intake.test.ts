import { statSync } from "node:fs";
import { Bot, type Context } from "grammy";
import { describe, expect, it } from "vitest";
import { loadBotConfig } from "../src/config.ts";
import { registerIntake } from "../src/intake.ts";
import { M } from "../src/messages.ts";
import { Store } from "../src/store/store.ts";
import { makeApp } from "./helpers/app.ts";
import { FakeClock } from "./helpers/fake-clock.ts";
import { FakeTelegram, type FakeUser } from "./helpers/fake-telegram.ts";
import { photo } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

const editor: FakeUser = { id: 2001, first_name: "سلمى" };

/** The intake alone: what it calls `ready` with, and which texts it lets someone else claim. */
async function setup(env: Record<string, string> = {}) {
  const dir = await tempDir();
  const tg = new FakeTelegram({ dir });
  const config = loadBotConfig(
    { RELSPOT_BOT_TOKEN: tg.token, RELSPOT_ADMIN_IDS: "1", RELSPOT_DATA_DIR: dir, ...env },
    { renderConcurrency: 1 },
  );
  const store = new Store(":memory:");
  const clock = new FakeClock();
  const bot = new Bot(tg.token, { botInfo: tg.botInfo });
  const ready: number[] = [];
  const offered: string[] = [];
  const work: Promise<unknown>[] = [];
  const hooks = { claim: false };
  registerIntake(
    bot,
    {
      config,
      store,
      clock,
      log: { info() {}, warn() {}, error() {} },
      track: (promise) => void work.push(promise),
    },
    {
      ready: (jobId) => void ready.push(jobId),
      text: async (_ctx: Context, text: string) => {
        offered.push(text);
        return hooks.claim;
      },
      admit: async () => "ok" as const,
    },
  );
  tg.attach(bot);
  /** Lets a quiet period end: moves the clock and waits for what the timers started. */
  const pass = async (ms: number) => {
    clock.advance(ms);
    while (work.length > 0) await work.shift();
  };
  const said = () => tg.to(editor.id).map((m) => m.text);
  return { tg, config, store, clock, ready, offered, hooks, pass, said };
}

describe("media with its text", () => {
  it("starts a job at once", async () => {
    const { tg, store, ready, said } = await setup();
    await tg.photo(editor, { file: photo, caption: "  نص الخبر  " });
    expect(ready).toEqual([1]);
    expect(store.getJob(1)).toMatchObject({
      state: "understanding",
      editorText: "نص الخبر",
      ownerId: editor.id,
      chatId: editor.id,
    });
    expect(store.listMedia(1)).toMatchObject([
      { mediaId: "m1", kind: "image", sentAsFile: false, mime: "image/jpeg", file: null },
    ]);
    // Intake says nothing here: the receipt belongs to whoever takes the job on.
    expect(said()).toEqual([]);
  });

  it("keeps the largest size of a photo", async () => {
    const { tg, store } = await setup();
    await tg.photo(editor, { file: photo, caption: "خبر", width: 2000, height: 1500 });
    // The fake offers three sizes, numbered in order: the last is the largest.
    expect(store.listMedia(1)).toMatchObject([
      { fileId: "file-3", width: 2000, height: 1500, bytes: statSync(photo).size },
    ]);
  });

  it("takes a picture sent as a file as such", async () => {
    const { tg, store, ready } = await setup();
    await tg.document(editor, { file: photo, mime: "image/png", name: "تصميم نهائي.png", caption: "خبر" });
    expect(ready).toEqual([1]);
    expect(store.listMedia(1)).toMatchObject([
      { kind: "image", sentAsFile: true, mime: "image/png", fileName: "تصميم نهائي.png", width: null },
    ]);
  });

  it("takes a file with a picture's extension even when its type says nothing", async () => {
    const { tg, store } = await setup();
    await tg.document(editor, {
      file: photo,
      mime: "application/octet-stream",
      name: "IMG_0042.JPG",
      caption: "خبر",
    });
    expect(store.listMedia(1)).toHaveLength(1);
  });
});

describe("media without text", () => {
  it("asks for the text, and the next text within ten minutes completes the job", async () => {
    const { tg, store, clock, ready, said } = await setup();
    await tg.photo(editor, { file: photo });
    expect(said()).toEqual([M.sendText(1)]);
    expect(ready).toEqual([]);
    expect(store.getJob(1)?.state).toBe("collecting");

    clock.advance(600_000);
    await tg.text(editor, "النص");
    expect(ready).toEqual([1]);
    expect(store.getJob(1)).toMatchObject({ state: "understanding", editorText: "النص" });
    expect(said()).toEqual([M.sendText(1)]);
  });

  it("is too late one millisecond after: the bot asks for the media and the waiting job is expired", async () => {
    const { tg, store, clock, ready, said } = await setup();
    await tg.photo(editor, { file: photo });
    clock.advance(600_001);
    await tg.text(editor, "النص");
    expect(said().at(-1)).toBe(M.sendMedia);
    expect(store.getJob(1)?.state).toBe("expired");
    expect(ready).toEqual([]);
  });

  it("follows the setting for how long the text may take", async () => {
    const { tg, store, clock } = await setup({ RELSPOT_PENDING_TEXT_MINUTES: "2" });
    await tg.photo(editor, { file: photo });
    clock.advance(120_001);
    await tg.text(editor, "النص");
    expect(store.getJob(1)?.state).toBe("expired");
  });

  it("asks for the media when a text arrives and nothing is waiting", async () => {
    const { tg, store, ready, said } = await setup();
    await tg.text(editor, "نص بلا مادة");
    expect(said()).toEqual([M.sendMedia]);
    expect(store.listJobs({})).toEqual([]);
    expect(ready).toEqual([]);
  });

  it("adds pictures sent one by one to the waiting job, without asking again", async () => {
    const { tg, store, clock, ready, said } = await setup();
    await tg.photo(editor, { file: photo });
    clock.advance(60_000);
    await tg.photo(editor, { file: photo });
    await tg.document(editor, { file: photo, mime: "image/jpeg", name: "c.jpg" });
    expect(said()).toEqual([M.sendText(1)]);
    // The ten minutes run from the last picture.
    clock.advance(600_000);
    await tg.text(editor, "النص");
    expect(ready).toEqual([1]);
    expect(store.listMedia(1).map((m) => [m.mediaId, m.sentAsFile])).toEqual([
      ["m1", false],
      ["m2", false],
      ["m3", true],
    ]);
  });

  it("lets a picture with a caption complete the waiting job", async () => {
    const { tg, store, ready } = await setup();
    await tg.photo(editor, { file: photo });
    await tg.photo(editor, { file: photo, caption: "النص" });
    expect(ready).toEqual([1]);
    expect(store.listMedia(1)).toHaveLength(2);
    expect(store.getJob(1)?.editorText).toBe("النص");
  });

  it("opens a new job for a picture that arrives after the waiting one ran out of time", async () => {
    const { tg, store, clock, said } = await setup();
    await tg.photo(editor, { file: photo });
    clock.advance(600_001);
    await tg.photo(editor, { file: photo });
    expect(store.getJob(1)?.state).toBe("expired");
    expect(store.getJob(2)?.state).toBe("collecting");
    expect(store.listMedia(2)).toHaveLength(1);
    expect(said()).toEqual([M.sendText(1), M.sendText(2)]);
  });

  it("refuses an eleventh picture and keeps the ten", async () => {
    const { tg, store, said, ready } = await setup();
    for (let i = 0; i < 11; i++) await tg.photo(editor, { file: photo });
    expect(store.listMedia(1)).toHaveLength(10);
    expect(said()).toEqual([M.sendText(1), M.tooMany(10)]);
    await tg.text(editor, "النص");
    expect(ready).toEqual([1]);
  });
});

describe("an album", () => {
  it("becomes one job, in message order, with the caption as its text, after the quiet period", async () => {
    const { tg, store, config, ready, pass, said } = await setup();
    await tg.photo(editor, { file: photo, groupId: "g1", messageId: 12 });
    await tg.photo(editor, { file: photo, groupId: "g1", messageId: 10, caption: "نص الألبوم" });
    await tg.photo(editor, { file: photo, groupId: "g1", messageId: 11, width: 640, height: 480 });
    expect(ready).toEqual([]);

    await pass(config.albumWaitMs - 1);
    expect(ready).toEqual([]);
    await pass(1);
    expect(ready).toEqual([1]);
    expect(store.listJobs({})).toHaveLength(1);
    expect(store.getJob(1)).toMatchObject({
      state: "understanding",
      editorText: "نص الألبوم",
      mediaGroupId: "g1",
    });
    expect(store.listMedia(1).map((m) => [m.mediaId, m.messageId, m.width])).toEqual([
      ["m1", 10, 1280],
      ["m2", 11, 640],
      ["m3", 12, 1280],
    ]);
    expect(said()).toEqual([]);
    await pass(60_000);
    expect(ready).toEqual([1]);
  });

  it("waits again for each item that arrives", async () => {
    const { tg, config, ready, pass } = await setup();
    await tg.photo(editor, { file: photo, groupId: "g1", caption: "نص" });
    await pass(config.albumWaitMs - 1);
    await tg.photo(editor, { file: photo, groupId: "g1" });
    await pass(config.albumWaitMs - 1);
    expect(ready).toEqual([]);
    await pass(1);
    expect(ready).toEqual([1]);
  });

  it("asks for the text once when it has no caption", async () => {
    const { tg, store, config, ready, pass, said } = await setup();
    for (const messageId of [5, 6, 7]) await tg.photo(editor, { file: photo, groupId: "g2", messageId });
    expect(said()).toEqual([]);
    await pass(config.albumWaitMs);
    expect(said()).toEqual([M.sendText(1)]);
    expect(ready).toEqual([]);
    await tg.text(editor, "النص");
    expect(ready).toEqual([1]);
    expect(store.listMedia(1)).toHaveLength(3);
  });

  it("joins the job that already waits for its text", async () => {
    const { tg, store, config, ready, pass, said } = await setup();
    await tg.photo(editor, { file: photo });
    await tg.photo(editor, { file: photo, groupId: "g3" });
    await tg.photo(editor, { file: photo, groupId: "g3" });
    await pass(config.albumWaitMs);
    expect(said()).toEqual([M.sendText(1)]);
    await tg.text(editor, "النص");
    expect(ready).toEqual([1]);
    expect(store.listMedia(1)).toHaveLength(3);
    expect(store.listJobs({})).toHaveLength(1);
  });

  it("takes a text sent along with it as more of its text", async () => {
    // A forwarded post: the album with a short caption, then the body as a message of its own.
    const { tg, store, config, ready, pass } = await setup();
    await tg.photo(editor, { file: photo, groupId: "g4", caption: "العنوان" });
    await tg.photo(editor, { file: photo, groupId: "g4" });
    await tg.text(editor, "تفاصيل الخبر");
    expect(ready).toEqual([]);
    await pass(config.albumWaitMs);
    expect(ready).toEqual([1]);
    expect(store.getJob(1)?.editorText).toBe("العنوان\nتفاصيل الخبر");
  });

  it("skips its videos with one note and makes a job of the pictures", async () => {
    const { tg, store, config, ready, pass, said } = await setup();
    await tg.photo(editor, { file: photo, groupId: "g5", caption: "نص" });
    await tg.video(editor, { groupId: "g5" });
    await tg.photo(editor, { file: photo, groupId: "g5" });
    await pass(config.albumWaitMs);
    expect(ready).toEqual([1]);
    expect(store.listMedia(1)).toHaveLength(2);
    expect(said()).toEqual([M.videoSkipped(1)]);
  });

  it("says once that video comes later when it holds nothing else", async () => {
    const { tg, store, config, pass, said } = await setup();
    await tg.video(editor, { groupId: "g6", caption: "نص" });
    await tg.video(editor, { groupId: "g6" });
    expect(said()).toEqual([]);
    await pass(config.albumWaitMs);
    expect(said()).toEqual([M.videoLater]);
    expect(store.listJobs({})).toEqual([]);
  });

  it("does not add a picture that arrives after the job began", async () => {
    const { tg, store, config, ready, pass, said } = await setup();
    await tg.photo(editor, { file: photo, groupId: "g7", caption: "نص" });
    await pass(config.albumWaitMs);
    await tg.photo(editor, { file: photo, groupId: "g7" });
    await pass(config.albumWaitMs);
    expect(ready).toEqual([1]);
    expect(store.listMedia(1)).toHaveLength(1);
    expect(store.listJobs({})).toHaveLength(1);
    expect(said()).toEqual([M.lateMedia(1)]);
  });
});

describe("what is not a picture", () => {
  it("refuses a PDF and opens no job", async () => {
    const { tg, store, said } = await setup();
    await tg.document(editor, { file: photo, mime: "application/pdf", name: "report.pdf", caption: "نص" });
    expect(said()).toEqual([M.unsupportedKind]);
    expect(store.listJobs({})).toEqual([]);
  });

  it("says video comes later for a video, an animation and a video sent as a file", async () => {
    const { tg, store, said } = await setup();
    await tg.video(editor, { caption: "نص" });
    await tg.message(editor, {
      animation: { file_id: "a", file_unique_id: "a", width: 1, height: 1, duration: 1 },
      document: { file_id: "a", file_unique_id: "a", mime_type: "video/mp4" },
    });
    await tg.document(editor, { file: photo, mime: "video/quicktime", name: "clip.mov" });
    await tg.message(editor, { video_note: { file_id: "n", file_unique_id: "n", length: 240, duration: 5 } });
    expect(said()).toEqual([M.videoLater, M.videoLater, M.videoLater, M.videoLater]);
    expect(store.listJobs({})).toEqual([]);
  });

  it("refuses a sticker or a voice note the same way as any other file", async () => {
    const { tg, said } = await setup();
    await tg.message(editor, { voice: { file_id: "v", file_unique_id: "v", duration: 3 } });
    expect(said()).toEqual([M.unsupportedKind]);
  });

  it("does not take a command it does not know for a text: it answers with the help", async () => {
    const { tg, store, said, ready } = await setup();
    await tg.photo(editor, { file: photo });
    await tg.text(editor, "/nosuch");
    expect(said().at(-1)).toBe(M.help);
    expect(ready).toEqual([]);
    expect(store.getJob(1)?.state).toBe("collecting");
  });
});

describe("a long text that Telegram split", () => {
  const part1 = "ن".repeat(4096);

  it("waits for the continuation and joins it to the job's text", async () => {
    const { tg, store, config, ready, pass } = await setup();
    await tg.photo(editor, { file: photo });
    await tg.text(editor, part1);
    expect(ready).toEqual([]);
    await tg.text(editor, "البقية");
    expect(ready).toEqual([1]);
    expect(store.getJob(1)?.editorText).toBe(`${part1}\nالبقية`);
    await pass(config.albumWaitMs);
    expect(ready).toEqual([1]);
  });

  it("starts after the wait when no continuation comes", async () => {
    const { tg, store, config, ready, pass } = await setup();
    await tg.photo(editor, { file: photo });
    await tg.text(editor, part1);
    await pass(config.albumWaitMs - 1);
    expect(ready).toEqual([]);
    await pass(1);
    expect(ready).toEqual([1]);
    expect(store.getJob(1)?.editorText).toBe(part1);
  });

  it("keeps waiting through a middle part that is long too", async () => {
    const { tg, store, ready } = await setup();
    await tg.photo(editor, { file: photo });
    await tg.text(editor, part1);
    await tg.text(editor, part1);
    expect(ready).toEqual([]);
    await tg.text(editor, "النهاية");
    expect(ready).toEqual([1]);
    expect(store.getJob(1)?.editorText).toBe(`${part1}\n${part1}\nالنهاية`);
  });

  // The desktop app cuts a pasted article at a paragraph break in the second half of the
  // 4096 characters, not at the limit itself: the first part can be much shorter than it.
  it("joins a continuation when the first part was cut early, at a paragraph break", async () => {
    const { tg, store, ready } = await setup();
    const first = `${"ن".repeat(2100)}\n\n${"م".repeat(60)}`;
    await tg.photo(editor, { file: photo });
    await tg.text(editor, first);
    expect(ready).toEqual([]);
    await tg.text(editor, "بقية المقال");
    expect(ready).toEqual([1]);
    expect(store.getJob(1)?.editorText).toBe(`${first}\nبقية المقال`);
  });

  it("does not wait for a short text", async () => {
    const { tg, ready } = await setup();
    await tg.photo(editor, { file: photo });
    await tg.text(editor, "ن".repeat(1999));
    expect(ready).toEqual([1]);
  });
});

describe("a text someone else claims", () => {
  it("is not treated as a request, nor as the text of a waiting job", async () => {
    const { tg, store, hooks, offered, ready, said } = await setup();
    await tg.photo(editor, { file: photo });
    hooks.claim = true;
    await tg.text(editor, "كبّر العنوان");
    expect(offered).toEqual(["كبّر العنوان"]);
    expect(ready).toEqual([]);
    expect(store.getJob(1)?.editorText).toBe("");
    expect(said()).toEqual([M.sendText(1)]);
  });

  it("is offered before the bot asks for media", async () => {
    const { tg, hooks, said } = await setup();
    hooks.claim = true;
    await tg.text(editor, "جواب");
    expect(said()).toEqual([]);
  });
});

describe("an update delivered twice", () => {
  it("makes one job with one media", async () => {
    const { tg, store, editor: allowed } = await makeApp();
    await tg.photo(allowed, { file: photo, caption: "خبر" });
    await tg.redeliver();
    expect(store.listJobs({ ownerId: allowed.id })).toHaveLength(1);
    expect(store.listMedia(1)).toHaveLength(1);
  });

  it("is answered once: the second delivery of a text says nothing", async () => {
    const { tg, editor: allowed } = await makeApp();
    await tg.text(allowed, "نص بلا مادة");
    await tg.redeliver();
    expect(tg.to(allowed.id).map((m) => m.text)).toEqual([M.sendMedia]);
  });

  it("is handled again when the first time broke halfway, and finishes what it began", async () => {
    const { tg, store, editor: allowed } = await makeApp();
    const patchJob = store.patchJob.bind(store);
    let broken = false;
    store.patchJob = (...args) => {
      if (!broken) {
        broken = true;
        throw new Error("disk full");
      }
      patchJob(...args);
    };
    await tg.photo(allowed, { file: photo, caption: "خبر" });
    expect(tg.to(allowed.id).at(-1)?.text).toBe(M.unexpected);
    expect(store.getJob(1)?.state).toBe("collecting");

    await tg.redeliver();
    expect(store.listJobs({})).toHaveLength(1);
    expect(store.listMedia(1)).toHaveLength(1);
    expect(store.getJob(1)?.editorText).toBe("خبر");
    expect(store.getJob(1)?.state).not.toBe("collecting");
  });

  it("is not confused with a new update that happens to reuse nothing", async () => {
    const { tg, editor: allowed } = await makeApp();
    await tg.text(allowed, "/help");
    await tg.text(allowed, "/help");
    expect(tg.to(allowed.id)).toHaveLength(2);
  });

  it("remembers what it handled across a restart", async () => {
    const first = await makeApp();
    await first.tg.text(first.editor, "نص بلا مادة");
    const second = await makeApp({ store: first.store, dataDir: first.dataDir });
    second.tg.open(second.editor);
    await second.tg.redeliver(first.tg.lastUpdate);
    expect(second.tg.to(second.editor.id)).toEqual([]);
    // Something new is still answered.
    await second.tg.text(second.editor, "نص آخر");
    expect(second.tg.to(second.editor.id).map((m) => m.text)).toEqual([M.sendMedia]);
  });
});
