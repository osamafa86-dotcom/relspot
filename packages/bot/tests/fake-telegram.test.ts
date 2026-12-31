import { readFileSync } from "node:fs";
import path from "node:path";
import { autoRetry } from "@grammyjs/auto-retry";
import { Bot, GrammyError, InlineKeyboard, InputFile } from "grammy";
import { describe, expect, it } from "vitest";
import { FakeTelegram, type FakeUser } from "./helpers/fake-telegram.ts";
import { photo, tiny } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

const user: FakeUser = { id: 501, first_name: "سلمى", username: "salma" };

async function setup(opts: { local?: boolean } = {}) {
  const tg = new FakeTelegram({ dir: await tempDir(), ...opts });
  const bot = new Bot(tg.token, { botInfo: tg.botInfo });
  tg.attach(bot);
  return { tg, bot };
}

const refusal = async (work: Promise<unknown>): Promise<GrammyError> => {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof GrammyError)) throw new Error(`expected Telegram to refuse, got ${String(error)}`);
  return error;
};

describe("what the bot sends", () => {
  it("records a reply with its buttons, labels and data", async () => {
    const { tg, bot } = await setup();
    bot.on("message:text", (ctx) =>
      ctx.reply("أهلاً", {
        reply_markup: new InlineKeyboard().text("نعم", "yes").text("لا", "no").row().text("ربما", "maybe"),
        reply_parameters: { message_id: ctx.msg.message_id },
      }),
    );
    const id = await tg.text(user, "مرحبا");
    expect(tg.to(user.id)).toEqual([
      {
        id: id + 1,
        chatId: user.id,
        method: "sendMessage",
        text: "أهلاً",
        buttons: [
          [
            { label: "نعم", data: "yes" },
            { label: "لا", data: "no" },
          ],
          [{ label: "ربما", data: "maybe" }],
        ],
        files: [],
        replyTo: id,
        deleted: false,
      },
    ]);
    expect(tg.calls("sendMessage")).toHaveLength(1);
  });

  it("shows an edit in to(), and leaves an earlier look at the message as it was", async () => {
    const { tg, bot } = await setup();
    tg.open(user);
    const sent = await bot.api.sendMessage(user.id, "قبل", {
      reply_markup: new InlineKeyboard().text("زر", "b"),
    });
    const before = tg.to(user.id)[0];
    await bot.api.editMessageText(user.id, sent.message_id, "بعد");
    expect(before).toMatchObject({ text: "قبل", buttons: [[{ label: "زر", data: "b" }]] });
    // An edit that names no keyboard removes it, as Telegram does.
    expect(tg.to(user.id)).toMatchObject([{ id: sent.message_id, text: "بعد", buttons: [] }]);
    await bot.api.editMessageReplyMarkup(user.id, sent.message_id, {
      reply_markup: new InlineKeyboard().text("آخر", "c"),
    });
    expect(tg.to(user.id)[0]?.buttons).toEqual([[{ label: "آخر", data: "c" }]]);
  });

  it("hides a deleted message", async () => {
    const { tg, bot } = await setup();
    tg.open(user);
    const first = await bot.api.sendMessage(user.id, "١");
    await bot.api.sendMessage(user.id, "٢");
    await bot.api.deleteMessage(user.id, first.message_id);
    expect(tg.to(user.id).map((m) => m.text)).toEqual(["٢"]);
  });

  it("records files with their names and where they came from", async () => {
    const { tg, bot } = await setup();
    tg.open(user);
    await bot.api.sendDocument(user.id, new InputFile(photo, "relspot-1-p1-9x16.jpg"), { caption: "ملف" });
    await bot.api.sendPhoto(user.id, new InputFile(tiny));
    await bot.api.sendMediaGroup(user.id, [
      { type: "photo", media: new InputFile(tiny, "a.jpg"), caption: "معاينة" },
      { type: "photo", media: new InputFile(tiny, "b.jpg") },
    ]);
    const sent = tg.to(user.id);
    expect(sent.map((m) => [m.method, m.caption, m.files.map((f) => f.name)])).toEqual([
      ["sendDocument", "ملف", ["relspot-1-p1-9x16.jpg"]],
      ["sendPhoto", undefined, ["tiny.jpg"]],
      ["sendMediaGroup", "معاينة", ["a.jpg"]],
      ["sendMediaGroup", undefined, ["b.jpg"]],
    ]);
    expect(sent[0]?.files[0]).toMatchObject({ path: photo, bytes: readFileSync(photo).length });
    await expect(bot.api.sendDocument(user.id, new InputFile("/nowhere/x.jpg"))).rejects.toThrow(/x\.jpg/);
  });
});

