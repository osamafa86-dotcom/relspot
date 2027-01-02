import type { AppDeps } from "../app.ts";
import { minuteIn } from "../claude/prompts.ts";
import type { ChatDo } from "../claude/schemas.ts";
import type { JobEngine, JobView, MontageView } from "../engine.ts";
import { ANONYMOUS_ADMIN, memberName } from "../groups.ts";
import { FINISHED, JOB_STATES, type JobState, QUEUED } from "../job-states.ts";
import { M } from "../messages.ts";
import { canBeApart, GATHERING_MS, gathered, gatheringNotes, hasFootage } from "../montage/gather.ts";
import { type NarrationView, narrationView } from "../narration/desk.ts";
import type { OutletProfile } from "../outlets/profile.ts";
import type { Workshop } from "../outlets/workshop.ts";
import { isGroup, type Place, whereOf } from "../places.ts";
import type { JobRow, MessageRole } from "../store/store.ts";

/** One request, of the speaker's or, in a group, of whoever sent it, as the model is told of it. A part is left out when it has nothing to say. */
export interface RequestState {
  id: number;
  /** In a group: who sent it. */
  owner?: string;
  /** In a private chat: the group it was sent in, where all that is said of it appears. */
  in?: string;
  /** Where it stands, in words. */
  state: string;
  /** What can be done with it right now. */
  can: ChatDo[];
  created: string;
  /** The editor's own text, cut when it is long. */
  text: string;
  /** The outlet it is made for, where the team has several. */
  outlet?: string;
  pictures?: number;
  clips?: number;
  sounds?: number;
  documents?: number;
  template?: JobView["template"];
  /** The language of its texts. */
  language?: string;
  /** The lines under its clips, how they are drawn, and how many they are. */
  subtitles?: NonNullable<JobView["subtitles"]>;
  sizes?: string[];
  /** How many slides the design has, when it has more than one. */
  slides?: number;
  fields?: JobView["fields"];
  question?: string;
  failure?: JobView["failure"];
  /** Its place in the render queue: 1 is next. */
  queuePlace?: number;
  /** Of an unfinished montage, once its stories are told. */
  montage?: MontageState;
  /** Of a montage that is read aloud by a machine: the sound comes before the video. */
  narration?: NarrationState;
}

/** The narration of a montage. Once it is settled only where it stands is told. */
export interface NarrationState {
  state: string;
  voice?: string;
  /** What is read aloud, whole. */
  script?: string;
  /** Names of it the bot does not know how to say, and asks for. */
  asks?: string[];
}

/** A montage's stories, and the video of the one that was chosen. Times are in seconds. */
export interface MontageState {
  stories: { no: number; title: string; summary: string; seconds: number; scenes: number }[];
  /** The number of the story the video is made from, and its scenes as they follow each other. */
  story?: number;
  scenes?: { no: number; from: number; to: number; shot: number; shows?: string; text?: string }[];
  /** What the chat was told of the material: files left out, speech nobody wrote out. */
  notes?: string[];
}

/** A page the team publishes on, with what is set of its identity. What is not set is as for everyone. */
export type OutletState = Partial<Omit<OutletProfile, "name" | "logo" | "fonts">> & {
  name: string;
  /** Its typefaces are its own. */
  ownFonts?: true;
};

/** What an admin is adding or changing among the pages. */
export interface WorkshopState {
  /** The page that is changed; null: a new one. */
  outlet: string | null;
  state: string;
  /** What the person sends now is taken for it. False: it was left a while ago, or something else came after. */
  live: boolean;
  material: { pictures: number; fonts: string[]; documents: number; words: number };
  /** What was understood of it, as its sample shows it. */
  identity?: OutletState;
  /** What keeps it from being approved. */
  lacks?: string[];
  can: ChatDo[];
}

