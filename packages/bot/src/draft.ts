import {
  aloneCut,
  type Cut,
  countGraphemes,
  cutMedia,
  type FieldDef,
  type FieldValue,
  type JobSpec,
  JobSpecError,
  type MediaItem,
  type MediaPlacement,
  type Piece,
  type PieceIssue,
  parseJobSpec,
  playsAloneSec,
  type SizeId,
  type SubtitleLook,
  splitPhrase,
  type TemplateManifest,
  takes,
  validatePiece,
} from "@relspot/core";
import type { Draft, FieldEntry } from "./claude/schemas.ts";
import { SIGNATURE_ID, type Signature, signatureMedia } from "./signature.ts";
import { cuesOf, inLook } from "./translation/cues.ts";

/** A draft that passed every check, as a job the renderer takes; or what is wrong with it. */
export type Built = { ok: true; spec: JobSpec } | { ok: false; problems: string[] };

const LANGUAGE_TAG = /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/;
const clamp = (value: number): number => Math.min(1, Math.max(0, value));

/** Turns the text Claude wrote for a field into the field's own type. What cannot be turned stays text, and fails the check by name. */
function convert(def: FieldDef, raw: string): FieldValue {
  const value = raw.trim();
  switch (def.type) {
    case "boolean": {
      const word = value.toLowerCase();
      return word === "true" ? true : word === "false" ? false : value;
    }
    case "number": {
      const number = Number(value);
      return value !== "" && Number.isFinite(number) ? number : value;
    }
    case "text":
      return def.multiline === true ? value : value.replace(/\s*\n\s*/g, " ");
    default:
      return value;
  }
}

/** A list of key and value as the template's field values. Empty values of optional fields are left out. */
function toFields(
  entries: FieldEntry[],
  manifest: TemplateManifest,
  where: string,
  problems: string[],
): Record<string, FieldValue> {
  const defs = new Map(manifest.fields.map((def) => [def.key, def]));
  const fields: Record<string, FieldValue> = {};
  for (const { key, value } of entries) {
    if (key in fields) {
      problems.push(`${where}"${key}" is given twice`);
      continue;
    }
    const def = defs.get(key);
    if (def && !def.required && value.trim() === "") continue;
    fields[key] = def ? convert(def, value) : value;
  }
  return fields;
}

/**
 * A first draft with the fields its template is built around. Where the draft has nothing
 * for a field that is the last phrase of another (`splitFrom`), that other field's text is
 * cut in two between them: the same words, in the same order. Only a first draft is
 * completed: once an editor has taken a text away, it stays away.
 */
export function completeDraft(draft: Draft, manifest: TemplateManifest): Draft {
  const complete = (entries: FieldEntry[]): FieldEntry[] => {
    let fields = entries;
    for (const def of manifest.fields) {
      if (def.type !== "text" || def.splitFrom === undefined) continue;
      if (fields.some((entry) => entry.key === def.key && entry.value.trim() !== "")) continue;
      const from = fields.find((entry) => entry.key === def.splitFrom);
      const parts = from && splitPhrase(from.value, def.maxChars);
      if (!parts) continue;
      fields = fields
        .filter((entry) => entry.key !== def.key)
        .flatMap((entry) =>
          entry === from
            ? [
                { key: entry.key, value: parts.lead },
                { key: def.key, value: parts.phrase },
              ]
            : [entry],
        );
    }
    return fields;
  };
  return {
    ...draft,
    fields: complete(draft.fields),
    slideFields: draft.slideFields.map((slide) => ({ ...slide, fields: complete(slide.fields) })),
  };
}

/** A piece's problem in words Claude can act on. */
function describe(issue: PieceIssue, piece: Piece, manifest: TemplateManifest): string {
  switch (issue.code) {
    case "unknown_field": {
      const keys = manifest.fields.map((def) => def.key).join(", ");
      return `${issue.message.replace("this template", `template "${manifest.id}"`)}; its fields are: ${keys}`;
    }
    case "bad_type": {
      const key = issue.path.replace(/^fields\./, "");
      return `${issue.message}, got "${String(piece.fields[key])}"`;
    }
    case "bad_fit": {
      const slot = manifest.media.find((s) => issue.path.startsWith(`media.${s.slot}[`));
      return slot ? `${issue.message}; it offers: ${slot.fits.join(", ")}` : issue.message;
    }
    default:
      return issue.message;
  }
}