describe("what Telegram refuses", () => {
  it("fails the next call when told to, with that code, then works again", async () => {
    const { tg, bot } = await setup();
    tg.open(user);
    tg.failNext("sendMessage", { code: 403, description: "Forbidden: bot was blocked by the user" }, 2);
    expect((await refusal(bot.api.sendMessage(user.id, "١"))).error_code).toBe(403);
    expect((await refusal(bot.api.sendMessage(user.id, "٢"))).description).toContain("blocked");
    await bot.api.sendMessage(user.id, "٣");
    expect(tg.to(user.id).map((m) => m.text)).toEqual(["٣"]);
    expect(tg.calls("sendMessage")).toHaveLength(3);
  });

  it("lets the bot's own retries sit on top: a rate limit is retried", async () => {
    const tg = new FakeTelegram({ dir: await tempDir() });
    const bot = new Bot(tg.token, { botInfo: tg.botInfo });
    bot.api.config.use(autoRetry());
    tg.attach(bot);
    tg.open(user);
    tg.failNext("sendMessage", { code: 429, description: "Too Many Requests: retry after 0", retryAfter: 0 });
    await bot.api.sendMessage(user.id, "مرحبا");
    expect(tg.calls("sendMessage")).toHaveLength(2);
    expect(tg.to(user.id)).toHaveLength(1);
  });

  it("keeps Telegram's own rules", async () => {
    const { tg, bot } = await setup();
    tg.open(user);
    const sent = await bot.api.sendMessage(user.id, "نص");
    expect((await refusal(bot.api.sendMessage(user.id, "ن".repeat(4097)))).description).toContain("too long");
    expect((await refusal(bot.api.sendMessage(user.id, ""))).description).toContain("empty");
    expect((await refusal(bot.api.editMessageText(user.id, sent.message_id, "نص"))).description).toContain(
      "not modified",
    );
    expect((await refusal(bot.api.editMessageText(user.id, 999, "نص"))).description).toContain("not found");
    expect(
      (
        await refusal(
          bot.api.sendMessage(user.id, "نص", {
            reply_markup: new InlineKeyboard().text("زر", "x".repeat(65)),
          }),
        )
      ).description,
    ).toContain("BUTTON_DATA_INVALID");
    expect(
      (await refusal(bot.api.sendDocument(user.id, new InputFile(tiny), { caption: "ن".repeat(1025) })))
        .description,
    ).toContain("caption is too long");
    // A user who never wrote to the bot cannot be written to.
    expect((await refusal(bot.api.sendMessage(777, "مرحبا"))).error_code).toBe(403);
  });

  it("refuses a method it does not know, so a test cannot pass by accident", async () => {
    const { bot } = await setup();
    await expect(bot.api.raw.getChat({ chat_id: 1 })).rejects.toThrow(/getChat/);
  });
});

