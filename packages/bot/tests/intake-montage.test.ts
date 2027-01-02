import { Bot, type Context } from "grammy";
import { describe, expect, it } from "vitest";
import { loadBotConfig } from "../src/config.ts";
import { createDrive, readDriveCredentials } from "../src/drive.ts";
import { registerIntake } from "../src/intake.ts";
import { B, M } from "../src/messages.ts";
import { Store } from "../src/store/store.ts";
import { FakeClock } from "./helpers/fake-clock.ts";
import { ACCOUNT, driveFile, type FakeEntry, fakeDrive, folder } from "./helpers/fake-drive.ts";
import { type FakeGroup, FakeTelegram, type FakeUser, type Sent } from "./helpers/fake-telegram.ts";
import { clip, photo } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

const editor: FakeUser = { id: 2001, first_name: "سلمى" };
const colleague: FakeUser = { id: 2002, first_name: "هدى" };
const group: FakeGroup = { id: -1001000, title: "أخبار" };
const MB = 1024 * 1024;
const HOUR = 3_600_000;
const FOLDER = "https://drive.google.com/drive/folders/folder-of-the-day?usp=sharing";

/** The intake alone, with a Drive behind it when it is given what is there. */
async function setup(opts: { env?: Record<string, string>; drive?: FakeEntry[] } = {}) {
  const dir = await tempDir();
  const tg = new FakeTelegram({ dir });
  const config = loadBotConfig(
    { RELSPOT_BOT_TOKEN: tg.token, RELSPOT_ADMIN_IDS: "1", RELSPOT_DATA_DIR: dir, ...opts.env },
    { renderConcurrency: 1 },
  );
  const store = new Store(":memory:");
  const clock = new FakeClock();
  const google = opts.drive === undefined ? undefined : await fakeDrive(opts.drive);
  const credentials = google === undefined ? undefined : readDriveCredentials(google.account);
  const ready: number[] = [];
  const offered: string[] = [];
  const work: Promise<unknown>[] = [];
  const state = { room: "ok" as "ok" | "disk_guard" | "over_budget" };
  const admitted: number[] = [];
  const begun = () => {
    const bot = new Bot(tg.token, { botInfo: tg.botInfo });
    const intake = registerIntake(
      bot,
      {
        config,
        store,
        clock,
        log: { info() {}, warn() {}, error() {} },
        track: (promise) => void work.push(promise),
        ...(google === undefined || credentials === undefined
          ? {}
          : { drive: createDrive({ credentials, baseUrl: google.url, pause: async () => {} }) }),
      },
      {
        ready: (jobId) => void ready.push(jobId),
        text: async (_ctx: Context, text: string) => {
          offered.push(text);
          return false;
        },
        reference: async () => {},
        admit: async (bytes: number) => {
          admitted.push(bytes);
          return state.room;
        },
      },
    );
    tg.attach(bot);
    return intake;
  };
  const intake = begun();
  /** Waits for what runs beside the updates. */
  const settled = async () => {
    while (work.length > 0) await work.shift();
  };
  /** Lets the quiet period after the last message end. */
  const quiet = async (ms = config.albumWaitMs) => {
    await settled();
    clock.advance(ms);
    await settled();
  };
  const sent = (chat = editor.id): Sent[] => tg.to(chat);
  const card = (chat = editor.id): Sent => {
    const newest = sent(chat).at(-1);
    if (newest === undefined) throw new Error("nothing was said");
    return newest;
  };
  const labels = (message: Sent): string[] => message.buttons.flat().map((button) => button.label);
  const sound = (from: FakeUser, name = "music.mp3", over: { chat?: FakeGroup } = {}) =>
    tg.message(
      from,
      {
        audio: {
          file_id: `s-${name}`,
          file_unique_id: name,
          duration: 60,
          file_name: name,
          mime_type: "audio/mpeg",
          file_size: 900,
        },
      },
      over,
    );
  return {
    ...{ tg, config, store, clock, google, ready, offered, admitted, state },
    intake,
    begun,
    settled,
    quiet,
    sent,
    card,
    labels,
    sound,
  };
}

