import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { loadRendererConfig } from "@relspot/renderer";
import sharp from "sharp";
import { describe, expect, it, onTestFinished } from "vitest";
import { jobDir } from "../src/job-files.ts";
import { B, M } from "../src/messages.ts";
import { createLocalRenderer } from "../src/renderer-port.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import type { FakeUser, Sent } from "./helpers/fake-telegram.ts";
import { datas, documents, labels, last, now, posts, withHeadline } from "./helpers/flow.ts";
import { photo } from "./helpers/paths.ts";

const NEWS = `افتتحت بلدية المدينة اليوم خط المترو الجديد الذي يربط وسط المدينة بالمطار.
يبلغ طول الخط 24 كيلومترًا ويضم 14 محطة.`;

const run = promisify(execFile);
/** The brand's red, as it comes back out of an H.264 file: close to it, not it. */
const RED = [0xf6, 0x4b, 0x30] as const;

interface Probed {
  video: string;
  audio: string;
  seconds: number;
}

/** What ffprobe reads of a clip: its picture track, its sound track and its length. */
async function probe(file: string): Promise<Probed> {
  const { stdout } = await run("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "stream=codec_type,codec_name,profile,pix_fmt,width,height,sample_rate,channels:format=duration",
    "-of",
    "json",
    file,
  ]);
  const read = JSON.parse(stdout) as {
    streams: Record<string, string | number>[];
    format: { duration: string };
  };
  const video = read.streams.find((stream) => stream.codec_type === "video");
  const audio = read.streams.find((stream) => stream.codec_type === "audio");
  return {
    video: `${video?.codec_name} ${video?.profile} ${video?.pix_fmt} ${video?.width}x${video?.height}`,
    audio: `${audio?.codec_name} ${audio?.sample_rate} Hz ${audio?.channels} ch`,
    seconds: Number(read.format.duration),
  };
}

/**
 * The longest unbroken run of the brand's red down any column of the right two fifths of the
 * frame at `at` seconds. The strip under the logo sits there and is such a run; the small
 * square of the end card sits in the middle of the frame, and a letter is no run at all.
 */
async function redRun(file: string, at: number): Promise<number> {
  const frame = `${file}.${at}.png`;
  await run("ffmpeg", ["-v", "error", "-y", "-i", file, "-ss", String(at), "-frames:v", "1", frame]);
  const { data, info } = await sharp(frame).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  let longest = 0;
  for (let x = Math.round(info.width * 0.6); x < info.width; x += 12) {
    let current = 0;
    for (let y = 0; y < info.height; y++) {
      const i = (y * info.width + x) * info.channels;
      const red = RED.every((value, channel) => Math.abs((data[i + channel] ?? 0) - value) < 28);
      current = red ? current + 1 : 0;
      longest = Math.max(longest, current);
    }
  }
  return longest;
}

const pictures = (t: TestApp, user: FakeUser): Sent[] =>
  t.tg.to(user.id).filter((message) => message.method === "sendMediaGroup" || message.method === "sendPhoto");

/** What each sent file really is: its format and its size in pixels. */
const shapes = (messages: Sent[]): Promise<string[]> =>
  Promise.all(
    messages.map(async (message) => {
      const { format, width, height } = await sharp(message.files[0]?.path).metadata();
      return `${format} ${width}x${height}`;
    }),
  );

