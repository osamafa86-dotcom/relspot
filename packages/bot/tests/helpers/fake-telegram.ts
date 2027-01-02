import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type Bot, HttpError, type Transformer } from "grammy";
import type { BotFullInfo, Update } from "grammy/types";

export interface FakeUser {
  id: number;
  first_name: string;
  username?: string;
}

/** A group the bot can be in. Its number is below zero, as Telegram's are. */
export interface FakeGroup {
  id: number;
  title: string;
  /** "supergroup" unless said otherwise: what Telegram makes of a group with an administrator bot. */
  type?: "group" | "supergroup";
  /** The group has topics. */
  forum?: boolean;
  /** Anyone can find the group by this name and join it. */
  username?: string;
}

/** Where a user's message is sent. Without a group: the user's own chat with the bot. */
export interface In {
  chat?: FakeGroup;
  /** The topic of the group it is sent in. */
  threadId?: number;
  /** The message it replies to, the bot's or a person's. */
  replyTo?: number;
  /** Sent by an administrator who hides who they are: Telegram names the group in their place. */
  anonymous?: boolean;
}

type BotStatus = "left" | "member" | "administrator" | "kicked";

export interface SentFile {
  name: string;
  /** Where the file was read from, when it was sent from the disk. */
  path?: string;
  bytes?: number;
  /** What a file that was never on the disk holds. */
  text?: string;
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
  /** The topic it was sent to. */
  threadId?: number;
  /** What a message sent with sendVideo said of its clip. */
  video?: { width?: number; height?: number; duration?: number; streaming: boolean };
  /** What a message sent with sendAudio said of its sound. */
  audio?: { title?: string; performer?: string; duration?: number };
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
  /** The group has this number now. */
  migrateTo?: number;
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
  #groups = new Map<number, { group: FakeGroup; status: BotStatus }>();
  /** What people wrote, by chat and message: what a reply to it shows. */
  #heard = new Map<string, Record<string, unknown>>();
  /** Groups that were made supergroups: the old number and the new one. */
  #moved = new Map<number, number>();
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
      can_join_groups: true,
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

