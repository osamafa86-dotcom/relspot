import { GrammyError } from "grammy";
import { describe, expect, it } from "vitest";
import { createLogger, envSecrets } from "../src/log.ts";

function capture(secrets: string[]) {
  const lines: string[] = [];
  return { lines, log: createLogger({ secrets, write: (line) => lines.push(line) }) };
}

describe("createLogger", () => {
  it("writes one JSON object per line with the level, the message and a time", () => {
    const { lines, log } = capture([]);
    log.info("job moved", { jobId: 7, to: "proposed" });
    log.warn("slow");
    expect(lines).toHaveLength(2);
    const first = JSON.parse(lines[0] as string);
    expect(first).toMatchObject({ level: "info", msg: "job moved", jobId: 7, to: "proposed" });
    expect(new Date(first.time).toISOString()).toBe(first.time);
    expect(JSON.parse(lines[1] as string)).toMatchObject({ level: "warn", msg: "slow" });
    expect(lines.every((line) => !line.includes("\n"))).toBe(true);
  });

  it("takes the archive's two keys among the secrets of the environment", () => {
    const secrets = envSecrets({
      RELSPOT_BOT_TOKEN: "123:ABC",
      RELSPOT_S3_ACCESS_KEY_ID: " AKIATESTKEY ",
      RELSPOT_S3_SECRET_ACCESS_KEY: "s3-secret-of-a-test",
      RELSPOT_S3_BUCKET: "team-archive",
    });
    const { lines, log } = capture(secrets);
    log.warn("a job could not be archived", {
      error: new Error("AKIATESTKEY was refused with s3-secret-of-a-test in team-archive"),
    });
    expect(lines[0]).not.toContain("AKIATESTKEY");
    expect(lines[0]).not.toContain("s3-secret-of-a-test");
    // The bucket's name is no secret: it is what the line is about.
    expect(lines[0]).toContain("team-archive");
  });

  it("takes the voice service's key among the secrets of the environment", () => {
    const secrets = envSecrets({
      RELSPOT_BOT_TOKEN: "123:ABC",
      ELEVENLABS_API_KEY: " sk_voice-key-of-a-test\n",
    });
    const { lines, log } = capture(secrets);
    log.warn("a voice message could not be heard", { error: new Error("refused: sk_voice-key-of-a-test") });
    expect(lines[0]).not.toContain("sk_voice-key-of-a-test");
  });

  it("masks every secret wherever it appears", () => {
    const { lines, log } = capture(["123:ABC", ""]);
    log.error("download failed for bot123:ABC", {
      url: "https://h/file/bot123:ABC/p.jpg",
      cause: new Error("GET bot123:ABC"),
      nested: { t: "123:ABC", list: ["x 123:ABC y"] },
    });
    expect(lines[0]).not.toContain("123:ABC");
    const entry = JSON.parse(lines[0] as string);
    expect(entry).toMatchObject({ level: "error", msg: "download failed for bot***" });
    expect(entry.url).toBe("https://h/file/bot***/p.jpg");
    expect(entry.cause.message).toBe("GET bot***");
    expect(entry.cause.name).toBe("Error");
    expect(entry.nested).toEqual({ t: "***", list: ["x *** y"] });
  });

  it("keeps an error's stack and its own cause, masked", () => {
    const { lines, log } = capture(["s3cr3t"]);
    const inner = new TypeError("inner s3cr3t");
    log.error("failed", { cause: new Error("outer", { cause: inner }) });
    const entry = JSON.parse(lines[0] as string);
    expect(entry.cause.stack).toContain("outer");
    expect(entry.cause.cause).toMatchObject({ name: "TypeError", message: "inner ***" });
    expect(lines[0]).not.toContain("s3cr3t");
  });

  it("keeps which call Telegram refused and to whom, and never what the call said", () => {
    const { lines, log } = capture([]);
    const blocked = {
      ok: false as const,
      error_code: 403,
      description: "Forbidden: bot was blocked by the user",
    };
    const message = new GrammyError("Call to 'sendMessage' failed!", blocked, "sendMessage", {
      chat_id: 2001,
      text: "نص من محادثة المحرّر",
      reply_markup: { inline_keyboard: [[{ text: "زرّ الطلب", callback_data: "go:7" }]] },
    });
    const card = new GrammyError("Call to 'sendPhoto' failed!", blocked, "sendPhoto", {
      chat_id: 2001,
      message_id: 44,
      caption: "نص الخبر على البطاقة",
    });
    log.error("a turn of a conversation failed", { chatId: 2001, error: message });
    log.warn("a card could not be sent", { error: new Error("no card", { cause: card }) });

    const all = lines.join("\n");
    for (const said of ["نص من محادثة المحرّر", "زرّ الطلب", "go:7", "نص الخبر على البطاقة"]) {
      expect(all).not.toContain(said);
    }
    expect(JSON.parse(lines[0] as string).error).toMatchObject({
      name: "GrammyError",
      method: "sendMessage",
      error_code: 403,
      description: "Forbidden: bot was blocked by the user",
      payload: { chat_id: 2001, parts: ["chat_id", "reply_markup", "text"] },
    });
    expect(JSON.parse(lines[1] as string).error.cause).toMatchObject({
      method: "sendPhoto",
      payload: { chat_id: 2001, message_id: 44, parts: ["caption", "chat_id", "message_id"] },
    });
  });

  it("survives values JSON cannot carry", () => {
    const { lines, log } = capture([]);
    const loop: Record<string, unknown> = { n: 10n };
    loop.self = loop;
    log.info("odd", { loop, fn: () => 1, nothing: undefined });
    const entry = JSON.parse(lines[0] as string);
    expect(entry.loop.n).toBe("10");
    expect(entry.loop.self).toBe("[circular]");
  });
});