describe("a whole conversation, with the real renderer and the repository's templates and brand", () => {
  it("goes from a stranger's first message to the delivered files and platform texts", {
    timeout: 120_000,
  }, async () => {
    const renderer = await createLocalRenderer(loadRendererConfig({}));
    onTestFinished(() => renderer.close());
    const t = await makeApp({ port: renderer });
    const { tg, admin, stranger: newcomer } = t;

    // A stranger asks, and an admin lets them in.
    await tg.text(newcomer, "/start");
    expect(last(t, newcomer).text).toBe(M.notAllowed);
    await tg.press(admin, last(t, admin), B.allow);
    expect(last(t, newcomer).text).toBe(M.welcome);

    // Their request: a photo with the text of the news. The bot proposes a design.
    await tg.photo(newcomer, { file: photo, caption: NEWS });
    await t.app.settled();
    const card = last(t, newcomer);
    expect(card.text).toContain("#1");
    expect(card.text).toContain("«خبر»");
    expect(labels(card)).toEqual([B.go, B.otherTemplate, B.newStyle, B.cancel]);
    expect(t.claude.inputs("understand")[0]?.editorText).toBe(NEWS);

    // [تنفيذ]: a preview, one picture for each size.
    await tg.press(newcomer, card, B.go);
    await t.app.settled();
    expect(await shapes(pictures(t, newcomer))).toEqual(["jpeg 1080x1920", "jpeg 1080x1080"]);
    const preview = last(t, newcomer);
    expect(labels(preview)).toEqual([B.approve, B.edit, B.otherTemplate, B.newStyle]);
    expect(datas(preview)).toContain("j:1:ok:1");

    // A change in plain words, as a reply to the preview: a second preview.
    t.claude.reply("edit", withHeadline("المترو الجديد يصل المطار"));
    await tg.text(newcomer, "اختصر العنوان", { replyTo: preview.id });
    await t.app.settled();
    expect(await shapes(pictures(t, newcomer).slice(2))).toEqual(["jpeg 1080x1920", "jpeg 1080x1080"]);
    const second = last(t, newcomer);
    expect(datas(second)).toContain("j:1:ok:2");
    expect(labels(now(t, preview))).toEqual([]);
    const spec = readFileSync(path.join(jobDir(t.dataDir, 1), "job.json"), "utf8");
    expect(spec).toContain("المترو الجديد يصل المطار");

    // [اعتماد]: the finals as files at twice the size, then a text for each platform.
    await tg.press(newcomer, second, B.approve);
    await t.app.settled();
    const files = documents(t, newcomer);
    expect(files.map((file) => file.files[0]?.name)).toEqual([
      "relspot-1-p1-9x16.jpg",
      "relspot-1-p1-1x1.jpg",
    ]);
    expect(await shapes(files)).toEqual(["jpeg 2160x3840", "jpeg 2160x2160"]);
    expect(posts(t, newcomer)).toHaveLength(t.config.platforms.length);
    expect(posts(t, newcomer)).toHaveLength(4);
    expect(last(t, newcomer)).toEqual(posts(t, newcomer).at(-1));

    // The database holds the job's whole way, and who took each step.
    expect(t.store.getJob(1)).toMatchObject({ state: "delivered", ownerId: newcomer.id, specRev: 2 });
    const events = t.store.events(1);
    expect(events.map((event) => event.to)).toEqual([
      "collecting",
      "understanding",
      "proposed",
      "preview_queued",
      "previewing",
      "preview_ready",
      "editing",
      "preview_queued",
      "previewing",
      "preview_ready",
      "final_queued",
      "rendering_final",
      "delivering",
      "delivered",
    ]);
    for (const event of events) expect(event.actor).toMatch(/^(bot|queue|user:3001)$/);
    expect(t.store.usageOf(1).map((entry) => entry.step)).toEqual(["understand", "edit", "texts"]);
  });
});

describe("a request of text alone, with the real renderer and the repository's templates and brand", () => {
  it("is drawn as a quote in every size, with no picture in it", { timeout: 120_000 }, async () => {
    const renderer = await createLocalRenderer(loadRendererConfig({}));
    onTestFinished(() => renderer.close());
    const t = await makeApp({ port: renderer });
    t.tg.open(t.editor);
    const said = "قال رئيس البلدية: سنفتتح الخط الجديد هذا الشهر.";
    expect(await t.app.engine.fromText(t.editor.id, t.editor.id, said, "quote")).toBe(1);
    await t.app.settled();
    const card = last(t);
    expect(card.text).toContain("«اقتباس»");

    await t.tg.press(t.editor, card, B.go);
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", failure: null });
    expect(await shapes(pictures(t, t.editor))).toEqual(["jpeg 1080x1920", "jpeg 1080x1080"]);

    await t.tg.press(t.editor, last(t), B.approve);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("delivered");
    expect(await shapes(documents(t))).toEqual(["jpeg 2160x3840", "jpeg 2160x2160"]);
  });

  it("is drawn in the template for text alone in every size", { timeout: 180_000 }, async () => {
    const renderer = await createLocalRenderer(loadRendererConfig({}));
    onTestFinished(() => renderer.close());
    const t = await makeApp({ port: renderer, env: { RELSPOT_DEFAULT_SIZES: "9:16,4:5,1:1,16:9" } });
    t.tg.open(t.editor);
    t.claude.reply("understand", {
      outcome: "proposal",
      question: null,
      language: "ar",
      templateId: "text",
      sizes: [],
      fields: [
        { key: "label", value: "عاجل" },
        { key: "headline", value: "افتتاح خط المترو الجديد بين وسط المدينة والمطار" },
        { key: "body", value: "يبلغ طول الخط 24 كيلومترًا ويضم 14 محطة." },
        { key: "source", value: "المصدر: بلدية المدينة" },
      ],
      slideFields: [],
      placements: [],
    });
    expect(await t.app.engine.fromText(t.editor.id, t.editor.id, NEWS)).toBe(1);
    await t.app.settled();
    const card = last(t);
    expect(card.text).toContain("«نص»");

    await t.tg.press(t.editor, card, B.go);
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", failure: null });
    expect(await shapes(pictures(t, t.editor))).toEqual([
      "jpeg 1080x1920",
      "jpeg 1080x1350",
      "jpeg 1080x1080",
      "jpeg 1920x1080",
    ]);

    await t.tg.press(t.editor, last(t), B.approve);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("delivered");
    expect(await shapes(documents(t))).toEqual([
      "jpeg 2160x3840",
      "jpeg 2160x2700",
      "jpeg 2160x2160",
      "jpeg 3840x2160",
    ]);
  });
});

