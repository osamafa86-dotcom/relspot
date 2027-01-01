import { cutSec, type JobSpec, sceneStarts, type TemplateManifest } from "@relspot/core";
import { InlineKeyboard } from "grammy";
import type { Draft } from "./claude/schemas.ts";
import { shownFields } from "./draft.ts";
import { B, type Design, type Gathered, M, type StoriesShown } from "./messages.ts";
import type { OutletRow } from "./store/store.ts";

/** What a message of the bot shows: its text, and the buttons under it when it has any. */
export interface Card {
  text: string;
  buttons?: InlineKeyboard;
}

/** What stands in a piece as a clip: the clips, and the videos cut from several files. */
export const clipIds = (spec: Pick<JobSpec, "media" | "cuts">): Set<string> =>
  new Set([
    ...spec.media.filter((item) => item.kind === "video").map((item) => item.id),
    ...(spec.cuts ?? []).map((cut) => cut.id),
  ]);

interface About {
  /** The page it is for, where there are several. */
  outlet?: string | undefined;
  /** There are several, so it can be taken to another. */
  several?: boolean;
}

const design = (
  jobId: number,
  draft: Draft,
  spec: JobSpec,
  manifest: TemplateManifest,
  about: About,
): Design => {
  const clips = clipIds(spec);
  const isClip = (piece: JobSpec["pieces"][number]): boolean =>
    Object.values(piece.media).some((placed) => placed.some((p) => clips.has(p.mediaId)));
  return {
    jobId,
    ...(about.outlet === undefined ? {} : { outlet: about.outlet }),
    template: manifest.name,
    sizes: spec.pieces[0]?.sizes ?? [],
    slides: spec.pieces.length,
    clips: spec.pieces.filter(isClip).length,
    fields: shownFields(draft, manifest),
  };
};

/**
 * What a montage has gathered, with the button that begins it once there is something to show.
 * `apart`: its clips could as well be a video each. `notes`: what came of what was sent.
 */
export function gatheringCard(g: Gathered, opts: { apart?: boolean; notes?: string[] } = {}): Card {
  const buttons = new InlineKeyboard();
  if (g.clips + g.pictures > 0) {
    buttons.text(B.beginMontage, `j:${g.jobId}:begin`).row();
    if (opts.apart === true) buttons.text(B.apart, `j:${g.jobId}:apart`);
  }
  buttons.text(B.cancel, `j:${g.jobId}:cancel`);
  return { text: [...(opts.notes ?? []), M.gathering(g)].join("\n\n"), buttons };
}

/** A montage that waits no more, with the button that begins it with what it has. */
export const gatheringOverCard = (g: Gathered): Required<Card> => ({
  text: M.gatheringOver(g),
  buttons: new InlineKeyboard().text(B.beginMontage, `j:${g.jobId}:begin`),
});

/** The proposal: what the design will say and look like, before anything is rendered. */
export function proposalCard(
  jobId: number,
  draft: Draft,
  spec: JobSpec,
  manifest: TemplateManifest,
  about: About = {},
): Card {
  const buttons = new InlineKeyboard()
    .text(B.go, `j:${jobId}:go`)
    .text(B.otherTemplate, `j:${jobId}:tpl`)
    .row()
    .text(B.newStyle, `j:${jobId}:style`);
  if (about.several === true) buttons.text(B.outlet, `j:${jobId}:outlets`).row();
  return {
    text: M.proposal(design(jobId, draft, spec, manifest, about)),
    buttons: buttons.text(B.cancel, `j:${jobId}:cancel`),
  };
}

/** What a preview shows, in words. It has no buttons: the preview carries them. */
export function summaryCard(
  jobId: number,
  draft: Draft,
  spec: JobSpec,
  manifest: TemplateManifest,
  about: About = {},
): Card {
  return { text: M.summary(design(jobId, draft, spec, manifest, about)) };
}

