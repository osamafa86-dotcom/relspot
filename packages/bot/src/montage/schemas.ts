import { SCENE_TEXT_KINDS, type SceneTextKind, SIZE_IDS, type SizeId } from "@relspot/core";
import { z } from "zod";
import type { FieldEntry } from "../claude/schemas.ts";
import { USES, type Use } from "./log.ts";

// As in claude/schemas.ts, limits are checked in code. Nothing here may be null: a part a
// scene does not use is empty or 0, which every provider's structured output can carry.

export interface RawHeard {
  language: string;
  lines: { fromSec: number; toSec: number; speaker: string; text: string }[];
}

export const heardSchema: z.ZodType<RawHeard> = z.strictObject({
  language: z.string().describe('BCP-47 tag of the language spoken, such as "ar"; empty when nobody speaks.'),
  lines: z
    .array(
      z.strictObject({
        fromSec: z.number().describe("Seconds from the start of the recording to the sentence's first word."),
        toSec: z.number().describe("Seconds from the start of the recording to the end of its last word."),
        speaker: z.string().describe('The same label for the same voice: "speaker 1", "speaker 2".'),
        text: z.string().describe("The words, exactly as spoken, in the language spoken."),
      }),
    )
    .describe("One entry for each sentence, in order. Empty when nobody speaks."),
});

export interface RawLook {
  shot: number;
  seen: string;
  use: Use;
  whole: boolean;
  focus: { picture: number; x: number; y: number }[];
}

export const footageSchema: z.ZodType<{ shots: RawLook[] }> = z.strictObject({
  shots: z.array(
    z.strictObject({
      shot: z.number().describe("The shot's number, as written on its picture and in the list."),
      seen: z
        .string()
        .describe("What is seen, in one short sentence: who or what, doing what, how near, from where."),
      use: z.enum(USES).describe("How good the shot is to tell a story with."),
      whole: z
        .boolean()
        .describe("True only when a crop would lose what matters: a document, a screen, a map, a sign."),
      focus: z
        .array(
          z.strictObject({
            picture: z.number().describe("1 for the shot's first picture, 2 for its second."),
            x: z.number().describe("0 to 1 from the left of that picture: the point to keep in view."),
            y: z.number().describe("0 to 1 from its top."),
          }),
        )
        .describe("The point that has to stay in view, for each of the shot's pictures."),
    }),
  ),
});

export interface RawScene {
  shot: number;
  fromSec: number;
  toSec: number;
  speed: number;
  whole: boolean;
  join: "cut" | "dissolve";
  sound: "full" | "low" | "off";
  voice: { file: string; fromSec: number };
  text: { kind: SceneTextKind | "none"; text: string; detail: string };
}

export interface RawStory {
  title: string;
  summary: string;
  language: string;
  templateId: string;
  sizes: SizeId[];
  fields: FieldEntry[];
  scenes: RawScene[];
  music: { file: string; fromSec: number; level: number };
}

export const storyShape: z.ZodType<RawStory> = z.strictObject({
  title: z.string().describe("The story's angle in a few words, in the language of the team's material."),
  summary: z.string().describe("How it begins, goes on and ends, in one or two sentences, for the editor."),
  language: z.string().describe('BCP-47 tag of the language of the text on the screen, such as "ar".'),
  templateId: z.string().describe("The id of the template the video is made in."),
  sizes: z.array(z.enum(SIZE_IDS)).describe("The sizes the editor asked for. Empty for the default sizes."),
  fields: z
    .array(
      z.strictObject({
        key: z.string().describe("A field key of the chosen template."),
        value: z.string().describe("The field's value, always written as text."),
      }),
    )
    .describe("The text of the template's own card."),
  scenes: z
    .array(
      z.strictObject({
        shot: z.number().describe("The number of the shot."),
        fromSec: z.number().describe("Where the scene begins, in seconds of the file. For a picture, 0."),
        toSec: z
          .number()
          .describe("Where it ends, in seconds of the file. For a picture, how long it is shown."),
        speed: z.number().describe("1 in nearly every case; 0.5 is half as fast, 2 twice as fast."),
        whole: z.boolean().describe("True to show the whole picture on a blurred copy of itself."),
        join: z.enum(["cut", "dissolve"]).describe("How the scene begins."),
        sound: z
          .enum(["full", "low", "off"])
          .describe("The scene's own sound: heard, kept low as the air of the place, or off."),
        voice: z
          .strictObject({
            file: z.string().describe("The file heard instead of the scene's own sound, or empty for none."),
            fromSec: z.number().describe("From which second of that file; 0 when there is none."),
          })
          .describe("A voice that runs over the scene."),
        text: z
          .strictObject({
            kind: z.enum(["none", ...SCENE_TEXT_KINDS]),
            text: z.string().describe("The words on the screen; empty when kind is none."),
            detail: z.string().describe("The smaller line that goes with them; empty for none."),
          })
          .describe("What the scene says in writing."),
      }),
    )
    .describe("The scenes, in order."),
  music: z
    .strictObject({
      file: z.string().describe("A music file of the material, or empty for none."),
      fromSec: z.number().describe("From which second of it."),
      level: z.number().describe("0 to 1: 1 is the usual level under footage."),
    })
    .describe("Music under the whole video."),
});

const askedSec = z
  .number()
  .describe(
    "The length the editor named for the video, in seconds: two minutes are 120, and of a range its middle. 0 when they named none, or several for several videos.",
  );

export const storySchema: z.ZodType<{
  question: string;
  askedSec: number;
  stories: RawStory[];
}> = z.strictObject({
  question: z
    .string()
    .describe(
      "One short question for the editor, only when no story can be made without its answer; else empty.",
    ),
  askedSec,
  stories: z.array(storyShape).describe("Up to three different stories, the best one first."),
});

/** The stories told of some material, or the question that comes before them. */
export interface StoryOutcome {
  question: string | null;
  stories: RawStory[];
  /** The length the editor named, in seconds; 0 or nothing when they named none. */
  askedSec?: number;
}

export interface RawRecut {
  outcome: "story" | "question" | "needs_designer";
  question: string;
  designerBrief: string;
  note: string;
  askedSec: number;
  story: RawStory;
}

export const recutSchema: z.ZodType<RawRecut> = z.strictObject({
  outcome: z.enum(["story", "question", "needs_designer"]),
  question: z.string().describe('One short question for the editor when outcome is "question"; else empty.'),
  designerBrief: z
    .string()
    .describe(
      'What the editor asked for, in one or two sentences, when outcome is "needs_designer"; else empty.',
    ),
  note: z
    .string()
    .describe("One sentence for the editor, in the editor's language, on what was changed; else empty."),
  askedSec,
  story: storyShape.describe("The whole video after the change; unchanged when nothing was changed."),
});

/** A change of the video; or a question; or a change of the look, which is the designer's. */
export type RecutOutcome =
  | { outcome: "story"; story: RawStory; note: string; askedSec?: number }
  | { outcome: "question"; question: string }
  | { outcome: "needs_designer"; brief: string };

export function toRecutOutcome(raw: RawRecut): RecutOutcome {
  if (raw.outcome === "question") return { outcome: "question", question: raw.question.trim() };
  if (raw.outcome === "needs_designer") return { outcome: "needs_designer", brief: raw.designerBrief.trim() };
  return { outcome: "story", story: raw.story, note: raw.note.trim(), askedSec: raw.askedSec };
}
