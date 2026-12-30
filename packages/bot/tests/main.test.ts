import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { type RendererService, startRendererServer } from "@relspot/renderer";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { BotConfigError } from "../src/config.ts";
import { run } from "../src/main.ts";
import { M } from "../src/messages.ts";
import { repoRoot } from "./helpers/paths.ts";
import { telegramServer } from "./helpers/telegram-server.ts";
import { tempDir } from "./helpers/temp.ts";

const TOKEN = "7000002:TEST-token-of-the-entry-point";
const MAIN = path.join(repoRoot, "packages/bot/src/main.ts");
const VERSION = JSON.parse(readFileSync(path.join(repoRoot, "packages/bot/package.json"), "utf8")).version;

const settings = (dataDir: string, apiRoot: string): Record<string, string> => ({
  RELSPOT_BOT_TOKEN: TOKEN,
  RELSPOT_ADMIN_IDS: "1001",
  RELSPOT_DATA_DIR: dataDir,
  RELSPOT_TG_API_ROOT: apiRoot,
});

/** Runs the entry point as `npm run bot` does, in a process of its own. */
function launch(env: Record<string, string>) {
  const child = spawn(process.execPath, ["--import", "tsx", MAIN], {
    cwd: repoRoot,
    env: { ...process.env, RELSPOT_BOT_TOKEN: "", ...env },
  });
  const out = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk: Buffer) => {
    out.stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    out.stderr += chunk.toString("utf8");
  });
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  onTestFinished(() => void child.kill("SIGKILL"));
  const said = async (text: string): Promise<void> => {
    while (!out.stdout.includes(text)) {
      if (child.exitCode !== null) throw new Error(`the bot ended before it said "${text}":\n${out.stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  return { child, out, exited, said };
}

describe("run()", () => {
  it("refuses to start without a token: the error names the setting, and nothing is opened", async () => {
    const dataDir = await tempDir();
    const failure = await run({ RELSPOT_ADMIN_IDS: "1001", RELSPOT_DATA_DIR: dataDir }).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(BotConfigError);
    expect((failure as Error).message).toContain("RELSPOT_BOT_TOKEN");
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it("starts the bot over HTTP with the database in the data folder, and stop() ends it", async () => {
    const dataDir = await tempDir();
    const telegram = await telegramServer();
    onTestFinished(() => telegram.close());
    const lines: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    onTestFinished(() => stdout.mockRestore());

    const app = await run(settings(dataDir, telegram.apiRoot));
    expect(existsSync(path.join(dataDir, "relspot.db"))).toBe(true);
    const methods = (): string[] => telegram.calls.map((call) => call.method);
    expect(methods()).toContain("setMyCommands");
    expect(telegram.calls.find((call) => call.method === "sendMessage")?.payload).toMatchObject({
      chat_id: 1001,
      text: M.started(VERSION),
    });
    // Listening is asking for updates: only messages and button presses.
    await vi.waitFor(() =>
      expect(telegram.calls.find((call) => call.method === "getUpdates")?.payload).toMatchObject({
        allowed_updates: ["message", "callback_query"],
      }),
    );

    await app.stop();
    const polls = methods().filter((method) => method === "getUpdates").length;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(methods().filter((method) => method === "getUpdates")).toHaveLength(polls);
    // One JSON object per line on the standard output, and the token in none of them.
    const logged = lines.join("");
    expect(
      logged
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line).msg),
    ).toEqual(expect.arrayContaining(["the bot is listening", "the bot stopped"]));
    expect(logged).not.toContain(TOKEN);
  });
});

/** A renderer service that draws nothing: enough for a bot to start against. */
async function rendererService(version: string, concurrency: number) {
  const service: RendererService = {
    problems: [],
    concurrency,
    imageScale: 2,
    brandDir: path.join(repoRoot, "brand"),
    templates: () => [],
    inspect: async () => [],
    render: async () => {
      throw new Error("this service draws nothing");
    },
    close: async () => {},
  };
  const server = await startRendererServer({
    service,
    dataDir: await tempDir(),
    version,
    host: "127.0.0.1",
    port: 0,
  });
  onTestFinished(() => server.close());
  return server;
}

describe("run() with a renderer service", () => {
  it("starts with a renderer service: the queue takes its slots from the service", async () => {
    const dataDir = await tempDir();
    const telegram = await telegramServer();
    onTestFinished(() => telegram.close());
    const renderer = await rendererService(VERSION, 7);
    const lines: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    onTestFinished(() => stdout.mockRestore());

    const app = await run({ ...settings(dataDir, telegram.apiRoot), RELSPOT_RENDERER_URL: renderer.url });
    await app.stop();
    const listening = lines
      .join("")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((line) => line.msg === "the bot is listening");
    expect(listening).toMatchObject({ queueSlots: 7, renderer: renderer.url });
  });

  it("starts with Gemini when the settings say so", async () => {
    const dataDir = await tempDir();
    const telegram = await telegramServer();
    onTestFinished(() => telegram.close());
    const renderer = await rendererService(VERSION, 2);
    const lines: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    onTestFinished(() => stdout.mockRestore());

    const key = "AIza-TEST-key-of-the-entry-point";
    const app = await run({
      ...settings(dataDir, telegram.apiRoot),
      RELSPOT_RENDERER_URL: renderer.url,
      RELSPOT_AI_PROVIDER: "gemini",
      GEMINI_API_KEY: key,
    });
    await app.stop();
    const logged = lines.join("");
    expect(logged).toContain('"ai":"gemini"');
    expect(logged).toContain('"model":"gemini-flash-latest"');
    expect(logged).not.toContain(key);
  });

  it("keeps a number of slots that the settings name", async () => {
    const dataDir = await tempDir();
    const telegram = await telegramServer();
    onTestFinished(() => telegram.close());
    const renderer = await rendererService(VERSION, 7);
    const lines: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    onTestFinished(() => stdout.mockRestore());

    const app = await run({
      ...settings(dataDir, telegram.apiRoot),
      RELSPOT_RENDERER_URL: renderer.url,
      RELSPOT_QUEUE_SLOTS: "2",
    });
    await app.stop();
    expect(lines.join("")).toContain('"queueSlots":2');
  });
});

/** The code the process ended with; "still running" when it has not ended in time. */
const ended = (bot: ReturnType<typeof launch>, ms: number): Promise<number | null | "still running"> =>
  Promise.race([
    bot.exited,
    new Promise<"still running">((resolve) => setTimeout(() => resolve("still running"), ms)),
  ]);

describe("the entry point, run directly", () => {
  it("ends with a failure when the renderer service is not there, and says which address", async () => {
    const dataDir = await tempDir();
    const telegram = await telegramServer();
    onTestFinished(() => telegram.close());
    const bot = launch({
      ...settings(dataDir, telegram.apiRoot),
      RELSPOT_RENDERER_URL: "http://127.0.0.1:1",
    });
    expect(await ended(bot, 20_000)).toBe(1);
    expect(bot.out.stdout).toContain("the bot could not start");
    expect(bot.out.stdout).toContain("http://127.0.0.1:1");
    expect(telegram.calls).toEqual([]);
  });

  it("says that the Gemini key is missing, in one line, before anything is opened", async () => {
    const dataDir = await tempDir();
    const bot = launch({
      RELSPOT_BOT_TOKEN: TOKEN,
      RELSPOT_ADMIN_IDS: "1001",
      RELSPOT_DATA_DIR: dataDir,
      RELSPOT_AI_PROVIDER: "gemini",
      GEMINI_API_KEY: "",
    });
    expect(await ended(bot, 20_000)).toBe(1);
    expect(bot.out.stderr.trim()).toBe("GEMINI_API_KEY is not set (RELSPOT_AI_PROVIDER is gemini)");
    expect(existsSync(path.join(dataDir, "relspot.db"))).toBe(false);
  });

  it("ends with a failure when the renderer service runs another version", async () => {
    const dataDir = await tempDir();
    const telegram = await telegramServer();
    onTestFinished(() => telegram.close());
    const renderer = await rendererService("9.9.9", 2);
    const bot = launch({ ...settings(dataDir, telegram.apiRoot), RELSPOT_RENDERER_URL: renderer.url });
    expect(await ended(bot, 20_000)).toBe(1);
    expect(bot.out.stdout).toContain("9.9.9");
    expect(telegram.calls).toEqual([]);
  });

  it("says which setting is missing and ends with a failure", async () => {
    const dataDir = await tempDir();
    const bot = launch({ RELSPOT_ADMIN_IDS: "1001", RELSPOT_DATA_DIR: dataDir });
    expect(await bot.exited).toBe(1);
    expect(bot.out.stderr).toContain("RELSPOT_BOT_TOKEN");
    // The message alone: a missing setting is not a crash.
    expect(bot.out.stderr).not.toContain("    at ");
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it.each(["SIGTERM", "SIGINT"] as const)("stops on %s and ends cleanly", async (signal) => {
    const dataDir = await tempDir();
    const telegram = await telegramServer();
    onTestFinished(() => telegram.close());
    const bot = launch(settings(dataDir, telegram.apiRoot));
    await bot.said("the bot is listening");
    bot.child.kill(signal);
    expect(await bot.exited).toBe(0);
    expect(bot.out.stdout).toContain("the bot stopped");
    expect(bot.out.stdout).not.toContain(TOKEN);
    expect(bot.out.stderr).toBe("");
  });

  it("ends with a failure when Telegram ends its polling: whatever runs it starts it again", async () => {
    const dataDir = await tempDir();
    const telegram = await telegramServer();
    onTestFinished(() => telegram.close());
    const bot = launch(settings(dataDir, telegram.apiRoot));
    await bot.said("the bot is listening");
    // Another process asks for the same bot's updates.
    telegram.refuse("getUpdates", 409, "Conflict: terminated by other getUpdates request");
    expect(await ended(bot, 15_000)).toBe(1);
    expect(bot.out.stdout).toContain("the bot no longer receives updates");
    expect(bot.out.stdout).toContain("the bot stopped");
    expect(bot.out.stdout + bot.out.stderr).not.toContain(TOKEN);
  });

  it("ends with a failure when Telegram cannot be reached at the start, and never shows the token", async () => {
    const dataDir = await tempDir();
    const telegram = await telegramServer();
    onTestFinished(() => telegram.close());
    telegram.unplug();
    const bot = launch(settings(dataDir, telegram.apiRoot));
    expect(await ended(bot, 25_000)).toBe(1);
    expect(bot.out.stdout).toContain("the bot could not start");
    expect(bot.out.stdout).toContain("the bot stopped");
    // The failed request's address carries the token: it is printed, with the token masked.
    expect(bot.out.stdout).toContain("/bot***/getMe");
    expect(bot.out.stdout + bot.out.stderr).not.toContain(TOKEN);
    expect(bot.out.stderr).toBe("");
  });

  it("stops cleanly when the signal comes while it is still starting", async () => {
    const dataDir = await tempDir();
    const telegram = await telegramServer();
    onTestFinished(() => telegram.close());
    // The first thing a start does is ask Telegram who the bot is. The answer is kept back,
    // so the signal finds a bot that has opened its database and browser and listens to nothing yet.
    const whoAmI = telegram.hold("getMe");
    const bot = launch(settings(dataDir, telegram.apiRoot));
    await whoAmI.reached;
    bot.child.kill("SIGTERM");
    whoAmI.release();
    expect(await bot.exited).toBe(0);
    expect(bot.out.stdout).toContain("the bot stopped");
    expect(bot.out.stderr).toBe("");
  });
});
