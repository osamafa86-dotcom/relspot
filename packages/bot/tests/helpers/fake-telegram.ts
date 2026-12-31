import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { type Bot, HttpError, type Transformer } from "grammy";
import type { BotFullInfo, Update } from "grammy/types";

export interface FakeUser {
  id: number;
  first_name: string;
  username?: string;
}

export interface SentFile {
  name: string;
  /** Where the file was read from, when it was sent from the disk. */
  path?: string;
  bytes?: number;
}

/** One message the bot sent, as the chat shows it now. */
export interface Sent {
  id: number;
  chatId: number;
  /** The method that sent it. */
  method: string;
  text?: string;
  caption?: string;
  buttons: { label: string; data: string }[][];
  files: SentFile[];
  replyTo?: number;
  /** What a message sent with sendVideo said of its clip. */
  video?: { width?: number; height?: number; duration?: number; streaming: boolean };
  deleted: boolean;
}

type Payload = Record<string, unknown>;
type Call = (method: string, payload: Payload, signal?: AbortSignal) => Promise<unknown>;
type LooseTransformer = (
  prev: Call,
  method: string,
  payload: Payload,
  signal?: AbortSignal,
) => Promise<unknown>;

interface Failure {
  code: number;
  description: string;
  retryAfter?: number;
}

/** Telegram saying no to one call. */
class Refusal extends Error {
  code: number;
  constructor(code: number, description: string) {
    super(description);
    this.code = code;
  }
}

const bad = (description: string) => new Refusal(400, `Bad Request: ${description}`);

interface StoredFile {
  source: string;
  folder: string;
  ext: string;
  /** Where getFile put its copy, once asked for. */
  served?: string;
}

/** Telegram numbers updates in one run: two fakes never hand out the same number. */
let lastUpdateId = 1000;

const MAX_TEXT = 4096;
const MAX_CAPTION = 1024;
const MAX_ANSWER = 200;
const MAX_BUTTON_DATA = 64;

/**
 * Stands in for Telegram. Every call the bot makes lands here and nothing reaches the
 * network; what a user would send is delivered to the bot as the update Telegram would
 * build. It keeps Telegram's own rules where a bot can trip on them: lengths, edits that
 * change nothing, users who never wrote to the bot.
 */
export class FakeTelegram {
  readonly token: string;
  readonly apiRoot: string;
  /** getFile hands out paths under it. */
  readonly filesDir: string;
  readonly botInfo: BotFullInfo;

  #local: boolean;
  #bot: Bot | undefined;
  #sent: Sent[] = [];
  #calls: { method: string; payload: Payload }[] = [];
  #failures = new Map<string, (Failure | null)[]>();
  #holds = new Map<string, { after: number; reached: () => void }>();
  #gates = new Map<string, { reached: () => void; released: Promise<void> }>();
  #cut = new Map<string, number>();
  #answers = new Map<string, { text?: string }[]>();
  #files = new Map<string, StoredFile>();
  #reachable = new Set<number>();
  #messageIds = new Map<number, number>();
  #queryId = 0;
  #fileId = 0;
  #last: Update | undefined;

  constructor(opts: { dir: string; token?: string; apiRoot?: string; local?: boolean }) {
    this.token = opts.token ?? "7000001:TEST-token-of-the-fake";
    this.apiRoot = opts.apiRoot ?? "https://api.telegram.org";
    this.filesDir = path.join(opts.dir, "telegram-files");
    this.#local = opts.local ?? false;
    this.botInfo = {
      id: 7000001,
      is_bot: true,
      first_name: "Relspot",
      username: "relspot_test_bot",
      can_join_groups: false,
      can_read_all_group_messages: false,
      supports_guest_queries: false,
      supports_inline_queries: false,
      needs_inline_query_location: false,
      can_connect_to_business: false,
      has_main_web_app: false,
      has_topics_enabled: false,
      allows_users_to_create_topics: false,
      has_topic_sidebar: false,
      can_manage_bots: false,
      supports_join_request_queries: false,
    };
  }

  /**
   * Takes the place of the network under this bot. Transformers the bot installed before
   * (its retries) keep working on top of it.
   */
  attach(bot: Bot): void {
    this.#bot = bot;
    const network: Call = (method, payload, signal) => this.#call(method, payload, signal);
    const installed = bot.api.config.installedTransformers() as unknown as LooseTransformer[];
    const stack = installed.reduce<Call>(
      (prev, transformer) => (method, payload, signal) => transformer(prev, method, payload, signal),
      network,
    );
    const top: LooseTransformer = (_prev, method, payload, signal) => stack(method, payload, signal);
    bot.api.config.use(top as unknown as Transformer);
  }

