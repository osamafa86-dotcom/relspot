import path from "node:path";
import { onTestFinished } from "vitest";
import { type App, createApp } from "../../src/app.ts";
import type { Archive } from "../../src/archive.ts";
import type { ClaudePort } from "../../src/claude/client.ts";
import { type BotConfig, loadBotConfig } from "../../src/config.ts";
import type { Drive } from "../../src/drive.ts";
import { createLogger } from "../../src/log.ts";
import { createSpeaker } from "../../src/narration/speech.ts";
import type { RendererPort } from "../../src/renderer-port.ts";
import { Store } from "../../src/store/store.ts";
import { createTranscriber } from "../../src/voice.ts";
import { FakeClaude } from "./fake-claude.ts";
import { FakeClock } from "./fake-clock.ts";
import { FakeDisk } from "./fake-disk.ts";
import { FakeRenderer } from "./fake-renderer.ts";
import { FakeTelegram, type FakeUser } from "./fake-telegram.ts";
import { tempDir } from "./temp.ts";

export interface TestApp {
  app: App;
  tg: FakeTelegram;
  claude: FakeClaude;
  renderer: FakeRenderer;
  store: Store;
  clock: FakeClock;
  /** The data disk as the bot sees it. */
  disk: FakeDisk;
  config: BotConfig;
  dataDir: string;
  /** Every line the bot logged. */
  logs: string[];
  admin: FakeUser;
  admin2: FakeUser;
  /** Already allowed. */
  editor: FakeUser;
  stranger: FakeUser;
  /** The settings the app was made with, beyond the usual ones. */
  env: Record<string, string>;
  /** The process "died": whatever this app still has in hand is never waited for. */
  drop(): void;
}

/**
 * The whole bot with nothing real around it: a fake Telegram, a fake Claude, a fake
 * renderer, a clock the test moves and a database in memory.
 */
export async function makeApp(
  opts: {
    env?: Record<string, string>;
    claude?: FakeClaude;
    renderer?: FakeRenderer;
    /** A renderer that is not the fake one: the app uses it instead. */
    port?: RendererPort;
    /** A provider that is not the fake one: the app asks it instead. */
    ai?: ClaudePort;
    store?: Store;
    dataDir?: string;
    /** The Telegram and the clock of an earlier app, for a bot that starts again. */
    tg?: FakeTelegram;
    clock?: FakeClock;
    /** The permanent archive, for a bot that has one. */
    archive?: Archive;
    /** Google Drive, for a bot that has a key to it. */
    drive?: Drive;
    /** The key of the speech service, for a bot that understands voice messages and reads aloud. */
    voiceKey?: string;
  } = {},
): Promise<TestApp> {
  const admin: FakeUser = { id: 1001, first_name: "ريم", username: "reem" };
  const admin2: FakeUser = { id: 1002, first_name: "خالد" };
  const editor: FakeUser = { id: 2001, first_name: "سلمى", username: "salma" };
  const stranger: FakeUser = { id: 3001, first_name: "زائر", username: "visitor" };

  const dataDir = opts.dataDir ?? (await tempDir());
  const tg = opts.tg ?? new FakeTelegram({ dir: dataDir });
  const config = loadBotConfig(
    {
      RELSPOT_BOT_TOKEN: tg.token,
      RELSPOT_ADMIN_IDS: `${admin.id},${admin2.id}`,
      RELSPOT_DATA_DIR: dataDir,
      RELSPOT_TIME_ZONE: "UTC",
      // The tests of everything else see the bot as it is without its conversation.
      RELSPOT_CHAT: "off",
      ...opts.env,
    },
    { renderConcurrency: 2 },
  );
  const store = opts.store ?? new Store(":memory:");
  const clock = opts.clock ?? new FakeClock();
  const claude = opts.claude ?? new FakeClaude();
  const renderer = opts.renderer ?? new FakeRenderer();
  // The stand-in reads the team's templates from where the bot lays them out.
  renderer.teamDir ??= path.join(dataDir, "templates");
  const disk = new FakeDisk();
  const logs: string[] = [];
  const log = createLogger({
    secrets: [config.token, ...(opts.voiceKey === undefined ? [] : [opts.voiceKey])],
    write: (line) => logs.push(line),
  });

  const app = createApp({
    config,
    store,
    log,
    clock,
    claude: opts.ai ?? claude,
    renderer: opts.port ?? renderer,
    disk,
    botInfo: tg.botInfo,
    fetch: tg.fetch,
    ...(opts.archive === undefined ? {} : { archive: opts.archive }),
    ...(opts.drive === undefined ? {} : { drive: opts.drive }),
    ...(opts.voiceKey === undefined
      ? {}
      : {
          transcriber: createTranscriber({ apiKey: opts.voiceKey, settings: config.voice }),
          speaker: createSpeaker({ apiKey: opts.voiceKey, settings: config.voice }),
        }),
  });
  tg.attach(app.bot);
  // Work still running when a test ends would write into a folder that is being removed.
  let dropped = false;
  onTestFinished(async () => {
    if (dropped) return;
    await Promise.race([app.settled(), new Promise((resolve) => setTimeout(resolve, 2000))]);
  });

  // The admins have started the bot, as people who set one up have; the editor is in.
  tg.open(admin);
  tg.open(admin2);
  if (store.getUser(editor.id) === undefined) {
    store.upsertUser({ telegramId: editor.id, name: editor.first_name, username: editor.username ?? null });
    store.setUserStatus(editor.id, "allowed", admin.id, clock.now());
  }

  return {
    app,
    tg,
    claude,
    renderer,
    store,
    clock,
    disk,
    config,
    dataDir,
    logs,
    admin,
    admin2,
    editor,
    stranger,
    env: opts.env ?? {},
    drop: () => {
      dropped = true;
    },
  };
}
