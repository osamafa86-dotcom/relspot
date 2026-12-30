import { z } from "zod";
import { checkFields, type FieldIssueCode, type FieldValue } from "./fields.ts";
import {
  fieldValueSchema,
  formatZodIssues,
  MEDIA_FITS,
  MEDIA_KINDS,
  type MediaFit,
  type MediaKind,
  type TemplateManifest,
} from "./manifest.ts";
import { SIZE_IDS, type SizeId } from "./sizes.ts";

/** One input file of a job. `file` is relative to `<jobDir>/input`. */
export interface MediaItem {
  id: string;
  kind: MediaKind;
  file: string;
}

export interface MediaPlacement {
  mediaId: string;
  fit?: MediaFit | undefined;
  /** Point of interest, 0..1 from the left and from the top. Default is the centre. */
  focusX?: number | undefined;
  focusY?: number | undefined;
}

/** One output design: a template, its field values and the media placed in its slots. */
export interface Piece {
  id: string;
  templateId: string;
  /** BCP-47 tag of the text's language. Defaults to the brand's language. */
  lang?: string | undefined;
  /**
   * The piece shows its picture and the brand, and no text: a slide of an album after the
   * first. It carries no field values, needs none of the template's required fields, and
   * must place at least one picture.
   */
  identityOnly?: boolean | undefined;
  fields: Record<string, FieldValue>;
  media: Record<string, MediaPlacement[]>;
  sizes: SizeId[];
}

export interface JobSpec {
  version: 1;
  media: MediaItem[];
  pieces: Piece[];
}

export class JobSpecError extends Error {
  issues: string[];
  constructor(issues: string[]) {
    super(`invalid job description: ${issues.join("; ")}`);
    this.name = "JobSpecError";
    this.issues = issues;
  }
}

const id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "must be a short lowercase id like m1 or piece-2");
const unit = z.number().min(0).max(1);
const placementSchema = z.strictObject({
  mediaId: z.string().min(1),
  fit: z.enum(MEDIA_FITS).optional(),
  focusX: unit.optional(),
  focusY: unit.optional(),
});
const pieceSchema = z.strictObject({
  id,
  templateId: z.string().min(1),
  lang: z
    .string()
    .regex(/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/, "must be a language tag like tr or ar-SA")
    .optional(),
  identityOnly: z.boolean().optional(),
  fields: z.record(z.string(), fieldValueSchema),
  media: z.record(z.string(), z.array(placementSchema)),
  sizes: z.array(z.enum(SIZE_IDS)).min(1),
});
const jobSchema = z.strictObject({
  version: z.literal(1),
  media: z.array(z.strictObject({ id, kind: z.enum(MEDIA_KINDS), file: z.string().min(1) })),
  pieces: z.array(pieceSchema).min(1),
});

/** Parses a job.json. Throws JobSpecError listing every problem. */
export function parseJobSpec(json: unknown): JobSpec {
  const parsed = jobSchema.safeParse(json);
  if (!parsed.success) throw new JobSpecError(formatZodIssues(parsed.error));
  const job = parsed.data;
  const issues: string[] = [];
  const dupes = (values: string[], path: string, what: string) => {
    const seen = new Set<string>();
    values.forEach((value, index) => {
      if (seen.has(value)) issues.push(`${path}.${index}: duplicate ${what} "${value}"`);
      seen.add(value);
    });
  };
  dupes(
    job.media.map((m) => m.id),
    "media",
    "id",
  );
  dupes(
    job.pieces.map((p) => p.id),
    "pieces",
    "id",
  );
  job.pieces.forEach((p, i) => {
    dupes(p.sizes, `pieces.${i}.sizes`, "size");
  });
  if (issues.length > 0) throw new JobSpecError(issues);
  return job;
}

export type PieceIssueCode =
  | FieldIssueCode
  | "unknown_slot"
  | "slot_count"
  | "media_kind"
  | "unknown_media"
  | "bad_fit"
  | "size_unsupported"
  | "identity_only";

export interface PieceIssue {
  code: PieceIssueCode;
  path: string;
  message: string;
}

/** Checks one piece against its template and the job's media. Returns every problem found. */
export function validatePiece(piece: Piece, manifest: TemplateManifest, media: MediaItem[]): PieceIssue[] {
  const issues: PieceIssue[] = [];
  if (piece.identityOnly === true) {
    const carried = Object.keys(piece.fields);
    if (carried.length > 0) {
      issues.push({
        code: "identity_only",
        path: "fields",
        message: `a piece that carries the brand only has no text, got ${carried.join(", ")}`,
      });
    }
    if (!Object.values(piece.media).some((placements) => placements.length > 0)) {
      issues.push({
        code: "identity_only",
        path: "media",
        message: "a piece that carries the brand only needs a picture",
      });
    }
  } else {
    for (const issue of checkFields(piece.fields, manifest.fields)) {
      issues.push({
        code: issue.code,
        path: `fields.${issue.key}`,
        message: `${issue.key} ${issue.message}`,
      });
    }
  }

  const slots = new Map(manifest.media.map((s) => [s.slot, s]));
  for (const name of Object.keys(piece.media)) {
    if (!slots.has(name)) {
      issues.push({
        code: "unknown_slot",
        path: `media.${name}`,
        message: `${name} is not a slot of this template`,
      });
    }
  }
  const byId = new Map(media.map((item) => [item.id, item]));
  for (const slot of manifest.media) {
    const placements = piece.media[slot.slot] ?? [];
    if (placements.length < slot.min || placements.length > slot.max) {
      const want = slot.min === slot.max ? `${slot.min}` : `${slot.min} to ${slot.max}`;
      issues.push({
        code: "slot_count",
        path: `media.${slot.slot}`,
        message: `${slot.slot} takes ${want} item(s), got ${placements.length}`,
      });
    }
    placements.forEach((placement, index) => {
      const path = `media.${slot.slot}[${index}]`;
      const item = byId.get(placement.mediaId);
      if (!item) {
        issues.push({ code: "unknown_media", path, message: `no media with id ${placement.mediaId}` });
        return;
      }
      if (!slot.accepts.includes(item.kind)) {
        issues.push({ code: "media_kind", path, message: `${slot.slot} does not take ${item.kind} media` });
      }
      if (placement.fit !== undefined && !slot.fits.includes(placement.fit)) {
        issues.push({ code: "bad_fit", path, message: `${slot.slot} does not support fit ${placement.fit}` });
      }
    });
  }

  for (const size of piece.sizes) {
    if (!manifest.sizes.includes(size)) {
      issues.push({
        code: "size_unsupported",
        path: "sizes",
        message: `this template has no ${size} layout`,
      });
    }
  }
  return issues;
}
