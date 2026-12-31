import type { Api } from "grammy";
import type { AppDeps } from "../app.ts";
import type { ChatDone } from "../claude/prompts.ts";
import type { ChatAction } from "../claude/schemas.ts";
import { sendTemplates } from "../commands.ts";
import { misfit } from "../draft.ts";
import type { JobEngine, Said } from "../engine.ts";
import type { Intake } from "../intake.ts";
import type { JobState } from "../job-states.ts";
import type { JobRow } from "../store/store.ts";
import { TEMPLATE_NAME_MAX } from "../team-templates.ts";
import { askDeleteTemplate } from "../template-actions.ts";
import { phraseOf } from "./state.ts";

/** What an action is carried out with: the operations the buttons and the commands use. */
export interface ActionOps {
  engine: JobEngine;
  giveText: Intake["giveText"];
  api: Api;
}

/** The message a turn answers, as far as an action needs it. */
/** Approved, and its finished files not yet with the person. */
const APPROVED: readonly JobState[] = ["final_queued", "rendering_final", "delivering"];

/** Why a turn's waits were ended when the bot itself is stopping, and not because the person wrote again. */
export const STOPPED = "stopped";

export interface TurnContext {
  chatId: number;
  by: number;
  /** The person's message, word for word. */
  said: string;
  /** Its length as it arrived: a long one may be the first part of a longer text. */
  rawLength: number;
  /** The previews the speaker had been shown when the message arrived: request → revision. */
  shown: Map<number, number>;
  /** The message of the bot's that the person's message replies to. */
  repliedTo?: number;
  /** Fires when the chat's next message arrives: a wait ends. */
  hurry: AbortSignal;
}

type Deps = Pick<AppDeps, "config" | "store" | "renderer" | "log">;

/** The previews this person has before them now: the newest one of each request that waits at its preview. */
export function shownPreviews(deps: Pick<AppDeps, "store">, by: number): Map<number, number> {
  const { store } = deps;
  const shown = new Map<number, number>();
  for (const job of store.listJobs({ ownerId: by, states: ["preview_ready"] })) {
    const sent = store.messagesOf(job.id, "preview").some((message) => message.rev === job.specRev);
    if (sent) shown.set(job.id, job.specRev);
  }
  return shown;
}

const WAITS = {
  edit: "a change in words",
  style: "the description of a look",
  name: "a template's name",
  answer: "an answer",
} as const;

const isRefusal = (found: JobRow | ChatDone): found is ChatDone => "result" in found;

/**
 * Carries out one action for this speaker, through the operations the buttons use and
 * under their rules: a request is its owner's, and an admin may call a colleague's off or
 * try it again. It never throws for a refusal: the result says, for the model, what
 * happened and what the chat shows now, or why nothing was done.
 */
