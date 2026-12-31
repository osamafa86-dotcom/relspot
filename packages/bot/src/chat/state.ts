import type { AppDeps } from "../app.ts";
import { minuteIn } from "../claude/prompts.ts";
import type { ChatDo } from "../claude/schemas.ts";
import type { JobEngine, JobView } from "../engine.ts";
import { FINISHED, JOB_STATES, type JobState, QUEUED } from "../job-states.ts";
import type { JobRow, MessageRole } from "../store/store.ts";

/** One request of the speaker's, as the model is told of it. A part is left out when it has nothing to say. */
export interface RequestState {
  id: number;
  /** Where it stands, in words. */
  state: string;
  /** What can be done with it right now. */
  can: ChatDo[];
  created: string;
  /** The editor's own text, cut when it is long. */
  text: string;
  pictures?: number;
  clips?: number;
  template?: JobView["template"];
  sizes?: string[];
  /** How many slides the design has, when it has more than one. */
  slides?: number;
  fields?: JobView["fields"];
  question?: string;
  failure?: JobView["failure"];
  /** Its place in the render queue: 1 is next. */
  queuePlace?: number;
}

/** What the bot knows of a chat when a person writes to it: plain data, given to the model as JSON. */
export interface ChatState {
  /** The time on the team's clock, with the day and the zone. */
  now: string;
  editor: { name: string; admin: boolean };
  /** What the chat's next message is taken for, when the bot waits for one. */
  waitingFor?: { what: "text" | "answer" | "style" | "name" | "edit"; jobId: number };
  /** The bot's message the person replied to, when it belongs to a request. */
  repliesTo?: { jobId: number; message: MessageRole; newestPreview: boolean };
  /** The speaker's requests: every unfinished one, then the latest finished ones; newest first. */
  requests: RequestState[];
  /** For an admin: colleagues' requests that are under way or failed. `can` is cancel and retry at most. */
  team?: { id: number; owner: string; state: string; can: ChatDo[] }[];
  templates: {
    id: string;
    name: string;
    description: string;
    takes: string[];
    needsPicture: boolean;
    /** False for a template with no place for a picture or a clip: it carries text alone. */
    takesPicture: boolean;
    sizes: string[];
    /** Saved by the team, not shipped with the bot. */
    team: boolean;
  }[];
  /** Whether a voice message is understood. */
  voice: boolean;
}

/** The finished requests a person is told of. */
const FINISHED_SHOWN = 8;
/** The colleagues' requests an admin is told of. */
const TEAM_SHOWN = 30;
const TEXT_SHOWN = 400;
const FIELD_SHOWN = 200;
const DESCRIPTION_SHOWN = 300;
const UNFINISHED: JobState[] = JOB_STATES.filter((state) => !FINISHED.includes(state));

const PHRASES: Record<JobState, string> = {
  collecting: "gathering its pictures",
  understanding: "being understood: the bot is preparing its proposal",
  asking: "the bot asked a question and waits for the answer",
  proposed: "proposal shown: it waits for the person",
  preview_queued: "waiting in the queue for its preview to be drawn",
  previewing: "its preview is being drawn",
  preview_ready: "preview shown: it waits for the person",
  editing: "a change is being applied",
  designing: "a look of its own is being designed, which takes minutes",
  final_queued: "approved: waiting in the queue for the finished files",
  rendering_final: "approved: the finished files are being made",
  delivering: "the finished files are being sent",
  delivered: "delivered",
  failed: "failed",
  cancelled: "cancelled",
  expired: "expired: its text never came",
};

/** Where a job stands, in the words the model is told it in. */
export const phraseOf = (job: JobRow): string =>
  job.state === "collecting" && job.editorText === "" ? "waiting for its text" : PHRASES[job.state];

const cut = (text: string, most: number): string => (text.length > most ? `${text.slice(0, most)}…` : text);

/** What the engine would accept for a job now, whoever asks. */
function doable(job: JobRow, view: JobView): ChatDo[] {
  switch (job.state) {
    case "collecting":
    case "understanding":
    case "editing":
    case "final_queued":
    case "rendering_final":
      return ["cancel"];
    case "asking":
      return ["answer", "cancel"];
    case "proposed":
      return ["go", "edit", "template", "style", "cancel"];
    case "preview_queued":
    case "previewing":
      return ["edit", "style", "cancel"];
    case "preview_ready":
      return ["approve", "edit", "template", "style", "cancel"];
    case "designing":
      return ["stop", "cancel"];
    case "failed":
      return [
        ...(view.retryable ? (["retry"] as const) : []),
        "cancel",
        ...(view.reopenable ? (["reopen"] as const) : []),
      ];
    case "delivered":
    case "cancelled":
      return [
        ...(view.reopenable ? (["reopen"] as const) : []),
        ...(view.unsavedStyle ? (["save"] as const) : []),
      ];
    default:
      return [];
  }
}

