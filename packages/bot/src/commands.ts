import { OWN_TEMPLATE_ID } from "@relspot/core";
import { type Api, type Bot, type Context, InlineKeyboard, InputFile, InputMediaBuilder } from "grammy";
import type { AppDeps } from "./app.ts";
import { keptDraftSchema } from "./claude/schemas.ts";
import type { JobEngine } from "./engine.ts";
import { memberName, placeName } from "./groups.ts";
import { FINISHED, JOB_STATES, type JobState, MOVES, QUEUED } from "./job-states.ts";
import type { Logger } from "./log.ts";
import { B, M } from "./messages.ts";
import type { Workshop } from "./outlets/workshop.ts";
import { type Address, addressOf, answerIn, isGroup, type Place, threadAlone, threadOf } from "./places.ts";
import type { RendererPort } from "./renderer-port.ts";
import type { JobRow } from "./store/store.ts";

/** The commands Telegram offers everyone in its menu. */
export const COMMANDS: { command: string; description: string }[] = (
  ["start", "help", "montage", "templates", "names", "terms", "status", "history", "cancel"] as const
).map((command) => ({ command, description: M.commands[command] }));
/** What a group is offered: the same for its place, and /link. */
export const GROUP_COMMANDS: { command: string; description: string }[] = [
  ...COMMANDS.filter((offered) => offered.command !== "start").map((offered) =>
    offered.command === "history" ? { ...offered, description: M.commands.placeHistory } : offered,
  ),
  { command: "link", description: M.commands.link },
];
/** What the admins are offered: the editors' commands, /outlets, /groups, /users, /deltemplate, /voices, /signature and /ai. */
export const ADMIN_COMMANDS: { command: string; description: string }[] = [
  ...COMMANDS,
  { command: "outlets", description: M.commands.outlets },
  { command: "groups", description: M.commands.groups },
  { command: "users", description: M.commands.users },
  { command: "deltemplate", description: M.commands.deltemplate },
  { command: "voices", description: M.commands.voices },
  { command: "signature", description: M.commands.signature },
  { command: "ai", description: M.commands.ai },
];

/** A job in one of these is under way. */
const RUNNING: readonly JobState[] = JOB_STATES.filter((state) => !FINISHED.includes(state));
/** Of those, the ones that can still be called off: not a delivery that has begun. */
const STOPPABLE: readonly JobState[] = RUNNING.filter((state) => MOVES[state].includes("cancelled"));
/** /status shows this many jobs, /history this many. */
const STATUS_LINES = 30;
const HISTORY_LINES = 10;
/** One Telegram album holds this many pictures. */
const ALBUM = 10;

/**
 * Tells Telegram which commands to offer: the editors' to everyone, /link as well in groups,
 * and the admins' in each admin's own chat. The menu is a convenience: the bot starts without it.
 */
export async function publishCommands(api: Api, adminIds: number[], log: Logger): Promise<void> {
  try {
    await api.setMyCommands(COMMANDS);
  } catch (error) {
    log.warn("the command menu could not be set", { error });
  }
  try {
    await api.setMyCommands(GROUP_COMMANDS, { scope: { type: "all_group_chats" } });
  } catch (error) {
    log.warn("the command menu could not be set for groups", { error });
  }
  for (const adminId of adminIds) {
    try {
      await api.setMyCommands(ADMIN_COMMANDS, { scope: { type: "chat", chat_id: adminId } });
    } catch (error) {
      // An admin who has not opened the bot yet has no chat to set it in.
      log.warn("the command menu could not be set for an admin", { adminId, error });
    }
  }
}

/**
 * Shows the chat every template with its picture: those the bot ships with first, then
 * those the team saved. Gives how many there are; none is said in words.
 */
export async function sendTemplates(
  api: Api,
  chatId: number,
  renderer: RendererPort,
  address: Address = {},
): Promise<number> {
  // Only the first of the messages answers the one that asked.
  let next = address;
  const place = (): Address => {
    const here = next;
    next = threadAlone(address);
    return here;
  };
  const listed = renderer.templates();
  const templates = [...listed.filter((t) => t.builtin), ...listed.filter((t) => !t.builtin)];
  if (templates.length === 0) {
    await api.sendMessage(chatId, M.noTemplates, place());
    return 0;
  }
  const caption = (t: (typeof templates)[number]): string =>
    M.templateCaption(t.manifest.name, t.manifest.description, !t.builtin);
  const pictured = templates.filter((t) => t.previewFile !== undefined);
  for (let at = 0; at < pictured.length; at += ALBUM) {
    const group = pictured.slice(at, at + ALBUM);
    const [only] = group;
    if (group.length === 1 && only !== undefined) {
      await api.sendPhoto(chatId, new InputFile(only.previewFile as string), {
        ...place(),
        caption: caption(only),
      });
    } else {
      await api.sendMediaGroup(
        chatId,
        group.map((t) =>
          InputMediaBuilder.photo(new InputFile(t.previewFile as string), { caption: caption(t) }),
        ),
        place(),
      );
    }
  }
  const plain = templates.filter((t) => t.previewFile === undefined);
  if (plain.length > 0) await api.sendMessage(chatId, plain.map(caption).join("\n\n"), place());
  return templates.length;
}