export async function runAction(
  deps: Deps,
  ops: ActionOps,
  action: ChatAction,
  turn: TurnContext,
): Promise<ChatDone> {
  try {
    return await carryOut(deps, ops, action, turn);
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
  const { config, store, renderer } = deps;
  const { engine } = ops;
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

  /** The request once it waits for a person, when it is on its way there; else why it was not waited for. */
  const settled = async (job: JobRow): Promise<JobRow | ChatDone> => {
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
      default:
        return `Nothing was done for request #${job.id}. ${stands(job.id)}`;
    }
  };

  const templatesLine = (): string =>
    `The templates are: ${renderer
      .templates()
      .map((template) => `${template.manifest.id} (${template.manifest.name})`)
      .join(", ")}.`;

  switch (action.do) {
    case "start": {
      const waiting = store.findCollecting(turn.chatId);
      if (waiting === undefined || waiting.ownerId !== turn.by) {
        return no(
          "No request is waiting for its text in this chat. A post made of words alone is begun with `create`.",
        );
      }
      if (action.jobId !== null && action.jobId !== waiting.id) {
        return no(`Request #${action.jobId} is not waiting for its text; request #${waiting.id} is.`);
      }
      // The whole message, word for word: what the model wrote in `text` is not used.
      if (!(await ops.giveText(turn.chatId, turn.said, turn.rawLength))) {
        return no(
          `Request #${waiting.id} takes no text any more: its pictures waited too long. They have to be sent again.`,
          waiting.id,
        );
      }
      return store.getJob(waiting.id)?.state === "collecting"
        ? yes(
            `The message was taken as the text of request #${waiting.id}. The request begins in a moment, once nothing more of it can be coming: the rest of a long message that Telegram split, or of an album.`,
            waiting.id,
          )
        : yes(
            `Request #${waiting.id} began with the person's message as its text, word for word. The bot is preparing its proposal and posts it.`,
            waiting.id,
          );
    }

    case "create": {
      const made = await engine.fromText(
        turn.by,
        turn.chatId,
        text,
        templateId === "" ? undefined : templateId,
      );
      switch (made) {
        case "empty":
          return no("`text` must hold the post's content, as the person gave it.", null);
        case "no_template":
          return no(`There is no template "${templateId}". ${templatesLine()}`, null);
        case "needs_picture":
          return no(
            `The template "${templateId}" cannot do without a picture: the person sends a picture or a clip first, or another template is used (one whose needsPicture is false).`,
            null,
          );
        case "no_room":
          return no("The bot's disk has no room for a new request right now. Nothing was made.", null);
        default:
          return yes(
            `Request #${made} was made from the text. The bot posted that it is working on it, and posts its proposal next.`,
            made,
          );
      }
    }

    case "go": {
      const job = owned();
      if (isRefusal(job)) return job;
      const ready = await changeable(job);
      if (isRefusal(ready)) return ready;
      return (await engine.go(job.id, turn.by))
        ? yes(`The preview of request #${job.id} is being drawn. The bot posts it when it is ready.`)
        : no(`Request #${job.id} has no proposal waiting to be drawn. ${stands(job.id)}`);
    }

    case "approve": {
      const job = owned();
      if (isRefusal(job)) return job;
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
      const answered = store
        .messagesOf(job.id, "preview")
        .find((message) => message.messageId === turn.repliedTo);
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
      const said = await engine.requestEdit(job.id, text, turn.by);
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
      return (await engine.answer(job.id, text))
        ? yes(
            `The answer was passed on to request #${job.id}. The bot is preparing its proposal and posts it.`,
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
      const wrong = misfit(
        chosen.manifest,
        store.listMedia(job.id).map((item) => item.kind),
      );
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
            `Request #${job.id} is being made again in the template "${chosen.manifest.name}". The bot posts the new proposal.`,
          )
        : no(`Another template cannot be chosen for request #${job.id} now. ${stands(job.id)}`);
    }

    case "style": {
      const job = owned();
      if (isRefusal(job)) return job;
      const ready = await changeable(job);
      if (isRefusal(ready)) return ready;
      if (text === "") {
        return (await engine.askStyle(job.id))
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
        return (await engine.askTemplateName(job.id))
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
      const told = job.ownerId === turn.by ? "" : " Its owner's chat says that an admin did it.";
      return yes(`Request #${job.id} was called off.${told} ${again}`);
    }

    case "retry": {
      const job = owned();
      if (isRefusal(job)) return job;
      const outcome = await engine.retry(job.id, turn.by);
      if (outcome === true) {
        const told = job.ownerId === turn.by ? "" : " Its owner's chat says that an admin did it.";
        return yes(`Request #${job.id} is being tried again from where it failed.${told}`);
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
      const awaited = store.awaiting(turn.chatId);
      const jobId = action.jobId ?? awaited?.jobId ?? store.findCollecting(turn.chatId)?.id ?? null;
      if (jobId === null) return no("The bot is waiting for nothing from this chat.");
      const job = owned(jobId);
      if (isRefusal(job)) return job;
      if (awaited?.jobId === jobId) {
        if (awaited.kind === "answer") {
          return no(
            `Request #${jobId} asked the person a question, which cannot simply be taken back: it is answered (answer), or the request is called off (cancel).`,
            jobId,
          );
        }
        if (await engine.withdraw(jobId)) {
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
      return no(`The bot is waiting for nothing from this chat for request #${jobId}.`, jobId);
    }

    case "templates": {
      const count = await sendTemplates(ops.api, turn.chatId, renderer);
      return count > 0
        ? yes(
            `The bot sent the sample pictures of ${count} templates, each with its name and what it is for.`,
            null,
          )
        : no("There are no templates to show; the bot said so.", null);
    }

    case "delete_template": {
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

    default: {
      const unknown: never = action.do;
      return no(`"${String(unknown)}" is not an action.`);
    }
  }
}
