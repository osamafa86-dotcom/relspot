export type FieldValue = string | number | boolean;

type FieldBase = {
  key: string;
  label: string;
  required: boolean;
  /** What the design needs of the field, in a sentence, for whoever writes its text. */
  hint?: string | undefined;
};
export type FieldDef =
  | (FieldBase & {
      type: "text";
      maxChars: number;
      multiline?: boolean | undefined;
      /**
       * The key of another text field this one is the last phrase of. When a request's text
       * has nothing for this field, that field's text is cut in two between them.
       */
      splitFrom?: string | undefined;
    })
  | (FieldBase & { type: "enum"; options: string[]; default?: string | undefined })
  | (FieldBase & { type: "color" })
  | (FieldBase & { type: "boolean"; default?: boolean | undefined })
  | (FieldBase & { type: "number"; min: number; max: number; default?: number | undefined });

export type FieldIssueCode =
  "unknown_field" | "missing_field" | "bad_type" | "too_long" | "bad_option" | "out_of_range";
export interface FieldIssue {
  code: FieldIssueCode;
  key: string;
  message: string;
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Counts user-perceived characters, so diacritics and joined emoji count once. */
export function countGraphemes(text: string): number {
  let n = 0;
  for (const _ of segmenter.segment(text)) n++;
  return n;
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

function checkValue(def: FieldDef, value: FieldValue): Omit<FieldIssue, "key"> | undefined {
  switch (def.type) {
    case "text": {
      if (typeof value !== "string") return { code: "bad_type", message: "must be text" };
      if (def.required && value.trim() === "") return { code: "missing_field", message: "must not be empty" };
      const length = countGraphemes(value);
      if (length > def.maxChars) {
        return { code: "too_long", message: `is ${length} characters, the limit is ${def.maxChars}` };
      }
      return undefined;
    }
    case "enum":
      if (typeof value !== "string") return { code: "bad_type", message: "must be text" };
      if (!def.options.includes(value)) {
        return { code: "bad_option", message: `must be one of: ${def.options.join(", ")}` };
      }
      return undefined;
    case "color":
      if (typeof value !== "string" || !HEX_COLOR.test(value)) {
        return { code: "bad_type", message: "must be a colour like #1A2B3C" };
      }
      return undefined;
    case "boolean":
      if (typeof value !== "boolean") return { code: "bad_type", message: "must be true or false" };
      return undefined;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return { code: "bad_type", message: "must be a number" };
      }
      if (value < def.min || value > def.max) {
        return { code: "out_of_range", message: `must be between ${def.min} and ${def.max}` };
      }
      return undefined;
  }
}

/** Checks field values against a template's field definitions. */
export function checkFields(values: Record<string, FieldValue>, defs: FieldDef[]): FieldIssue[] {
  const issues: FieldIssue[] = [];
  const known = new Set(defs.map((d) => d.key));
  for (const key of Object.keys(values)) {
    if (!known.has(key))
      issues.push({ code: "unknown_field", key, message: "is not a field of this template" });
  }
  for (const def of defs) {
    const value = values[def.key];
    if (value === undefined) {
      if (def.required) issues.push({ code: "missing_field", key: def.key, message: "is required" });
      continue;
    }
    const problem = checkValue(def, value);
    if (problem) issues.push({ ...problem, key: def.key });
  }
  return issues;
}
