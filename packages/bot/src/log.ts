export interface Logger {
  info(msg: string, fields?: object): void;
  warn(msg: string, fields?: object): void;
  error(msg: string, fields?: object): void;
}

type Level = "info" | "warn" | "error";

const MASK = "***";
const RESERVED = new Set(["time", "level", "msg"]);

/**
 * A logger that writes one JSON object per line. Every secret it was given is masked
 * wherever it appears: in the message, in any field, and inside errors and their causes.
 */
export function createLogger(opts: { secrets: string[]; write?: (line: string) => void }): Logger {
  // Longest first, so a secret that contains another is masked whole.
  const secrets = opts.secrets.filter((secret) => secret !== "").sort((a, b) => b.length - a.length);
  const write = opts.write ?? ((line: string) => void process.stdout.write(`${line}\n`));

  const mask = (text: string): string => secrets.reduce((out, secret) => out.replaceAll(secret, MASK), text);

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
    for (const [key, item] of Object.entries(value)) {
      const cleaned = clean(item, path);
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
