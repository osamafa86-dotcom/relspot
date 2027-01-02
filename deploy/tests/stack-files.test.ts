// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these are compose's own variables, as its files spell them
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { loadBotConfig } from "../../packages/bot/src/config.ts";

const root = path.resolve(import.meta.dirname, "../..");
const read = (file: string): string => readFileSync(path.join(root, file), "utf8");

interface Service {
  image?: string;
  command?: string[];
  networks?: string[];
  environment?: Record<string, string>;
  env_file?: unknown;
  volumes?: string[];
  ports?: unknown;
  network_mode?: unknown;
  privileged?: unknown;
  user?: string;
  read_only?: boolean;
  init?: boolean;
  cap_drop?: string[];
  security_opt?: string[];
  tmpfs?: string[];
  logging?: { driver?: string; options?: Record<string, string> };
  healthcheck?: { test?: string[] };
  depends_on?: Record<string, { condition?: string }>;
  cpus?: string;
  mem_limit?: string;
  shm_size?: string;
  stop_grace_period?: string;
  build?: { context?: string; args?: Record<string, string> };
}
interface Compose {
  name?: string;
  services: Record<string, Service>;
  networks?: Record<string, { internal?: boolean } | null>;
}

const stack = parse(read("deploy/compose.yml"), { merge: true }) as Compose;
const local = parse(read("deploy/compose.local-telegram.yml"), { merge: true }) as Compose;
const service = (file: Compose, name: string): Service => {
  const found = file.services[name];
  if (found === undefined) throw new Error(`the stack has no service "${name}"`);
  return found;
};
const renderer = service(stack, "renderer");
const bot = service(stack, "bot");
const tgApi = service(local, "tg-api");
const everyService = [
  ...Object.entries(stack.services),
  ...Object.entries(local.services).filter(([name]) => name === "tg-api"),
];

