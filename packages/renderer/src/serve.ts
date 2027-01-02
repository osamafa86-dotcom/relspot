import { readFileSync } from "node:fs";
import path from "node:path";
import { buildVersion } from "@relspot/core";
import { BrandError } from "./brand.ts";
import { ConfigError, loadRendererConfig } from "./config.ts";
import { createLocalRenderer } from "./port.ts";
import { startRendererServer } from "./server.ts";

// The renderer as a service of its own: `node packages/renderer/src/serve.ts`.
// With --check it asks the service on this machine whether it answers, for a health check.

const env = process.env;
const say = (level: "info" | "warn" | "error", msg: string, fields: object = {}): void => {
  const out = level === "info" ? process.stdout : process.stderr;
  out.write(`${JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields })}\n`);
};
const setting = (name: string): string | undefined => {
  const value = env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
};

function listenPort(): number {
  const raw = setting("RELSPOT_RENDERER_PORT") ?? "8080";
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`RELSPOT_RENDERER_PORT must be a port number, got "${raw}"`);
  }
  return port;
}

async function check(): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${listenPort()}/healthz`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`the renderer answered ${response.status}`);
}

async function serve(): Promise<void> {
  const dataDir = setting("RELSPOT_DATA_DIR");
  if (dataDir === undefined) throw new ConfigError("RELSPOT_DATA_DIR is not set");
  const port = listenPort();
  const version = buildVersion(
    (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string })
      .version,
    env,
  );
  const service = await createLocalRenderer(loadRendererConfig(env));
  for (const problem of service.problems) say("warn", "a template folder could not be loaded", { problem });
  const server = await startRendererServer({
    service,
    dataDir: path.resolve(dataDir),
    version,
    host: setting("RELSPOT_RENDERER_HOST") ?? "0.0.0.0",
    port,
  });
  say("info", "the renderer is listening", {
    url: server.url,
    version,
    concurrency: service.concurrency,
    templates: service.templates().length,
  });

  let asked = false;
  // The renders in hand are finished first; whoever stops the service decides how long that may take.
  const end = (): void => {
    if (asked) return;
    asked = true;
    void (async () => {
      await server.idle();
      await server.close();
      await service.close();
      process.exit(0);
    })().catch((error: unknown) => {
      say("error", "the renderer could not be stopped cleanly", { error: String(error) });
      process.exit(1);
    });
  };
  process.on("SIGTERM", end);
  process.on("SIGINT", end);
}

(process.argv.includes("--check") ? check() : serve()).catch((error: unknown) => {
  if (error instanceof ConfigError || error instanceof BrandError) process.stderr.write(`${error.message}\n`);
  else if (process.argv.includes("--check"))
    process.stderr.write(`the renderer does not answer: ${String(error)}\n`);
  else
    say("error", "the renderer could not start", {
      error: error instanceof Error ? error.message : String(error),
    });
  process.exit(1);
});