/** Why a template cannot carry a request. */
export type Misfit =
  "needs_picture" | "no_place_for_picture" | "no_place_for_clip" | "needs_subtitles" | "no_subtitles";

/** The templates that can show what a request with subtitles has, or are of use to one without. */
export const forSubtitles = (manifests: TemplateManifest[], subtitled: boolean): TemplateManifest[] =>
  manifests.filter(({ subtitles }) => (subtitled ? subtitles !== undefined : subtitles?.only !== true));

/**
 * Why a template cannot carry a request with these files, or undefined when it can: text
 * alone needs a template that does without a picture, every picture and clip needs a place
 * that takes its kind, and subtitles a template that shows them.
 */
export function misfit(
  manifest: TemplateManifest,
  kinds: readonly MediaItem["kind"][],
  subtitled = false,
): Misfit | undefined {
  if (forSubtitles([manifest], subtitled).length === 0) return subtitled ? "no_subtitles" : "needs_subtitles";
  if (kinds.length === 0) return manifest.media.some((slot) => slot.min > 0) ? "needs_picture" : undefined;
  const homeless = kinds.find((kind) => !manifest.media.some((slot) => takes(slot, kind)));
  if (homeless === undefined) return undefined;
  return homeless === "image" ? "no_place_for_picture" : "no_place_for_clip";
}

/**
 * Pieces of a template that moves by itself become videos without a clip: the picture is held
 * under the design, or nothing is. A slide that carries the brand only stays a picture.
 */
function playAlone(
  pieces: Piece[],
  manifest: TemplateManifest,
  media: readonly MediaItem[],
  ground: Signature["ground"],
): { pieces: Piece[]; cuts: Cut[]; grounded: boolean } {
  const slot = manifest.media.find((s) => takes(s, "video"));
  const cuts: Cut[] = [];
  let grounded = false;
  if (manifest.motion?.aloneSec === undefined || slot === undefined) return { pieces, cuts, grounded };
  // What is read takes time. An account or a source is not read: it is looked at.
  const main = manifest.fields.find((def) => def.type === "text" && def.required);
  const read = manifest.fields.filter(
    (def) => def === main || (def.type === "text" && def.splitFrom === main?.key),
  );
  const moving = pieces.map((piece): Piece => {
    const placed = Object.values(piece.media).flat();
    const pictures = placed.every(({ mediaId }) => media.find(({ id }) => id === mediaId)?.kind === "image");
    if (piece.identityOnly === true || placed.length > 1 || !pictures) return piece;
    const words = read.map(({ key }) => piece.fields[key]).filter((value) => typeof value === "string");
    const sec = playsAloneSec(manifest.motion, countGraphemes(words.join(" ")));
    if (sec === undefined) return piece;
    const [picture] = placed;
    const held =
      picture === undefined
        ? ground && { mediaId: SIGNATURE_ID.ground, clipSec: ground.seconds }
        : { ...picture, whole: (picture.fit ?? slot.defaultFit) !== "cover" };
    grounded ||= picture === undefined && ground !== undefined;
    const length = manifest.film === undefined ? sec - (manifest.motion?.tailSec ?? 0) : sec;
    const cut = aloneCut(`alone-${piece.id}`, length, held, manifest.film);
    cuts.push(cut);
    return { ...piece, media: { [slot.slot]: [{ mediaId: cut.id }] } };
  });
  return { pieces: moving, cuts, grounded };
}

/**
 * Checks a draft against the template it chose and the pictures of the job, and turns it
 * into a job description. One piece per picture, in the order sent, all in the same template:
 * the first carries the draft's text, a later one its own text when the draft has some for
 * it, and otherwise the picture and the brand only. Every problem found is named, so that
 * Claude can be asked to correct them all at once.
 */
