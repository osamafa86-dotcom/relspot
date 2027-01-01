import { validatePiece } from "@relspot/core";
import { describe, expect, it } from "vitest";
import { samplePiece, sampleTemplate } from "../src/outlets/sample.ts";
import { builtinManifests } from "./helpers/catalog.ts";
import { northProfile } from "./helpers/outlets.ts";

const manifests = builtinManifests();
const media = [{ id: "photo", kind: "image" as const, file: "sample.jpg" }];

describe("the sample of a page", () => {
  it("is a post every template takes, in each language", () => {
    for (const manifest of manifests) {
      for (const language of ["ar", "tr", "en", "fr", "ar-SA", null]) {
        const piece = samplePiece(northProfile({ language }), manifest, ["9:16", "1:1"], "photo");
        expect(validatePiece(piece, manifest, media), `${manifest.id} ${language}`).toEqual([]);
        expect(piece.sizes).toEqual(["9:16", "1:1"]);
      }
    }
  });

  it("is written in the page's language, in Arabic where none is set, and in English where it knows no words", () => {
    const [news] = manifests;
    if (news === undefined) throw new Error("no template");
    const headline = (language: string | null) =>
      samplePiece(northProfile({ language }), news, ["1:1"], "photo");
    expect(headline("ar").fields.headline).toMatch(/[\u0600-\u06ff]/);
    expect(headline(null)).toMatchObject({ lang: "ar" });
    expect(headline("tr")).toMatchObject({ lang: "tr", fields: { headline: "Yeni park açıldı" } });
    expect(headline("fr")).toMatchObject({ lang: "en", fields: { headline: "A new park opens" } });
  });

  it("is drawn in the page's own template and sizes, two of them", () => {
    const profile = northProfile({ templates: ["gone", "text"], sizes: ["1:1", "4:5", "16:9"] });
    const manifest = sampleTemplate(profile, manifests);
    expect(manifest?.id).toBe("text");
    if (manifest === undefined) return;
    const piece = samplePiece(profile, manifest, ["9:16"], "photo");
    expect(piece).toMatchObject({ templateId: "text", sizes: ["1:1", "4:5"], media: {} });
    expect(sampleTemplate(northProfile(), manifests)?.id).toBe("news");
  });

  it("keeps the example's words in a template whose fields it has no words for", () => {
    const [news] = manifests;
    if (news === undefined) throw new Error("no template");
    const own = {
      ...news,
      id: "team-1",
      fields: news.fields.map((def) => (def.key === "headline" ? { ...def, key: "title" } : def)),
      example: { fields: { title: "عنوان المثال" } },
    };
    expect(samplePiece(northProfile(), own, ["1:1"], "photo").fields.title).toBe("عنوان المثال");
  });
});
