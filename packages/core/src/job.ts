import { z } from "zod";
import { type Cut, cutIssues, cutMedia, cutSchema } from "./cut.ts";
import { checkFields, type FieldIssueCode, type FieldValue } from "./fields.ts";
import {
  FILE_KINDS,
  type FileKind,
  fieldValueSchema,
  formatZodIssues,
  MEDIA_FITS,
  type MediaFit,
  type TemplateManifest,
  takes,
} from "./manifest.ts";
import { SIZE_IDS, type SizeId } from "./sizes.ts";
import { type Subtitles, subtitleIssues, subtitlesSchema } from "./subtitles.ts";

/** One input file of a job. `file` is relative to `<jobDir>/input`. */
export interface MediaItem {
  id: string;
  kind: FileKind;
  file: string;
}

/** A file in a slot, or a cut where the slot takes a clip. */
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
  /** What is said in the piece's clip, at the foot of the screen. Times are those of the clip. */
  subtitles?: Subtitles | undefined;
  /** The sound the team keeps for the template: an audio file, heard over the whole of the video. */
  sound?: { mediaId: string } | undefined;
  sizes: SizeId[];
}

export interface JobSpec {
  version: 1;
  media: MediaItem[];
  pieces: Piece[];
  /** Videos cut from the files. A piece places one by its id, as it would a clip. */
  cuts?: Cut[] | undefined;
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
  subtitles: subtitlesSchema.optional(),
  sound: z.strictObject({ mediaId: z.string().min(1) }).optional(),
  sizes: z.array(z.enum(SIZE_IDS)).min(1),
});
const jobSchema = z.strictObject({
  version: z.literal(1),
  media: z.array(z.strictObject({ id, kind: z.enum(FILE_KINDS), file: z.string().min(1) })),
  pieces: z.array(pieceSchema).min(1),
  cuts: z.array(cutSchema).max(20).optional(),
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
  const taken = new Set(job.media.map((m) => m.id));
  job.cuts?.forEach((cut, i) => {
    if (taken.has(cut.id)) issues.push(`cuts.${i}.id: duplicate id "${cut.id}"`);
    taken.add(cut.id);
    for (const issue of cutIssues(cut, job.media)) issues.push(`cuts.${i}: ${issue}`);
  });
  dupes(
    job.pieces.map((p) => p.id),
    "pieces",
    "id",
  );
  job.pieces.forEach((p, i) => {
    dupes(p.sizes, `pieces.${i}.sizes`, "size");
    for (const issue of p.subtitles === undefined ? [] : subtitleIssues(p.subtitles)) {
      issues.push(`pieces.${i}.subtitles.${issue}`);
    }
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
  | "identity_only"
  | "subtitles_unsupported"
  | "subtitles_no_clip"
  | "sound_unsupported";

export interface PieceIssue {
  code: PieceIssueCode;
  path: string;
  message: string;
}

/** The files a piece is made from: those it places, and those its cuts are made from. */
export function pieceMedia(spec: Pick<JobSpec, "media" | "cuts">, piece: Piece): MediaItem[] {
  const cuts = new Map((spec.cuts ?? []).map((cut) => [cut.id, cut]));
  const needed = new Set(
    Object.values(piece.media)
      .flat()
      .flatMap(({ mediaId }) => {
        const cut = cuts.get(mediaId);
        return cut === undefined ? [mediaId] : cutMedia(cut);
      }),
  );
  if (piece.sound !== undefined) needed.add(piece.sound.mediaId);
  return spec.media.filter((item) => needed.has(item.id));
}

/** Checks one piece against its template and the job's media. Returns every problem found. */
export function validatePiece(
  piece: Piece,
  manifest: TemplateManifest,
  media: readonly MediaItem[],
  cuts: readonly Cut[] = [],
): PieceIssue[] {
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
  const kindOf = new Map<string, FileKind>([
    ...media.map((item) => [item.id, item.kind] as const),
    ...cuts.map((cut) => [cut.id, "video"] as const),
  ]);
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
      const kind = kindOf.get(placement.mediaId);
      if (kind === undefined) {
        issues.push({ code: "unknown_media", path, message: `no media with id ${placement.mediaId}` });
        return;
      }
      if (!takes(slot, kind)) {
        issues.push({ code: "media_kind", path, message: `${slot.slot} does not take ${kind} media` });
      }
      if (placement.fit !== undefined && !slot.fits.includes(placement.fit)) {
        issues.push({ code: "bad_fit", path, message: `${slot.slot} does not support fit ${placement.fit}` });
      }
    });
  }

  if (piece.subtitles !== undefined) {
    const placed = Object.values(piece.media).flat();
    if (manifest.subtitles === undefined) {
      issues.push({
        code: "subtitles_unsupported",
        path: "subtitles",
        message: "this template shows no subtitles",
      });
    } else if (!placed.some(({ mediaId }) => kindOf.get(mediaId) === "video")) {
      issues.push({
        code: "subtitles_no_clip",
        path: "subtitles",
        message: "subtitles stand over a clip, and this piece has none",
      });
    }
  }

  if (piece.sound !== undefined) {
    const kind = kindOf.get(piece.sound.mediaId);
    if (manifest.sound === undefined) {
      issues.push({
        code: "sound_unsupported",
        path: "sound",
        message: "this template has no sound of its own",
      });
    } else if (kind !== "audio") {
      issues.push({
        code: kind === undefined ? "unknown_media" : "media_kind",
        path: "sound",
        message: kind === undefined ? `no media with id ${piece.sound.mediaId}` : "the sound is not a sound",
      });
    }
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
