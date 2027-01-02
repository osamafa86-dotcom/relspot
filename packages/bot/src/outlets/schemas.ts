import { SIZE_IDS, SUBTITLE_LOOKS } from "@relspot/core";
import { z } from "zod";
import { PLATFORMS } from "../platforms.ts";

/** Which outlets a text asks the work to be made for, as a model answers it. */
export const outletsMeantSchema = z.strictObject({
  outlets: z
    .array(z.number())
    .describe("The numbers of the outlets this request is to be made for. Empty when it does not say."),
});
export type OutletsMeant = z.output<typeof outletsMeantSchema>;

/** The parts of an outlet's identity: what each line of its card is about. */
export const OUTLET_PARTS = [
  ...(["name", "aliases", "language", "logo", "colors", "fonts", "templates", "sizes", "networks"] as const),
  ...(["headlineMax", "sourceRequired", "banned", "maxVideoSec", "signature", "hashtags"] as const),
  ...(["subtitles", "style", "notes"] as const),
] as const;
export type OutletPart = (typeof OUTLET_PARTS)[number];

const color = (what: string) => z.string().describe(`${what} As #RRGGBB.`);

/**
 * An outlet's identity as a model writes it: every part always there, and empty (or 0) where
 * nothing is known of it. Files are named by the ids they were shown under. The program makes
 * a profile of it, and puts right what it can.
 */
export const outletAnswerSchema = z.strictObject({
  name: z
    .string()
    .describe("The outlet's name as it writes it. Empty when nobody said and no picture shows it."),
  aliases: z
    .array(z.string())
    .describe("Other names people call it by: short forms, its name in other letters."),
  language: z
    .string()
    .describe(
      'BCP-47 tag, such as "ar", of the one language everything of it is written in. Empty: not fixed.',
    ),
  primary: color("The dark ground of its designs: panels and cards with text on them."),
  onPrimary: color("The text on that ground."),
  accent: color("The one strong colour that marks it: strips, labels, the highlighted words."),
  onAccent: color("The text on the accent."),
  background: color("Its light ground."),
  text: color("The text on the light ground."),
  muted: color("Quieter text on the light ground."),
  headingFont: z.string().describe("The id of the font file its headlines are set in. Empty: none was sent."),
  headingWeight: z.number().describe("The weight of its headlines, 100 to 900. 0: as usual."),
  bodyFont: z.string().describe("The id of the font file of its other text. Empty: none was sent."),
  bodyWeight: z.number().describe("The weight of that text, 100 to 900. 0: as usual."),
  logo: z.string().describe("The id of the picture that is its logo alone. Empty: none was sent."),
  logoOnDark: z
    .string()
    .describe("The id of a second version of the logo made for dark grounds. Empty: there is only one."),
  templates: z.array(z.string()).describe("Ids of the only templates it works in. Empty: any of them."),
  sizes: z.array(z.enum(SIZE_IDS)).describe("The sizes its posts are made in. Empty: the usual ones."),
  networks: z
    .array(z.enum(Object.keys(PLATFORMS) as [string, ...string[]]))
    .describe("The networks it posts on. Empty: all of them."),
  headlineMax: z.number().describe("The longest headline in characters, when one is set. 0: none is."),
  sourceRequired: z.boolean().describe("Whether every post has to name its source."),
  banned: z.array(z.string()).describe("Words and phrases it never uses, when the admin named some."),
  maxVideoSec: z.number().describe("The longest video in seconds, when one is set. 0: none is."),
  notes: z.string().describe("What else the admin said it holds to, in their words. Empty: nothing."),
  style: z
    .string()
    .describe("How it writes, in two to six short lines of the admin's language. Empty: unknown."),
  hashtags: z.array(z.string()).describe("Hashtags that stand in every post of it, each with its #."),
  signature: z.string().describe("The line every post of it ends with, word for word. Empty: none."),
  subtitles: z
    .enum([...SUBTITLE_LOOKS, ""])
    .describe(
      'The look of the subtitles under its clips, when the admin names one: "line" (شرطة الشعار) or "headline" (المانشيت). Empty: as usual.',
    ),
  said: z
    .array(z.enum(OUTLET_PARTS))
    .describe("The parts the admin's own words state, not read off a picture."),
  remarks: z
    .array(z.string())
    .describe(
      "At most three short remarks to the admin, in their language, on what they have to decide. Usually empty.",
    ),
});
export type OutletAnswer = z.output<typeof outletAnswerSchema>;