export function buildJobSpec(
  draft: Draft,
  media: MediaItem[],
  catalog: Map<string, TemplateManifest>,
  /**
   * `language`: what the text is written in, where that is not what the draft says. `look`: how
   * the lines under its clips are drawn; without it they are not. `signature`: what the team
   * keeps for a template, and goes with everything made in it.
   */
  defaults: {
    sizes: SizeId[];
    language?: string | null;
    look?: SubtitleLook;
    signature?: (templateId: string) => Signature;
  },
): Built {
  if (draft.outcome !== "proposal") {
    return {
      ok: false,
      problems: [
        `outcome is "${draft.outcome}", but a proposal is needed: a template and the text for its fields`,
      ],
    };
  }
  const problems: string[] = [];
  const offered = [...catalog.keys()].join(", ");
  const manifest = draft.templateId === null ? undefined : catalog.get(draft.templateId);
  if (draft.templateId === null) problems.push(`no template was chosen; choose one of: ${offered}`);
  else if (!manifest) problems.push(`there is no template "${draft.templateId}"; choose one of: ${offered}`);

  const language = LANGUAGE_TAG.test(draft.language) ? draft.language : undefined;
  if (!language) problems.push(`language "${draft.language}" is not a language tag like ar, tr or en`);
  if (!manifest) return { ok: false, problems };

  const asked = draft.sizes.length > 0 ? draft.sizes : defaults.sizes;
  const sizes = manifest.sizes.filter((size) => asked.includes(size));
  if (sizes.length === 0) {
    problems.push(
      `template "${manifest.id}" has none of the sizes asked for (${asked.join(", ")}); it offers: ${manifest.sizes.join(", ")}`,
    );
  }

  // A montage is one piece, whatever it is cut from: its cut stands where a clip would.
  const { cut } = draft;
  const shown = cut === undefined ? media : [{ id: cut.id, kind: "video" as const }];
  const sent = shown.map((item) => item.id).join(", ");
  const firstId = shown[0]?.id;
  const slides = new Map<string, FieldEntry[]>();
  for (const slide of draft.slideFields) {
    if (!shown.some((item) => item.id === slide.mediaId)) {
      problems.push(`slideFields names "${slide.mediaId}", which is not one of the pictures (${sent})`);
    } else if (slide.mediaId === firstId) {
      problems.push(`slideFields names "${slide.mediaId}", the first slide; its text goes in fields`);
    } else if (slides.has(slide.mediaId)) {
      problems.push(`slideFields names "${slide.mediaId}" twice`);
    } else {
      slides.set(slide.mediaId, slide.fields);
    }
  }
  const placements = new Map<string, Draft["placements"][number]>();
  for (const placement of draft.placements) {
    if (!shown.some((item) => item.id === placement.mediaId)) {
      problems.push(`placements names "${placement.mediaId}", which is not one of the pictures (${sent})`);
    } else if (placements.has(placement.mediaId)) {
      problems.push(`placements names "${placement.mediaId}" twice`);
    } else {
      placements.set(placement.mediaId, placement);
    }
  }

  const album = shown.length > 1;
  const lang = defaults.language ?? language;
  const common = { templateId: manifest.id, ...(lang ? { lang } : {}), sizes };
  const pieces: Piece[] = [];
  const labels = new Map<string, string>();
  /** Pieces whose file found no place in the template: that is already said, once. */
  const unplaced = new Set<string>();
  const add = (item: Pick<MediaItem, "id" | "kind"> | undefined, index: number): void => {
    const id = `p${index + 1}`;
    const where = album && item ? `slide ${index + 1} (${item.id}): ` : "";
    labels.set(id, where);
    const placed: Piece["media"] = {};
    if (item) {
      const slot = manifest.media.find((s) => takes(s, item.kind));
      if (!slot) {
        unplaced.add(id);
        const picturesOnly = item.kind === "video" && manifest.media.some((s) => s.accepts.includes("image"));
        problems.push(
          picturesOnly
            ? `${where}media "${item.id}" is a clip and template "${manifest.id}" takes pictures only`
            : `${where}template "${manifest.id}" has no place for a ${item.kind === "image" ? "picture" : "clip"}`,
        );
      } else {
        const chosen = placements.get(item.id);
        const placement: MediaPlacement = { mediaId: item.id };
        if (chosen?.fit != null) placement.fit = chosen.fit;
        if (chosen?.focusX != null) placement.focusX = clamp(chosen.focusX);
        if (chosen?.focusY != null) placement.focusY = clamp(chosen.focusY);
        placed[slot.slot] = [placement];
      }
    }
    const entries = index === 0 ? draft.fields : item ? slides.get(item.id) : undefined;
    const fields = entries ? toFields(entries, manifest, where, problems) : {};
    const bare = index > 0 && Object.keys(fields).length === 0;
    const { look } = defaults;
    const clip = draft.subtitles?.find(({ mediaId }) => mediaId === item?.id);
    const cues = clip === undefined || look === undefined ? [] : cuesOf(inLook(clip.lines, look), clip.sec);
    pieces.push({
      id,
      ...common,
      ...(bare ? { identityOnly: true } : {}),
      fields,
      media: placed,
      ...(look === undefined || cues.length === 0 ? {} : { subtitles: { look, cues } }),
    });
  };
  if (shown.length === 0) add(undefined, 0);
  else shown.forEach(add);
  const cuts = cut === undefined ? [] : [cut];

  for (const piece of pieces) {
    for (const issue of validatePiece(piece, manifest, media, cuts)) {
      // The sizes were taken from the template's own list.
      if (issue.code === "size_unsupported") continue;
      // What follows from a file without a place is not a second problem.
      if (unplaced.has(piece.id) && (issue.code === "slot_count" || issue.code === "identity_only")) continue;
      problems.push(`${labels.get(piece.id) ?? ""}${describe(issue, piece, manifest)}`);
    }
  }
  if (problems.length > 0) return { ok: false, problems };

  const used = cut === undefined ? undefined : new Set(cutMedia(cut));
  const { sound, ground }: Signature = defaults.signature?.(manifest.id) ?? {};
  const alone = playAlone(pieces, manifest, media, ground);
  const made = [...cuts, ...alone.cuts];
  const clips = new Set([...made, ...media.filter(({ kind }) => kind === "video")].map(({ id }) => id));
  const moves = (piece: Piece): boolean =>
    Object.values(piece.media).some((placed) => placed.some(({ mediaId }) => clips.has(mediaId)));
  const heard = sound !== undefined && manifest.sound !== undefined;
  const voiced = alone.pieces.map((piece) =>
    heard && piece.identityOnly !== true && moves(piece)
      ? { ...piece, sound: { mediaId: SIGNATURE_ID.sound } }
      : piece,
  );
  const spec: JobSpec = {
    version: 1,
    media: [
      ...(used === undefined ? media : media.filter((item) => used.has(item.id))),
      ...(voiced.some((piece) => piece.sound !== undefined) && sound ? [signatureMedia("sound", sound)] : []),
      ...(alone.grounded && ground ? [signatureMedia("ground", ground)] : []),
    ],
    pieces: voiced,
    ...(made.length === 0 ? {} : { cuts: made }),
  };
  try {
    parseJobSpec(spec);
  } catch (error) {
    if (error instanceof JobSpecError) return { ok: false, problems: error.issues };
    throw error;
  }
  return { ok: true, spec };
}

/**
 * The draft's text as the editor is shown it: the template's main text first (its first
 * required text field) and what continues it, then the other filled fields in the
 * template's order. A translated text comes with what it was translated from.
 */
export function shownFields(
  draft: Draft,
  manifest: TemplateManifest,
): { label: string; value: string; source?: string }[] {
  const values = new Map(draft.fields.map((entry) => [entry.key, entry.value.trim()]));
  const filled = manifest.fields.filter((def) => (values.get(def.key) ?? "") !== "");
  const main = filled.find((def) => def.type === "text" && def.required);
  const goesOn = (def: FieldDef): boolean => def.type === "text" && def.splitFrom === main?.key;
  const ordered = main
    ? [main, ...filled.filter(goesOn), ...filled.filter((def) => def !== main && !goesOn(def))]
    : filled;
  return ordered.map((def) => {
    const value = values.get(def.key) ?? "";
    const source = draft.translation?.source[`field:${def.key}`]?.trim();
    return {
      label: def.label,
      value,
      ...(source === undefined || source === value ? {} : { source }),
    };
  });
}