/** A message of Telegram carries this much. */
const MESSAGE_LIMIT = 4096;
const fitted = (text: string): string =>
  text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT - 1)}…` : text;

/** How much of each scene is told in words, by what one message has room for. */
const SCENE_WORDS = [70, 24, 0];

/**
 * What the preview of a montage shows: its card, its story and every scene with its number,
 * the shot it is from and when it begins. `scenes` are in the order of the cut. Of a long
 * video each scene is told in fewer words, so that all of them stand there.
 */
export function cutSummaryCard(
  jobId: number,
  draft: Draft,
  spec: JobSpec,
  manifest: TemplateManifest,
  scenes: { shot: number; seen?: string }[],
  about: About = {},
): Card {
  const { cut, story } = draft;
  const { text } = summaryCard(jobId, draft, spec, manifest, about);
  if (cut === undefined) return { text };
  const starts = sceneStarts(cut);
  const listed = cut.scenes.map((scene, index) => ({
    no: index + 1,
    atSec: starts[index] ?? 0,
    ...(scenes[index] ?? { shot: 0 }),
    ...(scene.text === undefined ? {} : { text: scene.text.text }),
  }));
  const forms = SCENE_WORDS.map(
    (words) => `${text}\n\n${M.scenes(story?.title ?? "", cutSec(cut), listed, words)}`,
  );
  return { text: forms.find((form) => form.length <= MESSAGE_LIMIT) ?? fitted(forms.at(-1) ?? text) };
}

/** The material of a montage is being read. `apart`: its clips could as well be a video each. */
export function readingCard(jobId: number, text: string, apart: boolean): Card {
  const buttons = new InlineKeyboard();
  if (apart) buttons.text(B.apart, `j:${jobId}:apart`);
  return { text, buttons: buttons.text(B.cancel, `j:${jobId}:cancel`) };
}

/** The stories of a montage to choose from: what stands in the place of a proposal. */
export function storiesCard(shown: StoriesShown, apart: boolean, several = false): Card {
  const { jobId } = shown;
  const buttons = new InlineKeyboard();
  shown.stories.forEach((_, index) => {
    buttons.text(B.story(index + 1), `j:${jobId}:story:${index + 1}`);
  });
  buttons.row();
  if (several) buttons.text(B.outlet, `j:${jobId}:outlets`);
  if (apart) buttons.text(B.apart, `j:${jobId}:apart`);
  return { text: M.stories(shown), buttons: buttons.text(B.cancel, `j:${jobId}:cancel`) };
}

/** One button for each template, two to a row, and a way back. */
export function templateMenu(jobId: number, templates: TemplateManifest[]): Card {
  const buttons = new InlineKeyboard();
  templates.forEach((manifest, index) => {
    buttons.text(manifest.name, `j:${jobId}:set:${manifest.id}`);
    if (index % 2 === 1) buttons.row();
  });
  buttons.row().text(B.back, `j:${jobId}:back`);
  return { text: M.chooseTemplate(jobId), buttons };
}

/** One button for each page, two to a row, and one for all of them. The one it is for is marked. */
function outletButtons(
  jobId: number,
  outlets: readonly OutletRow[],
  current?: number | null,
): InlineKeyboard {
  const buttons = new InlineKeyboard();
  // Telegram takes a hundred buttons under a message. An outlet beyond that is chosen by its name.
  outlets.slice(0, 96).forEach(({ id, profile: { name } }, index) => {
    buttons.text(id === current ? `✓ ${name}` : name, `j:${jobId}:for:${id}`);
    if (index % 2 === 1) buttons.row();
  });
  return buttons.row().text(B.allOutlets, `j:${jobId}:for:all`);
}

/** The question which page a request is for. A reply with its name answers it as well. */
export const whichOutletCard = (jobId: number, outlets: readonly OutletRow[], inGroup = false): Card => ({
  text: M.whichOutlet(jobId, inGroup),
  buttons: outletButtons(jobId, outlets).text(B.cancel, `j:${jobId}:cancel`),
});

/** The pages a request can be taken to, and a way back. */
export const outletMenu = (jobId: number, outlets: readonly OutletRow[], current: number | null): Card => ({
  text: M.chooseOutlet(jobId),
  buttons: outletButtons(jobId, outlets, current).text(B.back, `j:${jobId}:back`),
});

/** `inGroup`: whoever is there can answer it, by a reply. */
export function questionCard(jobId: number, question: string, inGroup = false): Card {
  return {
    text: M.question(jobId, question, inGroup),
    buttons: new InlineKeyboard().text(B.cancel, `j:${jobId}:cancel`),
  };
}

/** What went wrong, with the button that tries again when trying again can help. */
export function failureCard(jobId: number, text: string, retry: boolean): Card {
  return retry ? { text, buttons: new InlineKeyboard().text(B.retry, `j:${jobId}:retry`) } : { text };
}

/**
 * The request was delivered. A style of its own that the team has not saved can be saved from
 * here. `approvedBy` is said in a group, where anyone can approve.
 */
export function deliveredCard(
  jobId: number,
  files: number,
  saveStyle: boolean,
  about: About & { approvedBy?: string | undefined } = {},
): Card {
  const text = M.delivered(jobId, files, about);
  return saveStyle ? { text, buttons: new InlineKeyboard().text(B.saveStyle, `j:${jobId}:save`) } : { text };
}

/** The job waits for a render or is being rendered. It can still be called off. */
export function renderingCard(jobId: number, text: string): Card {
  return { text, buttons: new InlineKeyboard().text(B.cancel, `j:${jobId}:cancel`) };
}

/** The job is being designed. The design can be stopped: the job is then as it was. */
export function designingCard(jobId: number, text: string): Card {
  return { text, buttons: new InlineKeyboard().text(B.stopDesign, `j:${jobId}:halt`) };
}

/** The question for a new style. It can be taken back. */
export function styleQuestion(jobId: number): Card {
  return { text: M.typeStyle(jobId), buttons: new InlineKeyboard().text(B.unask, `j:${jobId}:unask`) };
}

/** The buttons under a preview. [اعتماد] names the revision it approves. `stories`: it has others to offer. */
export function previewButtons(
  jobId: number,
  rev: number,
  opts: { stories?: boolean; several?: boolean } = {},
): InlineKeyboard {
  const buttons = new InlineKeyboard()
    .text(B.approve, `j:${jobId}:ok:${rev}`)
    .text(B.edit, `j:${jobId}:edit`)
    .row();
  if (opts.stories === true) buttons.text(B.otherStory, `j:${jobId}:stories`).row();
  buttons.text(B.otherTemplate, `j:${jobId}:tpl`).text(B.newStyle, `j:${jobId}:style`);
  return opts.several === true ? buttons.row().text(B.outlet, `j:${jobId}:outlets`) : buttons;
}

/** The card with a line of news above it. */
export const withNote = (note: string, card: Card): Card => ({
  ...card,
  text: fitted(`${note}\n\n${card.text}`),
});
