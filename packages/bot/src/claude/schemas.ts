import { MEDIA_FITS, type MediaFit, SIZE_IDS, type SizeId } from "@relspot/core";
import { z } from "zod";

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

export function toEditOutcome(raw: RawEdit): EditOutcome {
  const { designerBrief, outcome, ...draft } = raw;
  if (outcome === "needs_designer") return { outcome, brief: designerBrief ?? "" };
  return { outcome, ...draft };
}