describe("what a user sends", () => {
  it("delivers a command with its entity, so the bot sees a command", async () => {
    const { tg, bot } = await setup();
    bot.command("start", (ctx) => ctx.reply(`start:${ctx.match}`));
    await tg.text(user, "/start now");
    expect(tg.to(user.id).at(-1)?.text).toBe("start:now");
  });

  it("delivers a reply with the message replied to", async () => {
    const { tg, bot } = await setup();
    tg.open(user);
    const sent = await bot.api.sendMessage(user.id, "معاينة");
    let repliedTo: number | undefined;
    bot.on("message:text", (ctx) => {
      repliedTo = ctx.msg.reply_to_message?.message_id;
    });
    await tg.text(user, "كبّر العنوان", { replyTo: sent.message_id });
    expect(repliedTo).toBe(sent.message_id);
  });

  it("delivers a group message as one", async () => {
    const { tg, bot } = await setup();
    const seen: string[] = [];
    bot.on("message", (ctx) => void seen.push(`${ctx.chat.type}:${ctx.chat.id}`));
    await tg.text(user, "مرحبا", { chat: { id: -100, title: "جروب", type: "group" } });
    expect(seen).toEqual(["group:-100"]);
  });

  it("puts what is sent to a group where it belongs, and refuses what does not fit it", async () => {
    const { tg, bot } = await setup();
    const group = { id: -200, title: "أخبار", forum: true };
    const seen: unknown[] = [];
    bot.on("message", (ctx) => void seen.push([ctx.msg.message_thread_id, ctx.msg.is_topic_message]));
    const first = await tg.text(user, "في موضوع", { chat: group, threadId: 7 });
    await tg.text(user, "رد", { chat: group, replyTo: first });
    expect(seen).toEqual([
      [7, true],
      [first, undefined],
    ]);
    await bot.api.sendMessage(-200, "جواب", {
      message_thread_id: 7,
      reply_parameters: { message_id: first },
    });
    expect(tg.to(-200)).toMatchObject([{ text: "جواب", threadId: 7, replyTo: first }]);
    const lost = { reply_parameters: { message_id: 99 } };
    expect((await refusal(bot.api.sendMessage(-200, "x", lost))).error_code).toBe(400);
    const flat = { id: -300, title: "بلا مواضيع" };
    tg.settle(flat);
    expect((await refusal(bot.api.sendMessage(-300, "x", { message_thread_id: 7 }))).error_code).toBe(400);
    expect((await refusal(bot.api.sendMessage(-400, "x"))).error_code).toBe(400);
    await tg.place(user, flat, "kicked");
    expect((await refusal(bot.api.sendMessage(-300, "x"))).error_code).toBe(403);
  });

  it("shows a bot that is no administrator only what is for it", async () => {
    const { tg, bot } = await setup();
    const group = { id: -200, title: "أخبار" };
    tg.settle(group, "member");
    const seen: string[] = [];
    bot.on("message:text", (ctx) => void seen.push(ctx.msg.text));
    await tg.text(user, "كلام", { chat: group });
    await tg.text(user, "/link", { chat: group });
    const sent = await bot.api.sendMessage(-200, "سؤال");
    await tg.text(user, "جواب", { chat: group, replyTo: sent.message_id });
    expect(seen).toEqual(["/link", "جواب"]);
  });

  it("delivers a photo in several sizes, the largest last, and hands the file out", async () => {
    const { tg, bot } = await setup();
    let sizes: { file_id: string; width: number; height: number }[] = [];
    let caption: string | undefined;
    let group: string | undefined;
    bot.on("message:photo", (ctx) => {
      sizes = ctx.msg.photo;
      caption = ctx.msg.caption;
      group = ctx.msg.media_group_id;
    });
    const id = await tg.photo(user, {
      file: photo,
      caption: "نص",
      groupId: "g1",
      messageId: 12,
      width: 2000,
      height: 1500,
    });
    expect(id).toBe(12);
    expect(caption).toBe("نص");
    expect(group).toBe("g1");
    expect(sizes.length).toBeGreaterThan(1);
    expect(sizes.at(-1)).toMatchObject({ width: 2000, height: 1500 });
    expect(sizes[0]?.width).toBeLessThan(2000);
    // The next message continues after the explicit number.
    expect(await tg.text(user, "بعد")).toBe(13);

    const file = await bot.api.getFile(sizes.at(-1)?.file_id ?? "");
    expect(path.isAbsolute(file.file_path ?? "/")).toBe(false);
    expect(file.file_size).toBe(readFileSync(photo).length);
    const response = await tg.fetch(`https://api.telegram.org/file/bot${tg.token}/${file.file_path}`);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).equals(readFileSync(photo))).toBe(true);
    expect((await tg.fetch(`https://api.telegram.org/file/botWRONG/${file.file_path}`)).status).toBe(404);
    expect((await refusal(bot.api.getFile("nope"))).error_code).toBe(400);
  });

  it("hands out paths on the disk when it plays a local Bot API server", async () => {
    const { tg, bot } = await setup({ local: true });
    let fileId = "";
    bot.on("message:document", (ctx) => {
      fileId = ctx.msg.document.file_id;
    });
    await tg.document(user, { file: photo, mime: "image/jpeg", name: "original.jpg", caption: "نص" });
    const file = await bot.api.getFile(fileId);
    expect(file.file_path?.startsWith(tg.filesDir + path.sep)).toBe(true);
    expect(readFileSync(file.file_path ?? "").equals(readFileSync(photo))).toBe(true);
  });

  it("delivers documents and videos as such", async () => {
    const { tg, bot } = await setup();
    const seen: unknown[] = [];
    bot.on("message", (ctx) => void seen.push(ctx.msg.document ?? ctx.msg.video ?? ctx.msg.animation));
    await tg.document(user, { file: photo, mime: "image/png", name: "design.png" });
    await tg.video(user, { caption: "فيديو" });
    await tg.message(user, {
      animation: { file_id: "a1", file_unique_id: "a1", width: 1, height: 1, duration: 1 },
    });
    expect(seen).toMatchObject([
      { file_name: "design.png", mime_type: "image/png" },
      { mime_type: "video/mp4" },
      { file_id: "a1" },
    ]);
  });

  it("sends the last update again, unchanged", async () => {
    const { tg, bot } = await setup();
    const seen: number[] = [];
    bot.on("message", (ctx) => void seen.push(ctx.update.update_id, ctx.msg.message_id));
    await tg.text(user, "مرحبا");
    await tg.redeliver();
    expect(seen).toHaveLength(4);
    expect(seen.slice(0, 2)).toEqual(seen.slice(2));
  });
});