/** What the bot knows of a chat when a person writes to it: plain data, given to the model as JSON. */
export interface ChatState {
  /** The time on the team's clock, with the day and the zone. */
  now: string;
  editor: { name: string; admin: boolean };
  /** The group the conversation is in, and the template its requests are made in; null: the bot chooses. */
  group?: {
    title: string;
    topic?: string;
    style: { id: string; name: string } | null;
    /** The outlet its requests are made for, when it belongs to one. */
    outlet?: string;
  };
  /**
   * What the chat's next message is taken for, when the bot waits for one. "material": a
   * montage takes files and words until it is told to begin. "narration": the sound of a
   * montage has to be approved, or something is missing for it.
   */
  waitingFor?: {
    what: "text" | "material" | "narration" | "answer" | "outlet" | "style" | "name" | "edit";
    jobId: number;
  };
  /** The message the person replied to, when it belongs to a request. "material": a picture or clip of it. */
  repliesTo?: { jobId: number; message: MessageRole | "material"; newestPreview: boolean };
  /** In a group: a person's message that this one replies to. */
  quoted?: { by: string; text: string };
  /**
   * The speaker's requests, or in a group those of the place, whoever sent them: every
   * unfinished one, then the latest finished ones; newest first.
   */
  requests: RequestState[];
  /** For an admin: colleagues' requests that are under way or failed. `can` is cancel and retry at most. */
  team?: { id: number; owner: string; in?: string; state: string; can: ChatDo[] }[];
  /** The pages the team publishes on. */
  outlets: OutletState[];
  /** How many words every translation holds to. */
  glossary: number;
  /** For an admin in their own chat: the page they are adding or changing. */
  workshop?: WorkshopState;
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
  /** The voices a narration can be read in, by their names. */
  narrators: string[];
  /** Whether a voice message is understood. */
  voice: boolean;
  /** Links to Google Drive are read, of what is shared with this address; null: they are not. */
  drive: { shareWith: string | null } | null;
}

/** The finished requests a person is told of. */
const FINISHED_SHOWN = 8;
/** The colleagues' requests an admin is told of. */
const TEAM_SHOWN = 30;
const TEXT_SHOWN = 400;
const FIELD_SHOWN = 200;
/** What is seen in one scene of a montage. */
const SCENE_SHOWN = 100;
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

/** The same of a montage, where it differs. */
const MONTAGE_PHRASES: Partial<Record<JobState, string>> = {
  collecting: "a montage gathering its files and words: it begins when the person says so",
  understanding:
    "a montage: its footage is being read and its stories told, which takes minutes; the bot then posts the stories",
  asking: "a montage: the bot asked a question and waits for the answer",
  proposed: "a montage whose stories are shown: it waits for the person to choose one",
  preview_queued: "a montage waiting in the queue for its video to be put together",
  previewing: "a montage whose video is being put together for its preview",
  preview_ready: "a montage whose video is shown as a preview: it waits for the person",
  expired: "a montage that waited too long for more and takes nothing more: it can begin with what it has",
};

/** Where a job stands, in the words the model is told it in. */
export function phraseOf(job: JobRow): string {
  if (job.kind === "montage") return MONTAGE_PHRASES[job.state] ?? PHRASES[job.state];
  return job.state === "collecting" && job.editorText === "" ? "waiting for its text" : PHRASES[job.state];
}

const cut = (text: string, most: number): string => (text.length > most ? `${text.slice(0, most)}…` : text);

const NARRATION_PHRASES: Record<NarrationView["state"], string> = {
  voice: "the bot asked whose voice is meant",
  script: "the bot asked for the text that is to be read aloud",
  names: "the bot asked how the names in `asks` are said, and waits for them written with their vowel marks",
  reading: "the bot is reading the text",
  making: "the sound is being made",
  shown: "the sound was sent and waits to be approved: the montage begins after that",
  failed: "the sound could not be made; the bot said why, with a button to try again",
  approved: "approved: the video is cut to it, and it is marked as a generated voice",
  declined: "given up: the video has none",
};

export const narrationPhrase = (state: NarrationView["state"]): string => NARRATION_PHRASES[state];

function narrationState(view: NarrationView): NarrationState {
  return {
    state: NARRATION_PHRASES[view.state],
    ...(view.voice === null ? {} : { voice: view.voice }),
    ...(view.open && view.script !== "" ? { script: view.script } : {}),
    ...(view.asks.length === 0 ? {} : { asks: view.asks }),
  };
}

/** The same as below for a montage that is not finished; undefined where it is a request like the others. */
function doableMontage(store: AppDeps["store"], job: JobRow, view: MontageView): ChatDo[] | undefined {
  const apart = canBeApart(store, job) ? (["apart"] as const) : [];
  const chosen = view.chosen !== undefined;
  const narration = narrationView(store, job.id);
  if (narration?.open === true) {
    return [
      ...(narration.state === "shown" ? (["approve"] as const) : []),
      ...(["narrate", ...(narration.script === "" ? [] : (["say"] as const)), "no_voice"] as const),
      ...(job.state === "expired" ? [] : (["cancel"] as const)),
    ];
  }
  const go = hasFootage(gathered(store, job)) ? (["go"] as const) : [];
  const narrate = store.voices().length > 0 ? (["narrate"] as const) : [];
  switch (job.state) {
    case "collecting":
      return [...go, ...narrate, ...apart, "cancel"];
    case "expired":
      return [...go];
    case "understanding":
      return [...apart, "cancel"];
    case "asking":
      return ["answer", ...apart, "cancel"];
    case "proposed":
      return ["story", "edit", ...(chosen ? (["style"] as const) : []), ...apart, "cancel"];
    case "preview_ready":
      return [
        ...(["approve", "edit", "template", "style"] as const),
        ...(view.stories.length > 1 ? (["stories", "story"] as const) : []),
        "cancel",
      ];
    default:
      return undefined;
  }
}

