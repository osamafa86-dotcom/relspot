import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Bot } from "grammy";
import { describe, expect, it } from "vitest";
import { createTelegramFiles, DownloadError, transferLimits } from "../src/telegram-files.ts";
import { FakeTelegram, type FakeUser } from "./helpers/fake-telegram.ts";
import { photo } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

const user: FakeUser = { id: 501, first_name: "سلمى" };

/** A bot on the fake, and the id of a file a user sent to it. */
async function setup(opts: { local?: boolean } = {}) {
  const dir = await tempDir();
  const tg = new FakeTelegram({ dir, ...opts });
  const bot = new Bot(tg.token, { botInfo: tg.botInfo });
  tg.attach(bot);
  let fileId = "";
  bot.on("message:document", (ctx) => {
    fileId = ctx.msg.document.file_id;
  });
  await tg.document(user, { file: photo, mime: "image/jpeg", name: "a.jpg" });
  const dest = path.join(dir, "jobs", "1", "input", "m1.jpg");
  return { dir, tg, bot, fileId, dest };
}

const failure = async (work: Promise<unknown>): Promise<DownloadError> => {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof DownloadError)) throw new Error(`expected a DownloadError, got ${String(error)}`);
  return error;
};

describe("downloading from the cloud Bot API", () => {
  it("fetches the file's address, writes the body to dest and reports its size", async () => {
    const { tg, bot, fileId, dest } = await setup();
    const asked: string[] = [];
    const files = createTelegramFiles({
      api: bot.api,
      token: tg.token,
      apiRoot: tg.apiRoot,
      fetch: (input) => {
        asked.push(String(input));
        return tg.fetch(input as string);
      },
    });
    const original = await readFile(photo);
    expect(await files.fetch(fileId, dest)).toEqual({ bytes: original.length });
    expect((await readFile(dest)).equals(original)).toBe(true);
    expect(asked).toEqual([`${tg.apiRoot}/file/bot${tg.token}/documents/${fileId}.jpg`]);
    // Nothing but the file is left beside it.
    expect(await readdir(path.dirname(dest))).toEqual(["m1.jpg"]);
  });

  it("fails by name, without the token, when the download fails", async () => {
    const { tg, bot, fileId, dest } = await setup();
    for (const broken of [
      async () => new Response("Bad Gateway", { status: 502 }),
      async () => {
        throw new TypeError(`fetch failed: ${tg.apiRoot}/file/bot${tg.token}/x`);
      },
    ]) {
      const files = createTelegramFiles({
        api: bot.api,
        token: tg.token,
        apiRoot: tg.apiRoot,
        fetch: broken,
      });
      const error = await failure(files.fetch(fileId, dest));
      expect(error.code).toBe("failed");
      expect(error.message).not.toContain(tg.token);
      expect(existsSync(dest)).toBe(false);
    }
  });

  it("fails by name when Telegram does not hand the file out", async () => {
    const { tg, bot, dest } = await setup();
    const files = createTelegramFiles({
      api: bot.api,
      token: tg.token,
      apiRoot: tg.apiRoot,
      fetch: tg.fetch,
    });
    expect((await failure(files.fetch("no-such-file", dest))).code).toBe("gone");
    tg.failNext("getFile", { code: 500, description: "Internal Server Error" });
    expect((await failure(files.fetch("any", dest))).code).toBe("failed");
    tg.failNext("getFile", { code: 400, description: "Bad Request: file is too big" });
    expect((await failure(files.fetch("any", dest))).code).toBe("too_big");
  });

  it("cuts off a body longer than Telegram announced and leaves no file", async () => {
    const { tg, bot, fileId, dest } = await setup();
    const announced = (await readFile(photo)).length;
    const files = createTelegramFiles({
      api: bot.api,
      token: tg.token,
      apiRoot: tg.apiRoot,
      fetch: async () => new Response(new Uint8Array(announced + 1)),
    });
    expect((await failure(files.fetch(fileId, dest))).code).toBe("too_big");
    expect(existsSync(dest)).toBe(false);
    expect(await readdir(path.dirname(dest)).catch(() => [])).toEqual([]);
  });

  it("gives up an address that does not answer within its time, and leaves no file", async () => {
    const { tg, bot, fileId, dest } = await setup();
    const files = createTelegramFiles({
      api: bot.api,
      token: tg.token,
      apiRoot: tg.apiRoot,
      timeoutMs: 60,
      // A server that takes the request and never answers it.
      fetch: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    });
    const started = Date.now();
    const error = await failure(files.fetch(fileId, dest));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(error).toMatchObject({ code: "failed", message: "the download took longer than 60 ms" });
    expect(existsSync(path.dirname(dest)) ? await readdir(path.dirname(dest)) : []).toEqual([]);
  });

  it("gives up a body that stops coming, and leaves no file", async () => {
    const { tg, bot, fileId, dest } = await setup();
    const files = createTelegramFiles({
      api: bot.api,
      token: tg.token,
      apiRoot: tg.apiRoot,
      timeoutMs: 60,
      // A first piece, and then nothing more: the connection stays open.
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3]));
            },
          }),
        ),
    });
    const started = Date.now();
    const error = await failure(files.fetch(fileId, dest));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(error).toMatchObject({ code: "failed", message: "the download took longer than 60 ms" });
    expect(await readdir(path.dirname(dest))).toEqual([]);
  });

  it("refuses a path that climbs out of the files' address", async () => {
    const { tg, bot, dest } = await setup();
    const asked: string[] = [];
    const api = Object.create(bot.api) as typeof bot.api;
    api.getFile = async () => ({
      file_id: "x",
      file_unique_id: "x",
      file_size: 10,
      file_path: "../../getMe",
    });
    const files = createTelegramFiles({
      api,
      token: tg.token,
      apiRoot: tg.apiRoot,
      fetch: async (input) => {
        asked.push(String(input));
        return new Response("x");
      },
    });
    expect((await failure(files.fetch("x", dest))).code).toBe("outside");
    expect(asked).toEqual([]);
  });
});