describe("/montage", () => {
  it("opens a gathering that counts what comes, and begins when it is told to", async () => {
    const t = await setup();
    await t.tg.text(editor, "/montage");
    expect(t.store.getJob(1)).toMatchObject({ kind: "montage", state: "collecting" });
    expect(t.card().text).toBe(
      M.gathering({ jobId: 1, clips: 0, pictures: 0, sounds: 0, documents: 0, text: false, waits: "button" }),
    );
    expect(t.labels(t.card())).toEqual([B.cancel]);

    await t.tg.video(editor, { file: clip, groupId: "a" });
    await t.tg.video(editor, { file: clip, groupId: "a" });
    await t.tg.photo(editor, { file: photo });
    await t.sound(editor);
    await t.tg.document(editor, { file: photo, mime: "text/plain", name: "خبر.txt" });
    expect(t.sent()).toHaveLength(1);
    await t.quiet();
    // One card stands at the bottom of the chat: the one before it is gone.
    expect(t.sent()).toHaveLength(1);
    expect(t.card().text).toBe(
      M.gathering({ jobId: 1, clips: 2, pictures: 1, sounds: 1, documents: 1, text: false, waits: "button" }),
    );
    expect(t.labels(t.card())).toEqual([B.beginMontage, B.cancel]);
    expect(t.ready).toEqual([]);

    expect(await t.intake.begin(1, editor.id)).toBe("begun");
    expect(t.ready).toEqual([1]);
    expect(t.store.getJob(1)).toMatchObject({ state: "understanding", kind: "montage" });
    expect(await t.intake.begin(1, editor.id)).toBe("gone");
  });

  it("adds the texts sent to it, and none of them begins it", async () => {
    const t = await setup();
    await t.tg.text(editor, "/montage قصة عن الميناء");
    await t.tg.video(editor, { file: clip, caption: "لقطة الحاجز" });
    await t.tg.text(editor, "والنص: وصلت السفينة");
    await t.quiet();
    expect(t.store.getJob(1)).toMatchObject({
      state: "collecting",
      editorText: "قصة عن الميناء\nلقطة الحاجز\nوالنص: وصلت السفينة",
    });
    expect(t.card().text).toContain("نص");
    expect(t.ready).toEqual([]);
  });

  it("is not begun before there is something to show", async () => {
    const t = await setup();
    await t.tg.text(editor, "/montage");
    await t.sound(editor);
    await t.quiet();
    expect(t.labels(t.card())).toEqual([B.cancel]);
    expect(await t.intake.begin(1, editor.id)).toBe("empty");
    expect(t.store.getJob(1)?.state).toBe("collecting");
  });

  it("takes as many files as the settings say, and no more weight than they say", async () => {
    const t = await setup({ env: { RELSPOT_MONTAGE_MAX_FILES: "12", RELSPOT_MONTAGE_MAX_MB: "100" } });
    await t.tg.text(editor, "/montage");
    for (let i = 0; i < 12; i++) await t.tg.photo(editor, { file: photo });
    expect(t.store.listMedia(1)).toHaveLength(12);
    await t.tg.photo(editor, { file: photo });
    expect(t.card().text).toBe(M.montageFull(12));
    expect(t.store.listMedia(1)).toHaveLength(12);

    const other = await setup({ env: { RELSPOT_MONTAGE_MAX_MB: "30" } });
    await other.tg.text(editor, "/montage");
    await other.tg.video(editor, { bytes: 18 * MB });
    await other.tg.video(editor, { bytes: 18 * MB });
    expect(other.card().text).toBe(M.montageHeavy(30));
    expect(other.store.listMedia(1)).toHaveLength(1);
  });

  it("asks for room for all of it each time a file comes", async () => {
    const t = await setup();
    await t.tg.text(editor, "/montage");
    await t.tg.video(editor, { bytes: 10 * MB });
    await t.tg.video(editor, { bytes: 5 * MB });
    expect(t.admitted).toEqual([0, 10 * MB, 15 * MB]);
    t.state.room = "disk_guard";
    await t.tg.video(editor, { bytes: 5 * MB });
    expect(t.card().text).toBe(M.diskFull);
    expect(t.store.listMedia(1)).toHaveLength(2);
  });

  it("makes a montage of a request that waits for its text", async () => {
    const t = await setup();
    await t.tg.video(editor, { file: clip });
    expect(t.card().text).toBe(M.sendText(1));
    await t.tg.text(editor, "/montage");
    expect(t.store.getJob(1)).toMatchObject({ kind: "montage", state: "collecting" });
    expect(t.store.listJobs({})).toHaveLength(1);
    await t.tg.text(editor, "النص");
    await t.quiet();
    expect(t.ready).toEqual([]);
  });

  it("waits an hour from the last that came, then is over", async () => {
    const t = await setup();
    await t.tg.text(editor, "/montage");
    t.clock.advance(HOUR - 1000);
    await t.tg.video(editor, { file: clip });
    await t.quiet(HOUR - 1000);
    await t.tg.video(editor, { file: clip });
    expect(t.store.listMedia(1)).toHaveLength(2);
    await t.quiet(HOUR + 1000);
    await t.tg.video(editor, { file: clip, caption: "خبر آخر" });
    expect(t.store.getJob(1)?.state).toBe("expired");
    expect(t.store.getJob(2)).toMatchObject({ kind: "post", state: "understanding" });
  });

  it("says that it waits no more, and begins with what it has when it is told to", async () => {
    const t = await setup();
    await t.tg.text(editor, "/montage");
    await t.tg.video(editor, { file: clip });
    await t.tg.photo(editor, { file: photo });
    await t.quiet(HOUR + 1000);
    await t.tg.video(editor, { file: clip });
    await t.settled();
    const notice = t.sent().find((message) => message.text?.includes("لم يعد المونتاج #1 ينتظر"));
    expect(notice?.text).toContain("مقطع واحد، صورة واحدة");
    expect(t.labels(notice as Sent)).toEqual([B.beginMontage]);
    expect(t.store.getJob(1)?.state).toBe("expired");
    expect(await t.intake.begin(1, editor.id)).toBe("begun");
    expect(t.store.getJob(1)?.state).toBe("understanding");
    expect(t.ready).toEqual([1]);
    expect(await t.intake.begin(1, editor.id)).toBe("gone");
  });

  it("is over without a word when nothing came for it", async () => {
    const t = await setup();
    await t.tg.text(editor, "/montage");
    await t.quiet(HOUR + 1000);
    const before = t.sent().length;
    await t.tg.video(editor, { file: clip, caption: "خبر" });
    await t.settled();
    expect(t.store.getJob(1)?.state).toBe("expired");
    expect(t.sent()).toHaveLength(before);
  });

  it("is not opened when the disk has no room", async () => {
    const t = await setup();
    t.state.room = "over_budget";
    await t.tg.text(editor, "/montage");
    expect(t.card().text).toBe(M.noRoom);
    expect(t.store.getJob(1)).toBeUndefined();
  });

  it("leaves sounds and documents that come outside a montage, and says where they belong", async () => {
    const t = await setup();
    await t.sound(editor);
    expect(t.card().text).toBe(M.montageOnly);
    await t.tg.document(editor, { file: photo, mime: "text/plain", name: "a.txt" });
    expect(t.card().text).toBe(M.montageOnly);
    await t.tg.document(editor, { file: photo, mime: "application/zip", name: "a.zip" });
    expect(t.card().text).toBe(M.unsupportedKind);
    expect(t.store.getJob(1)).toBeUndefined();
  });
});

