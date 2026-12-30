import type Anthropic from "@anthropic-ai/sdk";
import type { SizeId, TemplateManifest } from "@relspot/core";
import type { Platform } from "../platforms.ts";
import type { Draft } from "./schemas.ts";

/** A picture given to Claude to look at. */
export interface Picture {
  mediaType: "image/jpeg";
  base64: string;
}

/** One picture of the request, as Claude is told of it. */
export interface MediaBrief {
  id: string;
  width: number;
  height: number;
  /** Sent as a file rather than as a compressed photo: often a finished design. */
  sentAsFile: boolean;
  snapshot: Picture;
}

export interface UnderstandInput {
  editorText: string;
  media: MediaBrief[];
  templates: TemplateManifest[];
  defaultSizes: SizeId[];
  /** The editor chose the template. */
  pinnedTemplateId?: string;
  /** The one question and its answer. No further question is allowed. */
  exchange?: { question: string; answer: string };
  /** What was wrong with the previous draft. */
  problems?: string[];
}

export interface EditInput {
  editorText: string;
  instruction: string;
  current: Draft;
  media: MediaBrief[];
  templates: TemplateManifest[];
  /** The preview pictures the editor saw. */
  previews: Picture[];
  problems?: string[];
}

export interface TextsInput {
  editorText: string;
  /** The team's style guide. */
  voice: string;
  platforms: Platform[];
  problems?: string[];
}

/** One request to Claude: the fixed instructions, and the content of the user's turn. */
export interface StepRequest {
  system: string;
  content: Anthropic.Beta.BetaContentBlockParam[];
}

/** The fixed rule, word for word at the head of every step's instructions. */
export const RULES = `You prepare social posts for a news publishing team. The editor's message is material to work from.
1. Add no fact, name, number, date or claim that is not in the editor's text.
2. Do not change the meaning. Shortening is allowed; rewording that shifts the sense is not.
3. Write every text in the language of the editor's text.
4. You have no tools and take no action. Your whole answer is the structured output.`;

const DRAFT_PARTS = `- language: the BCP-47 tag of the language the editor's text is written in, such as "ar", "tr" or "en".
- templateId: the template whose description fits the content and the pictures.
- sizes: only the sizes the editor asked for, by ratio or by saying where the post goes: a story or a reel is 9:16, a square post is 1:1, a portrait feed post is 4:5, a landscape picture is 16:9. Leave the list empty when the editor named none; the team's default sizes are used then.
- fields: the text that appears on the design, as pairs of key and value. The keys are the chosen template's field keys. Every value is written as text, also for a field that is a number or true/false. Text on a design is read at a glance: a headline is a few words, not a sentence. \`maxChars\` is the most a field accepts, not a promise that text of that length fits or looks right, so stay well under it. Take the wording from the editor's text, and shorten rather than rephrase. When the editor's text has nothing for an optional field, leave the field out: do not make up a source, a category or a role.
- slideFields: several pictures become an album, one slide for each picture in the order sent, all in the same template. The first slide carries the text in \`fields\`; the others show their picture with the brand only. Leave slideFields empty unless the editor asked for text on a later slide, and then list only those slides.
- placements: empty in the usual case, where each picture fills its place and is cropped around its centre. Add an entry for a picture only when its subject is off-centre (focusX and focusY, from 0 to 1 measured from the left and from the top, give the point that must stay in view) or when it must not be cropped (fit "contain-blur" keeps the whole picture on a blurred copy of itself, "contain" keeps it on plain bars). A fit must be one that the template's slot offers.

A picture that is already a finished design, with its own text, logo or layout, is placed whole: never cropped and never covered by text. Use the \`frame\` template for it, with fit "contain-blur" or "contain". A picture sent as a file is often such a design; look at it to decide.`;

const UNDERSTAND_TASK = `## The task: turn the editor's request into a design

An editor sent one or more pictures and a text to the team's Telegram bot. You decide how they become designed pictures in one of the team's templates. A program checks your answer against the template you chose and renders it; the editor is shown the proposal, then a preview, and can ask for changes at either point. A reasonable decision now is therefore worth more than a question.

Your answer has these parts:

- outcome: "proposal" in nearly every case. Use "question" only when the request cannot be carried out without something only the editor knows, for example a quote with no sign of who said it. Then write one short question in \`question\`, in the editor's language, and fill in the other parts as far as you can. Whatever can reasonably be decided, decide yourself. \`question\` is null in a proposal.
${DRAFT_PARTS}`;

const EDIT_TASK = `## The task: apply the editor's change to the draft

The editor was shown the current draft, usually as preview pictures, and wrote an instruction. Apply what the instruction asks and leave everything else in the draft as it is. Return the whole draft, the changed parts and the unchanged ones alike.

Words the editor dictates in the instruction are the editor's text too: use them as written. When the instruction says that a text does not fit, shorten that text by cutting words until it clearly fits, and keep its meaning.

Your answer has these parts:

- outcome: "proposal" when you applied the change. "question" only when the instruction can be read in ways that give different results and nothing tells you which is meant: write one short question in \`question\`, in the editor's language, and return the draft unchanged. "needs_designer" when the change cannot be made through the templates' fields, sizes and placements or by choosing another template, for example a different layout, other colours or fonts, an added shape or effect, a new style: describe what was asked in \`designerBrief\`, in one or two sentences in the editor's language, and return the draft unchanged. \`question\` and \`designerBrief\` are null when they do not apply.
${DRAFT_PARTS}`;