  // ----- what a test does as a user

  /** Marks a user as having started the bot, so the bot may write to them first. */
  open(user: FakeUser): void {
    this.#reachable.add(user.id);
  }

  /** Sends a text. Returns the number of the user's message. */
  text(
    from: FakeUser,
    text: string,
    opts: { replyTo?: number; chat?: { id: number; type: "group" } } = {},
  ): Promise<number> {
    const command = /^\/[A-Za-z0-9_@]+/.exec(text)?.[0];
    return this.message(
      from,
      {
        text,
        ...(command ? { entities: [{ type: "bot_command", offset: 0, length: command.length }] } : {}),
      },
      opts,
    );
  }

  /** Sends a compressed photo: Telegram offers it in several sizes, the largest last. */
  photo(
    from: FakeUser,
    opts: {
      file: string;
      caption?: string;
      groupId?: string;
      messageId?: number;
      width?: number;
      height?: number;
    },
  ): Promise<number> {
    const width = opts.width ?? 1280;
    const height = opts.height ?? 853;
    const bytes = statSync(opts.file).size;
    const sizes = [
      { scale: 90 / Math.max(width, height), bytes: 1200 },
      { scale: 320 / Math.max(width, height), bytes: 9000 },
      { scale: 1, bytes },
    ].map((size) => {
      const id = this.#register(opts.file, "photos", "jpg");
      return {
        file_id: id,
        file_unique_id: `u${id}`,
        width: Math.round(width * size.scale),
        height: Math.round(height * size.scale),
        file_size: size.bytes,
      };
    });
    return this.message(from, { photo: sizes, ...this.#extras(opts) }, opts);
  }

  /** Sends a file as a document: Telegram does not compress it. */
  document(
    from: FakeUser,
    opts: {
      file: string;
      mime: string;
      name: string;
      /** The size Telegram announces, when it is not the file's own. */
      bytes?: number;
      caption?: string;
      groupId?: string;
      messageId?: number;
    },
  ): Promise<number> {
    const id = this.#register(opts.file, "documents", path.extname(opts.name).slice(1) || "bin");
    return this.message(
      from,
      {
        document: {
          file_id: id,
          file_unique_id: `u${id}`,
          file_name: opts.name,
          mime_type: opts.mime,
          file_size: opts.bytes ?? statSync(opts.file).size,
        },
        ...this.#extras(opts),
      },
      opts,
    );
  }

  /**
   * Sends a voice message: what an editor records in the chat. With a `file` the bot can
   * download it.
   */
  voice(
    from: FakeUser,
    opts: { file?: string; seconds?: number; replyTo?: number; messageId?: number } = {},
  ): Promise<number> {
    const id = opts.file === undefined ? `file-${++this.#fileId}` : this.#register(opts.file, "voice", "oga");
    return this.message(
      from,
      {
        voice: {
          file_id: id,
          file_unique_id: `u${id}`,
          duration: opts.seconds ?? 4,
          mime_type: "audio/ogg",
          file_size: opts.file === undefined ? 20_000 : statSync(opts.file).size,
        },
      },
      opts,
    );
  }

  /**
   * Sends a clip as a video: Telegram re-encodes it and says how long it is. With a `file`
   * the bot can download it; `bytes` is the size Telegram announces.
   */
  video(
    from: FakeUser,
    opts: {
      file?: string;
      bytes?: number;
      seconds?: number;
      caption?: string;
      groupId?: string;
      messageId?: number;
    } = {},
  ): Promise<number> {
    const id =
      opts.file === undefined ? `file-${++this.#fileId}` : this.#register(opts.file, "videos", "mp4");
    return this.message(
      from,
      {
        video: {
          file_id: id,
          file_unique_id: `u${id}`,
          width: 1280,
          height: 720,
          duration: opts.seconds ?? 40,
          mime_type: "video/mp4",
          file_size: opts.bytes ?? (opts.file === undefined ? 5_000_000 : statSync(opts.file).size),
        },
        ...this.#extras(opts),
      },
      opts,
    );
  }

  /** Sends a message with these fields, for the kinds that have no method of their own. */
  async message(
    from: FakeUser,
    fields: Record<string, unknown>,
    opts: { replyTo?: number; chat?: { id: number; type: "group" }; messageId?: number } = {},
  ): Promise<number> {
    const chat = opts.chat ?? { id: from.id, type: "private" as const, first_name: from.first_name };
    if (chat.type === "private") this.#reachable.add(from.id);
    const id = this.#nextMessageId(chat.id, opts.messageId);
    const replied = opts.replyTo === undefined ? undefined : this.#replyTarget(chat.id, opts.replyTo);
    await this.#deliver({
      update_id: ++lastUpdateId,
      message: {
        message_id: id,
        date: this.#date(),
        chat,
        from: this.#user(from),
        ...(replied ? { reply_to_message: replied } : {}),
        ...fields,
      },
    } as unknown as Update);
    return id;
  }