/**
 * Reads what a conversation's turn is told: the chat's wait, the speaker's requests with
 * what can be done to each, the templates, and for an admin where the colleagues' requests
 * stand. It changes nothing, and holds no text of anyone else's request.
 */
export function chatState(
  deps: Pick<AppDeps, "config" | "store" | "clock" | "renderer">,
  engine: JobEngine,
  at: { chatId: number; by: number; repliedTo?: number; voice: boolean },
): ChatState {
  const { config, store, clock, renderer } = deps;
  const now = clock.now();
  const admin = config.adminIds.includes(at.by);

  // The chat's gathering request takes the next text unless that text is overdue.
  const gathering = store.findCollecting(at.chatId);
  const wantsText =
    gathering !== undefined &&
    gathering.editorText === "" &&
    now - gathering.updatedAt <= config.pendingTextMs;
  const awaited = store.awaiting(at.chatId);
  const waitingFor: ChatState["waitingFor"] =
    awaited !== undefined
      ? { what: awaited.kind, jobId: awaited.jobId }
      : wantsText && gathering !== undefined
        ? { what: "text", jobId: gathering.id }
        : undefined;

  const describe = (job: JobRow): RequestState => {
    const view = engine.view(job);
    const media = store.listMedia(job.id);
    const pictures = media.filter((item) => item.kind === "image").length;
    const clips = media.length - pictures;
    const takesText = job.state === "collecting" && job.editorText === "";
    const can = doable(job, view);
    if (takesText && waitingFor?.what === "text" && waitingFor.jobId === job.id) can.unshift("start");
    if (awaited?.jobId === job.id && awaited.kind !== "answer") can.push("withdraw");
    return {
      id: job.id,
      state: phraseOf(job),
      can,
      created: minuteIn(job.createdAt, config.timeZone),
      text: cut(job.editorText, TEXT_SHOWN),
      ...(pictures > 0 ? { pictures } : {}),
      ...(clips > 0 ? { clips } : {}),
      ...(view.template === undefined ? {} : { template: view.template }),
      ...(view.sizes.length > 0 ? { sizes: view.sizes } : {}),
      ...(view.slides > 1 ? { slides: view.slides } : {}),
      ...(view.fields.length > 0
        ? {
            fields: view.fields.map((field) => ({
              label: field.label,
              value: cut(field.value, FIELD_SHOWN),
            })),
          }
        : {}),
      ...(view.question === undefined ? {} : { question: view.question }),
      ...(view.failure === undefined ? {} : { failure: view.failure }),
      ...(QUEUED.includes(job.state) ? { queuePlace: store.queuedAhead(job.id) + 1 } : {}),
    };
  };

  const requests = [
    ...store.listJobs({ ownerId: at.by, states: UNFINISHED }),
    ...store.listJobs({ ownerId: at.by, states: FINISHED, limit: FINISHED_SHOWN }),
  ].map(describe);

  const linked = at.repliedTo === undefined ? undefined : store.jobOfMessage(at.chatId, at.repliedTo);
  const replied = linked === undefined ? undefined : store.getJob(linked.jobId);

  const team = admin
    ? store
        .listJobs({ states: [...UNFINISHED, "failed"] })
        .filter((job) => job.ownerId !== at.by)
        .slice(0, TEAM_SHOWN)
        .map((job) => ({
          id: job.id,
          owner: store.getUser(job.ownerId)?.name ?? String(job.ownerId),
          state: PHRASES[job.state],
          // The rest is its owner's.
          can: doable(job, engine.view(job))
            .filter((act) => act === "cancel" || act === "retry")
            .sort((a, b) => a.localeCompare(b)),
        }))
    : undefined;

  const weekday = new Intl.DateTimeFormat("en-GB", { timeZone: config.timeZone, weekday: "long" }).format(
    now,
  );
  return {
    now: `${minuteIn(now, config.timeZone)}, ${weekday} (${config.timeZone})`,
    editor: { name: store.getUser(at.by)?.name ?? "", admin },
    ...(waitingFor === undefined ? {} : { waitingFor }),
    ...(linked === undefined || replied === undefined
      ? {}
      : {
          repliesTo: {
            jobId: linked.jobId,
            message: linked.role,
            newestPreview:
              linked.role === "preview" &&
              replied.state === "preview_ready" &&
              linked.rev === replied.specRev,
          },
        }),
    requests,
    ...(team === undefined ? {} : { team }),
    templates: renderer.templates().map((template) => ({
      id: template.manifest.id,
      name: template.manifest.name,
      description: cut(template.manifest.description, DESCRIPTION_SHOWN),
      takes: template.manifest.kinds,
      needsPicture: template.manifest.media.some((slot) => slot.min > 0),
      takesPicture: template.manifest.media.length > 0,
      sizes: template.manifest.sizes,
      team: !template.builtin,
    })),
    voice: at.voice,
  };
}
