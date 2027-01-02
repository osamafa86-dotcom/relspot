export interface Logger {
  info(msg: string, fields?: object): void;
  warn(msg: string, fields?: object): void;
  error(msg: string, fields?: object): void;
}

type Level = "info" | "warn" | "error";

const MASK = "***";
const RESERVED = new Set(["time", "level", "msg"]);

/** Every secret the environment holds, as it stands there: what no output may show. */
export function envSecrets(env: Record<string, string | undefined>): string[] {
  return [
    env.RELSPOT_BOT_TOKEN,
    env.ANTHROPIC_API_KEY,
    env.ANTHROPIC_AUTH_TOKEN,
    env.GEMINI_API_KEY,
    env.GOOGLE_API_KEY,
    env.OPENAI_API_KEY,
    env.GOOGLE_DRIVE_KEY,
    env.ELEVENLABS_API_KEY,
    env.RELSPOT_S3_ACCESS_KEY_ID,
    env.RELSPOT_S3_SECRET_ACCESS_KEY,
  ].flatMap((secret) => (secret === undefined ? [] : [secret, secret.trim()]));
}

/** A function that replaces each of the secrets, wherever it stands in a text. */
export function maskOf(secrets: string[]): (text: string) => string {
  // Longest first, so a secret that contains another is masked whole.
  const sorted = secrets.filter((secret) => secret !== "").sort((a, b) => b.length - a.length);
  return (text) => sorted.reduce((out, secret) => out.replaceAll(secret, MASK), text);
}

/** What a call to Telegram was sent with that says whom it was for, and nothing of what it said. */
const WHOM = ["chat_id", "message_id", "user_id"];

/**
 * What Telegram refused, as the log keeps it. The error of a refused call carries all the
 * call was sent with: the text of a message, the caption of a card, the labels of its
 * buttons. Those are people's words and are not written down; which call it was, for whom,
 * and which parts it had are.
 */
function refusedCall(error: Error): { parts: string[] } | undefined {
  const { method, payload } = error as { method?: unknown; payload?: unknown };
  if (typeof method !== "string" || payload === null || typeof payload !== "object") return undefined;
  const sent = payload as Record<string, unknown>;
  const whom = WHOM.filter((key) => typeof sent[key] === "number" || typeof sent[key] === "string");
  return { ...Object.fromEntries(whom.map((key) => [key, sent[key]])), parts: Object.keys(sent).sort() };
}

/**
 * A logger that writes one JSON object per line. Every secret it was given is masked
 * wherever it appears: in the message, in any field, and inside errors and their causes.
 * Of a call that Telegram refused it keeps which call and for whom, never what it said.
 */
export function createLogger(opts: { secrets: string[]; write?: (line: string) => void }): Logger {
  const write = opts.write ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const mask = maskOf(opts.secrets);

  const clean = (value: unknown, ancestors: object[]): unknown => {
    if (typeof value === "string") return mask(value);
    if (typeof value === "bigint") return value.toString();
    if (typeof value === "function" || typeof value === "symbol" || value === undefined) return undefined;
    if (value === null || typeof value !== "object") return value;
    if (ancestors.includes(value)) return "[circular]";
    const path = [...ancestors, value];
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
    if (Array.isArray(value)) return value.map((item) => clean(item, path) ?? null);
    const out: Record<string, unknown> = {};
    if (value instanceof Error) {
      out.name = value.name;
      out.message = mask(value.message);
      if (value.stack !== undefined) out.stack = mask(value.stack);
      if (value.cause !== undefined) out.cause = clean(value.cause, path);
    }
    const call = value instanceof Error ? refusedCall(value) : undefined;
    for (const [key, item] of Object.entries(value)) {
      const cleaned = clean(call !== undefined && key === "payload" ? call : item, path);
      if (cleaned !== undefined) out[mask(key)] = cleaned;
    }
    return out;
  };

  const emit = (level: Level, msg: string, fields?: object): void => {
    const entry: Record<string, unknown> = { time: new Date().toISOString(), level, msg: mask(msg) };
    if (fields !== undefined) {
      for (const [key, value] of Object.entries(clean(fields, []) as Record<string, unknown>)) {
        if (!RESERVED.has(key)) entry[key] = value;
      }
    }
    write(JSON.stringify(entry));
  };

  return {
    info: (msg, fields) => emit("info", msg, fields),
    warn: (msg, fields) => emit("warn", msg, fields),
    error: (msg, fields) => emit("error", msg, fields),
  };
}
