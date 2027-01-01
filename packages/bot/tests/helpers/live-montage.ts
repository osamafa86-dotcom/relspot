import { execFile } from "node:child_process";
import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { ClaudePort } from "../../src/claude/client.ts";
import type { Draft } from "../../src/claude/schemas.ts";
import { B } from "../../src/messages.ts";
import type { RendererPort } from "../../src/renderer-port.ts";
import type { StepUsage } from "../../src/store/store.ts";
import { makeApp, type TestApp } from "./app.ts";
import type { Sent } from "./fake-telegram.ts";
import { last } from "./flow.ts";
import { photo } from "./paths.ts";
import { tempDir } from "./temp.ts";

const execFileAsync = promisify(execFile);

const NEWS = `افتتحت بلدية المدينة اليوم خط المترو الجديد الذي يربط وسط المدينة بالمطار.
يبلغ طول الخط 24 كيلومترًا ويضم 14 محطة، وتتوقع البلدية أن ينقل 300 ألف راكب يوميًا.
المصدر: المكتب الإعلامي للبلدية`;
/** What the editor asks for at the preview. */
const CHANGE = "احذف المشهد الأول";

interface Asked {
  step: string;
  seconds: number;
  failed?: string;
  usage: StepUsage[];
}

/** Two clips of six seconds over the sample picture, each in two shots, with a low tone. */
async function footage(): Promise<string[]> {
  const dir = await tempDir();
  const views = [
    ["crop=iw/2:ih/2:x='(iw/2)*t/3':y=0", "crop=iw/3:ih/3:x=iw/3:y='(ih/2)*t/3'"],
    ["hflip,crop=iw/2:ih/2:x='(iw/2)*(1-t/3)':y=ih/2", "crop=iw/1.2:ih/1.2:x='(iw/8)*t/3':y=0"],
  ];
  return Promise.all(
    views.map(async (pair, index) => {
      const file = path.join(dir, `clip-${index + 1}.mp4`);
      const scenes = pair.map(
        (view, at) =>
          `[${at}:v]scale=2560:1440:force_original_aspect_ratio=increase,crop=2560:1440,${view},scale=1280:720,setsar=1[s${at}]`,
      );
      const still = ["-loop", "1", "-framerate", "25", "-t", "3", "-i", photo];
      await execFileAsync("ffmpeg", [
        ...["-v", "error", "-y", ...still, ...still],
        ...["-f", "lavfi", "-i", "sine=frequency=220:duration=6,volume=0.1"],
        ...["-filter_complex", `${scenes.join(";")};[s0][s1]concat=n=2:v=1[v]`],
        ...["-map", "[v]", "-map", "2:a", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p"],
        ...["-c:a", "aac", "-shortest", "-movflags", "+faststart", file],
      ]);
      return file;
    }),
  );
}

const sum = (usage: StepUsage[], of: "inputTokens" | "outputTokens"): number =>
  usage.reduce((total, entry) => total + entry[of], 0);
const shotsOf = (t: TestApp): number[] =>
  (t.store.getJob(1)?.draft as Draft | null)?.story?.scenes.map((scene) => scene.shot) ?? [];

/**
 * A montage, asked for as the bot asks for it: two clips and a picture with a piece of news
 * are read, `provider` sees their shots and writes the stories, the first of them is put
 * together by the renderer, and a sentence changes it. Returns what each request took and
 * what was told; throws the same when no stories came, when the one that was chosen could
 * not be previewed, or when the sentence did not do what it says.
 */
export async function cutsAMontage(opts: {
  provider: ClaudePort;
  renderer: RendererPort;
  /** The model in use, for the report. */
  model: string;
  env?: Record<string, string>;
  /** A folder to keep the videos and the pictures of the shots in, to be looked at. */
  keep?: string;
}): Promise<string> {
  const asked: Asked[] = [];
  const provider = opts.provider as unknown as Record<
    string,
    (...args: unknown[]) => Promise<{ usage: StepUsage[] }>
  >;
  const ai = new Proxy(provider, {
    get: (target, step: string) =>
      typeof target[step] !== "function"
        ? target[step]
        : async (...args: unknown[]) => {
            const started = performance.now();
            const entry: Asked = { step, seconds: 0, usage: [] };
            asked.push(entry);
            try {
              const result = await (
                target[step] as (...all: unknown[]) => Promise<{ usage: StepUsage[] }>
              ).apply(target, args);
              entry.usage = result.usage;
              return result;
            } catch (error) {
              entry.usage = (error as { usage?: StepUsage[] }).usage ?? [];
              entry.failed = error instanceof Error ? error.message : String(error);
              throw error;
            } finally {
              entry.seconds = (performance.now() - started) / 1000;
            }
          },
  }) as unknown as ClaudePort;
  const t = await makeApp({
    port: opts.renderer,
    ai,
    env: { RELSPOT_DEFAULT_SIZES: "1:1", ...opts.env },
  });
  const started = performance.now();

  await t.tg.text(t.editor, "/montage");
  for (const file of await footage()) await t.tg.video(t.editor, { file, seconds: 6 });
  await t.tg.photo(t.editor, { file: photo });
  await t.tg.text(t.editor, NEWS);
  t.clock.advance(t.config.albumWaitMs);
  await t.app.settled();
  await t.tg.press(t.editor, last(t), B.beginMontage);
  await t.app.settled();

  const report = (head: string, more: string[] = []): string => {
    const all = asked.flatMap((request) => request.usage);
    const sentBack = t.logs
      .map((line) => JSON.parse(line) as { msg: string; problems?: string[] })
      .filter(
        (entry) =>
          entry.msg === "stories were sent back" || entry.msg === "a changed montage was refused twice",
      )
      .flatMap((entry) => entry.problems ?? []);
    return [
      `montage (${opts.model}): ${head} in ${asked.length} requests, ${((performance.now() - started) / 1000).toFixed(0)} s, ${sum(all, "inputTokens")} tokens in and ${sum(all, "outputTokens")} out`,
      ...asked.map(
        (request, index) =>
          `  request ${index + 1}: ${request.step}, ${request.seconds.toFixed(0)} s, ${sum(request.usage, "inputTokens")} tokens in, ${sum(request.usage, "outputTokens")} out${request.failed === undefined ? "" : `, failed (${request.failed})`}`,
      ),
      ...sentBack.map((problem) => `  sent back: ${problem}`),
      ...more,
    ].join("\n");
  };
  const indented = (message: Sent): string[] =>
    (message.text ?? message.caption ?? "").split("\n").map((line) => `    ${line}`);

  const offer = last(t);
  const told = ["  the stories offered:", ...indented(offer)];
  if (!offer.buttons.flat().some((button) => button.label === B.story(1))) {
    throw new Error(report("no stories were offered", ["  the editor was told:", ...indented(offer)]));
  }
  await t.tg.press(t.editor, offer, B.story(1));
  await t.app.settled();
  const before = shotsOf(t);
  const first = last(t);
  if (t.store.getJob(1)?.state !== "preview_ready") {
    throw new Error(
      report("the story that was chosen has no preview", [...told, "  then:", ...indented(first)]),
    );
  }
  await t.tg.text(t.editor, CHANGE, { replyTo: first.id });
  await t.app.settled();
  const after = shotsOf(t);
  const shots = `  «${CHANGE}»: the shots were ${before.join(", ")} and are ${after.join(", ")}`;
  if (opts.keep !== undefined) {
    const dir = path.join(opts.keep, `montage-${opts.model.replace(/[^A-Za-z0-9._-]/g, "_")}`);
    await mkdir(dir, { recursive: true });
    const files = t.tg.to(t.editor.id).flatMap((message) => message.files);
    for (const [index, file] of files.entries()) {
      if (file.path !== undefined) await copyFile(file.path, path.join(dir, `${index + 1}-${file.name}`));
    }
  }
  if (t.store.getJob(1)?.state !== "preview_ready" || after.join() !== before.slice(1).join()) {
    throw new Error(
      report("a sentence did not change the video as it says", [
        ...told,
        shots,
        "  then:",
        ...indented(last(t)),
      ]),
    );
  }
  return report("two stories or more, one previewed, and changed by a sentence", [...told, shots]);
}