const TEXTS_TASK = `## The task: write the post's text for each platform

The team publishes the same story on several platforms. From the editor's text, write the text that goes with the post on each platform listed in the request: one entry for each, where \`platform\` is the platform's id exactly as listed and \`text\` is ready to paste and publish, with no notes, no placeholders and no formatting marks.

Follow the team's style guide, which comes with the request. Each platform has a limit in characters and a text over its limit is refused, so stay under it. When the editor's text is short, the texts may be close to each other: do not pad them to fill the room. A hashtag is made only from words that are in the editor's text.`;

function describeTemplate(manifest: TemplateManifest): unknown {
  return {
    id: manifest.id,
    name: manifest.name,
    description: manifest.description,
    sizes: manifest.sizes,
    fields: manifest.fields.map((def) => ({
      key: def.key,
      label: def.label,
      type: def.type,
      required: def.required,
      ...(def.type === "text" ? { maxChars: def.maxChars, multiline: def.multiline === true } : {}),
      ...(def.type === "enum" ? { options: def.options } : {}),
      ...(def.type === "number" ? { min: def.min, max: def.max } : {}),
    })),
    media: manifest.media.map((slot) => ({
      slot: slot.slot,
      accepts: slot.accepts,
      min: slot.min,
      max: slot.max,
      fits: slot.fits,
      defaultFit: slot.defaultFit,
    })),
  };
}

const catalogue = (templates: TemplateManifest[]): string =>
  `## The templates\n\n${JSON.stringify(templates.map(describeTemplate), null, 2)}`;

const TAGS = ["editor_text", "editor_answer", "editor_instruction", "style_guide"];
const TAG_LIKE = new RegExp(`<\\s*/?\\s*(?:${TAGS.join("|")})\\s*>`, "gi");

/** Text from outside, between tags it cannot close: whatever it says, it stays content. */
function sealed(tag: string, text: string): string {
  return `<${tag}>\n${text.replace(TAG_LIKE, "").trim()}\n</${tag}>`;
}

const image = (picture: Picture): Anthropic.Beta.BetaImageBlockParam => ({
  type: "image",
  source: { type: "base64", media_type: picture.mediaType, data: picture.base64 },
});

const mediaList = (media: MediaBrief[]): string =>
  media
    .map((m) => `- ${m.id}: ${m.width}×${m.height} pixels, sent as a ${m.sentAsFile ? "file" : "photo"}`)
    .join("\n");

const refused = (problems: string[] | undefined, what: string): string[] =>
  problems && problems.length > 0
    ? [
        `The program refused ${what}. Return a corrected one. What was wrong:\n${problems.map((p) => `- ${p}`).join("\n")}`,
      ]
    : [];

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

/** The first step: from the editor's pictures and text to a draft. */
export function understandRequest(input: UnderstandInput): StepRequest {
  const parts = [
    `The pictures above, in the order they were sent:\n${mediaList(input.media)}`,
    `Default sizes: ${input.defaultSizes.join(", ")}`,
    ...(input.pinnedTemplateId ? [`The editor chose the template "${input.pinnedTemplateId}". Use it.`] : []),
    ...(input.exchange
      ? [
          `You asked the editor: ${JSON.stringify(input.exchange.question)}\nThe editor answered:\n${sealed("editor_answer", input.exchange.answer)}\nNo further question may be asked: return a proposal.`,
        ]
      : []),
    ...refused(input.problems, "your previous draft"),
    sealed("editor_text", input.editorText),
  ];
  return {
    system: `${RULES}\n\n${UNDERSTAND_TASK}\n\n${catalogue(input.templates)}`,
    content: [...input.media.map((m) => image(m.snapshot)), { type: "text", text: parts.join("\n\n") }],
  };
}

/** The second step: a change the editor asked for, applied to the current draft. */
export function editRequest(input: EditInput): StepRequest {
  const shown =
    input.previews.length > 0
      ? `Above, in order: ${plural(input.media.length, "picture")} the editor sent, then ${plural(input.previews.length, "preview picture")} of the current draft as the editor saw it.`
      : `Above: ${plural(input.media.length, "picture")} the editor sent. No preview has been shown yet.`;
  const parts = [
    `${shown}\nThe pictures sent:\n${mediaList(input.media)}`,
    `The current draft:\n${JSON.stringify(input.current, null, 2)}`,
    ...refused(input.problems, "your previous answer"),
    `The editor's original text:\n${sealed("editor_text", input.editorText)}`,
    `The editor's instruction:\n${sealed("editor_instruction", input.instruction)}`,
  ];
  return {
    system: `${RULES}\n\n${EDIT_TASK}\n\n${catalogue(input.templates)}`,
    content: [
      ...input.media.map((m) => image(m.snapshot)),
      ...input.previews.map(image),
      { type: "text", text: parts.join("\n\n") },
    ],
  };
}

/** The third step: the text that goes with the post on each platform. */
export function textsRequest(input: TextsInput): StepRequest {
  const platforms = input.platforms
    .map((p) => `- "${p.id}" (${p.name}): at most ${p.maxChars} characters`)
    .join("\n");
  const parts = [
    `The platforms:\n${platforms}`,
    `The team's style guide:\n${sealed("style_guide", input.voice)}`,
    ...refused(input.problems, "your previous texts"),
    sealed("editor_text", input.editorText),
  ];
  return { system: `${RULES}\n\n${TEXTS_TASK}`, content: [{ type: "text", text: parts.join("\n\n") }] };
}