describe("several clips in one request", () => {
  const album = async (t: Awaited<ReturnType<typeof setup>>, kinds: string, caption?: string) => {
    let first = caption;
    for (const kind of kinds) {
      const extra = {
        file: kind === "v" ? clip : photo,
        groupId: "a",
        ...(first === undefined ? {} : { caption: first }),
      };
      if (kind === "v") await t.tg.video(editor, extra);
      else await t.tg.photo(editor, extra);
      first = undefined;
    }
    await t.quiet();
  };

  it("are one montage, which begins with the text", async () => {
    const t = await setup();
    await album(t, "vvi", "نص الخبر");
    expect(t.store.getJob(1)).toMatchObject({
      kind: "montage",
      state: "understanding",
      editorText: "نص الخبر",
    });
    expect(t.ready).toEqual([1]);
    expect(t.sent()).toEqual([]);
  });

  it("are no montage when there is one clip among pictures", async () => {
    const t = await setup();
    await album(t, "ivi", "نص الخبر");
    expect(t.store.getJob(1)).toMatchObject({ kind: "post", state: "understanding" });
  });

  it("without a text wait for it, or for the button", async () => {
    const t = await setup();
    await album(t, "vv");
    expect(t.card().text).toBe(
      M.gathering({ jobId: 1, clips: 2, pictures: 0, sounds: 0, documents: 0, text: false, waits: "text" }),
    );
    expect(t.labels(t.card())).toEqual([B.beginMontage, B.apart, B.cancel]);
    await t.tg.text(editor, "النص");
    expect(t.ready).toEqual([1]);
    expect(t.store.getJob(1)).toMatchObject({ kind: "montage", editorText: "النص" });

    const other = await setup();
    await album(other, "vv");
    expect(await other.intake.begin(1, editor.id)).toBe("begun");
    expect(other.ready).toEqual([1]);
  });

  it("sent one after another before the text are one montage too", async () => {
    const t = await setup();
    await t.tg.video(editor, { file: clip });
    await t.tg.video(editor, { file: clip });
    expect(t.card().text).toBe(
      M.gathering({ jobId: 1, clips: 2, pictures: 0, sounds: 0, documents: 0, text: false, waits: "text" }),
    );
  });

  it("are each by itself when the editor says so, whatever comes after", async () => {
    const t = await setup();
    await album(t, "vv");
    const before = t.card();
    expect(await t.intake.apart(1)).toBe(true);
    expect(t.card()).toMatchObject({ id: before.id, text: M.sendText(1), buttons: [] });
    await t.tg.video(editor, { file: clip });
    await t.tg.text(editor, "النص");
    expect(t.store.getJob(1)).toMatchObject({ kind: "post", state: "understanding", editorText: "النص" });
    expect(t.store.listMedia(1)).toHaveLength(3);
    expect(await t.intake.apart(1)).toBe(false);
  });

  it("are not offered apart when something else came with them", async () => {
    const t = await setup();
    await album(t, "vv");
    await t.sound(editor);
    await t.quiet();
    expect(t.labels(t.card())).toEqual([B.beginMontage, B.cancel]);
    expect(await t.intake.apart(1)).toBe(false);
  });
});