  /** Presses a button of this message. Gives back the text the bot answered the press with. */
  async press(from: FakeUser, message: Sent, label: string): Promise<string | undefined> {
    const button = message.buttons.flat().find((candidate) => candidate.label === label);
    if (!button) {
      const labels = message.buttons.flat().map((candidate) => candidate.label);
      throw new Error(
        `message ${message.id} has no button "${label}"; it has: ${labels.join(", ") || "none"}`,
      );
    }
    return this.pressData(from, message.id, button.data);
  }

  /** Sends a button press with this data, whether or not the message still shows such a button. */
  async pressData(from: FakeUser, messageId: number, data: string): Promise<string | undefined> {
    this.#reachable.add(from.id);
    const id = `query-${++this.#queryId}`;
    const shown = this.#sent.find((m) => m.chatId === from.id && m.id === messageId);
    await this.#deliver({
      update_id: ++lastUpdateId,
      callback_query: {
        id,
        from: this.#user(from),
        chat_instance: `instance-${from.id}`,
        data,
        message: {
          message_id: messageId,
          date: this.#date(),
          chat: { id: from.id, type: "private", first_name: from.first_name },
          from: this.botInfo,
          ...(shown?.text !== undefined ? { text: shown.text } : {}),
          ...(shown?.caption !== undefined ? { caption: shown.caption } : {}),
          // Telegram sends the keyboard the message has now along with a press.
          ...(shown !== undefined && shown.buttons.length > 0
            ? {
                reply_markup: {
                  inline_keyboard: shown.buttons.map((row) =>
                    row.map((button) => ({ text: button.label, callback_data: button.data })),
                  ),
                },
              }
            : {}),
        },
      },
    } as unknown as Update);
    const answers = this.#answers.get(id);
    if (!answers?.[0]) throw new Error(`the bot did not answer the press of "${data}"`);
    return answers[0].text;
  }

  /** Sends the last update again, unchanged, as Telegram does after an unconfirmed delivery. */
  async redeliver(update: Update | undefined = this.#last): Promise<void> {
    if (!update) throw new Error("nothing was delivered yet");
    await this.#deliver(update);
  }

  /** The last update delivered, to hand to another bot as a restart would. */
  get lastUpdate(): Update | undefined {
    return this.#last;
  }

  // ----- what a test looks at

  /** The messages now visible in that chat, edits applied. A copy: later edits do not change it. */
  to(chatId: number): Sent[] {
    return structuredClone(this.#sent.filter((m) => m.chatId === chatId && !m.deleted));
  }

  /** The payload of every call to this method, failed ones included. */
  calls(method: string): Payload[] {
    return this.#calls.filter((call) => call.method === method).map((call) => call.payload);
  }

  /** The next `times` calls to this method are refused with this error; with `after`, that many calls go through first. */
  failNext(method: string, error: Failure, times = 1, opts: { after?: number } = {}): void {
    const queue = this.#failures.get(method) ?? [];
    for (let i = 0; i < (opts.after ?? 0); i++) queue.push(null);
    for (let i = 0; i < times; i++) queue.push(error);
    this.#failures.set(method, queue);
  }

  /** Serves the files getFile handed out, at the address the cloud Bot API serves them. */
  fetch = async (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const prefix = `${this.apiRoot}/file/bot${this.token}/`;
    if (!url.startsWith(prefix)) return new Response("Not Found", { status: 404 });
    const file = path.resolve(this.filesDir, decodeURIComponent(url.slice(prefix.length)));
    if (!file.startsWith(this.filesDir + path.sep) || !existsSync(file)) {
      return new Response("Not Found", { status: 404 });
    }
    return new Response(readFileSync(file));
  };

  // ----- the network

  async #deliver(update: Update): Promise<void> {
    if (!this.#bot) throw new Error("attach() the bot first");
    this.#last = update;
    await this.#bot.handleUpdate(structuredClone(update));
  }

  /**
   * One call to this method, after `after` others have gone through, never returns: the
   * process "dies" waiting for Telegram. Resolves when that call has come.
   */
  hold(method: string, after = 0): Promise<void> {
    return new Promise((reached) => this.#holds.set(method, { after, reached }));
  }

  /**
   * The next call to this method waits at Telegram's door until `release()`, and is then
   * answered as usual: an upload that takes its time. `reached` resolves when it has come.
   */
  gate(method: string): { reached: Promise<void>; release(): void } {
    let reached = (): void => {};
    let release = (): void => {};
    const arrived = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#gates.set(method, { reached, released });
    return { reached: arrived, release };
  }

  /**
   * The next `times` calls to this method never reach Telegram: the network fails under
   * them, as it does when the connection is down. "*" stands for every method.
   */
  cutNext(method: string, times = 1): void {
    this.#cut.set(method, (this.#cut.get(method) ?? 0) + times);
  }

  /** The network is back: nothing more is cut. */
  mend(): void {
    this.#cut.clear();
  }

  async #call(method: string, payload: Payload, signal: AbortSignal | undefined): Promise<unknown> {
    this.#calls.push({ method, payload });
    for (const key of [method, "*"]) {
      const left = this.#cut.get(key) ?? 0;
      if (left === 0) continue;
      this.#cut.set(key, left - 1);
      // What grammY throws when a request fails below HTTP: the cause carries the address, token and all.
      throw new HttpError(
        `Network request for '${method}' failed!`,
        new Error(`request to ${this.apiRoot}/bot${this.token}/${method} failed, reason: socket hang up`),
      );
    }
    const gate = this.#gates.get(method);
    if (gate !== undefined) {
      this.#gates.delete(method);
      gate.reached();
      await gate.released;
    }
    const hold = this.#holds.get(method);
    if (hold !== undefined) {
      if (hold.after === 0) {
        this.#holds.delete(method);
        hold.reached();
        await new Promise(() => {});
      }
      hold.after -= 1;
    }
    const failure = this.#failures.get(method)?.shift();
    if (failure) {
      return {
        ok: false,
        error_code: failure.code,
        description: failure.description,
        ...(failure.retryAfter === undefined ? {} : { parameters: { retry_after: failure.retryAfter } }),
      };
    }
    try {
      return { ok: true, result: await this.#handle(method, payload, signal) };
    } catch (error) {
      if (error instanceof Refusal) return { ok: false, error_code: error.code, description: error.message };
      throw error;
    }
  }

  async #handle(method: string, p: Payload, signal: AbortSignal | undefined): Promise<unknown> {
    switch (method) {
      case "getMe":
        return this.botInfo;
      case "deleteWebhook":
      case "setMyCommands":
      case "sendChatAction":
        return true;
      case "getUpdates":
        // A long poll that finds nothing: it returns when it times out or is aborted.
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 20);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          });
        });
        return [];
      case "sendMessage": {
        const text = this.#checkedText(p.text);
        return this.#message(this.#record(method, p, { text }));
      }
      case "sendPhoto":
        return this.#message(this.#record(method, p, { files: [this.#upload(p.photo)] }), "photo");
      case "sendDocument":
        return this.#message(this.#record(method, p, { files: [this.#upload(p.document)] }), "document");
      case "sendVideo": {
        const sent = this.#record(method, p, { files: [this.#upload(p.video)] });
        const whole = (value: unknown): number | undefined => {
          if (value === undefined) return undefined;
          if (!Number.isInteger(value) || (value as number) <= 0)
            throw bad("a video's size and length are whole numbers");
          return value as number;
        };
        const video = { width: whole(p.width), height: whole(p.height), duration: whole(p.duration) };
        sent.video = {
          ...(video.width === undefined ? {} : { width: video.width }),
          ...(video.height === undefined ? {} : { height: video.height }),
          ...(video.duration === undefined ? {} : { duration: video.duration }),
          streaming: p.supports_streaming === true,
        };
        return this.#message(sent, "video");
      }
      case "sendMediaGroup": {
        const media = p.media as Payload[];
        if (!Array.isArray(media) || media.length < 2 || media.length > 10) {
          throw bad("wrong number of items in the media group");
        }
        return media.map((item) =>
          this.#message(
            this.#record(method, { ...p, caption: item.caption }, { files: [this.#upload(item.media)] }),
            item.type === "document" ? "document" : "photo",
          ),
        );
      }
      case "editMessageText": {
        const sent = this.#editable(p);
        if (sent.text === undefined) throw bad("there is no text in the message to edit");
        const text = this.#checkedText(p.text);
        const buttons = this.#buttons(p.reply_markup);
        if (sent.text === text && same(sent.buttons, buttons)) throw this.#notModified();
        Object.assign(sent, { text, buttons });
        return this.#message(sent);
      }
      case "editMessageCaption": {
        const sent = this.#editable(p);
        if (sent.files.length === 0) throw bad("there is no caption in the message to edit");
        const caption = this.#checkedCaption(p.caption);
        const buttons = this.#buttons(p.reply_markup);
        if (sent.caption === caption && same(sent.buttons, buttons)) throw this.#notModified();
        if (caption === undefined) delete sent.caption;
        else sent.caption = caption;
        sent.buttons = buttons;
        return this.#message(sent);
      }
      case "editMessageReplyMarkup": {
        const sent = this.#editable(p);
        const buttons = this.#buttons(p.reply_markup);
        if (same(sent.buttons, buttons)) throw this.#notModified();
        sent.buttons = buttons;
        return this.#message(sent);
      }
      case "deleteMessage": {
        const sent = this.#sent.find((m) => m.chatId === p.chat_id && m.id === p.message_id && !m.deleted);
        if (!sent) throw bad("message to delete not found");
        sent.deleted = true;
        return true;
      }
      case "deleteMessages": {
        const ids = p.message_ids as number[];
        if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100) throw bad("wrong number of messages");
        // Telegram skips the ones it does not find.
        for (const sent of this.#sent) {
          if (sent.chatId === p.chat_id && ids.includes(sent.id)) sent.deleted = true;
        }
        return true;
      }
      case "answerCallbackQuery": {
        const id = String(p.callback_query_id);
        const text = typeof p.text === "string" ? p.text : undefined;
        if (text !== undefined && text.length > MAX_ANSWER) throw bad("MESSAGE_TOO_LONG");
        this.#answers.set(id, [...(this.#answers.get(id) ?? []), text === undefined ? {} : { text }]);
        return true;
      }
      case "getFile": {
        const id = String(p.file_id);
        const file = this.#files.get(id);
        if (!file) throw bad("invalid file_id");
        if (file.served === undefined) {
          file.served = path.join(file.folder, `${id}.${file.ext}`);
          const target = path.join(this.filesDir, file.served);
          mkdirSync(path.dirname(target), { recursive: true });
          copyFileSync(file.source, target);
        }
        return {
          file_id: id,
          file_unique_id: `u${id}`,
          file_size: statSync(file.source).size,
          file_path: this.#local ? path.join(this.filesDir, file.served) : file.served,
        };
      }
      default:
        throw new Error(`FakeTelegram does not know the method ${method}`);
    }
  }

  #record(method: string, p: Payload, content: { text?: string; files?: SentFile[] }): Sent {
    const chatId = Number(p.chat_id);
    if (!this.#reachable.has(chatId)) {
      throw new Refusal(403, "Forbidden: bot can't initiate conversation with a user");
    }
    const caption = content.files ? this.#checkedCaption(p.caption) : undefined;
    const reply = (p.reply_parameters as { message_id?: number } | undefined)?.message_id;
    const sent: Sent = {
      id: 0,
      chatId,
      method,
      ...(content.text === undefined ? {} : { text: content.text }),
      ...(caption === undefined ? {} : { caption }),
      buttons: this.#buttons(p.reply_markup),
      files: content.files ?? [],
      ...(reply === undefined ? {} : { replyTo: reply }),
      deleted: false,
    };
    // Numbered last, so a refused message takes no number.
    sent.id = this.#nextMessageId(chatId);
    this.#sent.push(sent);
    return sent;
  }

  #message(sent: Sent, kind?: "photo" | "document" | "video"): Record<string, unknown> {
    const file = sent.files[0];
    const id = `sent-${sent.chatId}-${sent.id}`;
    return {
      message_id: sent.id,
      date: this.#date(),
      chat: { id: sent.chatId, type: "private" },
      from: this.botInfo,
      ...(sent.text === undefined ? {} : { text: sent.text }),
      ...(sent.caption === undefined ? {} : { caption: sent.caption }),
      ...(kind === "photo"
        ? { photo: [{ file_id: id, file_unique_id: `u${id}`, width: 90, height: 90 }] }
        : {}),
      ...(kind === "video"
        ? {
            video: {
              file_id: id,
              file_unique_id: `u${id}`,
              width: sent.video?.width ?? 0,
              height: sent.video?.height ?? 0,
              duration: sent.video?.duration ?? 0,
              file_size: file?.bytes,
            },
          }
        : {}),
      ...(kind === "document"
        ? {
            document: {
              file_id: id,
              file_unique_id: `u${id}`,
              file_name: file?.name,
              file_size: file?.bytes,
            },
          }
        : {}),
    };
  }

  #editable(p: Payload): Sent {
    const sent = this.#sent.find((m) => m.chatId === p.chat_id && m.id === p.message_id && !m.deleted);
    if (!sent) throw bad("message to edit not found");
    return sent;
  }

  #notModified(): Refusal {
    return bad(
      "message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message",
    );
  }

  #checkedText(value: unknown): string {
    const text = typeof value === "string" ? value : "";
    if (text.trim() === "") throw bad("message text is empty");
    if (text.length > MAX_TEXT) throw bad("message is too long");
    return text;
  }

  #checkedCaption(value: unknown): string | undefined {
    if (typeof value !== "string" || value === "") return undefined;
    if (value.length > MAX_CAPTION) throw bad("message caption is too long");
    return value;
  }

  #buttons(markup: unknown): Sent["buttons"] {
    const rows = (markup as { inline_keyboard?: { text: string; callback_data?: string }[][] } | undefined)
      ?.inline_keyboard;
    if (!rows) return [];
    // A row with nothing in it shows nothing: grammY's empty keyboard is one such row.
    return rows
      .filter((row) => row.length > 0)
      .map((row) =>
        row.map((button) => {
          const data = button.callback_data ?? "";
          const bytes = Buffer.byteLength(data);
          if (bytes < 1 || bytes > MAX_BUTTON_DATA) throw bad("BUTTON_DATA_INVALID");
          return { label: button.text, data };
        }),
      );
  }

  #upload(value: unknown): SentFile {
    if (typeof value === "string") return { name: value };
    const file = value as { fileData?: unknown; filename?: string };
    const data = file.fileData;
    if (typeof data === "string") {
      // Reading a file that is not there fails before anything is sent.
      return { name: file.filename ?? path.basename(data), path: data, bytes: statSync(data).size };
    }
    if (data instanceof Uint8Array) return { name: file.filename ?? "file", bytes: data.length };
    throw new Error("FakeTelegram takes files from a path or from bytes");
  }

  #register(source: string, folder: string, ext: string): string {
    const id = `file-${++this.#fileId}`;
    this.#files.set(id, { source, folder, ext });
    return id;
  }

  #extras(opts: { caption?: string; groupId?: string }): Record<string, unknown> {
    return {
      ...(opts.caption === undefined ? {} : { caption: opts.caption }),
      ...(opts.groupId === undefined ? {} : { media_group_id: opts.groupId }),
    };
  }

  #replyTarget(chatId: number, messageId: number): Record<string, unknown> {
    const sent = this.#sent.find((m) => m.chatId === chatId && m.id === messageId);
    return {
      message_id: messageId,
      date: this.#date(),
      chat: { id: chatId, type: "private" },
      ...(sent ? { from: this.botInfo } : {}),
      ...(sent?.text !== undefined ? { text: sent.text } : {}),
      ...(sent?.caption !== undefined ? { caption: sent.caption } : {}),
    };
  }

  #user(from: FakeUser): Record<string, unknown> {
    return {
      id: from.id,
      is_bot: false,
      first_name: from.first_name,
      ...(from.username === undefined ? {} : { username: from.username }),
    };
  }

  /** Messages of a chat share one run of numbers, the user's and the bot's alike. */
  #nextMessageId(chatId: number, explicit?: number): number {
    const id = explicit ?? (this.#messageIds.get(chatId) ?? 0) + 1;
    this.#messageIds.set(chatId, Math.max(id, this.#messageIds.get(chatId) ?? 0));
    return id;
  }

  #date(): number {
    return 1_800_000_000;
  }
}

function same(a: Sent["buttons"], b: Sent["buttons"]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
