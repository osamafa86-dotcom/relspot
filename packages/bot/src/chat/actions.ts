import type { Api } from "grammy";
import type { AppDeps } from "../app.ts";
import { ClaudeError } from "../claude/client.ts";
import type { ChatDone } from "../claude/prompts.ts";
import type { ChatAction } from "../claude/schemas.ts";
import { sendTemplates } from "../commands.ts";
import { misfit } from "../draft.ts";
import type { JobEngine, Said } from "../engine.ts";
import { isShared, memberName } from "../groups.ts";
import type { Intake } from "../intake.ts";
import type { JobState } from "../job-states.ts";
import { M } from "../messages.ts";
import { gatheringNotes } from "../montage/gather.ts";
import { saysOnly } from "../narration/check.ts";
import { type NarrationDesk, narrationView } from "../narration/desk.ts";
import { oneSpelling } from "../outlets/names.ts";
import { outletCalled } from "../outlets/which.ts";
import type { Workshop } from "../outlets/workshop.ts";
import { addressOf, isGroup, type Place, threadAlone, whereOf } from "../places.ts";
import type { JobRow, OutletRow, StepUsage } from "../store/store.ts";
import { TEMPLATE_NAME_MAX } from "../team-templates.ts";
import { askDeleteTemplate } from "../template-actions.ts";
import { proposeTerm, sendTerms, TERM_MAX, termSaid, unfitTerm } from "../translation/glossary.ts";
import { languageOf, sameLanguage } from "../translation/stage.ts";
import { languageTag, speaksOfLanguages } from "../translation/wish.ts";
import { pieces } from "./pieces.ts";
import { groupTitle, narrationPhrase, phraseOf } from "./state.ts";

/** What an action is carried out with: the operations the buttons and the commands use. */
export interface ActionOps extends Pick<Intake, "giveText" | "openMontage" | "begin" | "apart"> {
  engine: JobEngine;
  api: Api;
  /** Where a montage gets a voice that reads its text, before it begins. */
  narration: Pick<NarrationDesk, "narrate" | "say" | "approve" | "decline">;
  /** Where an admin adds and changes the pages the team publishes on. */
  workshop?: Workshop;
}

/** Approved, and its finished files not yet with the person. */
const APPROVED: readonly JobState[] = ["final_queued", "rendering_final", "delivering"];

/** On its way to a preview, which in a group nobody has to ask for. */
const ON_THE_WAY: readonly JobState[] = ["understanding", "editing", "preview_queued", "previewing"];

/** Why a turn's waits were ended when the bot itself is stopping, and not because the person wrote again. */
export const STOPPED = "stopped";

/** What a person had before them when they wrote: only that can they have approved. */
export interface Seen {
  /** The previews: request → revision. */
  shown: Map<number, number>;
  /** The sounds that wait to be approved: request → revision. */
  sounds: Map<number, number>;
  /** The sample of a page's identity, by its session's count. */
  sample?: number;
}

/** The message a turn answers, as far as an action needs it. */
export interface TurnContext extends Seen {
  chatId: number;
  /** The topic of a group it was written in. */
  threadId?: number;
  by: number;
  /** The message itself: in a group what is made or shown for it answers it. */
  messageId?: number;
  /** The person's message, word for word. */
  said: string;
  /** Its length as it arrived: a long one may be the first part of a longer text. */
  rawLength: number;
  /** The message that the person's message replies to. */
  repliedTo?: number;
  /** Fires when the chat's next message arrives: a wait ends. */
  hurry: AbortSignal;
  /** Told what the model used for an action that belongs to no request. */
  spent?(usage: StepUsage[]): void;
}

type Deps = Pick<AppDeps, "config" | "store" | "clock" | "renderer" | "log">;

/**
 * The previews this person has before them now: the newest one of each request that waits at
 * its preview. In a group they see those of the place, whoever sent the request.
 */
export function shownPreviews(deps: Pick<AppDeps, "store">, by: number, place?: Place): Map<number, number> {
  const { store } = deps;
  const shown = new Map<number, number>();
  const whose = place !== undefined && isGroup(place.chatId) ? { place } : { ownerId: by };
  for (const job of store.listJobs({ ...whose, states: ["preview_ready"] })) {
    const sent = store.messagesOf(job.id, "preview").some((message) => message.rev === job.specRev);
    if (sent) shown.set(job.id, job.specRev);
  }
  return shown;
}

/** The same of the narrations that were sent to be heard. */
function shownSounds(deps: Pick<AppDeps, "store">, by: number, place?: Place): Map<number, number> {
  const { store } = deps;
  const whose = place !== undefined && isGroup(place.chatId) ? { place } : { ownerId: by };
  return new Map(
    store.listJobs({ ...whose, states: ["collecting", "expired"] }).flatMap(({ id }) => {
      const narration = narrationView(store, id);
      return narration?.open === true && narration.state === "shown" ? [[id, narration.rev] as const] : [];
    }),
  );
}

/** All a person has before them now. */
export function seenBy(deps: Pick<AppDeps, "store">, by: number, place?: Place): Seen {
  const session = place !== undefined && isGroup(place.chatId) ? undefined : deps.store.outletSession(by);
  return {
    shown: shownPreviews(deps, by, place),
    sounds: shownSounds(deps, by, place),
    ...(session?.state === "shown" ? { sample: session.rev } : {}),
  };
}

const WAITS = {
  edit: "a change in words",
  style: "the description of a look",
  name: "a template's name",
  answer: "an answer",
} as const;

const isRefusal = (found: JobRow | Workshop | ChatDone): found is ChatDone => "result" in found;

/**
 * Carries out one action for this speaker, through the operations the buttons use and
 * under their rules: a request is its owner's, and an admin may call a colleague's off or
 * try it again; in a group the requests of the place are everyone's there, and no others are
 * reached from it. It never throws for a refusal: the result says, for the model, what
 * happened and what the chat shows now, or why nothing was done.
 */
export async function runAction(
  deps: Deps,
  ops: ActionOps,
  action: ChatAction,
  turn: TurnContext,
): Promise<ChatDone> {
  try {
    const done = await carryOut(deps, ops, action, turn);
    const job = done.done && done.jobId !== null ? deps.store.getJob(done.jobId) : undefined;
    // From their private chat a person reaches what they sent in a group; it goes on over there.
    return job !== undefined && isGroup(job.chatId) && job.chatId !== turn.chatId
      ? {
          ...done,
          result: `${done.result} This request is in the group «${groupTitle(deps.store, job)}»: what the bot posts about it appears there, not in this chat.`,
        }
      : done;
  } catch (error) {
    deps.log.error("an action of a conversation failed", { do: action.do, jobId: action.jobId, error });
    return {
      do: action.do,
      jobId: action.jobId,
      done: false,
      result:
        "The bot hit an error while doing this, and it may not have been carried out. Say that it did not work; the state shows where things stand.",
    };
  }
}