describe("a clip, with the real renderer and the repository's templates and brand", () => {
  it("goes from a clip and its text to four videos, one for each size", { timeout: 600_000 }, async () => {
    const renderer = await createLocalRenderer(loadRendererConfig({ RELSPOT_VIDEO_PRESET: "superfast" }));
    onTestFinished(() => renderer.close());
    const t = await makeApp({ port: renderer, env: { RELSPOT_DEFAULT_SIZES: "9:16,1:1,4:5,16:9" } });
    const { tg, editor } = t;

    // Thirteen seconds of calm footage with a tone, as a phone or a camera would hand it over.
    const source = path.join(t.dataDir, "report.mp4");
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x1d3b53:s=1280x720:r=24:d=13",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=13",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      source,
    ]);
    const length = (await probe(source)).seconds;
    expect(length).toBeGreaterThan(12.9);

    await tg.video(editor, { file: source, seconds: 13, caption: NEWS });
    await t.app.settled();
    const card = last(t);
    expect(card.text?.split("\n")[0]).toBe(
      "استلمت الطلب #1 · القالب المقترح: «خبر» · المقاسات: 9:16 و 4:5 و 1:1 و 16:9 · فيديو",
    );

    // [تنفيذ]: a still for each size, then one moving preview, then the buttons.
    await tg.press(editor, card, B.go);
    await t.app.settled();
    expect(await shapes(pictures(t, editor))).toEqual([
      "jpeg 1080x1920",
      "jpeg 1080x1350",
      "jpeg 1080x1080",
      "jpeg 1920x1080",
    ]);
    const moving = t.tg.to(editor.id).filter((message) => message.method === "sendVideo");
    expect(moving).toHaveLength(1);
    expect(moving[0]).toMatchObject({
      caption: M.previewClip(1),
      // The footage ends under the end card: the video is 2.6 s longer than the clip.
      video: { width: 1080, height: 1920, duration: 16, streaming: true },
    });
    const shown = await probe(moving[0]?.files[0]?.path ?? "");
    expect(shown.video).toBe("h264 High yuv420p 1080x1920");
    expect(Math.abs(shown.seconds - length - 2.6)).toBeLessThan(0.1);
    const preview = last(t);
    expect(labels(preview)).toEqual([B.approve, B.edit, B.otherTemplate, B.newStyle]);
    expect(preview.id).toBeGreaterThan(moving[0]?.id ?? 0);

    // [اعتماد]: four files, each a whole video at its published size.
    await tg.press(editor, preview, B.approve);
    await t.app.settled();
    const files = documents(t);
    expect(files.map((file) => file.files[0]?.name)).toEqual([
      "relspot-1-p1-9x16.mp4",
      "relspot-1-p1-4x5.mp4",
      "relspot-1-p1-1x1.mp4",
      "relspot-1-p1-16x9.mp4",
    ]);
    const read = await Promise.all(files.map((file) => probe(file.files[0]?.path ?? "")));
    expect(read.map((file) => file.video)).toEqual([
      "h264 High yuv420p 1080x1920",
      "h264 High yuv420p 1080x1350",
      "h264 High yuv420p 1080x1080",
      "h264 High yuv420p 1920x1080",
    ]);
    for (const file of read) {
      expect(file.audio).toBe("aac 48000 Hz 2 ch");
      // As long as the clip and the end card, within a frame.
      expect(Math.abs(file.seconds - length - 2.6)).toBeLessThan(1 / 24 + 0.03);
    }
    // The three states of the news template are in every file: the card, then the red strip
    // under the logo, then the end card, where nothing red is left at the edge.
    for (const file of files) {
      const where = file.files[0]?.path ?? "";
      expect(await redRun(where, 8.6), `${file.files[0]?.name}: the strip at 8.6 s`).toBeGreaterThan(40);
      expect(await redRun(where, 15.2), `${file.files[0]?.name}: the end card`).toBeLessThan(10);
    }
    expect(posts(t)).toHaveLength(4);
    expect(t.store.getJob(1)).toMatchObject({ state: "delivered", specRev: 1 });
    expect(t.tg.to(editor.id).map((message) => message.text)).not.toContain(M.fileLimited(50));
  });
});