describe("a link to Google Drive", () => {
  const day = (): FakeEntry[] => [
    folder("folder-of-the-day", "الميناء"),
    driveFile("clip-number-1", "01.mp4", "video/mp4", "folder-of-the-day"),
    driveFile("clip-number-2", "02.mov", "video/quicktime", "folder-of-the-day"),
    driveFile("picture-one", "03.jpg", "image/jpeg", "folder-of-the-day"),
    driveFile("notes-of-day", "ملاحظات.txt", "text/plain", "folder-of-the-day"),
    driveFile("project-file", "cut.prproj", "application/octet-stream", "folder-of-the-day"),
  ];

  it("with a text begins a montage of what is in the folder", async () => {
    const t = await setup({ drive: day() });
    await t.tg.text(editor, `قصة عن الميناء ${FOLDER} بثلاثين ثانية`);
    // While the folder is read the chat says so.
    expect(t.card().text).toBe(M.readingDrive(1));
    await t.settled();
    expect(t.store.getJob(1)).toMatchObject({
      kind: "montage",
      state: "understanding",
      editorText: "قصة عن الميناء بثلاثين ثانية",
    });
    expect(t.store.listMedia(1).map((m) => [m.kind, m.fileName, m.source?.drive])).toEqual([
      ["video", "01.mp4", "clip-number-1"],
      ["video", "02.mov", "clip-number-2"],
      ["image", "03.jpg", "picture-one"],
    ]);
    expect(t.store.listDocuments(1).map((d) => d.fileName)).toEqual(["ملاحظات.txt"]);
    expect(t.ready).toEqual([1]);
    expect(t.offered).toEqual([]);
  });

  it("alone is read, and then the text or the button begins it", async () => {
    const t = await setup({ drive: day() });
    await t.tg.text(editor, FOLDER);
    await t.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "collecting", editorText: "" });
    expect(t.sent()).toHaveLength(1);
    expect(t.card().text).toContain(
      M.gathering({ jobId: 1, clips: 2, pictures: 1, sounds: 0, documents: 1, text: false, waits: "text" }),
    );
    expect(t.card().text).toContain(M.filesSkipped(1));
    expect(t.labels(t.card())).toEqual([B.beginMontage, B.cancel]);
    await t.tg.text(editor, "النص");
    expect(t.ready).toEqual([1]);
  });

  it("joins what a montage is gathering, and the same folder is taken once", async () => {
    const t = await setup({ drive: day() });
    await t.tg.text(editor, "/montage");
    await t.tg.video(editor, { file: clip });
    await t.tg.text(editor, FOLDER);
    await t.quiet();
    await t.tg.text(editor, FOLDER);
    await t.quiet();
    expect(t.store.listMedia(1)).toHaveLength(4);
    expect(t.store.getJob(1)?.state).toBe("collecting");
    expect(t.ready).toEqual([]);
  });

  it("in the words of a clip makes a montage of both", async () => {
    const t = await setup({ drive: day() });
    await t.tg.video(editor, { file: clip, caption: `الخبر ${FOLDER}` });
    await t.settled();
    expect(t.store.getJob(1)).toMatchObject({ kind: "montage", state: "understanding", editorText: "الخبر" });
    expect(t.store.listMedia(1)).toHaveLength(4);
  });

  it("is answered with what is missing when the bot has no key to Drive", async () => {
    const t = await setup();
    await t.tg.text(editor, `خبر ${FOLDER}`);
    expect(t.card().text).toBe(M.driveOff);
    expect(t.store.getJob(1)).toBeUndefined();
    // The words of a clip stay the text of a request.
    await t.tg.video(editor, { file: clip, caption: `خبر ${FOLDER}` });
    expect(t.store.getJob(1)).toMatchObject({ kind: "post", state: "understanding" });
  });

  it("in the text a request waits for is part of that text when the bot has no key to Drive", async () => {
    const t = await setup();
    await t.tg.photo(editor, { file: photo });
    await t.quiet();
    await t.tg.text(editor, `افتتاح الميناء، والمصدر ${FOLDER}`);
    await t.quiet();
    expect(t.store.getJob(1)).toMatchObject({
      ...{ kind: "post", state: "understanding" },
      editorText: `افتتاح الميناء، والمصدر ${FOLDER}`,
    });
    expect(t.sent().some((message) => message.text === M.driveOff)).toBe(false);
  });

  it("is offered to the conversation with its words when the bot has no key to Drive", async () => {
    const t = await setup();
    await t.tg.text(editor, `خبر من ${FOLDER}`);
    expect(t.offered).toEqual([`خبر من ${FOLDER}`]);
    await t.tg.text(editor, FOLDER);
    expect(t.offered).toHaveLength(1);
    expect(t.card().text).toBe(M.driveOff);
  });

  it("keeps the words for a montage that gathers, and says that the link is not read", async () => {
    const t = await setup();
    await t.tg.text(editor, "/montage");
    await t.tg.video(editor, { file: clip });
    await t.tg.text(editor, `قصة الميناء ${FOLDER}`);
    expect(t.sent().some((message) => message.text === M.driveOff)).toBe(true);
    await t.quiet();
    expect(t.store.getJob(1)).toMatchObject({ state: "collecting", editorText: "قصة الميناء" });
  });

  it("gives no more documents than a montage holds files", async () => {
    const t = await setup({
      drive: [
        folder("folder-of-the-day", "اليوم"),
        ...Array.from({ length: 5 }, (_, i) =>
          driveFile(`note-${i}`, `${i}.txt`, "text/plain", "folder-of-the-day"),
        ),
        driveFile("clip-1", "a.mp4", "video/mp4", "folder-of-the-day"),
      ],
      env: { RELSPOT_MONTAGE_MAX_FILES: "3" },
    });
    await t.tg.text(editor, FOLDER);
    await t.settled();
    expect(t.store.listDocuments(1)).toHaveLength(3);
    expect(t.store.listMedia(1)).toHaveLength(1);
    expect(t.card().text).toContain(M.driveLeft(2));
  });

  it("that is not shared says with whom to share it, and the text is not lost", async () => {
    const t = await setup({ drive: day().map((entry) => ({ ...entry, hidden: true })) });
    await t.tg.text(editor, `قصة الميناء ${FOLDER}`);
    await t.settled();
    expect(t.card().text).toContain(M.driveTrouble("not_shared", ACCOUNT));
    expect(t.labels(t.card())).toEqual([B.cancel]);
    expect(t.store.getJob(1)).toMatchObject({
      kind: "montage",
      state: "collecting",
      editorText: "قصة الميناء",
    });
    expect(t.ready).toEqual([]);
  });

  it("with more files than a montage takes gives the first of them, and says what was left", async () => {
    const t = await setup({ drive: day(), env: { RELSPOT_MONTAGE_MAX_FILES: "2" } });
    await t.tg.text(editor, FOLDER);
    await t.settled();
    expect(t.store.listMedia(1).map((m) => m.fileName)).toEqual(["01.mp4", "02.mov"]);
    // The document is words: it takes no place, and none is refused it.
    expect(t.card().text).toContain(M.driveLeft(1));
    expect(t.store.listDocuments(1)).toHaveLength(1);
  });

  it("is not taken when the disk has no room for it", async () => {
    const t = await setup({ drive: day() });
    await t.tg.text(editor, "/montage");
    t.state.room = "disk_guard";
    await t.tg.text(editor, FOLDER);
    await t.quiet();
    expect(t.store.listMedia(1)).toEqual([]);
    expect(t.card().text).toContain(M.diskFull);
  });

  it("can be begun while it is read: it begins when that is done", async () => {
    const t = await setup({ drive: day() });
    await t.tg.text(editor, FOLDER);
    expect(await t.intake.begin(1, editor.id)).toBe("begun");
    expect(t.ready).toEqual([]);
    await t.settled();
    expect(t.ready).toEqual([1]);
  });

  it("is read again after a stop in the middle", async () => {
    const t = await setup({ drive: day() });
    await t.tg.text(editor, `خبر ${FOLDER}`);
    t.intake.stop();
    await t.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "collecting" });
    expect(t.store.getJob(1)?.editorText).toContain("drive.google.com");
    t.begun().recover();
    await t.quiet();
    expect(t.store.listMedia(1)).toHaveLength(3);
    expect(t.ready).toEqual([1]);
  });
});

