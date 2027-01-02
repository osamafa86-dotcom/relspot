import { z } from "zod";
import { SCENE_TEXT_KINDS, type SceneTextRules } from "./cut.ts";
import { checkFields, type FieldDef, type FieldValue } from "./fields.ts";
import type { Film, Motion, SoundRules } from "./motion.ts";
import { SIZE_IDS, type SizeId } from "./sizes.ts";
import { type Cue, type SubtitleRules, subtitleIssues } from "./subtitles.ts";

export const MEDIA_KINDS = ["image", "video"] as const;
/** What a template shows in its slots. */
export type MediaKind = (typeof MEDIA_KINDS)[number];
/** What a job's files may be: a sound is heard in a cut, and has no slot. */
export const FILE_KINDS = [...MEDIA_KINDS, "audio"] as const;
export type FileKind = (typeof FILE_KINDS)[number];
export const MEDIA_FITS = ["cover", "contain", "contain-blur"] as const;
export type MediaFit = (typeof MEDIA_FITS)[number];

export interface MediaSlotDef {
  slot: string;
  accepts: MediaKind[];
  min: number;
  max: number;
  fits: MediaFit[];
  defaultFit: MediaFit;
}

/** Whether a slot takes a file of this kind. */
export const takes = (slot: Pick<MediaSlotDef, "accepts">, kind: FileKind): boolean =>
  (slot.accepts as readonly FileKind[]).includes(kind);

export interface TemplateManifest {
  id: string;
  name: string;
  description: string;
  version: number;
  kinds: MediaKind[];
  sizes: SizeId[];
  fields: FieldDef[];
  media: MediaSlotDef[];
  motion?: Motion | undefined;
  /** The template draws its videos whole, the footage with them. Only a built-in one may. */
  film?: Film | undefined;
  /** The template has a sound of its own, which the team keeps: where it is calm. */
  sound?: SoundRules | undefined;
  /** The template shows the texts of a cut's scenes, in this time. Without it they are not shown. */
  sceneTexts?: SceneTextRules | undefined;
  /** The template shows what is said in its clip. Without it a piece of it takes no subtitles. */
  subtitles?: SubtitleRules | undefined;
  /** What its preview picture shows: the texts of its fields, and a cue when it shows subtitles. */
  example: { fields: Record<string, FieldValue>; cue?: Pick<Cue, "text" | "key" | "speaker"> | undefined };
}

/**
 * The id of the template that belongs to one job alone, and the name of its folder inside
 * the job's folder. No template of a catalogue may carry it.
 */
export const OWN_TEMPLATE_ID = "custom";

export class ManifestError extends Error {
  issues: string[];
  constructor(issues: string[]) {
    super(`invalid template manifest: ${issues.join("; ")}`);
    this.name = "ManifestError";
    this.issues = issues;
  }
}

const passage = z.tuple([z.number().min(0), z.number().min(0)]);
const key = z
  .string()
  .regex(/^[a-z][a-zA-Z0-9]{0,31}$/, "must be a short identifier like headline or mainTitle");
const fieldBase = {
  key,
  label: z.string().min(1),
  required: z.boolean(),
  hint: z.string().min(1).max(300).optional(),
};
const fieldSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...fieldBase,
    type: z.literal("text"),
    maxChars: z.number().int().positive(),
    multiline: z.boolean().optional(),
    splitFrom: key.optional(),
  }),
  z.strictObject({
    ...fieldBase,
    type: z.literal("enum"),
    options: z.array(z.string().min(1)).min(1),
    default: z.string().optional(),
  }),
  z.strictObject({ ...fieldBase, type: z.literal("color") }),
  z.strictObject({ ...fieldBase, type: z.literal("boolean"), default: z.boolean().optional() }),
  z.strictObject({
    ...fieldBase,
    type: z.literal("number"),
    min: z.number(),
    max: z.number(),
    default: z.number().optional(),
  }),
]);
const slotSchema = z.strictObject({
  slot: key,
  accepts: z.array(z.enum(MEDIA_KINDS)).min(1),
  min: z.number().int().min(0),
  max: z.number().int().min(1).max(10),
  fits: z.array(z.enum(MEDIA_FITS)).min(1),
  defaultFit: z.enum(MEDIA_FITS),
});
export const fieldValueSchema = z.union([z.string(), z.number(), z.boolean()]);
const manifestSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/, "must be a lowercase slug like news or quote-card"),
  name: z.string().min(1),
  description: z.string().min(1),
  version: z.number().int().positive(),
  kinds: z.array(z.enum(MEDIA_KINDS)).min(1),
  sizes: z.array(z.enum(SIZE_IDS)).min(1),
  fields: z.array(fieldSchema),
  media: z.array(slotSchema),
  motion: z
    .strictObject({
      inSec: z.number().min(0),
      outSec: z.number().min(0),
      fullSec: z.number().min(0).optional(),
      tailSec: z.number().min(0).optional(),
      aloneSec: z.number().positive().max(60).optional(),
    })
    .optional(),
  film: z
    .strictObject({
      fps: z.number().int().min(24).max(60),
      grain: z.number().positive().max(20).optional(),
      blur: z
        .strictObject({
          exposures: z.number().int().min(2).max(9),
          shutter: z.number().positive().max(1),
          from: z.array(passage),
          untilEnd: z.array(passage),
        })
        .optional(),
    })
    .optional(),
  sound: z
    .strictObject({ calmFromSec: z.number().positive(), calmUntilEndSec: z.number().positive() })
    .optional(),
  sceneTexts: z
    .strictObject({
      kinds: z.array(z.enum(SCENE_TEXT_KINDS)).min(1),
      fromSec: z.number().min(0),
      untilSec: z.number().min(0),
      maxChars: z.number().int().positive(),
      detailMaxChars: z.number().int().positive(),
    })
    .optional(),
  subtitles: z
    .strictObject({ raisedUntilSec: z.number().min(0).optional(), only: z.literal(true).optional() })
    .optional(),
  example: z.strictObject({
    fields: z.record(z.string(), fieldValueSchema),
    cue: z
      .strictObject({
        text: z.string().min(1),
        key: z.string().min(1).optional(),
        speaker: z.string().min(1).optional(),
      })
      .optional(),
  }),
});

