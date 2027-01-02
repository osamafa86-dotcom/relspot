import {
  type Cut,
  cutSchema,
  MEDIA_FITS,
  type MediaFit,
  SIZE_IDS,
  type SizeId,
  SUBTITLE_LOOKS,
  type SubtitleLook,
} from "@relspot/core";
import { z } from "zod";
import type { DesignChange, DesignFile } from "../design-files.ts";

export type { DesignChange };

import { type RawStory, storyShape } from "../montage/schemas.ts";
import {
  type ClipLines,
  clipLinesSchema,
  type KeptTranslation,
  keptTranslationSchema,
} from "../translation/schemas.ts";

// These shapes are sent to the API as the form its answer must take. The API accepts no
// number or length limits there and no objects with open-ended keys, so field values travel
// as a list of key and value, and every limit is checked in code afterwards (draft.ts).

export interface FieldEntry {
  key: string;
  value: string;
}

/** What Claude returns when it has understood a request, or applied an edit to one. */
export interface Draft {
  outcome: "proposal" | "question";
  /** One short question, in the editor's language. */
  question: string | null;
  /** BCP-47 tag of the editor's text. */
  language: string;
  templateId: string | null;
  /** Empty means the default sizes. */
  sizes: SizeId[];
  /** Text of the first slide. */
  fields: FieldEntry[];
  /** Only when the editor asked for text on other slides. */
  slideFields: { mediaId: string; fields: FieldEntry[] }[];
  placements: { mediaId: string; fit: MediaFit | null; focusX: number | null; focusY: number | null }[];
  /**
   * A montage's video, which stands where a clip would, and the story it was cut from. The
   * bot keeps them with the draft; no model is asked for them in this shape.
   */
  cut?: Cut;
  story?: RawStory;
  /** What the texts were translated from. `language` is then the one they are in now. */
  translation?: KeptTranslation;
  /** The lines under its clips. */
  subtitles?: ClipLines[];
}

/** An edit either gives the changed draft or says the change is beyond the templates. */
export type EditOutcome = Draft | { outcome: "needs_designer"; brief: string };

const fieldEntry = z.strictObject({
  key: z.string().describe("A field key of the chosen template."),
  value: z.string().describe("The field's value, always written as text."),
});

const draftParts = {
  question: z
    .string()
    .nullable()
    .describe('One short question in the editor\'s language when outcome is "question"; null otherwise.'),
  language: z
    .string()
    .describe('BCP-47 tag of the language of the editor\'s text, such as "ar", "tr" or "en".'),
  templateId: z.string().nullable().describe("The id of the chosen template."),
  sizes: z
    .array(z.enum(SIZE_IDS))
    .describe("The sizes the editor asked for. Empty when the editor named none: the defaults are used."),
  fields: z
    .array(fieldEntry)
    .describe("The text on the design; on the first slide when there are several pictures."),
  slideFields: z
    .array(
      z.strictObject({
        mediaId: z.string().describe("The picture of that slide."),
        fields: z.array(fieldEntry),
      }),
    )
    .describe("Text for later slides of an album, only when the editor asked for it. Usually empty."),
  placements: z
    .array(
      z.strictObject({
        mediaId: z.string(),
        fit: z
          .enum(MEDIA_FITS)
          .nullable()
          .describe("How the picture fills its place; null for the template's default."),
        focusX: z
          .number()
          .nullable()
          .describe("0 to 1 from the left: the point to keep in view; null for the centre."),
        focusY: z
          .number()
          .nullable()
          .describe("0 to 1 from the top: the point to keep in view; null for the centre."),
      }),
    )
    .describe("Only for pictures whose subject is off-centre or that must not be cropped. Usually empty."),
};

export const draftSchema: z.ZodType<Draft> = z.strictObject({
  outcome: z.enum(["proposal", "question"]),
  ...draftParts,
});

/** A draft as the bot keeps it: with the video and the story a montage adds to it, and what translating does. */
export const keptDraftSchema: z.ZodType<Draft> = z.strictObject({
  outcome: z.enum(["proposal", "question"]),
  ...draftParts,
  cut: cutSchema.optional(),
  story: storyShape.optional(),
  translation: keptTranslationSchema.optional(),
  subtitles: z.array(clipLinesSchema).optional(),
});

type RawEdit = Omit<Draft, "outcome"> & {
  outcome: "proposal" | "question" | "needs_designer";
  designerBrief: string | null;
};

export const editSchema: z.ZodType<RawEdit> = z.strictObject({
  outcome: z.enum(["proposal", "question", "needs_designer"]),
  designerBrief: z
    .string()
    .nullable()
    .describe(
      'What the editor asked for, in one or two sentences, when outcome is "needs_designer"; null otherwise.',
    ),
  ...draftParts,
});

export const textsSchema: z.ZodType<{ texts: { platform: string; text: string }[] }> = z.strictObject({
  texts: z.array(
    z.strictObject({
      platform: z.string().describe("The platform's id, exactly as listed in the request."),
      text: z.string().describe("The post's text for that platform, ready to publish."),
    }),
  ),
});

