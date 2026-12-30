import { readFileSync } from "node:fs";
import path from "node:path";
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
    expect(labels(card)).toEqual([B.go, B.otherTemplate, B.cancel]);
    expect(t.claude.inputs("understand")[0]?.editorText).toBe(NEWS);

    // [تنفيذ]: a preview, one picture for each size.
    await tg.press(newcomer, card, B.go);
    await t.app.settled();
    expect(await shapes(pictures(t, newcomer))).toEqual(["jpeg 1080x1920", "jpeg 1080x1080"]);
    const preview = last(t, newcomer);
    expect(labels(preview)).toEqual([B.approve, B.edit, B.otherTemplate]);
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
