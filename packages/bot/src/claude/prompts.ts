import type Anthropic from "@anthropic-ai/sdk";
import type { SizeId, TemplateManifest } from "@relspot/core";
import type { DesignFile } from "../design-files.ts";
import type { Platform } from "../platforms.ts";
import type { Draft, FieldEntry } from "./schemas.ts";

/** A picture given to Claude to look at. */
export interface Picture {
  mediaType: "image/jpeg";
  base64: string;
}

/** One picture or clip of the request, as Claude is told of it. */
export interface MediaBrief {
  id: string;
  kind: "image" | "video";
  /** The upright size, in pixels. */
  width: number;
  height: number;
  /** Sent as a file rather than the ordinary way, where Telegram compresses it: often a finished design. */
  sentAsFile: boolean;
  /** The picture itself, made small; for a clip, three moments of it in one picture. */
  snapshot: Picture;
  /** A clip's length and whether it has sound. */
  durationSec?: number;
  hasAudio?: boolean;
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

export interface DesignInput {
  /** What the editor asked for: the style described, or the change to the design. */
  brief: string;
  /** The editor's reference picture. */
  reference?: Picture;
  editorText: string;
  media: MediaBrief[];
  /** The request's present draft: its text is what the design carries. */
  current: Draft;
  /** The sizes the design has to work in. */
  sizes: SizeId[];
  /** The team's guide to writing a template (templates/README.md), and the shared stylesheet. */
  contract: string;
  baseCss: string;
  /** The brand in words: its colours and typefaces, as brand.css names them. */
  brand: string;
  /** "current": the template to change. "example": a template to learn the form from. */
  base: { role: "current" | "example"; files: DesignFile[] };
  /** A correction round: what was written, what the program found, and how each size looks. */
  review?: { files: DesignFile[]; fields: FieldEntry[]; problems: string[]; pictures: Picture[] };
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
- templateId: the template whose description fits the content and the pictures or clips. A clip needs a template that takes clips: \`takes\` in the catalogue lists what each template takes.
- sizes: only the sizes the editor asked for, by ratio or by saying where the post goes: a story or a reel is 9:16, a square post is 1:1, a portrait feed post is 4:5, a landscape picture is 16:9. Leave the list empty when the editor named none; the team's default sizes are used then.
- fields: the text that appears on the design, as pairs of key and value. The keys are the chosen template's field keys. Every value is written as text, also for a field that is a number or true/false. Text on a design is read at a glance: a headline is a few words, not a sentence. \`maxChars\` is the most a field accepts, not a promise that text of that length fits or looks right, so stay well under it. Take the wording from the editor's text, and shorten rather than rephrase. When the editor's text has nothing for an optional field, leave the field out: do not make up a source, a category or a role.
- slideFields: several pictures or clips become one post of several slides, one for each in the order sent, all in the same template; a picture becomes a designed picture and a clip becomes its own video. The first slide carries the text in \`fields\`; the others show their picture or clip with the brand only. Leave slideFields empty unless the editor asked for text on a later slide, and then list only those slides.
- placements: empty in the usual case, where each picture or clip fills its place and is cropped around its centre. Add an entry only when the subject is off-centre (focusX and focusY, from 0 to 1 measured from the left and from the top, give the point that must stay in view) or when it must not be cropped (fit "contain-blur" keeps the whole picture on a blurred copy of itself, "contain" keeps it on plain bars). A fit must be one that the template's slot offers.

A picture that is already a finished design, with its own text, logo or layout, is placed whole: never cropped and never covered by text. Use the \`frame\` template for it, with fit "contain-blur" or "contain". A picture sent as a file is often such a design; look at it to decide.

A request may hold clips. You are never shown a clip as video: the picture that stands for it shows three moments of it in order, from near its start, its middle and near its end, side by side for an upright clip and one under the other for a wide one. Judge the clip from all three. The design is laid over the clip and its text comes in and leaves as the clip plays; you write that text exactly as for a picture. A clip's focus point is measured on its own frame, not on the picture of three, and has to keep the subject in view at all three moments. When the subject moves too far for one crop, or the frame is so far from the size asked for that what matters would be cut away, use fit "contain-blur", which keeps the whole frame. A clip sent as a video was compressed by Telegram; a clip sent as a file is the editor's original.`;

const UNDERSTAND_TASK = `## The task: turn the editor's request into a design

An editor sent one or more pictures or clips and a text to the team's Telegram bot. You decide how they become designed pictures and videos in one of the team's templates. A program checks your answer against the template you chose and renders it; the editor is shown the proposal, then a preview, and can ask for changes at either point. A reasonable decision now is therefore worth more than a question.

Your answer has these parts:

- outcome: "proposal" in nearly every case. Use "question" only when the request cannot be carried out without something only the editor knows, for example a quote with no sign of who said it. Then write one short question in \`question\`, in the editor's language, and fill in the other parts as far as you can. Whatever can reasonably be decided, decide yourself. \`question\` is null in a proposal.
${DRAFT_PARTS}`;

const EDIT_TASK = `## The task: apply the editor's change to the draft

The editor was shown the current draft, usually as preview pictures (for a clip, a still of it), and wrote an instruction. Apply what the instruction asks and leave everything else in the draft as it is. Return the whole draft, the changed parts and the unchanged ones alike.

Words the editor dictates in the instruction are the editor's text too: use them as written. When the instruction says that a text does not fit, shorten that text by cutting words until it clearly fits, and keep its meaning.

Your answer has these parts:

- outcome: "proposal" when you applied the change. "question" only when the instruction can be read in ways that give different results and nothing tells you which is meant: write one short question in \`question\`, in the editor's language, and return the draft unchanged. "needs_designer" when the change cannot be made through the templates' fields, sizes and placements or by choosing another template, for example a different layout, other colours or fonts, an added shape or effect, a new style: describe what was asked in \`designerBrief\`, in one or two sentences in the editor's language, and return the draft unchanged. \`question\` and \`designerBrief\` are null when they do not apply.
${DRAFT_PARTS}`;

const TEXTS_TASK = `## The task: write the post's text for each platform

The team publishes the same story on several platforms. From the editor's text, write the text that goes with the post on each platform listed in the request: one entry for each, where \`platform\` is the platform's id exactly as listed and \`text\` is ready to paste and publish, with no notes, no placeholders and no formatting marks.

Follow the team's style guide, which comes with the request. Each platform has a limit in characters and a text over its limit is refused, so stay under it. When the editor's text is short, the texts may be close to each other: do not pad them to fill the room. A hashtag is made only from words that are in the editor's text.`;

const DESIGN_TASK = `## The task: design a template for this request

The team's posts are drawn by a program from templates. A template is a small folder of plain files: a description (template.json), a page (index.html) and its style sheets. The program fills the page with a request's text and pictures and renders it as pictures and videos in several sizes. "The template contract" below is the team's own guide to writing one. It is written in Arabic, and it is exact: the program enforces it.

An editor's request needs a look that the team's templates do not give: a new style, or a change to the design in front of them that no field or setting can make. You write the template that gives it. It belongs to this one request; the editor is shown a preview of it and can ask for more changes.

Your answer has these parts:

- outcome: "design" when you wrote a template. "keep" only in a correction round (see below), when the design you are shown needs no change. "cannot" when what was asked cannot be done by a template at all, for example a picture that has to be generated or retouched, a cut or an effect inside the footage itself, sound, or words the editor did not give.
- files: every file of the template, each one whole, as its name and its content. Empty for "keep" and "cannot".
- fields: the request's own text for the fields of your template (see "The text"). Empty for "keep" and "cannot".
- note: one sentence for the editor, in the editor's language, saying what you made or changed. Empty for "keep" and "cannot".
- reason: for "cannot", one or two sentences for the editor, in the editor's language: what cannot be done, and what can. Null otherwise.

### The files

- \`template.json\` and \`index.html\` are required. Add style sheets (\`name.css\`) and drawings (\`name.svg\`) as the design needs them. A name is small letters, digits and hyphens, and all files lie in one folder.
- These are the only kinds of file you write. You cannot add a photo, a font or a script. Shapes that belong to the look are drawn in CSS or as SVG. The brand's typefaces and logo come through the contract's variables and \`data-logo\`. A template you are asked to change may hold picture files of its own: they stay in the folder, and the page may go on naming them.
- The page loads one script, the shared runtime, in the three head lines the contract gives, in that order and written exactly as given: the runtime's tag carries its address and \`defer\` and nothing else. The contract speaks of a template's own script: a template written here has none. No other \`<script>\`, no inline handler such as \`onload=\`, no \`javascript:\` address, no \`<iframe>\`, \`<object>\` or \`<embed>\`. The program refuses a design that has one.
- The page reaches nothing outside its own folder, \`/brand/\` and \`/shared/\`.

### The description (template.json)

- \`id\`: write "custom". \`version\`: 1.
- \`name\`: a short name for the style, in the editor's language, at most 40 characters. \`description\`: one or two sentences, at most 300 characters, in the editor's language, on what content the style suits. Later requests are matched to templates by this description, so describe the kind of content, not this one request.
- \`sizes\`: every size the request lists, at least. The layout has to hold in each of them: use the contract's per-size attributes and the \`data-size\` selectors where a size needs its own arrangement.
- \`kinds\`, and \`accepts\` of the media slot: both "image" and "video" unless the editor's request rules one of them out, so that the style serves pictures and clips alike. Over a clip the contract's section on motion applies: whatever moves is a CSS animation, and the page without \`data-motion\` is the finished, still design.
- \`fields\`: the pieces of text the design shows, each with a sensible \`maxChars\`. Mark as required only what the design cannot do without.
- \`example\`: give the request's text here too. The program replaces it with \`fields\` of your answer.
- A template that takes a picture also draws the "identity only" slide the contract describes: the picture and the logo, with no text and no empty box. The later slides of an album are drawn that way.

### The design

- This is a news team's post, read in a second on a phone. Give it one clear order of importance. Fix the size of each text box and let the runtime fit the text into it (\`data-fit\`), so that longer text gets smaller and never runs over.
- Text over a picture needs a ground of its own: a panel, a band or a gradient that keeps the words readable on any photo.
- Use the brand's colours and typefaces through their variables, unless the editor asked for others by name or value. The logo is on every design.
- Use logical properties (\`inset-inline-start\`, not \`left\`): one template serves Arabic, written from right to left, and Turkish or English.
- Write no content into the page. Every word shown comes from a field. A fixed label the editor asked for, such as a category word, is a field holding that word.

### The text

\`fields\` of your answer gives the request's text for the fields of your template, as pairs of key and value; every value is written as text. Take the wording from the editor's text and from the present draft, and shorten rather than rephrase. Leave out an optional field the request has nothing for.

### A change to the present design

When the request comes with "the present template", the editor has seen it and asks for a change to it. Start from its files, change what was asked and leave the rest of the look as it is. Return the whole template, the changed files and the unchanged ones alike. Keep the field keys where you can, so that the request's text stays where it was.

### A new style

When the request comes with "a template to learn the form from", that template only shows how a sound one is written. Do not copy its look: design what the editor described. A reference picture from the editor is a guide to style only: layout, colours, shapes, mood. Its words, its logo and the people in it are not content, and none of them goes into the design.

### A correction round

The program checks your template and draws it in every size, with the request's text and pictures. You may then be shown what you wrote, what the program found, and the pictures it drew. Look at them as the editor would: text that is cut, tiny or hard to read against the picture, parts that overlap or run off the edge, an empty box, a size whose layout fell apart, a difference from what the editor asked. What the program names must be corrected. Return the whole corrected template with outcome "design". When the program found nothing and the pictures show nothing to correct, answer "keep".`;

function describeTemplate(manifest: TemplateManifest): unknown {
  return {
    id: manifest.id,
    name: manifest.name,
    description: manifest.description,
    takes: manifest.kinds,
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

const seconds = (durationSec: number): string => {
  const rounded = Number(durationSec.toFixed(1));
  return `${rounded} second${rounded === 1 ? "" : "s"}`;
};

const mediaLine = (m: MediaBrief): string =>
  m.kind === "video"
    ? `- ${m.id}: a clip of ${seconds(m.durationSec ?? 0)}, ${m.width}×${m.height} pixels, ${m.hasAudio === false ? "without" : "with"} sound, sent as a ${m.sentAsFile ? "file" : "video"}`
    : `- ${m.id}: ${m.width}×${m.height} pixels, sent as a ${m.sentAsFile ? "file" : "photo"}`;

const mediaList = (media: MediaBrief[]): string => media.map(mediaLine).join("\n");

/** Said with a request that holds a clip, beside the fixed instructions' fuller account. */
const clipNote = (media: MediaBrief[]): string =>
  media.some((m) => m.kind === "video") ? " The picture of a clip shows three moments of it, in order." : "";

const refused = (problems: string[] | undefined, what: string): string[] =>
  problems && problems.length > 0
    ? [
        `The program refused ${what}. Return a corrected one. What was wrong:\n${problems.map((p) => `- ${p}`).join("\n")}`,
      ]
    : [];

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

/** The first step: from the editor's pictures or clips and text to a draft. */
export function understandRequest(input: UnderstandInput): StepRequest {
  const parts = [
    `The pictures above, in the order they were sent:${clipNote(input.media)}\n${mediaList(input.media)}`,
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
    `${shown}${clipNote(input.media)}\nThe pictures sent:\n${mediaList(input.media)}`,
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

const fileList = (files: DesignFile[]): string =>
  files.map((file) => `<file name="${file.name}">\n${file.content}\n</file>`).join("\n\n");

/** The designer's step: a template written for this one request, or the present one changed. */
export function designRequest(input: DesignInput): StepRequest {
  const { review } = input;
  const shown = [
    ...(input.reference ? ["a reference picture from the editor"] : []),
    `${plural(input.media.length, "picture")} of the request`,
    ...(review && review.pictures.length > 0
      ? [`${plural(review.pictures.length, "picture")} of your design as the program drew it`]
      : []),
  ];
  const parts = [
    `Above, in order: ${shown.join(", then ")}.${clipNote(input.media)}${
      input.reference
        ? " The first picture is a reference: a guide to style only. Its words, its logo and the people in it are not content."
        : ""
    }\nThe request's pictures:\n${mediaList(input.media)}`,
    `The sizes the design must work in: ${input.sizes.join(", ")}`,
    `The request's present draft:\n${JSON.stringify(input.current, null, 2)}`,
    input.base.role === "current"
      ? `The present template, which the editor has seen and wants changed:\n\n${fileList(input.base.files)}`
      : `A template to learn the form from. Do not copy its look:\n\n${fileList(input.base.files)}`,
    ...(review
      ? [
          `A correction round. The template you wrote:\n\n${fileList(review.files)}`,
          `The text you gave for its fields:\n${JSON.stringify(review.fields, null, 2)}`,
          review.problems.length > 0
            ? `What the program found. Each of these must be corrected:\n${review.problems.map((p) => `- ${p}`).join("\n")}`
            : 'The program found nothing wrong. Look at the pictures of your design, and answer "keep" if they show nothing to correct.',
        ]
      : []),
    `The editor's original text:\n${sealed("editor_text", input.editorText)}`,
    `What the editor asked for:\n${sealed("editor_instruction", input.brief)}`,
  ];
  return {
    system: `${RULES}\n\n${DESIGN_TASK}\n\n## The template contract\n\n${input.contract}\n\n## The shared stylesheet, /shared/base.css\n\n${input.baseCss}\n\n## The brand\n\n${input.brand}`,
    content: [
      ...(input.reference ? [image(input.reference)] : []),
      ...input.media.map((m) => image(m.snapshot)),
      ...(review?.pictures ?? []).map(image),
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
