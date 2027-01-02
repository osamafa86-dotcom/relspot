import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { describe, expect, it } from "vitest";
import {
  chatSchema,
  type Draft,
  draftSchema,
  editSchema,
  textsSchema,
  toEditOutcome,
} from "../src/claude/schemas.ts";

const draft: Draft = {
  outcome: "proposal",
  question: null,
  language: "ar",
  templateId: "news",
  sizes: ["9:16", "1:1"],
  fields: [{ key: "headline", value: "افتتاح الخط الجديد" }],
  slideFields: [{ mediaId: "m2", fields: [{ key: "headline", value: "الشريحة الثانية" }] }],
  placements: [{ mediaId: "m1", fit: "contain-blur", focusX: 0.3, focusY: null }],
};

type Node = Record<string, unknown>;
const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null;

/** Every schema node below `node`, itself included. */
function nodes(node: unknown, found: Node[] = []): Node[] {
  if (Array.isArray(node)) {
    for (const item of node) nodes(item, found);
  } else if (isNode(node)) {
    found.push(node);
    for (const value of Object.values(node)) nodes(value, found);
  }
  return found;
}

describe("what the API is given as the output's shape", () => {
  const schemas = { draft: draftSchema, edit: editSchema, texts: textsSchema, chat: chatSchema };

  for (const [name, schema] of Object.entries(schemas)) {
    it(`${name}: closed objects, every property required, no keyword the API refuses`, () => {
      const json = zodOutputFormat(schema).schema;
      const all = nodes(json);
      const keywords = new Set(all.flatMap((node) => Object.keys(node)));
      for (const refused of [
        "minimum",
        "maximum",
        "exclusiveMinimum",
        "exclusiveMaximum",
        "multipleOf",
        "minLength",
        "maxLength",
        "pattern",
        "format",
        "minItems",
        "maxItems",
        "nullable",
        "patternProperties",
        "propertyNames",
      ]) {
        expect(keywords.has(refused), refused).toBe(false);
      }
      const objects = all.filter((node) => node.type === "object");
      expect(objects.length).toBeGreaterThan(0);
      for (const object of objects) {
        expect(object.additionalProperties).toBe(false);
        const properties = Object.keys((object.properties ?? {}) as Node).sort();
        expect([...((object.required ?? []) as string[])].sort()).toEqual(properties);
      }
    });
  }

  it("describes its parts to the model", () => {
    const json = JSON.stringify(zodOutputFormat(draftSchema).schema);
    expect(json).toContain('"description"');
    expect(json).toContain("9:16");
  });
});

describe("the draft", () => {
  it("is read back as it was written", () => {
    expect(draftSchema.parse(JSON.parse(JSON.stringify(draft)))).toEqual(draft);
  });

  it("refuses a part that is not in the shape", () => {
    expect(draftSchema.safeParse({ ...draft, extra: 1 }).success).toBe(false);
    expect(draftSchema.safeParse({ ...draft, sizes: ["2:3"] }).success).toBe(false);
    expect(draftSchema.safeParse({ ...draft, outcome: "needs_designer" }).success).toBe(false);
    expect(
      draftSchema.safeParse({
        ...draft,
        placements: [{ mediaId: "m1", fit: "stretch", focusX: null, focusY: null }],
      }).success,
    ).toBe(false);
    const { language: _, ...withoutLanguage } = draft;
    expect(draftSchema.safeParse(withoutLanguage).success).toBe(false);
  });
});

describe("an edit's outcome", () => {
  it("is the updated draft, without the designer's part", () => {
    const raw = editSchema.parse({ ...draft, designerBrief: null });
    expect(toEditOutcome(raw)).toEqual(draft);
    expect("designerBrief" in toEditOutcome(raw)).toBe(false);
  });

  it("or a note that the change needs the designer", () => {
    const raw = editSchema.parse({
      ...draft,
      outcome: "needs_designer",
      designerBrief: "اجعل الخلفية خضراء",
    });
    expect(toEditOutcome(raw)).toEqual({ outcome: "needs_designer", brief: "اجعل الخلفية خضراء" });
    expect(toEditOutcome({ ...raw, designerBrief: null })).toEqual({ outcome: "needs_designer", brief: "" });
  });
});

describe("platform texts", () => {
  it("are a list of platform and text", () => {
    const texts = { texts: [{ platform: "x", text: "نص" }] };
    expect(textsSchema.parse(texts)).toEqual(texts);
    expect(textsSchema.safeParse({ texts: [{ platform: "x" }] }).success).toBe(false);
  });
});
