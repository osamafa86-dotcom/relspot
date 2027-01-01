import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { onTestFinished } from "vitest";

/** One request the stand-in received. Header names are in lower case. */
export interface VoiceCall {
  method: string;
  path: string;
  headers: Record<string, string>;
  /** The form's text parts. */
  fields: Record<string, string>;
  /** The form's file, when it had one. */
  file?: { name: string; type: string; bytes: Buffer };
  /** The text a sound is made of, and the model: what a request for one holds. */
  json?: { text?: string; model_id?: string };
}

/** How long the stand-in takes to say one character. */
export const SEC_PER_CHAR = 0.1;

/** The parts of a multipart form, read from its raw bytes. */
function parts(raw: Buffer, contentType: string): Pick<VoiceCall, "fields" | "file"> {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType);
  const out: Pick<VoiceCall, "fields" | "file"> = { fields: {} };
  if (boundary === null) return out;
  const mark = Buffer.from(`--${boundary[1] ?? boundary[2]}`);
  let at = raw.indexOf(mark);
  while (at !== -1) {
    const next = raw.indexOf(mark, at + mark.length);
    if (next === -1) break;
    // Between two marks: a line end, the part's headers, an empty line, the content, a line end.
    const part = raw.subarray(at + mark.length + 2, next - 2);
    const split = part.indexOf("\r\n\r\n");
    if (split !== -1) {
      const head = part.subarray(0, split).toString("utf8");
      const content = part.subarray(split + 4);
      const name = /name="([^"]*)"/.exec(head)?.[1] ?? "";
      const fileName = /filename="([^"]*)"/.exec(head)?.[1];
      if (fileName === undefined) out.fields[name] = content.toString("utf8");
      else {
        out.file = {
          name: fileName,
          type: /content-type:\s*(.+)/i.exec(head)?.[1]?.trim() ?? "",
          bytes: Buffer.from(content),
        };
      }
    }
    at = next;
  }
  return out;
}

/** What the service answers to a text: a sound as long as it is, and the time of each character. */
function spoken(text: string): unknown {
  const characters = [...text];
  return {
    audio_base64: Buffer.alloc(Math.round(characters.length * SEC_PER_CHAR * 16_000), 1).toString("base64"),
    alignment: {
      characters,
      character_start_times_seconds: characters.map((_, index) => index * SEC_PER_CHAR),
      character_end_times_seconds: characters.map((_, index) => (index + 1) * SEC_PER_CHAR),
    },
    normalized_alignment: null,
  };
}

/**
 * The speech service on this machine, as far as the bot uses it: it takes a form with a
 * sound file and answers with the words it "heard", and it takes a text and answers with a
 * sound. Unless a test says what it hears, it hears the last text it read aloud.
 */
export async function voiceServer() {
  const calls: VoiceCall[] = [];
  let answer: { status: number; body: unknown } = {
    status: 200,
    body: { language_code: "ara", language_probability: 0.98, text: "اعتمد", words: [] },
  };
  let speech: { status: number; body: unknown } | undefined;
  let echo: string | undefined;
  let scripted = false;
  let unplugged = false;
  let gate: Promise<void> | undefined;
  let reached: (() => void) | undefined;

  const server: Server = createServer((req, res) => {
    if (unplugged) {
      req.socket.destroy();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const speaks = (req.url ?? "").startsWith("/v1/text-to-speech/");
      const asked = speaks ? (JSON.parse(raw.toString("utf8")) as { text: string }) : undefined;
      calls.push({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)])),
        ...parts(raw, req.headers["content-type"] ?? ""),
        ...(asked === undefined ? {} : { json: asked }),
      });
      let reply = answer;
      if (asked !== undefined) {
        reply = speech ?? { status: 200, body: spoken(asked.text) };
        echo = asked.text;
      } else if (echo !== undefined && !scripted) {
        reply = { status: 200, body: { language_code: "ara", text: echo, words: [] } };
      }
      reached?.();
      void (gate ?? Promise.resolve()).then(() => {
        if (res.destroyed) return;
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(JSON.stringify(reply.body));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    /** What the service heard in every sound from now on. */
    hears(text: string, language = "ara"): void {
      scripted = true;
      answer = {
        status: 200,
        body: { language_code: language, language_probability: 0.98, text, words: [] },
      };
    },
    /** Every request from now on is answered with this. */
    answers(status: number, body: unknown): void {
      scripted = true;
      answer = { status, body };
    },
    /** Every text from now on is answered with this; with nothing, it is read aloud again. */
    speaks(status?: number, body?: unknown): void {
      speech = status === undefined ? undefined : { status, body };
    },
    /** The texts it was given to read, in order. */
    texts: (): string[] => calls.flatMap((call) => call.json?.text ?? []),
    /** Every connection from now on is dropped. */
    unplug(): void {
      unplugged = true;
      server.closeAllConnections();
    },
    /** Requests from now on wait until `release`; `reached` resolves when the first one waits. */
    hold(): { release(): void; reached: Promise<void> } {
      let release: () => void = () => {};
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const arrived = new Promise<void>((resolve) => {
        reached = resolve;
      });
      return {
        release: () => {
          gate = undefined;
          release();
        },
        reached: arrived,
      };
    },
  };
}
