import { readFileSync } from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { Api, InputFile } from "grammy";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { createClaude } from "../../packages/bot/src/claude/client.ts";
import { loadBotConfig } from "../../packages/bot/src/config.ts";
import {
  learnedSchema,
  linesSchema,
  reviewSchema,
  speechSchema,
  translationSchema,
  wishSchema,
} from "../../packages/bot/src/translation/schemas.ts";
import { type Person, standins } from "../smoke/standins.ts";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const PHOTO = path.join(repoRoot, "examples/sample-job/input/photo.jpg");
const CLIP = path.join(repoRoot, "packages/bot/tests/fixtures/tiny.mp4");
const TOKEN = "7000006:TEST-token-of-the-standins";
const reem: Person = { id: 1001, first_name: "ريم", username: "reem" };

async function setup() {
  const s = await standins({ token: TOKEN });
  onTestFinished(() => s.close());
  const root = `http://127.0.0.1:${s.port}`;
  return { s, root, api: new Api(TOKEN, { apiRoot: root }) };
}

describe("the stand-in for Telegram", () => {
  it("gives an update to the poll that waits for it, until the bot confirms it", async () => {
    const { s, api } = await setup();
    expect(await api.getUpdates({ timeout: 0 })).toEqual([]);

    const waiting = api.getUpdates({ timeout: 10 });
    const id = s.text(reem, "/start");
    const [update] = await waiting;
    expect(update?.message).toMatchObject({
      message_id: id,
      text: "/start",
      chat: { id: 1001, type: "private" },
      from: { id: 1001, is_bot: false },
      entities: [{ type: "bot_command", offset: 0, length: 6 }],
    });
    // Not confirmed: it comes again. Confirmed by the next offset: it is gone.
    expect((await api.getUpdates({ timeout: 0 }))[0]?.update_id).toBe(update?.update_id);
    expect(await api.getUpdates({ offset: (update?.update_id ?? 0) + 1, timeout: 0 })).toEqual([]);
  });

  it("keeps what the bot said, with its buttons, and what it changed it to", async () => {
    const { s, api } = await setup();
    const first = await api.sendMessage(1001, "مقترح", {
      reply_markup: { inline_keyboard: [[{ text: "ابدأ", callback_data: "j:1:go" }]] },
    });
    expect(s.sent).toEqual([
      {
        id: first.message_id,
        chatId: 1001,
        method: "sendMessage",
        text: "مقترح",
        buttons: [[{ label: "ابدأ", data: "j:1:go" }]],
        files: [],
        deleted: false,
      },
    ]);
    await api.editMessageText(1001, first.message_id, "قيد التنفيذ");
    expect(s.sent[0]).toMatchObject({ text: "قيد التنفيذ", buttons: [] });
    await api.deleteMessages(1001, [first.message_id]);
    expect(s.sent[0]?.deleted).toBe(true);
  });

  it("keeps the bytes of a photo, a document and an album the bot uploads", async () => {
    const { s, api } = await setup();
    const bytes = readFileSync(PHOTO);
    await api.sendPhoto(1001, new InputFile(PHOTO, "preview.jpg"), {
      caption: "معاينة",
      reply_markup: { inline_keyboard: [[{ text: "اعتماد", callback_data: "j:1:ok:1" }]] },
    });
    await api.sendDocument(1001, new InputFile(bytes, "news-1x1.jpg"));
    await api.sendMediaGroup(1001, [
      { type: "document", media: new InputFile(PHOTO, "a.jpg") },
      { type: "document", media: new InputFile(PHOTO, "b.jpg"), caption: "الملفات" },
    ]);
    expect(s.sent.map((m) => [m.method, m.files[0]?.name, m.files[0]?.kind, m.caption])).toEqual([
      ["sendPhoto", "preview.jpg", "photo", "معاينة"],
      ["sendDocument", "news-1x1.jpg", "document", undefined],
      ["sendMediaGroup", "a.jpg", "document", undefined],
      ["sendMediaGroup", "b.jpg", "document", "الملفات"],
    ]);
    for (const message of s.sent) expect(message.files[0]?.bytes.equals(bytes)).toBe(true);
    expect(s.sent[0]?.buttons).toEqual([[{ label: "اعتماد", data: "j:1:ok:1" }]]);
  });

  it("serves the file of a photo or a document a person sent", async () => {
    const { s, api, root } = await setup();
    s.photo(reem, PHOTO, "خبر");
    s.document(reem, PHOTO, { name: "IMG_0001.HEIC", mime: "image/heic" });
    const [photo, document] = await api.getUpdates({ timeout: 0 });
    const largest = photo?.message?.photo?.at(-1);
    expect(photo?.message?.caption).toBe("خبر");
    expect(largest?.width).toBe(1280);
    expect(document?.message?.document).toMatchObject({
      file_name: "IMG_0001.HEIC",
      mime_type: "image/heic",
    });

    for (const id of [largest?.file_id, document?.message?.document?.file_id]) {
      const file = await api.getFile(id as string);
      const response = await fetch(`${root}/file/bot${TOKEN}/${file.file_path}`);
      expect(Buffer.from(await response.arrayBuffer()).equals(readFileSync(PHOTO))).toBe(true);
    }
    expect((await fetch(`${root}/file/bot${TOKEN}/photos/none.jpg`)).status).toBe(404);
  });

  it("hands a person's clip over as a video, and keeps a clip the bot sends as one", async () => {
    const { s, api, root } = await setup();
    s.video(reem, CLIP, { seconds: 1, width: 320, height: 180, caption: "خبر مصوّر" });
    const [update] = await api.getUpdates({ timeout: 0 });
    expect(update?.message).toMatchObject({
      caption: "خبر مصوّر",
      video: { width: 320, height: 180, duration: 1, mime_type: "video/mp4", file_size: 11902 },
    });
    const file = await api.getFile(update?.message?.video?.file_id as string);
    expect(file.file_path).toMatch(/^videos\/.*\.mp4$/);
    const response = await fetch(`${root}/file/bot${TOKEN}/${file.file_path}`);
    expect(Buffer.from(await response.arrayBuffer()).equals(readFileSync(CLIP))).toBe(true);

    const sent = await api.sendVideo(1001, new InputFile(CLIP, "p1-1x1.mp4"), {
      caption: "معاينة الحركة",
      width: 540,
      height: 540,
      duration: 1,
      supports_streaming: true,
    });
    expect(sent.video).toMatchObject({ width: 540, height: 540, duration: 1 });
    expect(s.sent.at(-1)).toMatchObject({
      method: "sendVideo",
      caption: "معاينة الحركة",
      files: [{ name: "p1-1x1.mp4", kind: "video" }],
    });
    expect(s.sent.at(-1)?.files[0]?.bytes.equals(readFileSync(CLIP))).toBe(true);
  });

  it("sends a press with the message as it stands, and finds a message when it comes", async () => {
    const { s, api } = await setup();
    const coming = s.waitFor("a proposal", (m) => m.buttons.flat().some((b) => b.data === "j:1:go"));
    const message = await api.sendMessage(1001, "مقترح", {
      reply_markup: { inline_keyboard: [[{ text: "ابدأ", callback_data: "j:1:go" }]] },
    });
    expect((await coming).id).toBe(message.message_id);

    s.press(reem, message.message_id, "j:1:go");
    const [update] = await api.getUpdates({ timeout: 0 });
    expect(update?.callback_query).toMatchObject({
      data: "j:1:go",
      from: { id: 1001 },
      message: { message_id: message.message_id, text: "مقترح" },
    });
    expect(await api.answerCallbackQuery(update?.callback_query?.id as string)).toBe(true);

    await expect(s.waitFor("a preview", (m) => m.method === "sendPhoto", 50)).rejects.toThrow(
      /did not send a preview.*\n.*sendMessage: مقترح/,
    );
    // Several messages are waited for the same way.
    const both = s.until("two messages", (sent) => (sent.length >= 2 ? sent.length : undefined));
    await api.sendMessage(1001, "ثانية");
    expect(await both).toBe(2);
  });

  it("plays a group: the bot is added, people write and press there, and it answers there", async () => {
    const { s, api } = await setup();
    const group = { id: -1009, title: "أخبار" };
    const next = async () => {
      const [update] = await api.getUpdates({ timeout: 0 });
      await api.getUpdates({ offset: (update?.update_id ?? 0) + 1, timeout: 0 });
      return update;
    };
    s.added(reem, group);
    expect((await next())?.my_chat_member).toMatchObject({
      chat: { id: -1009, type: "supergroup", title: "أخبار" },
      from: { id: 1001 },
      old_chat_member: { status: "left" },
      new_chat_member: { status: "administrator" },
    });
    expect((await api.getChatMember(-1009, 7000006)).status).toBe("administrator");

    const asked = s.text(reem, "/link", { chat: group });
    expect((await next())?.message).toMatchObject({
      message_id: asked,
      chat: { id: -1009, type: "supergroup" },
      from: { id: 1001 },
    });
    const answer = await api.sendMessage(-1009, "اختر", {
      reply_parameters: { message_id: asked },
      reply_markup: { inline_keyboard: [[{ text: "خبر", callback_data: "g:0:set:news" }]] },
    });
    expect(answer.chat).toMatchObject({ id: -1009, type: "supergroup" });
    expect(s.sent.at(-1)).toMatchObject({ chatId: -1009, replyTo: asked });
    s.press(reem, answer.message_id, "g:0:set:news", group);
    expect((await next())?.callback_query).toMatchObject({
      from: { id: 1001 },
      message: { message_id: answer.message_id, text: "اختر", chat: { id: -1009 } },
    });
    s.photo(reem, PHOTO, "نص الخبر", group);
    expect((await next())?.message).toMatchObject({ caption: "نص الخبر", chat: { id: -1009 } });
    // Messages of a group and of a private chat are numbered apart.
    expect(s.text(reem, "/start")).toBe(1);
  });

  it("refuses another bot's token and a method it does not know", async () => {
    const { root, api } = await setup();
    const other = new Api("1:another-token", { apiRoot: root });
    await expect(other.getMe()).rejects.toThrow(/401/);
    await expect(api.getChat(1001)).rejects.toThrow(/does not know the method getChat/);
    expect((await api.getMe()).username).toBe("relspot_standin_bot");
    expect(await (await fetch(`${root}/health`)).json()).toEqual({ ok: true });
  });
});