describe("a button press", () => {
  async function withButtons() {
    const { tg, bot } = await setup();
    tg.open(user);
    await bot.api.sendMessage(user.id, "اختر", {
      reply_markup: new InlineKeyboard()
        .text("نعم", "pick:yes")
        .text("صامت", "pick:quiet")
        .text("مهمل", "ignored"),
    });
    const pressed: string[] = [];
    bot.callbackQuery(/^pick:(.+)$/, async (ctx) => {
      pressed.push(`${ctx.from.id}:${ctx.match[1]}:${ctx.callbackQuery.message?.message_id}`);
      await ctx.answerCallbackQuery(ctx.match[1] === "yes" ? { text: "تم" } : undefined);
    });
    const message = tg.to(user.id)[0];
    if (!message) throw new Error("no message");
    return { tg, bot, pressed, message };
  }

  it("delivers the button's data and gives back what the bot answered", async () => {
    const { tg, pressed, message } = await withButtons();
    expect(await tg.press(user, message, "نعم")).toBe("تم");
    expect(await tg.press(user, message, "صامت")).toBeUndefined();
    expect(await tg.pressData(user, message.id, "pick:forged")).toBeUndefined();
    expect(pressed).toEqual([`501:yes:${message.id}`, `501:quiet:${message.id}`, `501:forged:${message.id}`]);
  });

  it("throws for a label that is not on the message", async () => {
    const { tg, message } = await withButtons();
    await expect(tg.press(user, message, "لا يوجد")).rejects.toThrow(/لا يوجد/);
  });

  it("throws when the bot leaves a press unanswered", async () => {
    const { tg, message } = await withButtons();
    await expect(tg.press(user, message, "مهمل")).rejects.toThrow(/did not answer/);
  });

  it("refuses an answer longer than Telegram shows", async () => {
    const { tg, bot } = await setup();
    tg.open(user);
    await bot.api.sendMessage(user.id, "اختر", { reply_markup: new InlineKeyboard().text("طويل", "long") });
    let refused: unknown;
    bot.callbackQuery("long", async (ctx) => {
      refused = await ctx.answerCallbackQuery({ text: "ن".repeat(201) }).catch((e: unknown) => e);
      await ctx.answerCallbackQuery();
    });
    const message = tg.to(user.id)[0];
    if (!message) throw new Error("no message");
    await tg.press(user, message, "طويل");
    expect(refused).toBeInstanceOf(GrammyError);
  });
});
