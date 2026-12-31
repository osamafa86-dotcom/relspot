import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { loadRendererConfig } from "@relspot/renderer";
import sharp from "sharp";
import { describe, expect, it, onTestFinished } from "vitest";
import { B, M } from "../src/messages.ts";
import { createLocalRenderer } from "../src/renderer-port.ts";
import { NEWS, pictures, shapes } from "./helpers/acceptance.ts";
import { makeApp } from "./helpers/app.ts";
import { documents, labels, last, posts } from "./helpers/flow.ts";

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