describe("in a group", () => {
  it("takes a colleague's files and words that answer the card", async () => {
    const t = await setup();
    await t.tg.text(editor, "/montage", { chat: group });
    await t.tg.video(editor, { file: clip, chat: group });
    await t.quiet();
    const card = t.card(group.id);
    await t.tg.video(colleague, { file: clip, chat: group, replyTo: card.id });
    await t.sound(colleague, "music.mp3", { chat: group });
    await t.tg.text(colleague, "النص من هدى", { chat: group, replyTo: card.id });
    await t.quiet();
    expect(t.store.listJobs({})).toHaveLength(1);
    // What answers nothing is talk among the others.
    expect(t.store.listMedia(1).map((m) => m.kind)).toEqual(["video", "video"]);
    expect(t.store.getJob(1)).toMatchObject({ editorText: "النص من هدى", state: "collecting" });
  });

  it("leaves a link that people send each other", async () => {
    const t = await setup({ drive: [folder("folder-of-the-day", "x")] });
    await t.tg.text(editor, `شوفوا ${FOLDER}`, { chat: group });
    await t.settled();
    expect(t.sent(group.id)).toEqual([]);
    expect(t.store.getJob(1)).toBeUndefined();
    await t.tg.text(editor, `@${t.tg.botInfo.username} اعمل قصة ${FOLDER}`, { chat: group });
    await t.settled();
    expect(t.store.getJob(1)).toMatchObject({ kind: "montage", chatId: group.id, editorText: "اعمل قصة" });
  });
});