/** What the engine would accept for a job now, whoever asks. */
function doable(store: AppDeps["store"], job: JobRow, view: JobView): ChatDo[] {
  const can = doableApart(store, job, view).filter((act) => !(view.asksOutlet && act === "answer"));
  const more: ChatDo[] = [
    ...(view.translatable ? (["languages"] as const) : []),
    ...(view.subtitlable ? (["subtitles"] as const) : []),
    ...(view.outletable ? (["outlet"] as const) : []),
  ];
  const end = can.indexOf("cancel");
  return can.toSpliced(end === -1 ? can.length : end, 0, ...more);
}

/** The same but for its languages, its subtitles and the choice of its outlet. */
function doableApart(store: AppDeps["store"], job: JobRow, view: JobView): ChatDo[] {
  const montage = view.montage === undefined ? undefined : doableMontage(store, job, view.montage);
  if (montage !== undefined) return montage;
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

/** How much of each list and text of an outlet's identity is told. */
const RULES_SHOWN = 300;
const WORDS_SHOWN = 40;

/** What is set of an outlet's identity. */
function outletState({ logo: _, fonts, name, ...rest }: OutletProfile): OutletState {
  const set = Object.entries(rest).flatMap(([part, value]): [string, unknown][] => {
    if (value === null || value === false || value === "") return [];
    if (typeof value === "string") return [[part, cut(value, RULES_SHOWN)]];
    if (Array.isArray(value)) return value.length === 0 ? [] : [[part, value.slice(0, WORDS_SHOWN)]];
    return typeof value === "object" && Object.keys(value).length === 0 ? [] : [[part, value]];
  });
  return {
    name,
    ...Object.fromEntries(set),
    ...(fonts.heading === null && fonts.body === null ? {} : { ownFonts: true }),
  };
}

const LACKS = {
  name: "its name",
  taken: "a name that no other outlet has",
  logo: "its logo, as a picture of the logo alone",
} as const;

/** What an admin is at among the outlets. */
function workshopState(store: AppDeps["store"], by: number, workshop: Workshop): WorkshopState | undefined {
  const session = store.outletSession(by);
  if (session === undefined) return undefined;
  const { state, files, words, shown, present, outletId } = session;
  const sent = files.filter(({ sha }) => sha === undefined);
  const ready = state === "shown" && shown !== null;
  const any = sent.length > 0 || words.length > 0 || present !== null;
  return {
    outlet: outletId === null ? null : (store.outlet(outletId)?.profile.name ?? null),
    state:
      state === "gathering"
        ? "gathering what the person sends and says about it"
        : state === "preparing"
          ? "its sample is being drawn"
          : "its sample is shown: it waits for the person to approve it or to say what is to change",
    live: workshop.live(by) !== undefined,
    material: {
      pictures: sent.filter(({ kind }) => kind === "picture").length,
      fonts: sent.filter(({ kind }) => kind === "font").map(({ name, file }) => name ?? file),
      documents: words.filter((one) => "fileId" in one).length,
      words: words.filter((one) => "text" in one).length,
    },
    ...(ready ? { identity: outletState(shown.profile) } : {}),
    ...(ready && shown.lacks.length > 0 ? { lacks: shown.lacks.map((lack) => LACKS[lack]) } : {}),
    can: [
      "outlet_tell",
      ...(state === "gathering" && any ? (["outlet_prepare"] as const) : []),
      ...(ready && shown.lacks.length === 0 ? (["outlet_approve"] as const) : []),
      ...(workshop.live(by) === undefined ? [] : (["outlet_later"] as const)),
      "outlet_cancel",
    ],
  };
}

/** What the model is told of a montage's stories and of the video made from one. */
function montageState({ stories, chosen, scenes, remarks }: MontageView): MontageState | undefined {
  if (stories.length === 0) return undefined;
  const sec = (at: number): number => Math.round(at * 10) / 10;
  return {
    stories: stories.map((story, index) => ({
      no: index + 1,
      title: story.title,
      summary: cut(story.summary, FIELD_SHOWN),
      seconds: sec(story.seconds),
      scenes: story.scenes,
    })),
    ...(chosen === undefined ? {} : { story: chosen }),
    ...(scenes.length === 0
      ? {}
      : {
          scenes: scenes.map((scene, index) => ({
            no: index + 1,
            from: sec(scene.from),
            to: sec(scene.to),
            shot: scene.shot,
            ...(scene.seen === undefined ? {} : { shows: cut(scene.seen, SCENE_SHOWN) }),
            ...(scene.text === undefined ? {} : { text: cut(scene.text, FIELD_SHOWN) }),
          })),
        }),
    ...(remarks.length === 0 ? {} : { notes: remarks }),
  };
}

/** What the group a request was sent in is called, with its topic. */
export function groupTitle(store: Pick<AppDeps["store"], "groupOf">, place: Place): string {
  const link = store.groupOf(place);
  if (link === undefined) return "a group the bot no longer serves";
  return link.topic === null ? link.title : `${link.title} · ${link.topic}`;
}

/**
 * Reads what a conversation's turn is told: what is waited for from the speaker, their
 * requests with what can be done to each, the templates, and for an admin where the
 * colleagues' requests stand. In a group the requests are those of the place, whoever sent
 * them, and nothing is told of any other. It changes nothing, and a private chat's state
 * holds no text of anyone else's request.
 */
export function chatState(
  deps: Pick<AppDeps, "config" | "store" | "clock" | "renderer" | "drive">,
  engine: JobEngine,
  at: {
    chatId: number;
    threadId?: number;
    by: number;
    repliedTo?: number;
    quoted?: { by: string; text: string };
    voice: boolean;
    workshop?: Workshop;
  },
): ChatState {
  const { config, store, clock, renderer } = deps;
  const now = clock.now();
  const admin = config.adminIds.includes(at.by);
  const inGroup = isGroup(at.chatId);
  const place: Place = { chatId: at.chatId, threadId: at.threadId ?? 0 };
  const where = whereOf({ id: at.chatId }, place.threadId, at.by);

  /** A gathering request takes a text unless that text is overdue, and a montage takes words until it begins. */
  const takesText = (job: JobRow): boolean => {
    if (job.state !== "collecting" || narrationView(store, job.id)?.open === true) return false;
    const montage = job.kind === "montage";
    if (job.editorText !== "" && !(montage && gatheringNotes(job)?.kind === "button")) return false;
    const waits = montage ? Math.max(GATHERING_MS, config.pendingTextMs) : config.pendingTextMs;
    return now - job.updatedAt <= waits;
  };
  const gathering = store.findCollecting(where);
  const wantsText = gathering !== undefined && takesText(gathering);
  const awaited = store.awaiting(where, inGroup ? now - config.pendingTextMs : 0);
  const outlets = store.outlets();
  /** The bot asked which outlet a request is for. */
  const asksOutlet = (jobId: number): boolean => {
    const job = store.getJob(jobId);
    return job !== undefined && engine.view(job).asksOutlet;
  };
  const narrated = gathering !== undefined && narrationView(store, gathering.id)?.open === true;
  const waitingFor: ChatState["waitingFor"] =
    awaited !== undefined
      ? {
          what: awaited.kind === "answer" && asksOutlet(awaited.jobId) ? "outlet" : awaited.kind,
          jobId: awaited.jobId,
        }
      : wantsText && gathering !== undefined
        ? { what: gathering.kind === "montage" ? "material" : "text", jobId: gathering.id }
        : narrated
          ? { what: "narration", jobId: gathering.id }
          : undefined;

  const describe = (job: JobRow): RequestState => {
    const view = engine.view(job);
    const media = store.listMedia(job.id);
    const count = (kind: string): number => media.filter((item) => item.kind === kind).length;
    const [pictures, clips, sounds] = [count("image"), count("video"), count("audio")];
    const documents = store.listDocuments(job.id).length;
    const can = doable(store, job, view);
    const narration = FINISHED.includes(job.state) ? undefined : narrationView(store, job.id);
    const montage =
      view.montage === undefined || FINISHED.includes(job.state) ? undefined : montageState(view.montage);
    // In a group a colleague can give the text too, by a reply.
    const gathers = waitingFor?.what === "text" || waitingFor?.what === "material";
    if (takesText(job) && (inGroup || (gathers && waitingFor?.jobId === job.id))) {
      can.unshift("start");
    }
    if (awaited?.jobId === job.id && awaited.kind !== "answer") can.push("withdraw");
    return {
      id: job.id,
      ...(inGroup ? { owner: memberName(store, job.ownerId) } : {}),
      ...(!inGroup && isGroup(job.chatId) ? { in: groupTitle(store, job) } : {}),
      state: phraseOf(job),
      can,
      created: minuteIn(job.createdAt, config.timeZone),
      text: cut(job.editorText, TEXT_SHOWN),
      ...(outlets.length > 1 && view.outlets.length > 0 ? { outlet: view.outlets.join(", ") } : {}),
      ...(pictures > 0 ? { pictures } : {}),
      ...(clips > 0 ? { clips } : {}),
      ...(sounds > 0 ? { sounds } : {}),
      ...(documents > 0 ? { documents } : {}),
      ...(view.template === undefined ? {} : { template: view.template }),
      ...(view.language === undefined ? {} : { language: view.language }),
      ...(view.subtitles === undefined ? {} : { subtitles: view.subtitles }),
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
      ...(montage === undefined ? {} : { montage }),
      ...(narration === undefined ? {} : { narration: narrationState(narration) }),
    };
  };

  const whose = inGroup ? { place } : { ownerId: at.by };
  const requests = [
    ...store.listJobs({ ...whose, states: UNFINISHED }),
    ...store.listJobs({ ...whose, states: FINISHED, limit: FINISHED_SHOWN }),
  ].map(describe);

  const answers = (
    messageId: number,
  ): { jobId: number; role: MessageRole | "material"; rev: number } | undefined => {
    const said = store.jobOfMessage(at.chatId, messageId);
    if (said !== undefined) return said;
    const jobId = store.jobOfMedia(at.chatId, messageId);
    return jobId === undefined ? undefined : { jobId, role: "material", rev: 0 };
  };
  const linked = at.repliedTo === undefined ? undefined : answers(at.repliedTo);
  const replied = linked === undefined ? undefined : store.getJob(linked.jobId);

  const link = inGroup ? store.groupOf(place) : undefined;
  const home = inGroup ? store.outletOf(place)?.profile.name : undefined;
  const workshop =
    admin && !inGroup && at.workshop !== undefined ? workshopState(store, at.by, at.workshop) : undefined;
  const style = renderer.templates().find((template) => template.manifest.id === link?.templateId)?.manifest;

  const team =
    admin && !inGroup
      ? store
          .listJobs({ states: [...UNFINISHED, "failed"] })
          .filter((job) => job.ownerId !== at.by)
          .slice(0, TEAM_SHOWN)
          .map((job) => ({
            id: job.id,
            owner:
              job.ownerId === ANONYMOUS_ADMIN
                ? M.hiddenAdmin
                : (store.personName(job.ownerId) ?? String(job.ownerId)),
            ...(isGroup(job.chatId) ? { in: groupTitle(store, job) } : {}),
            state: job.kind === "montage" ? phraseOf(job) : PHRASES[job.state],
            // The rest is its owner's.
            can: doable(store, job, engine.view(job))
              .filter((act) => act === "cancel" || act === "retry")
              .sort((a, b) => a.localeCompare(b)),
          }))
      : undefined;

  const weekday = new Intl.DateTimeFormat("en-GB", { timeZone: config.timeZone, weekday: "long" }).format(
    now,
  );
  return {
    now: `${minuteIn(now, config.timeZone)}, ${weekday} (${config.timeZone})`,
    editor: { name: inGroup ? memberName(store, at.by) : (store.getUser(at.by)?.name ?? ""), admin },
    ...(link === undefined
      ? {}
      : {
          group: {
            title: link.title,
            ...(link.topic === null ? {} : { topic: link.topic }),
            // A style that was deleted since keeps its number, so that nobody takes it for a choice of the bot's.
            style:
              link.templateId === null
                ? null
                : {
                    id: link.templateId,
                    name: style?.name ?? "deleted since: an admin chooses another with /link",
                  },
            ...(home === undefined ? {} : { outlet: home }),
          },
        }),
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
    ...(at.quoted === undefined ? {} : { quoted: at.quoted }),
    requests,
    ...(team === undefined ? {} : { team }),
    outlets: outlets.map(({ profile }) => outletState(profile)),
    glossary: store.terms({ status: "approved" }).length,
    ...(workshop === undefined ? {} : { workshop }),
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
    narrators: store.voices().map(({ name }) => name),
    voice: at.voice,
    drive: deps.drive === undefined ? null : { shareWith: deps.drive.account ?? null },
  };
}
