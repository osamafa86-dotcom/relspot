import { SUBTITLE_LOOKS } from "@relspot/core";
import { z } from "zod";

// Shapes as the models are asked for them: every key always there, and no limits on lengths
// and numbers, which not every provider takes. What is out of bounds is found in the code.

/** What an editor's words ask of language and subtitles. */
export const wishSchema = z.strictObject({
  languages: z
    .array(z.string())
    .describe(
      'BCP-47 tags, such as "tr", of the languages the finished work is wanted in. Empty: none is named.',
    ),
  subtitles: z.boolean().describe("What people say in the clip is to stand on it as text."),
  look: z.enum(["", ...SUBTITLE_LOOKS]).describe("The look of the subtitles they name. Empty: none."),
  bare: z.boolean().describe("The subtitles alone are wanted on the clip, without any design."),
  material: z
    .boolean()
    .describe("The text holds something to publish or translate, beside what it asks of the work."),
});
export type RawWish = z.output<typeof wishSchema>;

const doubts = z
  .array(z.string())
  .describe(
    "What a person who knows the matter should check, each in a few words in the language of the original. Usually empty.",
  );

/** The texts of a post in another language. */
export const translationSchema = z.strictObject({
  texts: z
    .array(
      z.strictObject({
        id: z.string().describe("The id of the text, as it was given."),
        text: z.string().describe("The whole text in the target language."),
      }),
    )
    .describe("Every text that was given, each once."),
  doubts,
});
export type RawTranslation = z.output<typeof translationSchema>;

const span = z.strictObject({
  from: z.number().describe("The number of the first word this line stands for."),
  to: z.number().describe("The number of the last one."),
  text: z.string().describe("The line, in the target language."),
  key: z
    .string()
    .describe("The last words of the line, the ones set apart. Empty where no key is asked for."),
});

/** What is said in a clip, as lines of subtitles that each stand for some of its words. */
export const speechSchema = z.strictObject({
  cues: z.array(span).describe("The lines in their order. Together they stand for every word that is said."),
  speakers: z
    .array(
      z.strictObject({
        speaker: z.string().describe('The speaker as the transcript calls them, such as "speaker 1".'),
        name: z.string().describe("Their name in the target language's letters. Empty: nobody says it."),
        role: z.string().describe("What they are, in a few words in the target language. Empty: not known."),
      }),
    )
    .describe("The speakers whose name or role the material states. No one else."),
  names: z
    .array(z.string())
    .describe(
      'The names and terms in these lines, each as "original = translation", for the parts that follow.',
    ),
  doubts,
});
export type RawSpeech = z.output<typeof speechSchema>;
export type RawSpan = z.output<typeof span>;

/** What a second reader changes in a translation. */
export const reviewSchema = z.strictObject({
  texts: z
    .array(
      z.strictObject({
        id: z.string().describe("The id of the text."),
        text: z.string().describe("The whole text as it should be."),
        key: z.string().describe("Its key, where the text came with one. Empty otherwise."),
      }),
    )
    .describe("Only the texts that have to change. Empty when the translation stands as it is."),
  doubts,
});
export type RawReview = z.output<typeof reviewSchema>;

/** What an editor's words change in lines of subtitles. */
export const linesSchema = z.strictObject({
  lines: z
    .array(
      z.strictObject({
        no: z.number().describe("The number of the line."),
        text: z.string().describe("The whole line as it should be."),
        key: z.string().describe("Its key, where the line came with one. Empty otherwise."),
      }),
    )
    .describe("Only the lines the editor wants changed."),
  rest: z
    .string()
    .describe(
      "What else the editor asks for that is not about the words of the lines, in their own words. Empty: nothing.",
    ),
  question: z
    .string()
    .describe("One short question in the editor's language when it is not clear what they want. Else empty."),
});
export type RawLines = z.output<typeof linesSchema>;

/** The words a correction settles for every later translation. */
export const learnedSchema = z.strictObject({
  terms: z
    .array(
      z.strictObject({
        source: z
          .string()
          .describe("The name or term in the original, in its plain form, without letters joined on."),
        target: z
          .string()
          .describe("What it is to be in the other language, in its plain form, without endings."),
      }),
    )
    .describe("Empty when the corrections settle no name and no term."),
});
export type RawLearned = z.output<typeof learnedSchema>;

// ----- as a draft keeps them

/** Where in a file the words of a line are. */
const origin = z.strictObject({ mediaId: z.string(), fromSec: z.number(), toSec: z.number() });

const keptLine = z.strictObject({
  fromSec: z.number(),
  toSec: z.number(),
  source: z.string(),
  text: z.string(),
  key: z.string().optional(),
  speaker: z.string().optional(),
  /** What the translator wrote there, where a person wrote something else. */
  was: z.string().optional(),
  /** Of the lines of a montage: by this they find their words again when it is cut anew. */
  of: origin.optional(),
});
export type KeptLine = z.output<typeof keptLine>;

/** The lines under one clip. */
export const clipLinesSchema = z.strictObject({
  mediaId: z.string(),
  /** The language that is spoken. */
  from: z.string(),
  /** The one the lines are in. */
  language: z.string(),
  /** How long the clip lasts. */
  sec: z.number(),
  lines: z.array(keptLine),
  /** Of a montage: what had a line that a person took out. It gets none when it is cut anew. */
  dropped: z.array(origin).optional(),
  /** What a person should check, in the words they read. */
  doubts: z.array(z.string()),
  reviewed: z.boolean(),
});
export type ClipLines = z.output<typeof clipLinesSchema>;

/** What a draft's texts were translated from. */
export const keptTranslationSchema = z.strictObject({
  from: z.string(),
  to: z.string(),
  /** Each text before it was translated, by its unit. */
  source: z.record(z.string(), z.string()),
  /** Each as the translator wrote it, before anybody corrected it. */
  first: z.record(z.string(), z.string()),
  doubts: z.array(z.string()),
  reviewed: z.boolean(),
});
export type KeptTranslation = z.output<typeof keptTranslationSchema>;
