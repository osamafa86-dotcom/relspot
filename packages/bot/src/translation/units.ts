import type { TemplateManifest } from "@relspot/core";
import type { Draft, FieldEntry } from "../claude/schemas.ts";

/** One text of a post that is translated by itself, and goes back to where it was. */
export interface Unit {
  id: string;
  /** What it is, for whoever translates it: the label of its field. */
  what: string;
  text: string;
  /** What fits its place. */
  maxChars?: number;
  /** The unit it is read right after, the two as one sentence. */
  continues?: string;
}

const fieldId = (key: string): string => `field:${key}`;
const slideId = (mediaId: string, key: string): string => `slide:${mediaId}:${key}`;
const sceneId = (id: string, part: "text" | "detail"): string => `scene:${id}:${part}`;

/** The texts of a draft that hold words: those of its fields, of its later slides and of its scenes. */
export function unitsOf(draft: Draft, manifest: TemplateManifest): Unit[] {
  const ofFields = (fields: readonly FieldEntry[], id: (key: string) => string, where: string): Unit[] =>
    fields.flatMap(({ key, value }) => {
      const def = manifest.fields.find((field) => field.key === key);
      if (def?.type !== "text" || value.trim() === "") return [];
      const from = def.splitFrom;
      const goesOn = from !== undefined && fields.some((entry) => entry.key === from && entry.value.trim());
      return [
        {
          id: id(key),
          what: `${def.label}${where}`,
          text: value,
          maxChars: def.maxChars,
          ...(goesOn ? { continues: id(from) } : {}),
        },
      ];
    });
  const rules = manifest.sceneTexts;
  return [
    ...ofFields(draft.fields, fieldId, ""),
    ...draft.slideFields.flatMap(({ mediaId, fields }) =>
      ofFields(fields, (key) => slideId(mediaId, key), ` (${mediaId})`),
    ),
    ...(draft.cut?.scenes ?? []).flatMap(({ id, text }): Unit[] => {
      if (text === undefined) return [];
      const { kind, detail = "" } = text;
      const units: Unit[] = [
        {
          id: sceneId(id, "text"),
          what: `scene text, ${kind}`,
          text: text.text,
          ...(rules === undefined ? {} : { maxChars: rules.maxChars }),
        },
        {
          id: sceneId(id, "detail"),
          what: `under the scene text, ${kind}`,
          text: detail,
          ...(rules === undefined ? {} : { maxChars: rules.detailMaxChars }),
        },
      ];
      return units.filter((unit) => unit.text.trim() !== "");
    }),
  ];
}

/**
 * A translated draft in the words it was translated from, and any other as it is: what an
 * editor can read, and what another translation is made of. The lines under its clips are left out.
 */
export function asWritten(draft: Draft): Draft {
  const { translation, subtitles: _, ...own } = draft;
  return translation === undefined
    ? own
    : { ...withUnits(own, new Map(Object.entries(translation.source))), language: translation.from };
}

/** The draft with these texts in the places of those they stand for. */
export function withUnits(draft: Draft, texts: ReadonlyMap<string, string>): Draft {
  const put = (fields: FieldEntry[], id: (key: string) => string): FieldEntry[] =>
    fields.map((entry) => ({ ...entry, value: texts.get(id(entry.key)) ?? entry.value }));
  return {
    ...draft,
    fields: put(draft.fields, fieldId),
    slideFields: draft.slideFields.map((slide) => ({
      ...slide,
      fields: put(slide.fields, (key) => slideId(slide.mediaId, key)),
    })),
    ...(draft.cut === undefined
      ? {}
      : {
          cut: {
            ...draft.cut,
            scenes: draft.cut.scenes.map((scene) => {
              const { id, text } = scene;
              if (text === undefined) return scene;
              const detail = texts.get(sceneId(id, "detail")) ?? text.detail;
              return {
                ...scene,
                text: {
                  ...text,
                  text: texts.get(sceneId(id, "text")) ?? text.text,
                  ...(detail === undefined ? {} : { detail }),
                },
              };
            }),
          },
        }),
  };
}
