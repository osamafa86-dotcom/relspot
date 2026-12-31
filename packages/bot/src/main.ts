import path from "node:path";
import { pathToFileURL } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import {
  BrandError,
  ConfigError,
  connectRenderer,
  createLocalRenderer,
  loadRendererConfig,
  type RendererService,
} from "@relspot/renderer";
import { type App, createApp } from "./app.ts";
import { createS3Archive } from "./archive.ts";
import { createClaude } from "./claude/client.ts";
import { systemClock } from "./clock.ts";
import { BotConfigError, loadBotConfig } from "./config.ts";
import { createGemini } from "./gemini/client.ts";
import { createLogger, envSecrets } from "./log.ts";
import { Store } from "./store/store.ts";
import { localRendererEnv } from "./team-templates.ts";
import { VERSION } from "./version.ts";
import { createTranscriber } from "./voice.ts";

/**
 * Starts the bot from the environment's settings and resolves once it listens. The
 * settings are read first: with one missing or wrong, nothing is opened and nothing starts.
 * The secrets come from the environment only, and the log masks them wherever they appear.
 */
export async function run(env: NodeJS.ProcessEnv): Promise<App> {
  // Every setting is read before anything is opened. How many renders run at once is the
  // renderer's to say, so the settings are read again once the renderer is there.
  const named = loadBotConfig(env, { renderConcurrency: 1 });
  // The renderer inside this process reads the team's templates from the bot's data folder.
  const rendererConfig =
    named.rendererUrl === undefined ? loadRendererConfig(localRendererEnv(env, named.dataDir)) : undefined;
  const log = createLogger({ secrets: [named.token, ...envSecrets(env)] });

  // A renderer service draws in a container of its own: no browser is started here.
  const renderer: RendererService =
    rendererConfig === undefined
      ? await connectRenderer({
          url: named.rendererUrl as string,
          version: VERSION,
          snapshotEdge: named.snapshotEdge,
        })
      : await createLocalRenderer(rendererConfig, { snapshotEdge: named.snapshotEdge });
  const config = loadBotConfig(env, { renderConcurrency: renderer.concurrency });
  for (const problem of renderer.problems) log.warn("a template folder could not be loaded", { problem });
  let store: Store;
  try {
    store = new Store(path.join(config.dataDir, "relspot.db"));
  } catch (error) {
    await renderer.close();
    throw error;
  }
  const voiceKey = (env.ELEVENLABS_API_KEY ?? "").trim();
  const app = createApp({
    config,
    store,
    log,
    clock: systemClock,
    claude:
      config.ai === "gemini"
        ? createGemini({
            apiKey: (env.GEMINI_API_KEY ?? "").trim(),
            settings: config.gemini,
            design: config.design,
            chat: config.chat,
          })
        : // Claude's client finds its credential in the environment itself.
          createClaude({
            client: new Anthropic(),
            settings: config.claude,
            design: config.design,
            chat: config.chat,
          }),
    renderer,
    ...(config.archive === undefined ? {} : { archive: createS3Archive(config.archive) }),
    // Without the service's key the bot tells whoever sends a voice message that voice is not set up.
    ...(voiceKey === ""
      ? {}
      : { transcriber: createTranscriber({ apiKey: voiceKey, settings: config.voice }) }),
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
  // Whatever ends the process is said through the mask: an error from Telegram carries the
  // address it was sent to, and the token is part of that address.
  const log = createLogger({ secrets: envSecrets(process.env) });
  let app: App | undefined;
  let asked = false;
  let code = 0;
  // The work in hand is finished first; a second signal meanwhile changes nothing.
  const end = (): void => {
    asked = true;
    // Still starting: the start is finished first, then this is called again.
    if (app === undefined) return;
    app.stop().then(
      () => process.exit(code),
      (error: unknown) => {
        log.error("the bot could not be stopped cleanly", { error });
        process.exit(1);
      },
    );
  };
  // Before the start, not after it: a signal that finds no handler ends the process at once,
  // with the database and the browser open.
  process.on("SIGINT", end);
  process.on("SIGTERM", end);
  for (const event of ["uncaughtException", "unhandledRejection"] as const) {
    process.on(event, (error: unknown) => {
      log.error("the bot ended on an error nothing handled", { error });
      process.exit(1);
    });
  }
  try {
    app = await run(process.env);
    // A bot that no longer hears anything ends with a failure: whatever runs it starts it again.
    void app.failed.then(() => {
      code = 1;
      end();
    });
    if (asked) end();
  } catch (error) {
    // A setting that is missing or wrong is said in one line, not as a crash.
    if (error instanceof BotConfigError || error instanceof ConfigError || error instanceof BrandError) {
      console.error(error.message);
    } else {
      log.error("the bot could not start", { error });
    }
    process.exitCode = 1;
  }
}
