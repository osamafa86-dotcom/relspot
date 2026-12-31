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
}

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

/**
 * The speech-to-text service on this machine, as far as the bot uses it: it takes a form
 * with a sound file and answers with the words it "heard".
 */
export async function voiceServer() {
  const calls: VoiceCall[] = [];
  let answer: { status: number; body: unknown } = {
    status: 200,
    body: { language_code: "ara", language_probability: 0.98, text: "اعتمد", words: [] },
  };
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
      calls.push({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)])),
        ...parts(Buffer.concat(chunks), req.headers["content-type"] ?? ""),
      });
      reached?.();
      void (gate ?? Promise.resolve()).then(() => {
        if (res.destroyed) return;
        res.writeHead(answer.status, { "content-type": "application/json" });
        res.end(JSON.stringify(answer.body));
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
      answer = {
        status: 200,
        body: { language_code: language, language_probability: 0.98, text, words: [] },
      };
    },
    /** Every request from now on is answered with this. */
    answers(status: number, body: unknown): void {
      answer = { status, body };
    },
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
