import { runAction, seenBy, type TurnContext } from "../../src/chat/actions.ts";
import type { ChatDone } from "../../src/claude/prompts.ts";
import type { ChatAction, ChatAnswer, ChatDo } from "../../src/claude/schemas.ts";
import { createLogger } from "../../src/log.ts";
import type { TestApp } from "./app.ts";
import type { FakeUser } from "./fake-telegram.ts";

const quiet = createLogger({ secrets: [], write: () => {} });

/** What an action of a conversation is carried out with. */
export const actionDeps = (t: TestApp) => ({
  config: t.config,
  store: t.store,
  clock: t.clock,
  renderer: t.renderer,
  log: quiet,
});

/** Carries out one action as the conversation would: for this speaker, in their own chat. */
export function run(
  t: TestApp,
  action: Partial<ChatAction> & { do: ChatDo },
  more: Partial<TurnContext> & { as?: FakeUser } = {},
): Promise<ChatDone> {
  const { as = t.editor, ...turn } = more;
  const seen = seenBy(actionDeps(t), as.id);
  return runAction(
    actionDeps(t),
    {
      ...t.app.intake,
      engine: t.app.engine,
      api: t.app.bot.api,
      workshop: t.app.workshop,
      narration: t.app.narration,
    },
    { jobId: null, text: null, templateId: null, outlets: [], languages: [], look: null, ...action },
    {
      chatId: as.id,
      by: as.id,
      said: "كلام المحرّر",
      rawLength: 12,
      // A page's sample is left to the test, which says what the admin had seen of it.
      shown: seen.shown,
      sounds: seen.sounds,
      hurry: new AbortController().signal,
      ...turn,
    },
  );
}

/** The model's answer to a message: its reply, and what it has the bot do. */
export const say = (reply: string, ...actions: (Partial<ChatAction> & { do: ChatDo })[]): ChatAnswer => ({
  reply,
  actions: actions.map((action) => ({
    jobId: null,
    text: null,
    templateId: null,
    outlets: [],
    languages: [],
    look: null,
    ...action,
  })),
});