async function carryOut(
  deps: Deps,
  ops: ActionOps,
  action: ChatAction,
  turn: TurnContext,
): Promise<ChatDone> {
  const { config, store, clock, renderer } = deps;
  const { engine } = ops;
  const inGroup = isGroup(turn.chatId);
  const threadId = turn.threadId ?? 0;
  const where = whereOf({ id: turn.chatId }, threadId, turn.by);
  /** What the bot posts of a request once it is understood: a group is shown the design itself. */
  const comes = (job: Pick<JobRow, "kind" | "chatId">): string =>
    job.kind === "montage" ? "stories" : isGroup(job.chatId) ? "preview" : "proposal";
  const admin = config.adminIds.includes(turn.by);
  const text = action.text?.trim() ?? "";
  const templateId = action.templateId?.trim() ?? "";

  const yes = (result: string, jobId: number | null = action.jobId): ChatDone => ({
    do: action.do,
    jobId,
    done: true,
    result,
  });
  const no = (result: string, jobId: number | null = action.jobId): ChatDone => ({
    do: action.do,
    jobId,
    done: false,
    result,
  });
  /** Where a request stands now, for a refusal. */
  const stands = (jobId: number): string => {
    const job = store.getJob(jobId);
    return job === undefined ? "It is gone." : `Where request #${jobId} stands: ${phraseOf(job)}.`;
  };

  /** The request an action names, when this speaker may do that to it. */
  const owned = (jobId: number | null = action.jobId): JobRow | ChatDone => {
    if (jobId === null) return no("This action needs the number of a request, in `jobId`.");
    const job = store.getJob(jobId);
    if (inGroup) {
      return job !== undefined && job.chatId === turn.chatId && job.threadId === threadId
        ? job
        : no(`There is no request #${jobId} in this group.`, jobId);
    }
    const mine = job?.ownerId === turn.by;
    // A colleague's request is not spoken of to someone who could do nothing with it.
    if (job === undefined || (!mine && !admin)) {
      return no(admin ? `There is no request #${jobId}.` : `This person has no request #${jobId}.`, jobId);
    }
    if (!mine && action.do !== "cancel" && action.do !== "retry") {
      return no(
        `Request #${jobId} is a colleague's. An admin can call it off or try it again (cancel, retry) and nothing else: the rest is its owner's. Nothing was changed.`,
        jobId,
      );
    }
    return job;
  };

  /** Where a narration stands, for a refusal. */
  const heard = (jobId: number): string => {
    const narration = narrationView(store, jobId);
    return narration === undefined ? "" : `Where the narration stands: ${narrationPhrase(narration.state)}.`;
  };

  /** A montage none of whose stories was chosen: there is no video yet that could be changed. */
  const unchosen = (job: JobRow): boolean =>
    job.kind === "montage" && engine.view(store.getJob(job.id) ?? job).montage?.chosen === undefined;

  /** The request once it waits for a person, when it is on its way there; else why it was not waited for. */
  const settled = async (job: JobRow): Promise<JobRow | ChatDone> => {
    if (job.kind === "montage" && store.getJob(job.id)?.state === "understanding") {
      return no(
        `The footage of montage #${job.id} is being read and its stories told, which takes minutes, so this was not waited for and not done. The bot posts the stories when they are ready.`,
      );
    }
    const rested = await engine.rested(job.id, config.chat.waitMs, turn.hurry);
    if (rested !== undefined) return rested;
    const now = store.getJob(job.id);
    if (now === undefined) return no(`There is no request #${job.id} any more.`);
    if (now.state === "designing") {
      return no(
        `A look of its own is being designed for request #${job.id}, which takes minutes, so this was not waited for and not done. \`stop\` gives the design up; otherwise the bot posts the preview when the design is ready.`,
      );
    }
    if (turn.hurry.aborted) {
      const why = turn.hurry.reason === STOPPED ? "The bot was stopped" : "The person wrote again";
      return no(`${why} before request #${job.id} was ready, so this was not done. ${stands(job.id)}`);
    }
    if (config.chat.waitMs <= 0) {
      return no(`Not done yet: request #${job.id} is on its way. ${stands(job.id)}`);
    }
    return no(
      `Request #${job.id} was not ready after ${config.chat.waitMs / 1000} seconds, so this was not done. ${stands(job.id)} It can be asked for again once the bot posts its next message.`,
    );
  };

  /**
   * The same for an action that changes the request. Once a request is approved nothing
   * changes it until its finished files have arrived, and then only by opening it again:
   * waiting for them could only end in a refusal, so the refusal is given at once.
   */
  const changeable = async (job: JobRow): Promise<JobRow | ChatDone> => {
    const now = store.getJob(job.id) ?? job;
    return APPROVED.includes(now.state) ? no(turnedAway("late", now)) : settled(job);
  };

  /** Why a change, in words or in looks, was not taken. */
  const turnedAway = (said: Said, job: JobRow): string => {
    const now = store.getJob(job.id) ?? job;
    switch (said) {
      case "busy":
        return `An earlier change is still being applied to request #${job.id}. ${stands(job.id)}`;
      case "designing":
        return `A look of its own is being designed for request #${job.id}. \`stop\` gives the design up; otherwise wait for its preview.`;
      case "working":
        return now.state === "asking"
          ? `Request #${job.id} asked the person a question and waits for it: pass their answer on with \`answer\`.`
          : `Request #${job.id} is not ready for a change. ${stands(job.id)}`;
      case "late":
        return `Request #${job.id} was approved and its finished files are on their way. It can be changed once they have arrived, by opening it again (reopen).`;
      case "finished":
        return `Request #${job.id} is over. ${stands(job.id)}${
          engine.reopenable(now) ? " It can be opened again with `reopen`, and changed then." : ""
        }`;
      case "unchosen":
        return `Request #${job.id} is a montage, and none of its stories has been chosen yet: there is no video to do this with. The person chooses one (story) first.`;
      default:
        return `Nothing was done for request #${job.id}. ${stands(job.id)}`;
    }
  };

  /** Who else is told of what was done to a request that is not the speaker's. */
  const told = (job: JobRow): string => {
    if (job.ownerId === turn.by) return "";
    return isGroup(job.chatId)
      ? " The bot says in the group who did it."
      : " Its owner's chat says that an admin did it.";
  };

  const templatesLine = (): string =>
    `The templates are: ${renderer
      .templates()
      .map((template) => `${template.manifest.id} (${template.manifest.name})`)
      .join(", ")}.`;

  const outletsLine = (): string => {
    const named = store.outlets().map(({ profile }) => `"${profile.name}"`);
    return named.length === 0 ? "There are no outlets." : `The outlets are: ${named.join(", ")}.`;
  };
  /** The outlets an action names, by any of their names. Empty: it names none. */
  const outletsNamed = (): number[] | ChatDone => {
    const ids = new Set<number>();
    for (const name of action.outlets) {
      const wanted = oneSpelling(name);
      const found = store
        .outlets()
        .find(({ profile }) => [profile.name, ...profile.aliases].some((one) => oneSpelling(one) === wanted));
      if (found === undefined) return no(`There is no outlet "${name}". Nothing was done. ${outletsLine()}`);
      ids.add(found.id);
    }
    return [...ids];
  };

  /** The languages an action names, as the program keeps them. Empty: it names none. */
  const languagesNamed = (): string[] | ChatDone => {
    const tags = new Set<string>();
    for (const named of action.languages) {
      const tag = languageTag(named);
      if (tag === undefined) return no(`"${named}" is the tag of no language. Nothing was done.`);
      tags.add(tag);
    }
    return [...tags];
  };
  /** The page that words without a request are for: the one that was named, the group's, or the only one. */
  const pageOf = (named: readonly number[]): OutletRow | undefined => {
    const all = store.outlets();
    if (named.length > 0) return named.length === 1 ? all.find(({ id }) => id === named[0]) : undefined;
    return (
      (inGroup ? store.outletOf({ chatId: turn.chatId, threadId }) : undefined) ??
      (all.length === 1 ? all[0] : undefined)
    );
  };
  /** Where what answers the person's message goes. */
  const address = addressOf({ chatId: turn.chatId, threadId, replyTo: turn.messageId ?? null });

  /** What an admin's page in the making needs to be worked on, or why this speaker cannot. */
  const workshopOf = (): Workshop | ChatDone => {
    if (!admin) {
      return no(
        "The outlets and their identities are the admins' to add and change. Nothing was done: the person can ask an admin of the bot.",
        null,
      );
    }
    if (inGroup || ops.workshop === undefined) {
      return no(
        "An outlet is added and changed by an admin in their private chat with the bot, not in a group. Nothing was done.",
        null,
      );
    }
    return ops.workshop;
  };
  const noSession = (): ChatDone =>
    no("No outlet is being added or changed in this chat. `outlet_open` begins one.", null);

  /** Whether the person's message replies to one of this request: the bot's, or its material. */
  const answersRequest = (jobId: number): boolean =>
    turn.repliedTo !== undefined &&
    (store.jobOfMessage(turn.chatId, turn.repliedTo)?.jobId ??
      store.jobOfMedia(turn.chatId, turn.repliedTo)) === jobId;

  switch (action.do) {
    case "start": {
      // In a group a colleague's request is named by its number.
      const named = inGroup && action.jobId !== null ? owned() : undefined;
      if (named !== undefined && isRefusal(named)) return named;
      const waiting = named?.state === "collecting" ? named : store.findCollecting(where);
      if (waiting === undefined || (!inGroup && waiting.ownerId !== turn.by)) {
        return no(
          "No request is waiting for its text in this chat. A post made of words alone is begun with `create`.",
        );
      }
      if (action.jobId !== null && action.jobId !== waiting.id) {
        return no(`Request #${action.jobId} is not waiting for its text; request #${waiting.id} is.`);
      }
      if (inGroup && (waiting.ownerId !== turn.by || isShared(turn.by)) && !answersRequest(waiting.id)) {
        // Whether words are meant for someone else's picture is not left to be judged.
        return no(
          `Request #${waiting.id} waits for its text from ${memberName(store, waiting.ownerId)}. Of anyone else it takes a text only as a reply to the bot's question about it or to its picture, and this message is no such reply. Nothing was done. If the text is for that request, ask the person to send it as such a reply; a post of its own is begun with \`create\`.`,
          waiting.id,
        );
      }
      const montage = waiting.kind === "montage";
      const outlets = outletsNamed();
      if (!Array.isArray(outlets)) return outlets;
      if (outlets.length > 0) await engine.chooseOutlets(waiting.id, outlets, turn.by);
      // The whole message, word for word: what the model wrote in `text` is not used.
      if (!(await ops.giveText(where, turn.said, turn.rawLength, inGroup ? waiting.id : undefined))) {
        return no(
          `Request #${waiting.id} takes no text any more: its pictures waited too long. They have to be sent again.`,
          waiting.id,
        );
      }
      if (montage && gatheringNotes(store.getJob(waiting.id) ?? waiting)?.kind === "button") {
        return yes(
          `The message was added to what montage #${waiting.id} is to tell. It goes on gathering files and words, and begins when the person says so (go) or presses its button.`,
          waiting.id,
        );
      }
      return store.getJob(waiting.id)?.state === "collecting"
        ? yes(
            `The message was taken as the text of request #${waiting.id}. The request begins in a moment, once nothing more of it can be coming: the rest of a long message that Telegram split, or of an album.`,
            waiting.id,
          )
        : yes(
            `Request #${waiting.id} began with the person's message as its text, word for word. The bot is preparing its ${comes(waiting)} and posts it.`,
            waiting.id,
          );
    }

    case "create": {
      const outlets = outletsNamed();
      if (!Array.isArray(outlets)) return outlets;
      const languages = languagesNamed();
      if (!Array.isArray(languages)) return languages;
      const made = await engine.fromText(
        turn.by,
        where,
        text,
        templateId === "" ? undefined : templateId,
        inGroup ? turn.messageId : undefined,
        outlets,
        languages,
      );
      // Nobody named a template: the one that does not do is the group's.
      const groups = inGroup && templateId === "";
      switch (made) {
        case "empty":
          return no("`text` must hold the post's content, as the person gave it.", null);
        case "no_template":
          if (groups) {
            return no(
              `The style of this group was deleted since the group was linked to it. Nothing was made. An admin of the bot chooses another with the /link command; until then a template can be named. ${templatesLine()}`,
              null,
            );
          }
          return no(`There is no template "${templateId}". ${templatesLine()}`, null);
        case "needs_picture":
          return no(
            `${groups ? "The style of this group" : `The template "${templateId}"`} cannot do without a picture: the person sends a picture or a clip first, or another template is used (one whose needsPicture is false).`,
            null,
          );
        case "no_room":
          return no("The bot's disk has no room for a new request right now. Nothing was made.", null);
        default:
          return yes(
            `Request #${made} was made from the text. The bot posted that it is working on it, and posts its ${inGroup ? "preview next, by itself" : "proposal next"}.`,
            made,
          );
      }
    }

    case "montage": {
      const outlets = outletsNamed();
      if (!Array.isArray(outlets)) return outlets;
      if (action.languages.length > 0 && !speaksOfLanguages(text)) {
        return no(
          "Nothing was opened. The program reads the language a montage is wanted in from `text`: put it there in the person's own words, and leave `languages` empty.",
          null,
        );
      }
      const opened = await ops.openMontage(where, {
        ...(text === "" ? {} : { words: text }),
        ...(inGroup && turn.messageId !== undefined ? { messageId: turn.messageId } : {}),
      });
      if (typeof opened !== "number") {
        return no("The bot's disk has no room for a new request right now. Nothing was opened.", null);
      }
      if (outlets.length > 0) await engine.chooseOutlets(opened, outlets, turn.by);
      return yes(
        `Montage #${opened} is open, and the bot posts a card that counts what it has. The person now sends what it is made of, and says what it is to tell; it begins when they say so (go) or press the card's button.`,
        opened,
      );
    }

    case "story": {
      const job = owned();
      if (isRefusal(job)) return job;
      const ready = await changeable(job);
      if (isRefusal(ready)) return ready;
      const { montage } = engine.view(ready);
      const count = montage?.stories.length ?? 0;
      if (count === 0) return no(`Request #${job.id} has no stories to choose from. ${stands(job.id)}`);
      const story = /^[1-9]$/.test(text) ? Number(text) : 0;
      if (story < 1 || story > count) {
        return no(`\`text\` must be the number of one of the stories of montage #${job.id}: 1 to ${count}.`);
      }
      if (ready.state === "preview_ready" && montage?.chosen === story) {
        return no(`Story ${story} is the one the preview of montage #${job.id} shows already.`);
      }
      return (await engine.chooseStory(job.id, story, turn.by))
        ? yes(
            `The video of montage #${job.id} is being put together from story ${story}. The bot posts its preview when it is ready.`,
          )
        : no(`Story ${story} of montage #${job.id} could not be chosen. ${stands(job.id)}`);
    }

    case "stories": {
      const job = owned();
      if (isRefusal(job)) return job;
      const ready = await changeable(job);
      if (isRefusal(ready)) return ready;
      return (await engine.otherStory(job.id, turn.by))
        ? yes(`The bot shows the stories of montage #${job.id} again, and waits for a choice.`)
        : no(`Request #${job.id} has no preview with other stories to go back to. ${stands(job.id)}`);
    }

    case "apart": {
      const job = owned();
      if (isRefusal(job)) return job;
      if (await ops.apart(job.id)) {
        return yes(
          `Request #${job.id} makes a video of each clip now, and no montage of them. ${stands(job.id)}`,
        );
      }
      return (await engine.separate(job.id, turn.by))
        ? yes(
            `Request #${job.id} is being made anew with a video of each clip, and no montage of them. The bot posts its ${comes({ ...job, kind: "post" })}.`,
          )
        : no(
            `Request #${job.id} cannot be made into a video of each clip: that takes a montage of two to ten clips and pictures sent in the chat, none of whose stories is chosen yet. ${stands(job.id)}`,
          );
    }

    case "go": {
      const job = owned();
      if (isRefusal(job)) return job;
      if (job.kind === "montage") {
        if (job.state === "understanding") {
          return yes(`Nothing had to be done for this: montage #${job.id} has begun. ${stands(job.id)}`);
        }
        const gathers = job.state === "collecting" || job.state === "expired";
        switch (gathers ? await ops.begin(job.id, turn.by) : "gone") {
          case "begun":
            return yes(
              `Montage #${job.id} begins. Its footage is read first, which takes minutes; the bot then posts its stories for the person to choose from.`,
            );
          case "voice":
            return no(
              `Montage #${job.id} does not begin before its narration is approved (approve) or given up (no_voice). ${heard(job.id)}`,
            );
          case "empty":
            return no(`Montage #${job.id} has no clip and no picture yet: there is nothing to begin with.`);
          default:
            return no(
              job.state === "proposed"
                ? `The stories of montage #${job.id} wait for a choice: its video is made once the person says which one (story).`
                : `There is nothing to begin for montage #${job.id}. ${stands(job.id)}`,
            );
        }
      }
      if (isGroup(job.chatId) && ON_THE_WAY.includes(job.state)) {
        return yes(
          `Nothing had to be done for this: in a group the preview of request #${job.id} is drawn and posted by itself, and it is on its way.`,
        );
      }
      const ready = await changeable(job);
      if (isRefusal(ready)) return ready;
      return (await engine.go(job.id, turn.by))
        ? yes(`The preview of request #${job.id} is being drawn. The bot posts it when it is ready.`)
        : no(`Request #${job.id} has no proposal waiting to be drawn. ${stands(job.id)}`);
    }

    case "narrate": {
      const job = owned();
      if (isRefusal(job)) return job;
      if (job.state !== "collecting" && job.state !== "expired") {
        return no(
          `A narration is made before a montage begins, and request #${job.id} is past that. ${stands(job.id)} For a video with one, the person opens a new montage and asks for the voice in its text.`,
        );
      }
      const before = narrationView(store, job.id);
      // What is read aloud in somebody's voice is the team's text, word for word.
      if (text !== "" && !saysOnly(text, [turn.said, job.editorText, before?.script ?? ""].join("\n"))) {
        return no(
          `\`text\` holds words that are neither in the person's message nor in the text of request #${job.id}. A narration reads the team's own words: pass them on as they are written, or ask the person for the text. Nothing was done.`,
        );
      }
      return (await ops.narration.narrate(job.id, { voiceIn: turn.said, script: text }, turn.by)) === "gone"
        ? no(`Request #${job.id} takes no narration now. ${stands(job.id)}`)
        : yes(
            `The narration of montage #${job.id} is being made. The bot sends the sound to be heard and approved, or asks for what it lacks: whose voice, the text, or how a name is said.`,
          );
    }

    case "say": {
      const job = owned();
      if (isRefusal(job)) return job;
      const spaced = (words: string): string => words.replace(/\s+/g, " ").trim();
      // How a name is said comes from a person: marks that the model put there are a guess.
      const own = text.split(/[\n،,]+/).every((part) => spaced(turn.said).includes(spaced(part)));
      if (text === "" || !own) {
        return no(
          "`text` must hold the names exactly as the person wrote them in this message, with their vowel marks. Never put marks on a name yourself: when they wrote it without marks or described its sound, ask them to write it with its marks.",
        );
      }
      switch (await ops.narration.say(job.id, text, turn.by)) {
        case "kept":
          return yes(
            `The pronunciation was kept for the whole team, and the bot said so. The narration of montage #${job.id} is made again with it.`,
          );
        case "unclear":
          return no(
            "A name was not clear or is not in the text. The bot has told the person which, and why.",
          );
        case "none":
          return no(
            "These are no names with their vowel marks. Ask the person to write the name with its marks.",
          );
        default:
          return no(`No narration of request #${job.id} is being made now. ${stands(job.id)}`);
      }
    }

    case "no_voice": {
      const job = owned();
      if (isRefusal(job)) return job;
      switch (await ops.narration.decline(job.id, turn.by)) {
        case "begun":
          return yes(`Montage #${job.id} goes on without a narration, and begins now.`);
        case "empty":
          return yes(
            `The narration of montage #${job.id} was given up. The montage has no clip and no picture yet, and goes on waiting for them.`,
          );
        default:
          return no(`Request #${job.id} has no narration to give up. ${stands(job.id)}`);
      }
    }

    case "approve": {
      const job = owned();
      if (isRefusal(job)) return job;
      const narration = narrationView(store, job.id);
      if (narration?.open === true) {
        const sound = turn.sounds.get(job.id);
        const said = sound === undefined ? "stale" : await ops.narration.approve(job.id, sound, turn.by);
        switch (said) {
          case "begun":
            return yes(
              `The narration of montage #${job.id} is approved, and the montage begins. Its footage is read first, which takes minutes; the bot then posts its stories.`,
            );
          case "empty":
            return yes(
              `The narration of montage #${job.id} is approved. The montage has no clip and no picture yet, and begins once it has one and the person says so.`,
            );
          default:
            return no(
              narration.state === "shown"
                ? `The sound of montage #${job.id} that waits now was sent after the person wrote. Ask them to listen to it and say so.`
                : `There is no sound of montage #${job.id} to approve now. ${heard(job.id)}`,
            );
        }
      }
      // Never waited for: only what the person had seen when they wrote can be approved.
      const rev = turn.shown.get(job.id);
      if (rev === undefined) {
        return no(
          store.getJob(job.id)?.state === "preview_ready"
            ? `The preview of request #${job.id} appeared after the person wrote, so they cannot have approved it. Ask them to look at it and say so.`
            : `Request #${job.id} has no preview to approve. ${stands(job.id)}`,
        );
      }
      // The button under an older preview approves nothing, and neither does a reply to it.
      // Messages are numbered chat by chat: a request of a group has none of a private chat's.
      const answered =
        job.chatId === turn.chatId
          ? [...store.messagesOf(job.id, "preview"), ...store.messagesOf(job.id, "still")].find(
              (message) => message.messageId === turn.repliedTo,
            )
          : undefined;
      if (answered !== undefined && answered.rev !== rev) {
        return no(
          `The person replied to an older preview of request #${job.id}; a newer one has replaced it, and only the newest can be approved. Nothing was approved. Ask whether they mean the newest preview; if they want the older design back, that is a change (edit).`,
        );
      }
      switch (await engine.approve(job.id, rev, turn.by)) {
        case "queued":
          return yes(
            `Request #${job.id} is approved. The finished files are being made; the bot sends them, with a text for each platform.`,
          );
        case "stale":
          return no(
            `A newer preview of request #${job.id} replaced the one the person had seen when they wrote. Ask them to look at the new one and say so.`,
          );
        default:
          return no(`Request #${job.id} is no longer at a preview. ${stands(job.id)}`);
      }
    }

    case "edit": {
      const job = owned();
      if (isRefusal(job)) return job;
      if (text === "") return no("`text` must hold the change, in the person's words.");
      const ready = await changeable(job);
      if (isRefusal(ready)) return ready;
      const anew = unchosen(ready);
      const said = await engine.requestEdit(job.id, text, turn.by);
      if (said === "started" && anew) {
        return yes(
          `The stories of montage #${job.id} are being told anew with what the person said. The bot posts them again for a choice.`,
        );
      }
      return said === "started"
        ? yes(
            `The change is being applied to request #${job.id}. The bot shows the result when it is done: a new proposal, or a new preview.`,
          )
        : no(turnedAway(said, job));
    }

    case "answer": {
      const job = owned();
      if (isRefusal(job)) return job;
      if (text === "") return no("`text` must hold the person's answer.");
      return (await engine.answer(job.id, text, turn.by))
        ? yes(
            `The answer was passed on to request #${job.id}. The bot is preparing its ${comes(job)} and posts it.`,
          )
        : no(`Request #${job.id} is not waiting for an answer. ${stands(job.id)}`);
    }

    case "template": {
      const job = owned();
      if (isRefusal(job)) return job;
      if (templateId === "") return no("`templateId` must name the template.");
      const chosen = renderer.templates().find((template) => template.manifest.id === templateId);
      if (chosen === undefined) return no(`There is no template "${templateId}". ${templatesLine()}`);
      const ready = await changeable(job);
      if (isRefusal(ready)) return ready;
      if (unchosen(ready)) return no(turnedAway("unchosen", ready));
      const wrong = misfit(
        chosen.manifest,
        // All that came for a montage is one video by now.
        job.kind === "montage" ? ["video"] : store.listMedia(job.id).map((item) => item.kind),
        job.wish?.subtitles === true,
      );
      if (wrong === "needs_subtitles") {
        return no(
          `The template "${templateId}" is for clips with subtitles, and request #${job.id} asks for none.`,
        );
      }
      if (wrong === "no_subtitles") {
        return no(`The template "${templateId}" shows no subtitles, and request #${job.id} has them.`);
      }
      if (wrong === "needs_picture") {
        return no(
          `Request #${job.id} has no picture, and the template "${templateId}" cannot do without one.`,
        );
      }
      if (wrong !== undefined) {
        return no(
          `Request #${job.id} has a ${wrong === "no_place_for_picture" ? "picture" : "clip"}, and the template "${templateId}" has no place for one.`,
        );
      }
      return (await engine.chooseTemplate(job.id, templateId, turn.by))
        ? yes(
            `Request #${job.id} is being made again in the template "${chosen.manifest.name}". The bot posts the new ${job.kind === "montage" ? "preview" : comes(job)}.`,
          )
        : no(`Another template cannot be chosen for request #${job.id} now. ${stands(job.id)}`);
    }

    case "style": {
      const job = owned();
      if (isRefusal(job)) return job;
      const ready = await changeable(job);
      if (isRefusal(ready)) return ready;
      if (unchosen(ready)) return no(turnedAway("unchosen", ready));
      if (text === "") {
        return (await engine.askStyle(job.id, turn.by))
          ? yes(
              `The bot asked the person to describe the look they want for request #${job.id}, in words or with a reference picture. Their next message is taken as that description.`,
            )
          : no(`A look cannot be designed for request #${job.id} now. ${stands(job.id)}`);
      }
      const said = await engine.requestStyle(job.id, { words: text }, turn.by);
      return said === "started"
        ? yes(
            `A look of its own is being designed for request #${job.id}. This takes a few minutes: the bot shows a button that stops it meanwhile, and posts the preview when the design is ready.`,
          )
        : no(turnedAway(said, job));
    }

    case "stop": {
      const job = owned();
      if (isRefusal(job)) return job;
      return (await engine.stopDesign(job.id, turn.by))
        ? yes(
            `The design was given up. Request #${job.id} goes back to where it was before the look was asked for.`,
          )
        : no(`No design is being made for request #${job.id}. ${stands(job.id)}`);
    }

    case "save": {
      const job = owned();
      if (isRefusal(job)) return job;
      const ready = await settled(job);
      if (isRefusal(ready)) return ready;
      const noLook = `Request #${job.id} has no look of its own waiting to be saved: only a delivered request whose design was made for it alone can become a template. ${stands(job.id)}`;
      if (text === "") {
        return (await engine.askTemplateName(job.id, turn.by))
          ? yes(`The bot asked the person for the template's name. Their next message is taken as the name.`)
          : no(noLook);
      }
      switch (await engine.nameTemplate(job.id, text, turn.by)) {
        case "saved":
          return yes(
            `The look of request #${job.id} is now a template of the team, named "${text}". The bot said so in the chat.`,
          );
        case "empty":
          return no("`text` must hold the template's name.");
        case "long":
          return no(`The name is too long: a template's name has at most ${TEMPLATE_NAME_MAX} characters.`);
        case "taken":
          return no("A template already has that name. Another name is needed.");
        case "failed":
          return no(
            "The look could not be saved as a template; the bot said so in the chat. It can be tried again.",
          );
        default:
          return no(noLook);
      }
    }

    case "cancel": {
      const job = owned();
      if (isRefusal(job)) return job;
      if (!(await engine.cancel(job.id, turn.by))) {
        return no(`Request #${job.id} cannot be called off any more. ${stands(job.id)}`);
      }
      const now = store.getJob(job.id);
      const again =
        now !== undefined && engine.reopenable(now)
          ? "It can be opened again (reopen) for as long as its files are kept."
          : "It cannot be opened again: the material would have to be sent anew.";
      return yes(`Request #${job.id} was called off.${told(job)} ${again}`);
    }

    case "retry": {
      const job = owned();
      if (isRefusal(job)) return job;
      const outcome = await engine.retry(job.id, turn.by);
      if (outcome === true) {
        return yes(`Request #${job.id} is being tried again from where it failed.${told(job)}`);
      }
      if (outcome === "media_gone") {
        return no(
          `The files of request #${job.id} were deleted since it failed, so it cannot be tried again. The material has to be sent anew.`,
        );
      }
      return no(
        store.getJob(job.id)?.state === "failed"
          ? `Request #${job.id} failed where a new try does not start it again. It can be called off, or opened again when the state says so.`
          : `Request #${job.id} did not fail. ${stands(job.id)}`,
      );
    }

    case "reopen": {
      const job = owned();
      if (isRefusal(job)) return job;
      switch (await engine.reopen(job.id, turn.by)) {
        case "queued":
          return yes(
            `Request #${job.id} is open again. Its preview is being drawn; it can then be changed or approved.`,
          );
        case "fetching":
          return yes(
            `The files of request #${job.id} are being brought back from the archive. The bot says so in the chat, and opens the request when they are here.`,
          );
        case "media_gone":
          return no(
            `The files of request #${job.id} were deleted, so it cannot be opened again. The material has to be sent anew.`,
          );
        case "template_gone":
          return no(
            `The template request #${job.id} was made in was deleted since, so it cannot be opened again.`,
          );
        default:
          return no(`Request #${job.id} is not finished, or has no design to open again. ${stands(job.id)}`);
      }
    }

    case "withdraw": {
      const awaited = store.awaiting(where, inGroup ? clock.now() - config.pendingTextMs : 0);
      const jobId = action.jobId ?? awaited?.jobId ?? store.findCollecting(where)?.id ?? null;
      if (jobId === null) return no("The bot is waiting for nothing from this person.");
      const job = owned(jobId);
      if (isRefusal(job)) return job;
      if (awaited?.jobId === jobId) {
        if (awaited.kind === "answer") {
          return no(
            `Request #${jobId} asked the person a question, which cannot simply be taken back: it is answered (answer), or the request is called off (cancel).`,
            jobId,
          );
        }
        if (await engine.withdraw(jobId, turn.by)) {
          return yes(
            `The bot no longer waits for ${WAITS[awaited.kind]} for request #${jobId}. Nothing else changed.`,
            jobId,
          );
        }
      }
      if (job.state === "collecting") {
        return no(
          `Request #${jobId} has its pictures and waits for its text. To give it up, call it off (cancel).`,
          jobId,
        );
      }
      return no(`The bot is waiting for nothing from this person for request #${jobId}.`, jobId);
    }

    case "templates": {
      const count = await sendTemplates(ops.api, turn.chatId, renderer, address);
      return count > 0
        ? yes(
            `The bot sent the sample pictures of ${count} templates, each with its name and what it is for.`,
            null,
          )
        : no("There are no templates to show; the bot said so.", null);
    }

    case "translate": {
      if (text === "") return no("`text` must hold the words to translate, as the person gave them.", null);
      const named = outletsNamed();
      if (!Array.isArray(named)) return named;
      const asked = languagesNamed();
      if (!Array.isArray(asked)) return asked;
      const outlet = pageOf(named);
      const usual = outlet?.profile.language ?? undefined;
      const languages = asked.length === 0 && usual !== undefined ? [usual] : asked;
      if (languages.length === 0) {
        return no("No language was named. Nothing was translated: ask which language they want.", null);
      }
      const from = languageOf(text);
      const wanted = languages.filter((language) => from === undefined || !sameLanguage(language, from));
      if (wanted.length === 0) return no("The words are in that language already. Nothing was sent.", null);
      const spent = (usage: StepUsage[]): void => turn.spent?.(usage);
      const made = await Promise.all(
        wanted.map(async (language) => {
          try {
            return { language, found: await engine.translateWords(text, language, { outlet, spent }) };
          } catch (error) {
            if (!(error instanceof ClaudeError)) throw error;
            deps.log.warn("words could not be translated", { language, code: error.code });
            return { language, found: undefined };
          }
        }),
      );
      let here = address;
      const send = async (words: string): Promise<void> => {
        await ops.api.sendMessage(turn.chatId, words, here);
        here = threadAlone(address);
      };
      // The translation stands alone in its message: it is copied from there.
      for (const { found } of made) for (const part of pieces(found?.text ?? "")) await send(part);
      for (const { language, found } of made) {
        if (found !== undefined && found.doubts.length > 0) await send(M.textChecks(language, found.doubts));
      }
      const list = (ok: boolean): string =>
        made
          .filter(({ found }) => (found !== undefined) === ok)
          .map(({ language }) => language)
          .join(", ");
      if (list(false) === "") {
        return yes(
          `The bot sent the translation (${list(true)}), each in a message of its own, ready to copy, and below it whatever a person should check. Do not repeat it.`,
          null,
        );
      }
      return no(
        `${list(true) === "" ? "" : `Sent in: ${list(true)}. `}The model gave no translation just now, so it was not sent in: ${list(false)}. It can be asked for again in a while.`,
        null,
      );
    }

    case "languages": {
      const job = owned();
      if (isRefusal(job)) return job;
      const languages = languagesNamed();
      if (!Array.isArray(languages)) return languages;
      if (languages.length === 0) return no("`languages` must name the languages it is wanted in.");
      const ready = APPROVED.includes(job.state) ? job : await settled(job);
      if (isRefusal(ready)) return ready;
      switch (await engine.inLanguages(job.id, languages, turn.by)) {
        case "done":
          return yes(
            `A request like #${job.id} is being made in each of these languages: ${languages.join(", ")}. The bot posts the ${comes(job)} of each; request #${job.id} stays as it is.`,
          );
        case "same":
          return no(`Request #${job.id} is in that language already. Nothing was made.`);
        default:
          return no(
            job.kind === "montage"
              ? `Montage #${job.id} has no video yet that could be made in another language: one of its stories is chosen first. ${stands(job.id)}`
              : `Request #${job.id} has no texts yet that could be translated. ${stands(job.id)}`,
          );
      }
    }

    case "subtitles": {
      const job = owned();
      if (isRefusal(job)) return job;
      const languages = languagesNamed();
      if (!Array.isArray(languages)) return languages;
      const ready = APPROVED.includes(job.state) ? job : await settled(job);
      if (isRefusal(ready)) return ready;
      const { look } = action;
      const there = engine.view(ready).subtitles;
      if (ready.wish?.subtitles === true && there !== undefined) {
        const more = languages.filter((language) => !sameLanguage(language, there.language));
        if (more.length === 0 && (look === null || look === there.look)) {
          return no(`Request #${job.id} has these subtitles already. Nothing was changed.`);
        }
        const done: string[] = [];
        if (look !== null && look !== there.look) {
          if ((await engine.setLook(job.id, look, turn.by)) !== "done") {
            return no(
              `The subtitles of request #${job.id} cannot be drawn in another look now. ${stands(job.id)}`,
            );
          }
          done.push(`The subtitles of request #${job.id} are being drawn in the look "${look}".`);
        }
        if (more.length > 0) {
          if ((await engine.inLanguages(job.id, more, turn.by)) !== "done") {
            return no(`No request like #${job.id} could be made in another language. ${stands(job.id)}`);
          }
          done.push(`A request like it is being made with subtitles in: ${more.join(", ")}.`);
        }
        return yes(`${done.join(" ")} The bot posts what becomes of it.`);
      }
      const given = { languages, ...(look === null ? {} : { look }) };
      switch (await engine.addSubtitles(job.id, given, turn.by)) {
        case "done":
          return yes(
            APPROVED.includes(ready.state) || ready.state === "delivered"
              ? `Request #${job.id} was approved and stays as it is; a request like it is being made with subtitles. The bot posts its ${comes(job)}.`
              : `What is said in the clips of request #${job.id} is being written out for its subtitles, which takes a while. The bot posts its ${comes(job)} with them.`,
          );
        case "no_clips":
          return no(`Request #${job.id} has no clip: there is nobody whose words could be written.`);
        case "no_speech":
          return no(`Nobody speaks in the video of request #${job.id}: there is nothing to write under it.`);
        case "unheard":
          return no(
            `What is said in the material of request #${job.id} could not be written out when it was read, so there are no words for subtitles. Nothing was changed.`,
          );
        case "no_place":
          return no(
            `The template of request #${job.id} has no place for subtitles. Nothing was changed: it can be given another template first, one that has.`,
          );
        default:
          return no(`Subtitles cannot be added to request #${job.id} now. ${stands(job.id)}`);
      }
    }

    case "term": {
      const words = termSaid(text);
      if (words === undefined) {
        return no("`text` must hold the word and what stands for it, as `word = translation`.", null);
      }
      const languages = languagesNamed();
      if (!Array.isArray(languages)) return languages;
      if (languages.length === 0) {
        return no("`languages` must name the language of the translation. Ask which it is.", null);
      }
      for (const language of languages) {
        const wrong = unfitTerm(words, language);
        if (wrong === "long") {
          return no(
            `Each side of a glossary entry has at most ${TERM_MAX} characters. Nothing was added.`,
            null,
          );
        }
        if (wrong === "letters") {
          return no(
            `"${words.target}" is not written in the letters of "${language}". The original stands before the sign and its translation after it. Nothing was added.`,
            null,
          );
        }
      }
      if (admin) {
        for (const language of languages) {
          const entry = { ...words, language, status: "approved" as const, byId: turn.by, jobId: null };
          store.addTerm(entry, clock.now());
        }
        return yes("It is in the glossary, and every translation from now on holds to it.", null);
      }
      const asked = [];
      for (const language of languages) {
        const entry = { ...words, language, byId: turn.by, jobId: null };
        asked.push(await proposeTerm({ ...deps, api: ops.api }, entry));
      }
      if (asked.every((one) => one === "known")) return yes("The glossary has it already, just so.", null);
      return yes(
        "An admin has to approve it first. The bot put it before the admins; it is used once one of them approves it.",
        null,
      );
    }

    case "remove_term": {
      if (!admin) {
        return no("Only an admin takes a word out of the glossary. Nothing was changed.", null);
      }
      const languages = languagesNamed();
      if (!Array.isArray(languages)) return languages;
      const spelled = oneSpelling(termSaid(text)?.source ?? text);
      const found = store
        .terms()
        .filter(
          (term) =>
            oneSpelling(term.source) === spelled &&
            (languages.length === 0 || languages.some((one) => sameLanguage(one, term.language))),
        );
      if (found.length === 0) return no("The glossary has no such word. `terms` shows what is in it.", null);
      for (const { id } of found) store.removeTerm(id);
      const gone = found.map(({ source, target, language }) => `${source} = ${target} (${language})`);
      return yes(`Taken out of the glossary: ${gone.join("; ")}.`, null);
    }

    case "terms": {
      await sendTerms({ ...deps, api: ops.api }, { chatId: turn.chatId, by: turn.by, address });
      return yes("The bot sent the glossary.", null);
    }

    case "delete_template": {
      if (inGroup) {
        return no(
          "A template is deleted by an admin in their private chat with the bot, not in a group. Nothing was shown and nothing deleted.",
          null,
        );
      }
      if (!admin) {
        return no(
          "Only an admin can delete a template of the team. Nothing was shown and nothing deleted.",
          null,
        );
      }
      if (templateId === "") return no("`templateId` must name the template.", null);
      const saved = store.teamTemplates();
      const target = saved.find((template) => template.id === templateId);
      if (target === undefined || !(await askDeleteTemplate(ops.api, store, turn.chatId, templateId))) {
        const list = saved.map((template) => `${template.id} (${template.name})`).join(", ");
        return no(
          `"${templateId}" is not a template the team saved, and only those can be deleted. ${
            list === "" ? "The team has saved none." : `The team's saved templates: ${list}.`
          }`,
          null,
        );
      }
      return yes(
        `The bot showed a confirmation with a button for the template "${target.name}". Nothing is deleted until the person presses it.`,
        null,
      );
    }

    case "outlet": {
      const job = owned();
      if (isRefusal(job)) return job;
      const outlets = outletsNamed();
      if (!Array.isArray(outlets)) return outlets;
      if (outlets.length === 0) return no(`\`outlets\` must name who it is for. ${outletsLine()}`);
      const names = outlets.map((id) => `"${store.outlet(id)?.profile.name ?? ""}"`).join(", ");
      // What gathers keeps the choice, and what is approved stays as it is: neither is waited for.
      const settledAlready = [...APPROVED, "delivered", "collecting"].includes(job.state);
      const ready = settledAlready ? job : await settled(job);
      if (isRefusal(ready)) return ready;
      const own = outlets.length === 1 && outlets[0] === ready.outletId;
      if (own && store.outlet(outlets[0] as number)?.version === ready.outletVersion) {
        return no(`Request #${job.id} is for the outlet ${names} already. ${stands(job.id)}`);
      }
      // An answer to the bot's question may say more than a name: that goes with the request.
      const bare = outletCalled(turn.said, store.outlets()) !== undefined;
      const said = engine.view(ready).asksOutlet && !bare ? turn.said : undefined;
      switch (await engine.chooseOutlets(job.id, outlets, turn.by, said)) {
        case "done":
          break;
        case "gone":
          return no(`One of the outlets was deleted just now. ${outletsLine()}`);
        default:
          return no(`Another outlet cannot be chosen for request #${job.id} now. ${stands(job.id)}`);
      }
      if (ready.state === "collecting") {
        return yes(
          `Request #${job.id} will be made for ${names}. It still waits for the rest of its material.`,
        );
      }
      if (settledAlready) {
        return yes(
          `Request #${job.id} stays as it is, and a request like it is being made for ${names} beside it. The bot posts it under a number of its own.`,
        );
      }
      return yes(
        `Request #${job.id} is being made for ${names}${
          outlets.length > 1 ? ": a request for each, and the further ones have numbers of their own" : ""
        }. The bot posts what comes of it.`,
      );
    }

    case "outlet_open": {
      const workshop = workshopOf();
      if (isRefusal(workshop)) return workshop;
      const outlets = outletsNamed();
      if (!Array.isArray(outlets)) return outlets;
      if (outlets.length > 1) return no("One outlet is changed at a time. Nothing was opened.", null);
      const [outletId] = outlets;
      const open = store.outletSession(turn.by);
      if (open !== undefined && open.outletId === (outletId ?? null)) {
        await workshop.resume(turn.by);
        return yes(
          outletId === undefined
            ? "An outlet was begun before and is not finished; it is taken up again with what it has, and the bot shows where it stands. Another one can begin once this is approved or given up."
            : "That outlet was being changed already; the bot shows where that stands.",
          null,
        );
      }
      switch (await workshop.open(turn.by, outletId)) {
        case "open":
          return yes(
            outletId === undefined
              ? "A new outlet is begun. The bot posted what to send for it: a logo, typefaces, pictures of earlier posts, and words about it."
              : "The outlet is open to be changed. The bot posted that the person can say or send what is to change; the rest stays.",
            null,
          );
        case "unfinished":
          return no(
            "Another outlet is being added or changed in this chat and is not finished (`workshop` in the state). It has to be approved or given up first: ask which the person wants.",
            null,
          );
        default:
          return no(`That outlet was deleted just now. ${outletsLine()}`, null);
      }
    }

    case "outlet_tell": {
      const workshop = workshopOf();
      if (isRefusal(workshop)) return workshop;
      const wanted = store.outletSession(turn.by)?.wanted === true;
      // The whole message, word for word, as with the text of a request.
      if (!workshop.tell(turn.by, turn.said)) return noSession();
      return yes(
        wanted
          ? "The message was added to what is known of the outlet, and a sample is drawn anew with it in a moment. The bot posts it."
          : "The message was added to what is known of the outlet. The bot posts a card that counts what it has; a sample is drawn when the person asks for it (outlet_prepare).",
        null,
      );
    }

    case "outlet_prepare": {
      const workshop = workshopOf();
      if (isRefusal(workshop)) return workshop;
      if (store.outletSession(turn.by) === undefined) return noSession();
      return workshop.prepare(turn.by)
        ? yes(
            "The bot reads what was sent and draws a sample post of the outlet, which takes a minute or so. It posts the sample with what it understood.",
            null,
          )
        : no("Nothing has come for the outlet yet: there is nothing to draw a sample of.", null);
    }

    case "outlet_approve": {
      const workshop = workshopOf();
      if (isRefusal(workshop)) return workshop;
      const session = store.outletSession(turn.by);
      if (session === undefined) return noSession();
      if (turn.sample === undefined || turn.sample !== session.rev) {
        return no(
          session.state === "shown"
            ? "The sample appeared after the person wrote, so they cannot have approved it. Ask them to look at it and say so."
            : "There is no sample to approve yet: it is drawn with `outlet_prepare`, and approved once the person has seen it.",
          null,
        );
      }
      switch (await workshop.approve(turn.by, turn.sample)) {
        case "done":
          return yes("The outlet was saved as its sample shows it. The bot said so in the chat.", null);
        case "lacks":
          return no("The outlet cannot be saved yet; the bot said in the chat what it lacks.", null);
        case "gone":
          return no("The outlet was deleted while it was being changed; the bot said so in the chat.", null);
        case "again":
          return no(
            "The files of the sample are gone, so it is being drawn again. The bot posts it, and it can be approved then.",
            null,
          );
        default:
          return no("There is no sample to approve any more.", null);
      }
    }

    case "outlet_later": {
      const workshop = workshopOf();
      if (isRefusal(workshop)) return workshop;
      return (await workshop.later(turn.by))
        ? yes(
            "It was put aside with what it has, and the files that come next are for posts. The bot said so in the chat.",
            null,
          )
        : noSession();
    }

    case "outlet_cancel": {
      const workshop = workshopOf();
      if (isRefusal(workshop)) return workshop;
      return (await workshop.cancel(turn.by))
        ? yes("It was given up, and no outlet was changed. The bot said so in the chat.", null)
        : noSession();
    }

    default: {
      const unknown: never = action.do;
      return no(`"${String(unknown)}" is not an action.`);
    }
  }
}
