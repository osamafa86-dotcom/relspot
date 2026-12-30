import path from "node:path";
import { pathToFileURL } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { BrandError, ConfigError, loadRendererConfig } from "@relspot/renderer";
import { type App, createApp } from "./app.ts";
import { createClaude } from "./claude/client.ts";
import { systemClock } from "./clock.ts";
import { BotConfigError, loadBotConfig } from "./config.ts";
import { createLogger } from "./log.ts";
import { createLocalRenderer } from "./renderer-port.ts";
import { Store } from "./store/store.ts";

/**
 * Starts the bot from the environment's settings and resolves once it listens. The
 * settings are read first: with one missing or wrong, nothing is opened and nothing starts.
 * The secrets come from the environment only, and the log masks them wherever they appear.
 */
export async function run(env: NodeJS.ProcessEnv): Promise<App> {
  const rendererConfig = loadRendererConfig(env);
  const config = loadBotConfig(env, { renderConcurrency: rendererConfig.concurrency });
  const log = createLogger({
    secrets: [config.token, env.ANTHROPIC_API_KEY ?? "", env.ANTHROPIC_AUTH_TOKEN ?? ""],
  });

  const renderer = await createLocalRenderer(rendererConfig, { snapshotEdge: config.snapshotEdge });
  for (const problem of renderer.problems) log.warn("a template folder could not be loaded", { problem });
  let store: Store;
  try {
    store = new Store(path.join(config.dataDir, "relspot.db"));
  } catch (error) {
    await renderer.close();
    throw error;
  }
  const app = createApp({
    config,
    store,
    log,
    clock: systemClock,
    // The client finds its credential in the environment itself.
    claude: createClaude({ client: new Anthropic(), settings: config.claude }),
    renderer,
  });
  try {
    await app.start();
  } catch (error) {
    // Telegram could not be reached, most likely: what was opened is closed again.
    await app.stop();
    throw error;
  }
  return app;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let app: App | undefined;
  let asked = false;
  // The work in hand is finished first; a second signal meanwhile changes nothing.
  const end = (): void => {
    asked = true;
    // Still starting: the start is finished first, then this is called again.
    if (app === undefined) return;
    app.stop().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error(error);
        process.exit(1);
      },
    );
  };
  // Before the start, not after it: a signal that finds no handler ends the process at once,
  // with the database and the browser open.
  process.on("SIGINT", end);
  process.on("SIGTERM", end);
  try {
    app = await run(process.env);
    if (asked) end();
  } catch (error) {
    // A setting that is missing or wrong is said in one line, not as a crash.
    if (error instanceof BotConfigError || error instanceof ConfigError || error instanceof BrandError) {
      console.error(error.message);
      process.exitCode = 1;
    } else {
      throw error;
    }
  }
}