describe("the stand-in for Claude", () => {
  it("tells the steps apart by the output they ask for, and answers each as told", async () => {
    const { s, root } = await setup();
    const client = new Anthropic({ apiKey: "test-key", baseURL: root, maxRetries: 0 });
    const ask = (properties: Record<string, unknown>) =>
      client.beta.messages.create({
        model: "claude-opus-5-6",
        max_tokens: 100,
        output_config: {
          format: {
            type: "json_schema",
            schema: { type: "object", properties, additionalProperties: false },
          },
        },
        messages: [{ role: "user", content: "خبر" }],
      });
    const said = (message: Awaited<ReturnType<typeof ask>>): unknown => {
      const block = message.content[0];
      return block?.type === "text" ? JSON.parse(block.text) : undefined;
    };

    s.answer("understand", (request) => ({ outcome: "proposal", nth: request.nth }));
    s.answer("edit", { outcome: "needs_designer" });
    s.answer("texts", { texts: [] });
    const first = await ask({ outcome: {}, fields: {} });
    expect(first.stop_reason).toBe("end_turn");
    expect(first.model).toBe("claude-opus-5-6");
    expect(said(first)).toEqual({ outcome: "proposal", nth: 0 });
    expect(said(await ask({ outcome: {}, fields: {} }))).toEqual({ outcome: "proposal", nth: 1 });
    expect(said(await ask({ outcome: {}, designerBrief: {} }))).toEqual({ outcome: "needs_designer" });
    expect(said(await ask({ texts: {} }))).toEqual({ texts: [] });
    // A conversation's answer is a reply and actions: no other step has both.
    s.answer("chat", (request) => ({ reply: `جواب ${request.nth}`, actions: [] }));
    expect(said(await ask({ reply: {}, actions: {} }))).toEqual({ reply: "جواب 0", actions: [] });
    // The three steps of a montage: what is seen, the stories, and one story changed.
    s.answer("footage", { shots: [] });
    s.answer("story", { question: "", stories: [] });
    s.answer("recut", { outcome: "story" });
    expect(said(await ask({ shots: {} }))).toEqual({ shots: [] });
    expect(said(await ask({ question: {}, stories: {} }))).toEqual({ question: "", stories: [] });
    expect(said(await ask({ outcome: {}, designerBrief: {}, story: {} }))).toEqual({ outcome: "story" });
    // The pages of the team: which ones a request is for, and the identity of one.
    s.answer("outlets", { outlets: [2] });
    s.answer("outlet", { name: "صفحة" });
    expect(said(await ask({ outlets: {} }))).toEqual({ outlets: [2] });
    expect(said(await ask({ name: {}, headingFont: {} }))).toEqual({ name: "صفحة" });
    // Another language: the same shapes as the bot asks for.
    for (const [step, shape] of [
      ["wish", wishSchema],
      ["translate", translationSchema],
      ["speech", speechSchema],
      ["review", reviewSchema],
      ["lines", linesSchema],
      ["learn", learnedSchema],
    ] as const) {
      s.answer(step, { step });
      const { properties } = z.toJSONSchema(shape) as { properties: object };
      expect(said(await ask(properties))).toEqual({ step });
    }
    expect(s.asked.slice(0, 10).map((request) => [request.step, request.nth])).toEqual([
      ["understand", 0],
      ["understand", 1],
      ["edit", 0],
      ["texts", 0],
      ["chat", 0],
      ["footage", 0],
      ["story", 0],
      ["recut", 0],
      ["outlets", 0],
      ["outlet", 0],
    ]);

    expect((await client.models.retrieve("claude-opus-5-6")).id).toBe("claude-opus-5-6");
  });

  it("answers the designer's streamed request event by event: the bot's own client reads the design", async () => {
    const { s, root } = await setup();
    const design = {
      outcome: "design",
      files: [
        { name: "template.json", content: '{ "id": "custom" }' },
        { name: "index.html", content: "<main>خبر عاجل — 😀 «اقتباس»</main>\n".repeat(40) },
      ],
      changes: [],
      fields: [{ key: "headline", value: "افتتاح خط المترو" }],
      note: "بطاقة داكنة بخط عريض.",
      reason: null,
    };
    s.answer("design", design);
    const settings = loadBotConfig(
      { RELSPOT_BOT_TOKEN: TOKEN, RELSPOT_ADMIN_IDS: "1001" },
      { renderConcurrency: 1 },
    ).claude;
    const claude = createClaude({
      client: new Anthropic({ apiKey: "test-key", baseURL: root, maxRetries: 0 }),
      settings,
      design: { timeoutMs: 20_000, maxTokens: 4000 },
      chat: { timeoutMs: 20_000 },
    });
    const { output, usage } = await claude.design({
      brief: "بطاقة داكنة",
      editorText: "خبر",
      media: [],
      current: {
        outcome: "proposal",
        question: null,
        language: "ar",
        templateId: "news",
        sizes: ["1:1"],
        fields: [],
        slideFields: [],
        placements: [],
      },
      sizes: ["1:1"],
      contract: "",
      baseCss: "",
      brand: "",
      base: { role: "example", files: [] },
    });
    expect(output).toEqual({
      outcome: "design",
      files: design.files,
      fields: design.fields,
      note: design.note,
    });
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      step: "design",
      servedModel: settings.models.design,
      inputTokens: 100,
      outputTokens: 50,
      stopReason: "end_turn",
    });
    expect(s.asked.map((request) => [request.step, request.nth, request.body.stream])).toEqual([
      ["design", 0, true],
    ]);
  });

  it("fails by name for a step it was given no answer for", async () => {
    const { root } = await setup();
    const client = new Anthropic({ apiKey: "test-key", baseURL: root, maxRetries: 0 });
    await expect(
      client.beta.messages.create({
        model: "claude-opus-5-6",
        max_tokens: 100,
        output_config: {
          format: { type: "json_schema", schema: { type: "object", properties: { texts: {} } } },
        },
        messages: [{ role: "user", content: "خبر" }],
      }),
    ).rejects.toThrow(/no answer for the step "texts"/);
  });
});