export function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
}

function findDuplicates(values: readonly string[]): { index: number; value: string }[] {
  const seen = new Set<string>();
  const dups: { index: number; value: string }[] = [];
  values.forEach((value, index) => {
    if (seen.has(value)) dups.push({ index, value });
    seen.add(value);
  });
  return dups;
}

/** Parses and cross-checks a template.json. Throws ManifestError listing every problem. */
export function parseManifest(json: unknown): TemplateManifest {
  const parsed = manifestSchema.safeParse(json);
  if (!parsed.success) throw new ManifestError(formatZodIssues(parsed.error));
  const m = parsed.data;
  const issues: string[] = [];

  for (const d of findDuplicates(m.fields.map((f) => f.key))) {
    issues.push(`fields.${d.index}.key: duplicate key "${d.value}"`);
  }
  for (const d of findDuplicates(m.media.map((s) => s.slot))) {
    issues.push(`media.${d.index}.slot: duplicate slot "${d.value}"`);
  }
  m.fields.forEach((field, index) => {
    if (field.type !== "text" || field.splitFrom === undefined) return;
    const from = m.fields.find((f) => f.key === field.splitFrom);
    if (from === undefined || from === field || from.type !== "text" || from.splitFrom !== undefined) {
      issues.push(
        `fields.${index}.splitFrom: "${field.splitFrom}" is not another text field that stands by itself`,
      );
    }
  });
  const fieldKeys = new Set(m.fields.map((f) => f.key));
  m.media.forEach((slot, index) => {
    if (fieldKeys.has(slot.slot)) {
      issues.push(
        `media.${index}.slot: "${slot.slot}" is also the key of a field; give the slot another name`,
      );
    }
  });
  if (m.motion?.fullSec !== undefined && m.motion.fullSec < m.motion.inSec + m.motion.outSec) {
    issues.push("motion.fullSec: shorter than inSec and outSec together");
  }
  if (m.motion?.aloneSec !== undefined) {
    const { aloneSec, inSec, outSec, tailSec = 0 } = m.motion;
    if (aloneSec < inSec + outSec || aloneSec <= tailSec) {
      issues.push("motion.aloneSec: shorter than inSec and outSec together, or than tailSec");
    }
    if (!m.media.some((slot) => takes(slot, "video"))) {
      issues.push("motion.aloneSec: no slot of the template takes a clip");
    }
  }
  for (const name of ["film", "sound"] as const) {
    if (m[name] !== undefined && m.motion?.aloneSec === undefined) {
      issues.push(`${name}: the template does not move by itself (motion.aloneSec)`);
    }
  }
  if (m.subtitles !== undefined && !m.media.some((slot) => takes(slot, "video"))) {
    issues.push("subtitles: no slot of the template takes a clip");
  }
  for (const d of findDuplicates(m.sizes)) issues.push(`sizes.${d.index}: duplicate size "${d.value}"`);
  for (const d of findDuplicates(m.kinds)) issues.push(`kinds.${d.index}: duplicate kind "${d.value}"`);

  m.fields.forEach((f, i) => {
    if (f.type === "enum" && f.default !== undefined && !f.options.includes(f.default)) {
      issues.push(`fields.${i}.default: "${f.default}" is not an option of "${f.key}"`);
    }
    if (f.type === "number") {
      if (f.min > f.max) issues.push(`fields.${i}.min: is above max for "${f.key}"`);
      else if (f.default !== undefined && (f.default < f.min || f.default > f.max)) {
        issues.push(`fields.${i}.default: is outside min..max for "${f.key}"`);
      }
    }
  });
  m.media.forEach((s, i) => {
    if (s.min > s.max) issues.push(`media.${i}.min: is above max for slot "${s.slot}"`);
    if (!s.fits.includes(s.defaultFit)) {
      issues.push(`media.${i}.defaultFit: "${s.defaultFit}" is not in fits for slot "${s.slot}"`);
    }
  });
  for (const issue of checkFields(m.example.fields, m.fields)) {
    issues.push(`example.fields.${issue.key}: ${issue.message}`);
  }
  if (m.example.cue !== undefined) {
    if (m.subtitles === undefined) issues.push("example.cue: the template shows no subtitles");
    const cue = { id: "c1", fromSec: 0, toSec: 1, ...m.example.cue };
    for (const issue of subtitleIssues({ look: "headline", cues: [cue] })) {
      issues.push(`example.${issue.replace("cues.0", "cue")}`);
    }
  }

  if (issues.length > 0) throw new ManifestError(issues);
  return m;
}
