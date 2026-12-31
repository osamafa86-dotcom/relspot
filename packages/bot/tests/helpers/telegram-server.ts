import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface TelegramServer {
  /** What the bot is given as RELSPOT_TG_API_ROOT. */
  apiRoot: string;
  /** Every call the bot made, in order. */
  calls: { method: string; payload: Record<string, unknown> }[];
  /**
   * Keeps the next call to `method` unanswered until `release()`. `reached` resolves when
   * that call has come in: the bot is then waiting inside it.
   */
  hold(method: string): { reached: Promise<void>; release(): void };
  /** From now on every call to `method` is refused with this error. */
  refuse(method: string, code: number, description: string): void;
  /** What BotFather lets the bot do in groups. */
  groups: { joins: boolean; readsAll: boolean };
  /** From now on no call is answered: the connection is cut under each one. */
  unplug(): void;
  close(): Promise<void>;
}

/**
 * A Bot API on this machine, for a bot that runs as it does in production: over HTTP. It
 * knows only what a bot needs to start, to say something and to stop; no update ever comes.
 */
export async function telegramServer(): Promise<TelegramServer> {
  const calls: TelegramServer["calls"] = [];
  let messageId = 0;
  const holds = new Map<string, { reached: () => void; released: Promise<void> }>();
  const refusals = new Map<string, { code: number; description: string }>();
  const groups = { joins: true, readsAll: false };
  let unplugged = false;
  const server = createServer((req, res) => {
    if (unplugged) {
      req.socket.destroy();
      return;
    }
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
      const held = holds.get(method);
      holds.delete(method);
      held?.reached();
      const reply = (result: unknown): void => {
        void (held?.released ?? Promise.resolve()).then(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, result }));
        });
      };
      const refusal = refusals.get(method);
      if (refusal !== undefined) {
        res.writeHead(refusal.code, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error_code: refusal.code, description: refusal.description }));
        return;
      }
      switch (method) {
        case "getMe":
          reply({
            id: 7000002,
            is_bot: true,
            first_name: "Relspot",
            username: "relspot_main_test_bot",
            can_join_groups: groups.joins,
            can_read_all_group_messages: groups.readsAll,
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
    groups,
    hold(method) {
      let reached = (): void => {};
      let release = (): void => {};
      const arrived = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      holds.set(method, { reached, released });
      return { reached: arrived, release };
    },
    refuse(method, code, description) {
      refusals.set(method, { code, description });
    },
    unplug() {
      unplugged = true;
      server.closeAllConnections();
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
