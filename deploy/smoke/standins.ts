import { readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

// Telegram's Bot API and Claude's Messages API in one HTTP server, for a bot that runs as it
// does in production: in its container, over the network. Nothing here is the real thing,
// and nothing of a run leaves the machine. A test pushes what a person would send, and
// reads what the bot sent back.

export interface Person {
  id: number;
  first_name: string;
  username?: string;
}

export interface Group {
  id: number;
  title: string;
}

export interface SentFile {
  name: string;
  bytes: Buffer;
  /** How Telegram would show it: compressed as a photo, playing as a video, or as it is as a document. */
  kind: "photo" | "document" | "video";
}

/** A message of the bot, as its chat shows it now: edits applied. */
export interface Sent {
  id: number;
  chatId: number;
  method: string;
  /** The message it answers. */
  replyTo?: number;
  text?: string;
  caption?: string;
  buttons: { label: string; data: string }[][];
  files: SentFile[];
  /** What a message sent with sendVideo said of its clip. */
  video?: { width?: unknown; height?: unknown; duration?: unknown };
  deleted: boolean;
}

export type ClaudeStep =
  | ("understand" | "edit" | "texts" | "design" | "chat" | "footage" | "story" | "recut")
  | ("outlets" | "outlet")
  | ("wish" | "translate" | "speech" | "review" | "lines" | "learn");

/** One request to the Messages API: the step it is, and how many of that step came before it. */
export interface ClaudeRequest {
  step: ClaudeStep;
  nth: number;
  body: Record<string, unknown>;
}

export interface Standins {
  port: number;
  /** Every message the bot sent, in order. */
  sent: Sent[];
  /** Every request to the Messages API. */
  asked: ClaudeRequest[];
  /** A person adds the bot to a group as its administrator. */
  added(by: Person, group: Group): void;
  /** What a person writes: alone with the bot, or in `chat`. */
  text(from: Person, text: string, opts?: { replyTo?: number; chat?: Group }): number;
  /** A compressed photo, as Telegram offers it: in several sizes, the largest last. */
  photo(from: Person, file: string, caption?: string, chat?: Group): number;
  /** A file sent as it is. */
  document(from: Person, file: string, opts: { name: string; mime: string; caption?: string }): number;
  /** A clip sent as a video, with what Telegram says of it. */
  video(
    from: Person,
    file: string,
    opts: { seconds: number; width: number; height: number; caption?: string },
  ): number;
  /** A press of the button with this data on that message. */
  press(from: Person, messageId: number, data: string, chat?: Group): void;
  /** The first message that fits, now or as soon as the bot sends or edits one. */
  waitFor(what: string, fits: (message: Sent) => boolean, timeoutMs?: number): Promise<Sent>;
  /** What `look` finds among the messages, now or as soon as it finds something. */
  until<T>(what: string, look: (sent: Sent[]) => T | undefined, timeoutMs?: number): Promise<T>;
  /** What Claude answers a step with: the output, or a function of the request. */
  answer(step: ClaudeStep, output: unknown | ((request: ClaudeRequest) => unknown)): void;
  close(): Promise<void>;
}

type Payload = Record<string, unknown>;

class Refusal extends Error {
  code: number;
  constructor(code: number, description: string) {
    super(description);
    this.code = code;
  }
}

const read = (req: IncomingMessage): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

/** A whole message of the Messages API, as the stand-in answers one that is not streamed. */
interface WholeMessage {
  content: { type: "text"; text: string }[];
  stop_reason: string;
  usage: { input_tokens: number; output_tokens: number };
  [key: string]: unknown;
}

/**
 * The same message as the API streams it: it begins empty, its text arrives in pieces, and
 * its stop reason and what it cost come at the end.
 */
const events = (res: ServerResponse, message: WholeMessage): void => {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const send = (data: { type: string; [key: string]: unknown }): void => {
    res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  send({
    type: "message_start",
    message: {
      ...message,
      content: [],
      stop_reason: null,
      usage: { input_tokens: message.usage.input_tokens, output_tokens: 1 },
    },
  });
  message.content.forEach((block, index) => {
    send({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
    // Cut between characters, never inside one.
    const letters = Array.from(block.text);
    for (let at = 0; at < letters.length; at += 97) {
      send({
        type: "content_block_delta",
        index,
        delta: { type: "text_delta", text: letters.slice(at, at + 97).join("") },
      });
    }
    send({ type: "content_block_stop", index });
  });
  send({
    type: "message_delta",
    delta: { stop_reason: message.stop_reason, stop_sequence: null },
    usage: { output_tokens: message.usage.output_tokens },
  });
  send({ type: "message_stop" });
  res.end();
};

/** A field of a form arrives as text: what holds an object or a list is read as one. */
const field = (name: string, value: string): unknown => {
  if (name === "text" || name === "caption" || !/^[[{]/.test(value)) return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

interface Upload {
  name: string;
  bytes: Buffer;
}

/**
 * The parts of a multipart form. Read by hand: a Bot API client writes its headers more
 * loosely than the standard's parsers accept (no space after a colon, a file name without
 * quotes), and Telegram takes them.
 */
function partsOf(body: Buffer, boundary: string): { name: string; filename?: string; content: Buffer }[] {
  const parts: { name: string; filename?: string; content: Buffer }[] = [];
  const delimiter = Buffer.from(`--${boundary}`);
  const between = Buffer.from(`\r\n--${boundary}`);
  let at = body.indexOf(delimiter);
  while (at !== -1) {
    const start = at + delimiter.length;
    if (body.subarray(start, start + 2).toString("latin1") === "--") break;
    const next = body.indexOf(between, start);
    if (next === -1) break;
    const part = body.subarray(start + 2, next);
    const split = part.indexOf("\r\n\r\n");
    const head = part.subarray(0, Math.max(split, 0)).toString("utf8");
    const disposition = /^content-disposition:.*$/im.exec(head)?.[0] ?? "";
    const name = /[;\s]name="([^"]*)"/.exec(disposition)?.[1];
    const filename = /[;\s]filename=(?:"([^"]*)"|([^;]*))/.exec(disposition);
    if (split !== -1 && name !== undefined) {
      parts.push({
        name,
        ...(filename ? { filename: (filename[1] ?? filename[2] ?? "").trim() } : {}),
        content: part.subarray(split + 4),
      });
    }
    at = next + 2;
  }
  return parts;
}

/**
 * The body of a Bot API call: JSON, or a form with the files in it. A file is a part of
 * its own, and the field that means it names it as attach://<part>.
 */
function payloadOf(req: IncomingMessage, body: Buffer): { payload: Payload; files: Map<string, Upload> } {
  const type = req.headers["content-type"] ?? "";
  const files = new Map<string, Upload>();
  const boundary = /^multipart\/form-data;.*boundary=("?)([^";]+)\1/i.exec(type)?.[2];
  if (boundary === undefined) {
    return { payload: body.length === 0 ? {} : (JSON.parse(body.toString("utf8")) as Payload), files };
  }
  const payload: Payload = {};
  for (const part of partsOf(body, boundary)) {
    if (part.filename === undefined) payload[part.name] = field(part.name, part.content.toString("utf8"));
    else files.set(part.name, { name: part.filename, bytes: Buffer.from(part.content) });
  }
  return { payload, files };
}

export async function standins(opts: { token: string; host?: string; port?: number }): Promise<Standins> {
  const botInfo = {
    id: Number(opts.token.split(":")[0]) || 7000009,
    is_bot: true,
    first_name: "Relspot",
    username: "relspot_standin_bot",
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
  };
  const sent: Sent[] = [];
  const asked: ClaudeRequest[] = [];
  const answers = new Map<ClaudeStep, unknown>();
  const updates: { update_id: number; [key: string]: unknown }[] = [];
  const served = new Map<string, { file: string; path: string }>();
  let updateId = 0;
  let fileId = 0;
  let queryId = 0;
  const lastMessage = new Map<number, number>();
  /** Called whenever an update is pushed, or the bot sends or changes a message. */
  let changed: (() => void)[] = [];
  const notify = (): void => {
    const waiting = changed;
    changed = [];
    for (const wake of waiting) wake();
  };
  const nextChange = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      changed.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });

  const now = (): number => Math.floor(Date.now() / 1000);
  const numbered = (chatId: number): number => {
    const id = (lastMessage.get(chatId) ?? 0) + 1;
    lastMessage.set(chatId, id);
    return id;
  };
  const person = (from: Person) => ({ is_bot: false, language_code: "ar", ...from });
  /** The groups people wrote in, by number: what the bot is told of them. */
  const groups = new Map<number, Group>();
  const chatOf = (from: Person, group?: Group) => {
    if (group === undefined) return { id: from.id, type: "private", first_name: from.first_name };
    groups.set(group.id, group);
    return { id: group.id, type: "supergroup", title: group.title };
  };

  const register = (file: string, folder: string, ext: string): string => {
    const id = `file-${++fileId}`;
    served.set(id, { file, path: `${folder}/${id}.${ext}` });
    return id;
  };

  const push = (update: Record<string, unknown>): void => {
    updates.push({ update_id: ++updateId, ...update });
    notify();
  };

  const message = (from: Person, fields: Payload, replyTo?: number, group?: Group): number => {
    const id = numbered(group?.id ?? from.id);
    push({
      message: {
        message_id: id,
        date: now(),
        chat: chatOf(from, group),
        from: person(from),
        ...(replyTo === undefined
          ? {}
          : {
              reply_to_message: {
                message_id: replyTo,
                date: now(),
                chat: chatOf(from, group),
                from: botInfo,
              },
            }),
        ...fields,
      },
    });
    return id;
  };

  // ----- what the bot sends

  const buttonsOf = (markup: unknown): Sent["buttons"] => {
    const rows = (markup as { inline_keyboard?: { text: string; callback_data?: string }[][] } | undefined)
      ?.inline_keyboard;
    return (rows ?? []).map((row) => row.map((b) => ({ label: b.text, data: b.callback_data ?? "" })));
  };

  const upload = (value: unknown, files: Map<string, Upload>, kind: SentFile["kind"]): SentFile => {
    const name = typeof value === "string" && value.startsWith("attach://") ? value.slice(9) : undefined;
    const file = name === undefined ? undefined : files.get(name);
    if (file === undefined) throw new Refusal(400, "Bad Request: the file was not uploaded with the call");
    return { ...file, kind };
  };

  const record = (method: string, p: Payload, content: { text?: string; files?: SentFile[] }): Sent => {
    const replied = (p.reply_parameters as { message_id?: number } | undefined)?.message_id;
    const entry: Sent = {
      id: numbered(Number(p.chat_id)),
      chatId: Number(p.chat_id),
      method,
      ...(replied === undefined ? {} : { replyTo: replied }),
      ...(content.text === undefined ? {} : { text: content.text }),
      ...(content.files !== undefined && typeof p.caption === "string" ? { caption: p.caption } : {}),
      buttons: buttonsOf(p.reply_markup),
      files: content.files ?? [],
      deleted: false,
    };
    sent.push(entry);
    return entry;
  };

  const shown = (entry: Sent): Payload => ({
    message_id: entry.id,
    date: now(),
    chat: groups.has(entry.chatId)
      ? { id: entry.chatId, type: "supergroup", title: groups.get(entry.chatId)?.title }
      : { id: entry.chatId, type: "private" },
    from: botInfo,
    ...(entry.text === undefined ? {} : { text: entry.text }),
    ...(entry.caption === undefined ? {} : { caption: entry.caption }),
    ...(entry.files[0]?.kind === "photo"
      ? { photo: [{ file_id: `sent-${entry.chatId}-${entry.id}`, file_unique_id: "u", width: 1, height: 1 }] }
      : {}),
    ...(entry.files[0]?.kind === "video"
      ? {
          video: {
            file_id: `sent-${entry.chatId}-${entry.id}`,
            file_unique_id: "u",
            width: Number(entry.video?.width ?? 0),
            height: Number(entry.video?.height ?? 0),
            duration: Number(entry.video?.duration ?? 0),
          },
        }
      : {}),
    ...(entry.files[0]?.kind === "document"
      ? {
          document: {
            file_id: `sent-${entry.chatId}-${entry.id}`,
            file_unique_id: "u",
            file_name: entry.files[0].name,
          },
        }
      : {}),
  });

  const editable = (p: Payload): Sent => {
    const entry = sent.find(
      (m) => m.chatId === Number(p.chat_id) && m.id === Number(p.message_id) && !m.deleted,
    );
    if (entry === undefined) throw new Refusal(400, "Bad Request: message to edit not found");
    return entry;
  };

  async function telegram(method: string, p: Payload, files: Map<string, Upload>): Promise<unknown> {
    switch (method) {
      case "getMe":
        return botInfo;
      case "getChatMember":
        if (!groups.has(Number(p.chat_id))) throw new Refusal(400, "Bad Request: chat not found");
        return { status: "administrator", user: { id: Number(p.user_id) } };
      case "deleteWebhook":
      case "setMyCommands":
      case "sendChatAction":
      case "answerCallbackQuery":
      case "logOut":
      case "close":
        return true;
      case "getUpdates": {
        const offset = Number(p.offset ?? 0);
        // An offset confirms every update before it.
        while (updates[0] !== undefined && updates[0].update_id < offset) updates.shift();
        const until = Date.now() + Math.min(Number(p.timeout ?? 0), 25) * 1000;
        while (updates.length === 0 && Date.now() < until) await nextChange(until - Date.now());
        return updates.slice(0, Number(p.limit ?? 100));
      }
      case "sendMessage":
        return shown(record(method, p, { text: String(p.text) }));
      case "sendPhoto":
        return shown(record(method, p, { files: [upload(p.photo, files, "photo")] }));
      case "sendDocument":
        return shown(record(method, p, { files: [upload(p.document, files, "document")] }));
      case "sendVideo": {
        const entry = record(method, p, { files: [upload(p.video, files, "video")] });
        entry.video = { width: p.width, height: p.height, duration: p.duration };
        return shown(entry);
      }
      case "sendMediaGroup": {
        const media = p.media as { type: string; media: string; caption?: string }[];
        const out: Payload[] = [];
        for (const item of media) {
          const kind = item.type === "document" ? "document" : "photo";
          const file = upload(item.media, files, kind);
          out.push(shown(record(method, { ...p, caption: item.caption }, { files: [file] })));
        }
        return out;
      }
      case "editMessageText": {
        const entry = editable(p);
        Object.assign(entry, { text: String(p.text), buttons: buttonsOf(p.reply_markup) });
        return shown(entry);
      }
      case "editMessageCaption": {
        const entry = editable(p);
        if (typeof p.caption === "string") entry.caption = p.caption;
        else delete entry.caption;
        entry.buttons = buttonsOf(p.reply_markup);
        return shown(entry);
      }
      case "editMessageReplyMarkup": {
        const entry = editable(p);
        entry.buttons = buttonsOf(p.reply_markup);
        return shown(entry);
      }
      case "deleteMessage":
      case "deleteMessages": {
        const ids = method === "deleteMessage" ? [Number(p.message_id)] : (p.message_ids as number[]);
        for (const entry of sent) {
          if (entry.chatId === Number(p.chat_id) && ids.includes(entry.id)) entry.deleted = true;
        }
        return true;
      }
      case "getFile": {
        const file = served.get(String(p.file_id));
        if (file === undefined) throw new Refusal(400, "Bad Request: invalid file_id");
        return {
          file_id: p.file_id,
          file_unique_id: `u${String(p.file_id)}`,
          file_size: statSync(file.file).size,
          file_path: file.path,
        };
      }
      default:
        throw new Refusal(404, `Not Found: the stand-in does not know the method ${method}`);
    }
  }

  // ----- Claude

  const stepOf = (body: Record<string, unknown>): ClaudeStep => {
    const format = (body.output_config as { format?: { schema?: { properties?: object } } } | undefined)
      ?.format;
    const properties = Object.keys(format?.schema?.properties ?? {});
    // Another language: what a request asks, its texts, what is said in a clip, and who reads
    // it after the translator, whose texts come with the key of a line.
    if (properties.includes("languages")) return "wish";
    if (properties.includes("cues")) return "speech";
    if (properties.includes("rest")) return "lines";
    if (properties.includes("terms")) return "learn";
    if (properties.includes("doubts")) {
      return JSON.stringify(format?.schema?.properties).includes('"key":') ? "review" : "translate";
    }
    if (properties.includes("texts")) return "texts";
    // Only the designer writes files, and only a conversation answers with actions.
    if (properties.includes("files")) return "design";
    if (properties.includes("actions")) return "chat";
    // A montage: what each shot shows, the stories to choose from, the chosen one changed.
    if (properties.includes("shots")) return "footage";
    if (properties.includes("stories")) return "story";
    if (properties.includes("story")) return "recut";
    // The pages of the team: which ones a request is for, and what the identity of one is.
    if (properties.includes("outlets")) return "outlets";
    if (properties.includes("headingFont")) return "outlet";
    return properties.includes("designerBrief") ? "edit" : "understand";
  };

  function claude(pathname: string, body: Record<string, unknown>): { status: number; body: unknown } {
    if (pathname.startsWith("/v1/models/")) {
      const id = decodeURIComponent(pathname.slice("/v1/models/".length));
      return {
        status: 200,
        body: { type: "model", id, display_name: id, created_at: "2026-01-01T00:00:00Z" },
      };
    }
    const step = stepOf(body);
    const request: ClaudeRequest = { step, nth: asked.filter((a) => a.step === step).length, body };
    asked.push(request);
    const answer = answers.get(step);
    if (answer === undefined) {
      const said = `the stand-in was given no answer for the step "${step}"`;
      return { status: 500, body: { type: "error", error: { type: "api_error", message: said } } };
    }
    const output = typeof answer === "function" ? (answer as (r: ClaudeRequest) => unknown)(request) : answer;
    return {
      status: 200,
      body: {
        id: `msg_standin_${asked.length}`,
        type: "message",
        role: "assistant",
        model: body.model,
        content: [{ type: "text", text: JSON.stringify(output) }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 50 },
      },
    };
  }

  // ----- the server

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://standins");
      const body = await read(req);
      if (url.pathname === "/health") return json(res, 200, { ok: true });
      if (url.pathname.startsWith("/v1/")) {
        const parsed =
          body.length === 0 ? {} : (JSON.parse(body.toString("utf8")) as Record<string, unknown>);
        const answer = claude(url.pathname, parsed);
        // The designer's request is streamed: its answer comes as the API's events.
        if (parsed.stream === true && answer.status === 200) {
          return events(res, answer.body as Parameters<typeof events>[1]);
        }
        return json(res, answer.status, answer.body);
      }
      const download = /^\/file\/bot([^/]+)\/(.+)$/.exec(url.pathname);
      const call = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(url.pathname);
      if ((download ?? call)?.[1] !== opts.token) {
        return json(res, 401, { ok: false, error_code: 401, description: "Unauthorized" });
      }
      if (download) {
        const file = [...served.values()].find((entry) => entry.path === download[2]);
        if (file === undefined)
          return json(res, 404, { ok: false, error_code: 404, description: "Not Found" });
        res.writeHead(200, { "content-type": "application/octet-stream" });
        return res.end(readFileSync(file.file));
      }
      try {
        const { payload, files } = payloadOf(req, body);
        const result = await telegram(
          call?.[2] ?? "",
          { ...Object.fromEntries(url.searchParams), ...payload },
          files,
        );
        json(res, 200, { ok: true, result });
        notify();
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        json(res, error.code, { ok: false, error_code: error.code, description: error.message });
      }
    })().catch((error: unknown) => {
      if (!res.headersSent) json(res, 500, { ok: false, error_code: 500, description: String(error) });
      else res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", resolve));

  async function until<T>(
    what: string,
    look: (sent: Sent[]) => T | undefined,
    timeoutMs = 60_000,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = look(sent.filter((entry) => !entry.deleted));
      if (found !== undefined) return found;
      if (Date.now() >= deadline) {
        const last = sent
          .slice(-5)
          .map((entry) => `${entry.method}: ${(entry.text ?? entry.caption ?? "").slice(0, 80)}`);
        throw new Error(
          `the bot did not send ${what} within ${timeoutMs / 1000} s. Its last messages:\n${last.join("\n")}`,
        );
      }
      await nextChange(Math.min(1000, deadline - Date.now()));
    }
  }

  return {
    port: (server.address() as AddressInfo).port,
    sent,
    asked,
    added(by, group) {
      const member = (status: string) => ({ status, user: botInfo });
      push({
        my_chat_member: {
          chat: chatOf(by, group),
          from: person(by),
          date: now(),
          old_chat_member: member("left"),
          new_chat_member: member("administrator"),
        },
      });
    },
    text(from, text, textOpts = {}) {
      const command = /^\/[A-Za-z0-9_@]+/.exec(text)?.[0];
      return message(
        from,
        {
          text,
          ...(command ? { entities: [{ type: "bot_command", offset: 0, length: command.length }] } : {}),
        },
        textOpts.replyTo,
        textOpts.chat,
      );
    },
    photo(from, file, caption, group) {
      const bytes = statSync(file).size;
      const sizes = [
        { width: 320, height: 213, file_size: Math.min(bytes, 9000) },
        { width: 1280, height: 853, file_size: bytes },
      ].map((size) => {
        const id = register(file, "photos", "jpg");
        return { file_id: id, file_unique_id: `u${id}`, ...size };
      });
      return message(from, { photo: sizes, ...(caption === undefined ? {} : { caption }) }, undefined, group);
    },
    document(from, file, docOpts) {
      const id = register(file, "documents", path.extname(docOpts.name).slice(1) || "bin");
      return message(from, {
        document: {
          file_id: id,
          file_unique_id: `u${id}`,
          file_name: docOpts.name,
          mime_type: docOpts.mime,
          file_size: statSync(file).size,
        },
        ...(docOpts.caption === undefined ? {} : { caption: docOpts.caption }),
      });
    },
    video(from, file, videoOpts) {
      const id = register(file, "videos", "mp4");
      return message(from, {
        video: {
          file_id: id,
          file_unique_id: `u${id}`,
          width: videoOpts.width,
          height: videoOpts.height,
          duration: videoOpts.seconds,
          mime_type: "video/mp4",
          file_size: statSync(file).size,
        },
        ...(videoOpts.caption === undefined ? {} : { caption: videoOpts.caption }),
      });
    },
    press(from, messageId, data, group) {
      const chat = chatOf(from, group);
      const entry = sent.find((m) => m.chatId === chat.id && m.id === messageId);
      push({
        callback_query: {
          id: `query-${++queryId}`,
          from: person(from),
          chat_instance: `instance-${chat.id}`,
          data,
          message: {
            message_id: messageId,
            date: now(),
            chat,
            from: botInfo,
            ...(entry?.text === undefined ? {} : { text: entry.text }),
            ...(entry?.caption === undefined ? {} : { caption: entry.caption }),
            ...(entry === undefined || entry.buttons.length === 0
              ? {}
              : {
                  reply_markup: {
                    inline_keyboard: entry.buttons.map((row) =>
                      row.map((button) => ({ text: button.label, callback_data: button.data })),
                    ),
                  },
                }),
          },
        },
      });
    },
    until,
    waitFor: (what, fits, timeoutMs) => until(what, (messages) => messages.find(fits), timeoutMs),
    answer(step, output) {
      answers.set(step, output);
    },
    close: () =>
      new Promise<void>((resolve) => {
        notify();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