/** The editors' commands. Registered after the gate, so only the allowed reach them. */
/** `pages` is where an admin adds a page to the team's: /cancel gives that up as well. */
export function registerCommands(
  bot: Bot,
  deps: AppDeps,
  engine: JobEngine,
  pages: () => Pick<Workshop, "live" | "cancel">,
): void {
  const { store, config, renderer } = deps;
  const isAdmin = (id: number): boolean => config.adminIds.includes(id);
  const day = new Intl.DateTimeFormat("en-GB", {
    timeZone: config.timeZone,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });

  /** The place a command speaks of: in a group, that group or topic; alone with the bot, none. */
  const placeOf = (ctx: Context): Place | undefined =>
    ctx.chat !== undefined && isGroup(ctx.chat.id)
      ? { chatId: ctx.chat.id, threadId: threadOf(ctx.msg) }
      : undefined;
  /** In a private list, the group a request was made in. */
  const groupIn = (place: Place | undefined, job: JobRow): { group?: string } =>
    place === undefined && isGroup(job.chatId) ? { group: placeName(store, job) } : {};

  bot.command("templates", async (ctx) => {
    await sendTemplates(
      ctx.api,
      ctx.chat.id,
      renderer,
      addressOf({
        chatId: ctx.chat.id,
        threadId: threadOf(ctx.msg),
        replyTo: ctx.msg?.message_id ?? null,
      }),
    );
  });

  bot.command("status", async (ctx) => {
    if (!ctx.from) return;
    const place = placeOf(ctx);
    const admin = isAdmin(ctx.from.id);
    // A group sees its own work, and nobody there sees more. Alone with the bot, an admin
    // watches the whole team's work; an editor, their own.
    const whose = place !== undefined ? { place } : admin ? {} : { ownerId: ctx.from.id };
    const running = store.listJobs({ states: RUNNING, ...whose }).sort((a, b) => a.id - b.id);
    if (running.length === 0) {
      await answerIn(ctx, M.noRunning);
      return;
    }
    const ownerOf = (job: JobRow): string =>
      place !== undefined
        ? memberName(store, job.ownerId)
        : (store.getUser(job.ownerId)?.name ??
          (isGroup(job.chatId) ? memberName(store, job.ownerId) : String(job.ownerId)));
    const lines = running.slice(0, STATUS_LINES).map((job) =>
      M.statusLine({
        jobId: job.id,
        state: job.state,
        ...(QUEUED.includes(job.state) ? { place: store.queuedAhead(job.id) + 1 } : {}),
        ...(place !== undefined || admin ? { owner: ownerOf(job) } : {}),
        ...groupIn(place, job),
      }),
    );
    const hidden = running.length - lines.length;
    await answerIn(ctx, [M.statusHead, ...lines, ...(hidden > 0 ? [M.andMore(hidden)] : [])].join("\n"));
  });

  bot.command("history", async (ctx) => {
    if (!ctx.from) return;
    const place = placeOf(ctx);
    const whose = place === undefined ? { ownerId: ctx.from.id } : { place };
    const jobs = store.listJobs({ ...whose, limit: HISTORY_LINES });
    if (jobs.length === 0) {
      await answerIn(ctx, M.noHistory);
      return;
    }
    const names = new Map(renderer.templates().map((t) => [t.manifest.id, t.manifest.name]));
    const templateOf = (job: JobRow): string | undefined => {
      const id = keptDraftSchema.safeParse(job.draft).data?.templateId;
      if (id === null || id === undefined) return undefined;
      // A style of the request's own has no name of the team's; a template that is no longer there has none at all.
      return id === OWN_TEMPLATE_ID ? M.ownStyle : (names.get(id) ?? M.templateGone);
    };
    const keyboard = new InlineKeyboard();
    let offers = 0;
    for (const job of jobs) {
      if (!engine.reopenable(job)) continue;
      keyboard.text(M.reopenButton(job.id), `j:${job.id}:reopen`).row();
      offers++;
    }
    const lines = jobs.map((job) => {
      const template = templateOf(job);
      return M.historyLine({
        jobId: job.id,
        state: job.state,
        date: day.format(job.createdAt),
        ...(template === undefined ? {} : { template }),
        ...(place === undefined ? {} : { owner: memberName(store, job.ownerId) }),
        ...groupIn(place, job),
      });
    });
    const head = place === undefined ? M.historyHead : M.placeHistoryHead;
    await answerIn(ctx, [head, ...lines].join("\n"), offers > 0 ? { reply_markup: keyboard } : {});
  });

  bot.command("cancel", async (ctx) => {
    if (!ctx.from) return;
    const by = ctx.from.id;
    const place = placeOf(ctx);
    const mine = store
      .listJobs({ ownerId: by, states: STOPPABLE, ...(place === undefined ? {} : { place }) })
      .sort((a, b) => a.id - b.id);
    const [only] = mine;
    // A page an admin is adding can be meant as well.
    const page = place === undefined && pages().live(by) !== undefined;
    if (only === undefined) {
      if (!page || !(await pages().cancel(by))) await answerIn(ctx, M.nothingToCancel);
      return;
    }
    if (mine.length > 1 || page) {
      const keyboard = new InlineKeyboard();
      for (const job of mine) keyboard.text(M.cancelButton(job.id), `j:${job.id}:cancel`).row();
      if (page) keyboard.text(B.cancelOutlet, "o:cancel");
      await answerIn(ctx, M.chooseCancel, { reply_markup: keyboard });
      return;
    }
    // A job without a card gets a new message from the engine saying so: one in a chat is enough.
    const saidHere = only.receiptMessageId === null && only.chatId === ctx.chat.id;
    if (!(await engine.cancel(only.id, by))) await answerIn(ctx, M.nothingToCancel);
    else if (!saidHere) await answerIn(ctx, M.cancelled(only.id));
  });
}