/** What the designer returns: a template for the request, with the request's text for its fields. */
export type DesignOutcome =
  | {
      outcome: "design";
      /** Whole files: all of the template, or those that are new or written anew. */
      files: DesignFile[];
      /** Parts put into the files of the template the designer was shown. */
      changes?: DesignChange[];
      /** Empty for a change that leaves the request's text as it is. */
      fields: FieldEntry[];
      note: string;
    }
  /** A correction round found nothing to correct. */
  | { outcome: "keep" }
  /** The request cannot be met by a template; `reason` is for the editor, in the editor's language. */
  | { outcome: "cannot"; reason: string };

interface RawDesign {
  outcome: "design" | "keep" | "cannot";
  files: DesignFile[];
  changes: DesignChange[];
  fields: FieldEntry[];
  note: string;
  reason: string | null;
}

export const designSchema: z.ZodType<RawDesign> = z.strictObject({
  outcome: z.enum(["design", "keep", "cannot"]),
  files: z
    .array(
      z.strictObject({
        name: z.string().describe('The file\'s name, such as "index.html" or "style.css".'),
        content: z.string().describe("The whole file."),
      }),
    )
    .describe(
      'When outcome is "design": every file of a new template, or of a changed one the files that are new or written anew. Empty otherwise.',
    ),
  changes: z
    .array(
      z.strictObject({
        file: z.string().describe("The name of the file the part is in."),
        find: z
          .string()
          .describe("The part as it stands in the file now, copied exactly and long enough to occur once."),
        replace: z.string().describe("What stands there instead; empty to take the part out."),
      }),
    )
    .describe(
      "Parts to put into the template you were shown, made in this order after `files` are laid over it. Empty for a new template.",
    ),
  fields: z
    .array(fieldEntry)
    .describe(
      'The request\'s own text for the fields of the template written; empty to leave it as it is, and unless outcome is "design".',
    ),
  note: z
    .string()
    .describe(
      "One sentence for the editor, in the editor's language, on what was made or changed; empty otherwise.",
    ),
  reason: z
    .string()
    .nullable()
    .describe('Why it cannot be done, for the editor, when outcome is "cannot"; null otherwise.'),
});

export function toDesignOutcome(raw: RawDesign): DesignOutcome {
  if (raw.outcome === "keep") return { outcome: "keep" };
  if (raw.outcome === "cannot") return { outcome: "cannot", reason: raw.reason ?? "" };
  return {
    outcome: "design",
    files: raw.files,
    ...(raw.changes.length === 0 ? {} : { changes: raw.changes }),
    fields: raw.fields,
    note: raw.note,
  };
}

export function toEditOutcome(raw: RawEdit): EditOutcome {
  const { designerBrief, outcome, ...draft } = raw;
  if (outcome === "needs_designer") return { outcome, brief: designerBrief ?? "" };
  return { outcome, ...draft };
}

/** What a conversation may have the bot do. Each is something a button or a command already does. */
export const CHAT_ACTIONS = [
  "start",
  "create",
  "montage",
  "go",
  "narrate",
  "say",
  "no_voice",
  "approve",
  "edit",
  "answer",
  "story",
  "stories",
  "apart",
  "template",
  "style",
  "stop",
  "save",
  "cancel",
  "retry",
  "reopen",
  "withdraw",
  "templates",
  "delete_template",
  "outlet",
  "outlet_open",
  "outlet_tell",
  "outlet_prepare",
  "outlet_approve",
  "outlet_later",
  "outlet_cancel",
  "translate",
  "languages",
  "subtitles",
  "term",
  "remove_term",
  "terms",
] as const;
export type ChatDo = (typeof CHAT_ACTIONS)[number];

/** One thing to do. The parts an action does not use are null. */
export interface ChatAction {
  do: ChatDo;
  jobId: number | null;
  text: string | null;
  templateId: string | null;
  /** The names of the outlets it is for. Empty: the person named none. */
  outlets: string[];
  /** The tags of the languages it is wanted in. Empty: the person named none. */
  languages: string[];
  /** How subtitles are to be drawn. */
  look: SubtitleLook | null;
}

/** A conversation's answer: what the person reads, and what the bot does first. */
export interface ChatAnswer {
  reply: string;
  actions: ChatAction[];
}

export const chatSchema: z.ZodType<ChatAnswer> = z.strictObject({
  reply: z
    .string()
    .describe(
      "What the person reads, in the language they write in. Empty only when the bot's own message says everything.",
    ),
  actions: z
    .array(
      z.strictObject({
        do: z.enum(CHAT_ACTIONS).describe("The action, by its name in the instructions."),
        jobId: z
          .number()
          .nullable()
          .describe("The number of the request the action is for; null for an action that names none."),
        text: z
          .string()
          .nullable()
          .describe(
            "The words the action carries, in the person's own wording, or for `story` the story's number; null when it carries none.",
          ),
        templateId: z
          .string()
          .nullable()
          .describe("A template's id, exactly as the state lists it; null when the action names none."),
        outlets: z
          .array(z.string())
          .describe(
            "The names of the outlets the person named for this, as the state lists them; empty when they named none.",
          ),
        languages: z
          .array(z.string())
          .describe(
            'The languages the person asked for, as BCP-47 tags such as "tr" or "en"; empty when they named none.',
          ),
        look: z
          .enum(SUBTITLE_LOOKS)
          .nullable()
          .describe("The look of subtitles the person named; null when they named none."),
      }),
    )
    .describe("What the bot does now, in this order. Empty when there is only something to say."),
});
