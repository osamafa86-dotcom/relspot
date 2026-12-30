import { describe, expect, it } from "vitest";
import { logout } from "../src/logout.ts";

const TOKEN = "7000004:TEST-token-of-the-logout";

function world(answer: { status?: number; body?: unknown; fail?: Error } = {}) {
  const asked: string[] = [];
  const lines: string[] = [];
  const fetch = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    asked.push(`${init?.method ?? "GET"} ${String(input)}`);
    if (answer.fail !== undefined) throw answer.fail;
    return new Response(JSON.stringify(answer.body ?? { ok: true, result: true }), {
      status: answer.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof globalThis.fetch;
  return { asked, lines, opts: { fetch, write: (line: string) => lines.push(line) } };
}

describe("logout.ts", () => {
  it("logs the bot out of Telegram's cloud API, whatever server the settings name", async () => {
    const t = world();
    const code = await logout(
      [],
      { RELSPOT_BOT_TOKEN: TOKEN, RELSPOT_TG_API_ROOT: "http://tg-api:8081" },
      t.opts,
    );
    expect(code).toBe(0);
    expect(t.asked).toEqual([`POST https://api.telegram.org/bot${TOKEN}/logOut`]);
    expect(t.lines.join("\n")).toContain("logged out of https://api.telegram.org");
    expect(t.lines.join("\n")).not.toContain(TOKEN);
  });

  it("with --local logs it out of the server RELSPOT_TG_API_ROOT names", async () => {
    const t = world();
    const env = { RELSPOT_BOT_TOKEN: TOKEN, RELSPOT_TG_API_ROOT: "http://tg-api:8081/" };
    expect(await logout(["--local"], env, t.opts)).toBe(0);
    expect(t.asked).toEqual([`POST http://tg-api:8081/bot${TOKEN}/logOut`]);

    const unset = world();
    expect(await logout(["--local"], { RELSPOT_BOT_TOKEN: TOKEN }, unset.opts)).toBe(1);
    expect(unset.asked).toEqual([]);
    expect(unset.lines.join("\n")).toContain("RELSPOT_TG_API_ROOT");
  });

  it("ends with 1 and Telegram's own words when it refuses", async () => {
    const t = world({ status: 401, body: { ok: false, error_code: 401, description: "Unauthorized" } });
    expect(await logout([], { RELSPOT_BOT_TOKEN: TOKEN }, t.opts)).toBe(1);
    expect(t.lines.join("\n")).toContain("401");
    expect(t.lines.join("\n")).toContain("Unauthorized");
    expect(t.lines.join("\n")).not.toContain(TOKEN);
  });

  it("ends with 1 when the server cannot be reached, and never shows the token", async () => {
    const t = world({ fail: new Error(`request to https://api.telegram.org/bot${TOKEN}/logOut failed`) });
    expect(await logout([], { RELSPOT_BOT_TOKEN: TOKEN }, t.opts)).toBe(1);
    expect(t.lines.join("\n")).toContain("could not be reached");
    expect(t.lines.join("\n")).not.toContain(TOKEN);
  });

  it("names what is missing: the token, or an argument it does not know", async () => {
    const none = world();
    expect(await logout([], {}, none.opts)).toBe(1);
    expect(none.lines.join("\n")).toContain("RELSPOT_BOT_TOKEN");

    const odd = world();
    expect(await logout(["--everywhere"], { RELSPOT_BOT_TOKEN: TOKEN }, odd.opts)).toBe(1);
    expect(odd.lines.join("\n")).toContain("usage:");
    expect(odd.asked).toEqual([]);
  });
});