  /**
   * The bot's place in a group changes, by this person's hand: added, made an administrator,
   * put out. Telegram tells the bot of each.
   */
  async place(by: FakeUser, group: FakeGroup, status: BotStatus): Promise<void> {
    const before = this.#groups.get(group.id)?.status ?? "left";
    this.#groups.set(group.id, { group, status });
    const member = (as: BotStatus): Record<string, unknown> => ({ status: as, user: this.botInfo });
    await this.#deliver({
      update_id: ++lastUpdateId,
      my_chat_member: {
        chat: this.#chat(group.id),
        from: this.#user(by),
        date: this.#date(),
        old_chat_member: member(before),
        new_chat_member: member(status),
      },
    } as unknown as Update);
  }

  /** The bot is in the group already, without a word of how it came there. */
  settle(group: FakeGroup, status: BotStatus = "administrator"): void {
    this.#groups.set(group.id, { group, status });
  }

  /** The group is called something else now. */
  async rename(by: FakeUser, group: FakeGroup, title: string): Promise<void> {
    group.title = title;
    await this.message(by, { new_chat_title: title }, { chat: group });
  }

  /**
   * Telegram makes a supergroup of a group: a new number, new message numbers, and the old
   * chat is closed. Both chats say so. With `silently`, neither does.
   */
  async upgrade(group: FakeGroup, to: number, opts: { silently?: boolean } = {}): Promise<FakeGroup> {
    const status = this.#groups.get(group.id)?.status ?? "administrator";
    const next: FakeGroup = { ...group, id: to, type: "supergroup" };
    this.#groups.set(to, { group: next, status });
    this.#moved.set(group.id, to);
    if (opts.silently !== true) {
      const service = async (chat: number, fields: Record<string, unknown>): Promise<void> => {
        await this.#deliver({
          update_id: ++lastUpdateId,
          message: {
            message_id: this.#nextMessageId(chat),
            date: this.#date(),
            chat: this.#chat(chat),
            from: { id: 1087968824, is_bot: true, first_name: "Group", username: "GroupAnonymousBot" },
            sender_chat: this.#chat(chat),
            ...fields,
          },
        } as unknown as Update);
      };
      await service(group.id, { migrate_to_chat_id: to });
      await service(to, { migrate_from_chat_id: group.id });
    }
    return next;
  }

  /** Sends a text. Returns the number of the user's message. */
  text(from: FakeUser, text: string, opts: In = {}): Promise<number> {
    const command = /^\/[A-Za-z0-9_@]+/.exec(text)?.[0];
    const entities = [
      ...(command ? [{ type: "bot_command", offset: 0, length: command.length }] : []),
      ...this.#mentions(text),
    ];
    return this.message(from, { text, ...(entities.length > 0 ? { entities } : {}) }, opts);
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
    } & In,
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
    } & In,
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
    opts: { file?: string; seconds?: number; messageId?: number } & In = {},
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
    } & In = {},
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
    opts: In & { messageId?: number } = {},
  ): Promise<number> {
    if (opts.chat === undefined) this.#reachable.add(from.id);
    else if (!this.#groups.has(opts.chat.id)) this.settle(opts.chat);
    const chatId = opts.chat?.id ?? from.id;
    const id = this.#nextMessageId(chatId, opts.messageId);
    const thread = opts.threadId ?? 0;
    const replied =
      opts.replyTo !== undefined
        ? this.#replyTarget(chatId, opts.replyTo)
        : // What is said in a topic replies to the message the topic began with.
          thread === 0
          ? undefined
          : {
              message_id: thread,
              date: this.#date(),
              chat: this.#chat(chatId),
              from: this.#user(from),
              forum_topic_created: { name: `موضوع ${thread}`, icon_color: 0 },
            };
    const message = {
      message_id: id,
      date: this.#date(),
      chat: this.#chat(chatId, from),
      from: opts.anonymous
        ? { id: 1087968824, is_bot: true, first_name: "Group", username: "GroupAnonymousBot" }
        : this.#user(from),
      ...(opts.anonymous ? { sender_chat: this.#chat(chatId) } : {}),
      ...(thread === 0
        ? // The replies to a message of a supergroup have a thread of their own, which is no topic.
          opts.chat !== undefined && opts.replyTo !== undefined
          ? { message_thread_id: opts.replyTo }
          : {}
        : { message_thread_id: thread, is_topic_message: true }),
      ...(replied ? { reply_to_message: replied } : {}),
      ...fields,
    };
    this.#heard.set(`${chatId}:${id}`, message);
    if (opts.chat !== undefined && !this.#shown(opts.chat.id, message)) return id;
    await this.#deliver({ update_id: ++lastUpdateId, message } as unknown as Update);
    return id;
  }

  /**
   * Whether Telegram shows the bot this message of a group. An administrator bot sees them
   * all; any other sees the commands, the replies to it and the service messages.
   */
  #shown(chatId: number, message: Record<string, unknown>): boolean {
    const status = this.#groups.get(chatId)?.status;
    if (status === "administrator") return true;
    if (status !== "member") return false;
    if (this.botInfo.can_read_all_group_messages) return true;
    const replied = message.reply_to_message as { from?: { id: number } } | undefined;
    const said = message.text ?? message.caption;
    return (
      replied?.from?.id === this.botInfo.id ||
      (typeof said === "string" && (said.startsWith("/") || said.includes(`@${this.botInfo.username}`))) ||
      "new_chat_title" in message
    );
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
    return this.pressData(from, message.id, button.data, message.chatId);
  }

  /** Sends a button press with this data, whether or not the message still shows such a button. */
  async pressData(
    from: FakeUser,
    messageId: number,
    data: string,
    chatId: number = from.id,
  ): Promise<string | undefined> {
    // A button of a private message is pressed by the one person who sees it.
    const at = chatId < 0 ? chatId : from.id;
    if (at === from.id) this.#reachable.add(from.id);
    const id = `query-${++this.#queryId}`;
    const shown = this.#sent.find((m) => m.chatId === at && m.id === messageId);
    await this.#deliver({
      update_id: ++lastUpdateId,
      callback_query: {
        id,
        from: this.#user(from),
        chat_instance: `instance-${at}`,
        data,
        message: {
          message_id: messageId,
          date: this.#date(),
          chat: this.#chat(at, from),
          from: this.botInfo,
          ...(shown?.threadId === undefined
            ? {}
            : { message_thread_id: shown.threadId, is_topic_message: true }),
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
        ...(failure.migrateTo === undefined ? {} : { parameters: { migrate_to_chat_id: failure.migrateTo } }),
      };
    }
    const moved = this.#moved.get(Number(payload.chat_id));
    // The server names the new number only to a call that writes there. The closed chat can
    // still be read, and a change to one of its messages fails without a word of the move.
    if (moved !== undefined && method.startsWith("edit")) {
      return { ok: false, error_code: 400, description: "Bad Request: message can't be edited" };
    }
    if (moved !== undefined && method !== "getChat") {
      return {
        ok: false,
        error_code: 400,
        description: "Bad Request: group chat was upgraded to a supergroup chat",
        parameters: { migrate_to_chat_id: moved },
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
      case "getChat": {
        const place = this.#groups.get(Number(p.chat_id));
        if (place === undefined) throw bad("chat not found");
        if (place.status === "left" || place.status === "kicked") {
          throw new Refusal(403, "Forbidden: bot is not a member of the group chat");
        }
        return this.#chat(Number(p.chat_id));
      }
      case "getChatMember": {
        const place = this.#groups.get(Number(p.chat_id));
        if (place === undefined) throw bad("chat not found");
        return { status: place.status, user: { id: p.user_id } };
      }
      case "sendMessage": {
        const text = this.#checkedText(p.text);
        return this.#message(this.#record(method, p, { text }));
      }
      case "sendPhoto":
        return this.#message(this.#record(method, p, { files: [this.#upload(p.photo)] }), "photo");
      case "sendDocument":
        return this.#message(this.#record(method, p, { files: [this.#upload(p.document)] }), "document");
      case "sendAudio": {
        const sent = this.#record(method, p, { files: [this.#upload(p.audio)] });
        if (!Number.isInteger(p.duration)) throw bad("a sound's length is a whole number");
        sent.audio = { title: p.title, performer: p.performer, duration: p.duration } as Sent["audio"];
        // What the bot sent it can fetch again, by the number Telegram gave the file.
        const data = (p.audio as { fileData?: unknown }).fileData;
        const source = path.join(this.filesDir, `sent-${sent.chatId}-${sent.id}.mp3`);
        mkdirSync(this.filesDir, { recursive: true });
        writeFileSync(source, data as Uint8Array);
        this.#files.set(`sent-${sent.chatId}-${sent.id}`, { source, folder: "music", ext: "mp3" });
        return this.#message(sent, "audio");
      }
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
    const place = this.#groups.get(chatId);
    if (chatId < 0 ? place === undefined : !this.#reachable.has(chatId)) {
      throw chatId < 0
        ? bad("chat not found")
        : new Refusal(403, "Forbidden: bot can't initiate conversation with a user");
    }
    if (place?.status === "left" || place?.status === "kicked") {
      throw new Refusal(403, "Forbidden: bot is not a member of the supergroup chat");
    }
    const thread = p.message_thread_id as number | undefined;
    if (thread !== undefined && place?.group.forum !== true) throw bad("message thread not found");
    const caption = content.files ? this.#checkedCaption(p.caption) : undefined;
    const answered = p.reply_parameters as
      | { message_id: number; allow_sending_without_reply?: boolean }
      | undefined;
    const known = answered !== undefined && answered.message_id <= (this.#messageIds.get(chatId) ?? 0);
    if (answered !== undefined && !known && answered.allow_sending_without_reply !== true) {
      throw bad("message to be replied not found");
    }
    const reply = known ? answered?.message_id : undefined;
    const sent: Sent = {
      id: 0,
      chatId,
      method,
      ...(content.text === undefined ? {} : { text: content.text }),
      ...(caption === undefined ? {} : { caption }),
      buttons: this.#buttons(p.reply_markup),
      files: content.files ?? [],
      ...(reply === undefined ? {} : { replyTo: reply }),
      ...(thread === undefined ? {} : { threadId: thread }),
      deleted: false,
    };
    // Numbered last, so a refused message takes no number.
    sent.id = this.#nextMessageId(chatId);
    this.#sent.push(sent);
    return sent;
  }

  #message(sent: Sent, kind?: "photo" | "document" | "video" | "audio"): Record<string, unknown> {
    const file = sent.files[0];
    const id = `sent-${sent.chatId}-${sent.id}`;
    return {
      message_id: sent.id,
      date: this.#date(),
      chat: this.#chat(sent.chatId),
      from: this.botInfo,
      ...(sent.threadId === undefined ? {} : { message_thread_id: sent.threadId, is_topic_message: true }),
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
      ...(kind === "audio"
        ? { audio: { file_id: id, file_unique_id: `u${id}`, duration: sent.audio?.duration ?? 0 } }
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
    if (data instanceof Uint8Array) {
      return {
        name: file.filename ?? "file",
        bytes: data.length,
        text: Buffer.from(data).toString("utf8"),
      };
    }
    throw new Error("FakeTelegram takes files from a path or from bytes");
  }

  #register(source: string, folder: string, ext: string): string {
    const id = `file-${++this.#fileId}`;
    this.#files.set(id, { source, folder, ext });
    return id;
  }

  #extras(opts: { caption?: string; groupId?: string }): Record<string, unknown> {
    const mentions = this.#mentions(opts.caption ?? "");
    return {
      ...(opts.caption === undefined ? {} : { caption: opts.caption }),
      ...(mentions.length === 0 ? {} : { caption_entities: mentions }),
      ...(opts.groupId === undefined ? {} : { media_group_id: opts.groupId }),
    };
  }

  #replyTarget(chatId: number, messageId: number): Record<string, unknown> {
    const heard = this.#heard.get(`${chatId}:${messageId}`);
    if (heard !== undefined) {
      // Telegram shows what is replied to, and not what that replied to in its turn.
      const { reply_to_message: _, ...shown } = heard;
      return shown;
    }
    const sent = this.#sent.find((m) => m.chatId === chatId && m.id === messageId);
    return {
      message_id: messageId,
      date: this.#date(),
      chat: this.#chat(chatId),
      ...(sent ? { from: this.botInfo } : {}),
      ...(sent?.text !== undefined ? { text: sent.text } : {}),
      ...(sent?.caption !== undefined ? { caption: sent.caption } : {}),
    };
  }

  /** The chat as Telegram describes it: a group the bot was in, or a person's own. */
  #chat(id: number, person?: FakeUser): Record<string, unknown> {
    const group = this.#groups.get(id)?.group;
    if (group === undefined) {
      return { id, type: "private", ...(person === undefined ? {} : { first_name: person.first_name }) };
    }
    return {
      id,
      type: group.type ?? "supergroup",
      title: group.title,
      ...(group.username === undefined ? {} : { username: group.username }),
      ...(group.forum === true ? { is_forum: true } : {}),
    };
  }

  /** Every @name in a text, as Telegram marks them. */
  #mentions(text: string): { type: "mention"; offset: number; length: number }[] {
    return (
      [...text.matchAll(/@[A-Za-z][A-Za-z0-9_]{3,}/g)]
        // The name a command is addressed to is part of the command.
        .filter((found) => !/^\/[A-Za-z0-9_]*$/.test(text.slice(0, found.index)))
        .map((found) => ({ type: "mention", offset: found.index, length: found[0].length }))
    );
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