/** Every file of the sources, with its text. */
function sources(dir: string): { file: string; text: string }[] {
  return readdirSync(path.join(root, dir), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .map((file) => ({ file: path.join(dir, file), text: read(path.join(dir, file)) }));
}

const STEPS = ["UNDERSTAND", "EDIT", "TEXTS"];
/**
 * The names of the settings a text reads. A name that ends in "_" is completed by each
 * step; what a template page sets on `window` is no setting.
 */
function settingsIn(text: string): string[] {
  const names = [...text.matchAll(/(?<![.\w])RELSPOT_[A-Z0-9_]+/g)].map((match) => match[0]);
  return [
    ...new Set(names.flatMap((name) => (name.endsWith("_") ? STEPS.map((step) => name + step) : [name]))),
  ].sort();
}

const codeSettings = settingsIn(
  ["packages/core/src", "packages/renderer/src", "packages/bot/src"]
    .flatMap(sources)
    .map((source) => source.text)
    .join("\n"),
);

/** What the settings example offers: each name with its value, whether the line is commented or not. */
const example = new Map(
  read("deploy/env.example")
    .split("\n")
    .flatMap((line) => {
      const match = /^#?\s?([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
      return match ? [[match[1] as string, match[2] as string] as const] : [];
    }),
);

/** The settings the stack gives a fixed value: no line of the settings file may change them. */
const fixed = new Set([
  // Baked into the image by the build.
  "RELSPOT_BUILD",
  ...[renderer, bot, service(local, "bot")].flatMap((s) =>
    Object.entries(s.environment ?? {})
      .filter(([name, value]) => name.startsWith("RELSPOT_") && !String(value).includes("${"))
      .map(([name]) => name),
  ),
]);

/** The names settings.sh takes for a secret's: its own rule, read from it. */
const SECRET = new RegExp(
  /^secret_name='(.+)'$/m.exec(read("deploy/settings.sh"))?.[1] ?? "settings.sh names no secret",
);

describe("the stack's files", () => {
  it("the renderer is on the internal network only, and that network has no way out", () => {
    expect(renderer.networks).toEqual(["internal"]);
    expect(stack.networks?.internal?.internal).toBe(true);
    expect(bot.networks).toEqual(["internal", "egress"]);
    expect(stack.networks?.egress?.internal ?? false).toBe(false);
  });

  it("the renderer is given every setting loadRendererConfig reads, and no secret", () => {
    const given = renderer.environment ?? {};
    const read = settingsIn(
      ["packages/renderer/src/config.ts", "packages/renderer/src/serve.ts"]
        .map((file) => readFileSync(path.join(root, file), "utf8"))
        .join("\n"),
    );
    expect(read).toContain("RELSPOT_RENDER_CONCURRENCY");
    expect(Object.keys(given).sort()).toEqual(read);
    for (const [name, value] of Object.entries(given)) {
      expect(name).not.toMatch(SECRET);
      // A value is fixed here, or is the setting of the same name and nothing else.
      if (value.includes("$")) expect(value).toBe(`\${${name}:-}`);
    }
    expect(renderer.env_file).toBeUndefined();
    // It sees the bot's data and its own image: not the folder of Telegram's server.
    expect(renderer.volumes).toEqual(["${RELSPOT_HOST_DATA:?RELSPOT_HOST_DATA is not set}/bot:/data"]);
    expect(local.services.renderer).toBeUndefined();
  });

  it("no service publishes a port", () => {
    for (const [name, s] of everyService) {
      expect(s.ports, name).toBeUndefined();
      expect(s.network_mode, name).toBeUndefined();
      expect(s.privileged, name).toBeUndefined();
    }
    expect(read("deploy/compose.yml")).not.toMatch(/^\s*ports:/m);
    expect(read("deploy/compose.local-telegram.yml")).not.toMatch(/^\s*ports:/m);
  });

  it("both services run as a user that is not root, read-only, without capabilities", () => {
    for (const [name, s] of everyService) {
      expect(s.read_only, name).toBe(true);
      expect(s.cap_drop, name).toEqual(["ALL"]);
      expect(s.security_opt, name).toEqual(["no-new-privileges:true"]);
      expect(s.init, name).toBe(true);
      expect(
        s.tmpfs?.some((mount) => mount.startsWith("/tmp")),
        name,
      ).toBe(true);
      expect(s.logging?.options?.["max-size"], name).toBeDefined();
      expect(s.logging?.options?.["max-file"], name).toBeDefined();
    }
    expect(read("deploy/Dockerfile")).toMatch(/^USER 10001:10001$/m);
    expect(read("deploy/tg-api/Dockerfile")).toMatch(/^USER 10001:10001$/m);
    expect(read("deploy/Dockerfile").match(/^USER /gm)).toHaveLength(1);
  });

  it("each service says that it is alive, and the bot waits for the renderer", () => {
    expect(renderer.command).toEqual(["node", "packages/renderer/src/serve.ts"]);
    expect(renderer.healthcheck?.test).toEqual(["CMD", "node", "packages/renderer/src/serve.ts", "--check"]);
    expect(bot.healthcheck?.test).toEqual(["CMD", "node", "packages/bot/src/health.ts"]);
    expect(bot.depends_on?.renderer?.condition).toBe("service_healthy");
    expect(bot.environment).toMatchObject({
      RELSPOT_DATA_DIR: "/data",
      RELSPOT_RENDERER_URL: "http://renderer:8080",
      RELSPOT_HEARTBEAT_FILE: "/tmp/relspot-bot.heartbeat",
    });
    expect(renderer.environment).toMatchObject({ RELSPOT_DATA_DIR: "/data", RELSPOT_RENDERER_PORT: "8080" });
  });

  it("every limit is a setting, and unset means none", () => {
    expect(renderer.cpus).toBe("${RELSPOT_RENDERER_CPUS:-0}");
    expect(renderer.mem_limit).toBe("${RELSPOT_RENDERER_MEMORY:-0}");
    expect(renderer.shm_size).toBe("${RELSPOT_RENDERER_SHM:-1gb}");
    expect(bot.cpus).toBe("${RELSPOT_BOT_CPUS:-0}");
    expect(bot.mem_limit).toBe("${RELSPOT_BOT_MEMORY:-0}");
    expect(bot.stop_grace_period).toBe("${RELSPOT_STOP_GRACE:-15m}");
  });

  it("a stop gives the renderer as long as the bot to finish the render in hand", () => {
    // Without it Docker gives ten seconds: a clip that is being rendered would be cut off.
    expect(renderer.stop_grace_period).toBe("${RELSPOT_STOP_GRACE:-15m}");
    expect(renderer.stop_grace_period).toBe(bot.stop_grace_period);
  });

  it("the image is the one the build named, for both services", () => {
    expect(stack.name).toBe("relspot");
    expect(renderer.image).toBe("relspot:${RELSPOT_BUILD:?RELSPOT_BUILD is not set}");
    expect(bot.image).toBe(renderer.image);
    expect(bot.env_file).toEqual(["${RELSPOT_ENV_FILE:?RELSPOT_ENV_FILE is not set}"]);
  });

  it("the image holds what the doctor's tools check asks for", () => {
    const dockerfile = read("deploy/Dockerfile");
    for (const wanted of ["ffmpeg", "libheif-examples", "libheif-plugin-libde265"]) {
      expect(dockerfile).toContain(wanted);
    }
    expect(dockerfile).toMatch(/^ARG BASE_IMAGE=ubuntu:24\.04$/m);
    expect(dockerfile).toMatch(/^ARG NODE_VERSION=22\.\d+\.\d+$/m);
    expect(dockerfile).toContain("SHASUMS256.txt");
    expect(dockerfile).toMatch(/^COPY --from=browsers \/ \/ms-playwright$/m);
    expect(dockerfile).toMatch(/npm ci --omit=dev/);
    expect(dockerfile).toMatch(/^CMD \["node", "packages\/bot\/src\/main\.ts"\]$/m);
    // Nothing of the working folder reaches the image but what is named.
    expect(read(".dockerignore").split("\n")[0]).toBe("*");
  });

  it("the local Bot API server is built from a pinned commit, and its keys reach it alone", () => {
    expect(read("deploy/tg-api/Dockerfile")).toMatch(/^ARG TG_API_REF=[0-9a-f]{40}$/m);
    expect(tgApi.command).toContain("--local");
    expect(tgApi.image).toBe("relspot-tg-api:${RELSPOT_TG_API_TAG:?RELSPOT_TG_API_TAG is not set}");
    expect(tgApi.user).toBe("10001:10001");
    expect(tgApi.environment).toMatchObject({
      TELEGRAM_API_ID: "${TELEGRAM_API_ID:?TELEGRAM_API_ID is not set}",
      TELEGRAM_API_HASH: "${TELEGRAM_API_HASH:?TELEGRAM_API_HASH is not set}",
    });
    // The bot reads the whole settings file; these two are blanked for it.
    expect(bot.environment).toMatchObject({ TELEGRAM_API_ID: "", TELEGRAM_API_HASH: "" });
    expect(tgApi.volumes).toEqual(["${RELSPOT_HOST_DATA:?RELSPOT_HOST_DATA is not set}/tg-api:/tg-api"]);
    // The bot reaches it on a network the renderer is not on.
    expect(tgApi.networks).toEqual(["telegram", "egress"]);
    expect(local.networks?.telegram?.internal).toBe(true);
    expect(service(local, "bot").networks).toEqual(["telegram"]);
    const withLocal = service(local, "bot");
    expect(withLocal.environment).toEqual({
      RELSPOT_TG_API_ROOT: "http://tg-api:8081",
      RELSPOT_TG_FILES_DIR: "/tg-api",
    });
    expect(withLocal.volumes).toEqual([
      "${RELSPOT_HOST_DATA:?RELSPOT_HOST_DATA is not set}/tg-api:/tg-api:ro",
    ]);
    expect(withLocal.depends_on?.["tg-api"]?.condition).toBe("service_healthy");
  });

  it("the example settings name every setting the code reads, and hold no value for a secret", () => {
    const offered = [...example.keys()];
    for (const name of [
      ...codeSettings,
      "ANTHROPIC_API_KEY",
      "GEMINI_API_KEY",
      "OPENAI_API_KEY",
      "ELEVENLABS_API_KEY",
      "GOOGLE_DRIVE_KEY",
    ]) {
      if (!fixed.has(name)) expect(offered, name).toContain(name);
    }
    for (const name of ["RELSPOT_BOT_TOKEN", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "TELEGRAM_API_HASH"]) {
      expect(offered).toContain(name);
    }
    for (const [name, value] of example) {
      if (SECRET.test(name)) expect(value, name).toBe("");
    }
  });

  it("the conversation's and the voice's settings are offered with the defaults the code has, and reach the bot alone", () => {
    const defaults: Record<string, string> = {
      RELSPOT_CHAT: "on",
      RELSPOT_MODEL_CHAT: "claude-opus-5-6",
      RELSPOT_EFFORT_CHAT: "medium",
      RELSPOT_CHAT_ROUNDS: "4",
      RELSPOT_CHAT_MEMORY: "12",
      RELSPOT_CHAT_TIMEOUT_MS: "60000",
      RELSPOT_CHAT_WAIT_SECONDS: "120",
      RELSPOT_VOICE_MODEL: "scribe_v3",
      RELSPOT_VOICE_MAX_SECONDS: "300",
      RELSPOT_VOICE_TIMEOUT_MS: "120000",
      RELSPOT_SPEECH_MODEL: "eleven_v4",
      RELSPOT_SPEECH_MAX_CHARS: "3000",
      RELSPOT_SPEECH_TIMEOUT_MS: "180000",
      RELSPOT_ELEVENLABS_BASE_URL: "https://api.elevenlabs.io",
    };
    for (const [name, value] of Object.entries(defaults)) expect(example.get(name), name).toBe(value);
    const config = loadBotConfig(
      { RELSPOT_BOT_TOKEN: "1:x", RELSPOT_ADMIN_IDS: "1" },
      { renderConcurrency: 1 },
    );
    expect({
      RELSPOT_CHAT: config.chat.enabled ? "on" : "off",
      RELSPOT_MODEL_CHAT: config.claude.models.chat,
      RELSPOT_EFFORT_CHAT: config.claude.effort.chat,
      RELSPOT_CHAT_ROUNDS: String(config.chat.rounds),
      RELSPOT_CHAT_MEMORY: String(config.chat.memory),
      RELSPOT_CHAT_TIMEOUT_MS: String(config.chat.timeoutMs),
      RELSPOT_CHAT_WAIT_SECONDS: String(config.chat.waitMs / 1000),
      RELSPOT_VOICE_MODEL: config.voice.model,
      RELSPOT_VOICE_MAX_SECONDS: String(config.voice.maxSeconds),
      RELSPOT_VOICE_TIMEOUT_MS: String(config.voice.timeoutMs),
      RELSPOT_SPEECH_MODEL: config.voice.speechModel,
      RELSPOT_SPEECH_MAX_CHARS: String(config.voice.speechMaxChars),
      RELSPOT_SPEECH_TIMEOUT_MS: String(config.voice.speechTimeoutMs),
      RELSPOT_ELEVENLABS_BASE_URL: config.voice.baseUrl,
    }).toEqual(defaults);
    expect(example.get("ELEVENLABS_API_KEY")).toBe("");

    // The bot reads the settings file whole; the renderer is handed its own settings by name.
    expect(bot.env_file).toEqual(["${RELSPOT_ENV_FILE:?RELSPOT_ENV_FILE is not set}"]);
    expect(renderer.env_file).toBeUndefined();
    expect(
      Object.keys(renderer.environment ?? {}).filter((name) => /CHAT|VOICE|ELEVENLABS/.test(name)),
    ).toEqual([]);
    // The README's table of the bot's settings names each of them with the same default.
    const readme = read("README.md").split("\n");
    for (const [name, value] of Object.entries(defaults)) {
      const row = readme.find((line) => line.startsWith(`| \`${name}\``));
      expect(row, `${name} in the README`).toBeDefined();
      expect(row, `${name} in the README`).toContain(`\`${value}\``);
    }
    expect(readme.find((line) => line.startsWith("| `ELEVENLABS_API_KEY`"))).toMatch(/\*\*سرّ\*\*/);
    // The channel hands the voice key over under its own name, as it does every secret.
    expect(read("deploy/settings.sh")).toContain('"RELSPOT_ELEVENLABS_API_KEY ELEVENLABS_API_KEY"');
  });

  it("the settings the stack fixes are not offered in the example", () => {
    expect([...fixed].sort()).toEqual([
      "RELSPOT_BUILD",
      "RELSPOT_DATA_DIR",
      "RELSPOT_HEARTBEAT_FILE",
      "RELSPOT_RENDERER_HOST",
      "RELSPOT_RENDERER_PORT",
      "RELSPOT_RENDERER_URL",
      "RELSPOT_TG_API_ROOT",
      "RELSPOT_TG_FILES_DIR",
    ]);
    for (const name of fixed) expect(example.has(name), name).toBe(false);
  });

  it("every variable the stack's files ask for is offered in the example, or is the deploy's own", () => {
    const asked = new Set(
      [read("deploy/compose.yml"), read("deploy/compose.local-telegram.yml")].flatMap((text) =>
        [...text.matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)].map((match) => match[1] as string),
      ),
    );
    const deploys = ["RELSPOT_BUILD", "RELSPOT_HOST_DATA", "RELSPOT_ENV_FILE", "RELSPOT_TG_API_TAG"];
    for (const name of asked) {
      if (!deploys.includes(name)) expect(example.has(name), name).toBe(true);
    }
    for (const name of deploys) expect(asked.has(name), name).toBe(true);
  });

  it("the image makes what it copied readable to its user, whatever the modes in the clone", () => {
    // git writes a version's files with the modes of whoever checks it out, and the
    // deploy script checks out under a closed umask.
    const lines = read("deploy/Dockerfile").split("\n");
    const lastCopy = lines.findLastIndex((line) => /^COPY (packages|brand|templates) /.test(line));
    const user = lines.findIndex((line) => line.startsWith("USER "));
    const opened = lines.findIndex((line) => /^RUN find \/app .*-exec chmod a\+rX \{\} \+$/.test(line));
    expect(lastCopy).toBeGreaterThan(0);
    expect(opened).toBeGreaterThan(lastCopy);
    expect(opened).toBeLessThan(user);
  });

  it("no file of the kit names a private path, a host or a key", () => {
    for (const { file, text } of [
      ...readdirSync(path.join(root, "deploy"), { recursive: true, encoding: "utf8" })
        .filter((file) => !file.startsWith("tests") && !file.includes("node_modules"))
        .flatMap((file) => {
          try {
            return [{ file, text: read(path.join("deploy", file)) }];
          } catch {
            return [];
          }
        }),
    ]) {
      // Shapes only: the test itself names nothing of anyone's server.
      expect(text, file).not.toMatch(
        /sk-ant-|AIza[0-9A-Za-z_-]{20}|\b\d{8,10}:[A-Za-z0-9_-]{35}\b|AKIA[0-9A-Z]{16}/,
      );
      expect(text, file).not.toMatch(/(^|[\s"'=:])\/(srv|home|root|var\/www)\//m);
      const addresses = [...text.matchAll(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g)].map((match) => match[0]);
      expect(
        addresses.filter((address) => !["127.0.0.1", "0.0.0.0"].includes(address)),
        file,
      ).toEqual([]);
    }
  });

  it("the smoke run's overlay names the stand-ins' machine to the bot, and to the bot alone", () => {
    const smoke = parse(read("deploy/smoke/compose.smoke.yml")) as { services: Record<string, unknown> };
    expect(smoke).toEqual({ services: { bot: { extra_hosts: ["standins:host-gateway"] } } });
  });
});