describe("copying from a local Bot API server", () => {
  it("copies a file that lies under the server's folder", async () => {
    const { tg, bot, fileId, dest } = await setup({ local: true });
    const files = createTelegramFiles({
      api: bot.api,
      token: tg.token,
      apiRoot: tg.apiRoot,
      filesDir: tg.filesDir,
      fetch: async () => {
        throw new Error("the network must not be used");
      },
    });
    const original = await readFile(photo);
    expect(await files.fetch(fileId, dest)).toEqual({ bytes: original.length });
    expect((await readFile(dest)).equals(original)).toBe(true);
  });

  it("refuses a path outside the folder, one that climbs out of it, and a link that leads out", async () => {
    const { dir, tg, bot, dest } = await setup({ local: true });
    const secret = path.join(dir, "secret.txt");
    await writeFile(secret, "token");
    await mkdir(tg.filesDir, { recursive: true });
    await symlink(secret, path.join(tg.filesDir, "link.jpg"));

    for (const filePath of [
      secret,
      path.join(tg.filesDir, "..", "secret.txt"),
      path.join(tg.filesDir, "link.jpg"),
      "relative/file.jpg",
    ]) {
      const api = Object.create(bot.api) as typeof bot.api;
      api.getFile = async () => ({ file_id: "x", file_unique_id: "x", file_path: filePath });
      const files = createTelegramFiles({ api, token: tg.token, apiRoot: tg.apiRoot, filesDir: tg.filesDir });
      expect((await failure(files.fetch("x", dest))).code, filePath).toBe("outside");
      expect(existsSync(dest)).toBe(false);
    }
  });

  it("fails by name when the file is not there", async () => {
    const { tg, bot, dest } = await setup({ local: true });
    const api = Object.create(bot.api) as typeof bot.api;
    api.getFile = async () => ({
      file_id: "x",
      file_unique_id: "x",
      file_path: path.join(tg.filesDir, "gone.jpg"),
    });
    const files = createTelegramFiles({ api, token: tg.token, apiRoot: tg.apiRoot, filesDir: tg.filesDir });
    expect((await failure(files.fetch("x", dest))).code).toBe("failed");
  });
});

describe("what Telegram lets a bot move", () => {
  const MB = 1024 * 1024;

  it("is 20 MB in and 50 MB out through its cloud", () => {
    expect(transferLimits("https://api.telegram.org")).toEqual({
      downloadBytes: 20 * MB,
      uploadBytes: 50 * MB,
    });
  });

  it("is 2000 MB both ways through a local Bot API server", () => {
    expect(transferLimits("http://tg-api:8081")).toEqual({
      downloadBytes: 2000 * MB,
      uploadBytes: 2000 * MB,
    });
    expect(transferLimits("http://127.0.0.1:8081")).toEqual({
      downloadBytes: 2000 * MB,
      uploadBytes: 2000 * MB,
    });
  });
});
