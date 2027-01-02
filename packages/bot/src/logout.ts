import { pathToFileURL } from "node:url";
import { maskOf } from "./log.ts";

// `node packages/bot/src/logout.ts` logs the bot out of Telegram's cloud Bot API. Telegram
// asks for it once before the bot is run on a Bot API server of one's own, and gives the
// bot's updates to that server only from then on. With --local it logs the bot out of the
// server RELSPOT_TG_API_ROOT names instead: the way back to the cloud. The bot must not be
// running. It ends with 0 when Telegram confirms, and with 1 and the reason otherwise.

const CLOUD = "https://api.telegram.org";
const USAGE = "usage: node packages/bot/src/logout.ts [--local]";

type Env = Record<string, string | undefined>;

const setting = (env: Env, name: string): string | undefined => {
  const value = env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
};

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export async function logout(
  argv: string[],
  env: Env,
  opts: { fetch?: typeof globalThis.fetch; write?: (line: string) => void } = {},
): Promise<number> {
  const write = opts.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const send = opts.fetch ?? globalThis.fetch;
  if (argv.some((arg) => arg !== "--local")) {
    write(USAGE);
    return 1;
  }
  const token = setting(env, "RELSPOT_BOT_TOKEN");
  if (token === undefined) {
    write("RELSPOT_BOT_TOKEN is not set");
    return 1;
  }
  const mask = maskOf([token]);
  let root = CLOUD;
  if (argv.includes("--local")) {
    const own = setting(env, "RELSPOT_TG_API_ROOT")?.replace(/\/+$/, "");
    if (own === undefined || !/^https?:\/\//.test(own)) {
      write("RELSPOT_TG_API_ROOT is not set to the address of a Bot API server of your own");
      return 1;
    }
    root = own;
  }

  let status: number;
  let answer: { ok?: unknown; description?: unknown };
  try {
    const response = await send(`${root}/bot${token}/logOut`, { method: "POST" });
    status = response.status;
    answer = (await response.json().catch(() => ({}))) as typeof answer;
  } catch (error) {
    write(mask(`${root} could not be reached (${reason(error)})`));
    return 1;
  }
  if (answer.ok !== true) {
    const said = typeof answer.description === "string" ? `: ${answer.description}` : "";
    write(mask(`${root} refused to log the bot out (${status}${said})`));
    return 1;
  }
  write(`the bot is logged out of ${root}`);
  if (root === CLOUD) {
    write("Telegram's cloud will not take this bot back for the next 10 minutes");
  }
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await logout(process.argv.slice(2), process.env));
}
