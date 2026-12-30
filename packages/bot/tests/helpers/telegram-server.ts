import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface TelegramServer {
  /** What the bot is given as RELSPOT_TG_API_ROOT. */
  apiRoot: string;
  /** Every call the bot made, in order. */
  calls: { method: string; payload: Record<string, unknown> }[];
  close(): Promise<void>;
}

/**
 * A Bot API on this machine, for a bot that runs as it does in production: over HTTP. It
 * knows only what a bot needs to start, to say something and to stop; no update ever comes.
 */
export async function telegramServer(): Promise<TelegramServer> {
  const calls: TelegramServer["calls"] = [];
  let messageId = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const method = req.url?.split("/").pop()?.split("?")[0] ?? "";
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      } catch {
        // A call without a readable body is answered like one without a body.
      }
      calls.push({ method, payload });
      const reply = (result: unknown): void => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result }));
      };
      switch (method) {
        case "getMe":
          reply({
            id: 7000002,
            is_bot: true,
            first_name: "Relspot",
            username: "relspot_main_test_bot",
            can_join_groups: false,
            can_read_all_group_messages: false,
            supports_inline_queries: false,
          });
          break;
        case "getUpdates":
          // A long poll waits; the call that confirms the offset at a stop does not.
          if (payload.timeout) setTimeout(() => reply([]), 200);
          else reply([]);
          break;
        case "sendMessage":
          messageId += 1;
          reply({
            message_id: messageId,
            date: Math.floor(Date.now() / 1000),
            chat: { id: payload.chat_id, type: "private" },
            text: payload.text,
          });
          break;
        default:
          reply(true);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    apiRoot: `http://127.0.0.1:${port}`,
    calls,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
