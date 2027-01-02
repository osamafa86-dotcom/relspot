import { type MediaItem, parseManifest, type SizeId } from "@relspot/core";
import { describe, expect, it } from "vitest";
import type { Draft } from "../src/claude/schemas.ts";
import { buildJobSpec, completeDraft, forSubtitles, misfit, shownFields } from "../src/draft.ts";
import type { Signature } from "../src/signature.ts";
import { builtinManifests, catalogOf, repositoryTemplates } from "./helpers/catalog.ts";

const catalog = catalogOf(builtinManifests());
const defaults = { sizes: ["9:16", "1:1"] as SizeId[] };
const media: MediaItem[] = [{ id: "m1", kind: "image", file: "m1.jpg" }];
const clip: MediaItem = { id: "m1", kind: "video", file: "m1.mp4" };
const album: MediaItem[] = [
  { id: "m1", kind: "image", file: "m1.jpg" },
  { id: "m2", kind: "image", file: "m2.png" },
  { id: "m3", kind: "image", file: "m3.jpg" },
];
const draft: Draft = {
  outcome: "proposal",
  question: null,
  language: "ar",
  templateId: "news",
  sizes: ["9:16", "1:1"],
  fields: [
    { key: "headline", value: "افتتاح الخط الجديد" },
    { key: "source", value: "" },
  ],
  slideFields: [],
  placements: [],
};

const built = (d: Partial<Draft>, items = media, cat = catalog) => {
  const b = buildJobSpec({ ...draft, ...d }, items, cat, defaults);
  if (!b.ok) throw new Error(`refused: ${b.problems.join(" | ")}`);
  return b.spec;
};
const problems = (d: Partial<Draft>, items = media, cat = catalog) => {
  const b = buildJobSpec({ ...draft, ...d }, items, cat, defaults);
  return b.ok ? [] : b.problems;
};

/** A template with one field of every kind. */
const typed = parseManifest({
  id: "typed",
  name: "أنواع",
  description: "قالب للاختبار فيه كل أنواع الحقول",
  version: 1,
  kinds: ["image"],
  sizes: ["1:1", "9:16"],
  fields: [
    { key: "headline", label: "العنوان", type: "text", required: true, maxChars: 60 },
    { key: "showLogo", label: "الشعار", type: "boolean", required: false },
    { key: "opacity", label: "الشفافية", type: "number", required: false, min: 0, max: 100 },
    { key: "layout", label: "التخطيط", type: "enum", required: false, options: ["a", "b"] },
    { key: "accent", label: "اللون", type: "color", required: false },
  ],
  media: [{ slot: "main", accepts: ["image"], min: 1, max: 1, fits: ["cover"], defaultFit: "cover" }],
  example: { fields: { headline: "عنوان" } },
});
describe("templates and subtitles", () => {
  const all = repositoryTemplates().map(({ manifest }) => manifest);
  const ids = (subtitled: boolean) => forSubtitles(all, subtitled).map(({ id }) => id);

  it("offers the templates for subtitled clips to those alone, and to them no other that shows none", () => {
    expect(ids(false).sort()).toEqual(["breaking", "frame", "news", "quote", "text"]);
    expect(ids(true).sort()).toEqual(["news", "speech", "subtitles"]);
  });

  it("says why one cannot carry the other", () => {
    const of = (id: string) => all.find((manifest) => manifest.id === id) as (typeof all)[number];
    expect(misfit(of("speech"), ["video"])).toBe("needs_subtitles");
    expect(misfit(of("speech"), ["video"], true)).toBeUndefined();
    expect(misfit(of("frame"), ["video"], true)).toBe("no_subtitles");
    expect(misfit(of("speech"), ["image"], true)).toBe("no_place_for_picture");
  });
});

describe("a template that moves by itself", () => {
  const breaking = catalogOf(repositoryTemplates().map(({ manifest }) => manifest));
  const news: Partial<Draft> = {
    templateId: "breaking",
    fields: [
      { key: "headline", value: "افتتاح الخط الجديد" },
      { key: "highlight", value: "وسط المدينة" },
    ],
  };
  const made = (d: Partial<Draft>, items: typeof media, signature: Signature = {}) => {
    const b = buildJobSpec({ ...draft, ...news, ...d }, items, breaking, {
      ...defaults,
      signature: (id) => (id === "breaking" ? signature : {}),
    });
    if (!b.ok) throw new Error(b.problems.join(" | "));
    return b.spec;
  };
  const whole = { fps: { num: 60, den: 1 }, whole: true };
  const sound = { file: "signature-1.wav", seconds: 9.6 };
  const ground = { file: "signature-2.mp4", seconds: 12.6 };

  it("makes a video of text alone, as long as the design plays: over the design's own ground", () => {
    const spec = made({}, []);
    expect(spec.cuts).toEqual([{ id: "alone-p1", ...whole, scenes: [], blankSec: 9.6 }]);
    expect(spec.pieces[0]?.media).toEqual({ main: [{ mediaId: "alone-p1" }] });
    expect(spec.pieces[0]?.sound).toBeUndefined();
    expect(spec.media).toEqual([]);
  });

  it("puts the sound and the ground the team keeps into it", () => {
    const spec = made({}, [], { sound, ground });
    expect(spec.media).toEqual([
      { id: "signature-sound", kind: "audio", file: sound.file },
      { id: "signature-ground", kind: "video", file: ground.file },
    ]);
    expect(spec.pieces[0]?.sound).toEqual({ mediaId: "signature-sound" });
    const scene = { id: "s1", mediaId: "signature-ground", inSec: 0, outSec: 9.6 };
    expect(spec.cuts).toEqual([
      { id: "alone-p1", ...whole, scenes: [{ ...scene, focus: [{ at: 0, x: 0.5, y: 0.5 }] }] },
    ]);
  });

  it("slows the ground down where the text takes longer than it lasts", () => {
    const fields = [{ key: "headline", value: "خبر ".repeat(30).trim() }];
    const [cut] = made({ fields }, [], { ground: { ...ground, seconds: 8 } }).cuts ?? [];
    const sec = 9.6 + 19 / 15;
    expect(cut?.scenes[0]?.outSec).toBe(8);
    expect(cut?.scenes[0]?.speed).toBeCloseTo(8 / sec, 6);
  });

  it("gives the sound to a picture and to a clip as well, and its ground to neither", () => {
    for (const items of [media, [clip]]) {
      const spec = made({}, items, { sound, ground });
      expect(spec.pieces[0]?.sound).toEqual({ mediaId: "signature-sound" });
      expect(spec.media.map(({ id }) => id)).toEqual(["m1", "signature-sound"]);
    }
  });

  it("keeps them out of every other template", () => {
    const b = buildJobSpec({ ...draft, templateId: "news" }, [clip], breaking, {
      ...defaults,
      signature: () => ({ sound, ground }),
    });
    expect(b.ok && b.spec.media).toEqual([clip]);
  });

  it("holds a picture under the design, at the point it was placed by", () => {
    const placed = { mediaId: "m1", slot: "main", fit: "cover", focusX: 0.3, focusY: 0.2 } as const;
    const spec = made({ placements: [placed] }, media);
    expect(spec.cuts?.[0]?.scenes).toEqual([
      { id: "s1", mediaId: "m1", inSec: 0, outSec: 9.6, focus: [{ at: 0, x: 0.3, y: 0.2 }] },
    ]);
    const shown = made({ placements: [{ ...placed, fit: "contain-blur" }] }, media);
    expect(shown.cuts?.[0]?.scenes[0]).toMatchObject({ whole: true });
    expect(spec.pieces[0]?.media).toEqual({ main: [{ mediaId: "alone-p1" }] });
  });

  it("gives a longer text the time it takes to read, and none for the account beside it", () => {
    const long = { key: "headline", value: "خبر ".repeat(30).trim() };
    expect(made({ fields: [long] }, []).cuts?.[0]?.blankSec).toBeCloseTo(9.6 + 19 / 15, 6);
    const short = { key: "headline", value: "خبر ".repeat(25).trim() };
    const fields = [short, { key: "account", value: "example.page" }];
    expect(made({ fields }, []).cuts?.[0]?.blankSec).toBe(9.6);
  });

  it("leaves a clip as it came, and the later pictures of an album pictures", () => {
    expect(made({}, [clip]).cuts).toBeUndefined();
    const spec = made({}, album, { sound });
    expect(spec.cuts?.map(({ id }) => id)).toEqual(["alone-p1"]);
    expect(spec.pieces.slice(1).map((piece) => piece.media.main?.[0]?.mediaId)).toEqual(["m2", "m3"]);
    expect(spec.pieces.map((piece) => piece.sound !== undefined)).toEqual([true, false, false]);
  });
});

const withTyped = catalogOf([...builtinManifests(), typed]);
const headlineOnly = [{ key: "headline", value: "عنوان" }];

describe("the template for text alone", () => {
  const headline = [{ key: "headline", value: "افتتاح الخط الجديد" }];

  it("makes one piece, with no picture in it, of a request that has none", () => {
    expect(buildJobSpec({ ...draft, templateId: "text", fields: headline }, [], catalog, defaults)).toEqual({
      ok: true,
      spec: {
        version: 1,
        media: [],
        pieces: [
          {
            id: "p1",
            templateId: "text",
            lang: "ar",
            fields: { headline: "افتتاح الخط الجديد" },
            media: {},
            sizes: ["9:16", "1:1"],
          },
        ],
      },
    });
  });

  it("has no place for a picture or a clip, and says so", () => {
    expect(problems({ templateId: "text", fields: headline })).toEqual([
      'template "text" has no place for a picture',
    ]);
    expect(problems({ templateId: "text", fields: headline }, [clip])).toEqual([
      'template "text" has no place for a clip',
    ]);
  });
});

describe("buildJobSpec", () => {
  it("turns a draft for one picture into a job with one piece", () => {
    expect(buildJobSpec(draft, media, catalog, defaults)).toEqual({
      ok: true,
      spec: {
        version: 1,
        media,
        pieces: [
          {
            id: "p1",
            templateId: "news",
            lang: "ar",
            fields: { headline: "افتتاح الخط الجديد" },
            media: { main: [{ mediaId: "m1" }] },
            sizes: ["9:16", "1:1"],
          },
        ],
      },
    });
  });

  it("makes an album of several pictures: the first carries the text, the others the brand only", () => {
    const pieces = built({}, album).pieces;
    expect(pieces.map((p) => [p.id, p.identityOnly ?? false, Object.keys(p.fields)])).toEqual([
      ["p1", false, ["headline"]],
      ["p2", true, []],
      ["p3", true, []],
    ]);
    expect(pieces.map((p) => p.media)).toEqual([
      { main: [{ mediaId: "m1" }] },
      { main: [{ mediaId: "m2" }] },
      { main: [{ mediaId: "m3" }] },
    ]);
    expect(new Set(pieces.map((p) => `${p.templateId} ${p.lang} ${p.sizes.join(",")}`))).toEqual(
      new Set(["news ar 9:16,1:1"]),
    );
  });

  it("gives a later slide its own text when the draft has some for it", () => {
    const pieces = built(
      { slideFields: [{ mediaId: "m2", fields: [{ key: "headline", value: "الشريحة الثانية" }] }] },
      album,
    ).pieces;
    expect(pieces[1]).toMatchObject({ id: "p2", fields: { headline: "الشريحة الثانية" } });
    expect(pieces[1]?.identityOnly).toBeUndefined();
    expect(pieces[2]?.identityOnly).toBe(true);
  });

  it("treats a later slide with no text as a slide that carries the brand only", () => {
    const pieces = built(
      {
        slideFields: [
          { mediaId: "m2", fields: [] },
          { mediaId: "m3", fields: [{ key: "source", value: "  " }] },
        ],
      },
      album,
    ).pieces;
    expect(pieces.map((p) => p.identityOnly ?? false)).toEqual([false, true, true]);
  });

  it("uses the default sizes when the draft names none, in the template's own order", () => {
    expect(built({ sizes: [] }).pieces[0]?.sizes).toEqual(["9:16", "1:1"]);
    expect(built({ sizes: ["16:9", "9:16", "16:9"] }).pieces[0]?.sizes).toEqual(["9:16", "16:9"]);
    // "typed" lists 1:1 before 9:16.
    expect(
      built({ templateId: "typed", fields: headlineOnly, sizes: [] }, media, withTyped).pieces[0]?.sizes,
    ).toEqual(["1:1", "9:16"]);
  });

  it("drops a size the template does not have, and refuses when none is left", () => {
    const some = buildJobSpec(
      { ...draft, templateId: "typed", fields: headlineOnly, sizes: ["4:5", "1:1"] },
      media,
      withTyped,
      defaults,
    );
    expect(some.ok && some.spec.pieces[0]?.sizes).toEqual(["1:1"]);
    const none = problems(
      { templateId: "typed", fields: headlineOnly, sizes: ["4:5", "16:9"] },
      media,
      withTyped,
    );
    expect(none).toHaveLength(1);
    expect(none[0]).toMatch(/4:5.*16:9.*1:1.*9:16/);
    const noDefault = buildJobSpec(
      { ...draft, templateId: "typed", fields: headlineOnly, sizes: [] },
      media,
      withTyped,
      {
        sizes: ["16:9"],
      },
    );
    expect(noDefault).toMatchObject({ ok: false, problems: [expect.stringMatching(/16:9.*1:1, 9:16/)] });
  });

  it("carries a placement's fit and focus to its piece, keeping the focus inside the picture", () => {
    const pieces = built(
      {
        placements: [
          { mediaId: "m2", fit: "contain-blur", focusX: null, focusY: null },
          { mediaId: "m1", fit: null, focusX: 1.4, focusY: -0.2 },
          { mediaId: "m3", fit: null, focusX: 0.25, focusY: null },
        ],
      },
      album,
    ).pieces;
    expect(pieces.map((p) => p.media.main)).toEqual([
      [{ mediaId: "m1", focusX: 1, focusY: 0 }],
      [{ mediaId: "m2", fit: "contain-blur" }],
      [{ mediaId: "m3", focusX: 0.25 }],
    ]);
  });

  it("places a picture in the quote template's portrait", () => {
    const spec = built({
      templateId: "quote",
      fields: [
        { key: "quote", value: "قول" },
        { key: "speaker", value: "فلان" },
      ],
    });
    expect(spec.pieces[0]?.media).toEqual({ portrait: [{ mediaId: "m1" }] });
  });

  it("trims the text and keeps the line breaks inside it", () => {
    const spec = built({
      templateId: "quote",
      fields: [
        { key: "quote", value: "  السطر الأول\nالسطر الثاني \n" },
        { key: "speaker", value: " فلان " },
      ],
    });
    expect(spec.pieces[0]?.fields).toEqual({ quote: "السطر الأول\nالسطر الثاني", speaker: "فلان" });
  });

  it("turns each value into its field's type", () => {
    const spec = built(
      {
        templateId: "typed",
        fields: [
          { key: "headline", value: "عنوان" },
          { key: "showLogo", value: "True" },
          { key: "opacity", value: " 12 " },
          { key: "layout", value: "b" },
          { key: "accent", value: "#00FF00" },
        ],
      },
      media,
      withTyped,
    );
    expect(spec.pieces[0]?.fields).toEqual({
      headline: "عنوان",
      showLogo: true,
      opacity: 12,
      layout: "b",
      accent: "#00FF00",
    });
    const wrong = problems(
      {
        templateId: "typed",
        fields: [
          { key: "headline", value: "عنوان" },
          { key: "showLogo", value: "نعم" },
          { key: "opacity", value: "كثير" },
          { key: "layout", value: "c" },
          { key: "accent", value: "أخضر" },
        ],
      },
      media,
      withTyped,
    );
    expect(wrong).toHaveLength(4);
    expect(wrong[0]).toMatch(/showLogo.*true or false/);
    expect(wrong[1]).toMatch(/opacity.*number/);
    expect(wrong[2]).toMatch(/layout.*a, b/);
    expect(wrong[3]).toMatch(/accent.*#/);
    expect(
      problems(
        {
          templateId: "typed",
          fields: [
            { key: "headline", value: "x" },
            { key: "opacity", value: "400" },
          ],
        },
        media,
        withTyped,
      )[0],
    ).toMatch(/opacity.*0.*100/);
  });

  describe("names every problem so that it can be fixed", () => {
    it("a template that does not exist", () => {
      expect(problems({ templateId: "poster" })[0]).toMatch(/poster.*news.*quote.*frame/);
      expect(problems({ templateId: null })[0]).toMatch(/template.*news.*quote.*frame/);
    });

    it("a draft that is a question", () => {
      expect(problems({ outcome: "question", question: "من القائل؟" })[0]).toMatch(/proposal/);
    });

    it("a field the template does not have", () => {
      expect(problems({ fields: [{ key: "title", value: "x" }] })[0]).toMatch(/title.*not a field.*headline/);
    });

    it("text that is too long", () => {
      expect(problems({ fields: [{ key: "headline", value: "ح".repeat(61) }] })[0]).toMatch(
        /headline.*61.*60/,
      );
    });

    it("a required field left out or left empty", () => {
      expect(problems({ fields: [] })[0]).toMatch(/headline.*required/);
      expect(problems({ fields: [{ key: "headline", value: "  " }] })[0]).toMatch(/headline.*empty/);
    });

    it("a field given twice", () => {
      expect(
        problems({
          fields: [
            { key: "headline", value: "a" },
            { key: "headline", value: "b" },
          ],
        })[0],
      ).toMatch(/twice/);
    });

    it("a language that is not a tag", () => {
      expect(problems({ language: "arabic!" })[0]).toMatch(/language/);
    });

    it("a slide or a placement for a picture that was not sent", () => {
      expect(problems({ sizes: ["9:16"], slideFields: [{ mediaId: "m9", fields: [] }] })[0]).toMatch(/m9/);
      expect(problems({ placements: [{ mediaId: "m7", fit: null, focusX: null, focusY: null }] })[0]).toMatch(
        /m7/,
      );
    });

    it("text for the first slide given as a later slide's, or a slide named twice", () => {
      expect(
        problems({ slideFields: [{ mediaId: "m1", fields: [{ key: "headline", value: "x" }] }] }, album)[0],
      ).toMatch(/m1.*first/);
      const twice = [
        { mediaId: "m2", fields: [{ key: "headline", value: "x" }] },
        { mediaId: "m2", fields: [{ key: "headline", value: "y" }] },
      ];
      expect(problems({ slideFields: twice }, album)[0]).toMatch(/m2.*twice/);
    });

    it("a fit the template's slot does not offer", () => {
      const refused = problems({
        placements: [{ mediaId: "m1", fit: "contain", focusX: null, focusY: null }],
      });
      expect(refused).toHaveLength(1);
      expect(refused[0]).toMatch(/contain.*cover, contain-blur/);
    });

    it("says which slide of an album the problem is on", () => {
      const refused = problems(
        { slideFields: [{ mediaId: "m3", fields: [{ key: "headline", value: "ح".repeat(70) }] }] },
        album,
      );
      expect(refused).toHaveLength(1);
      expect(refused[0]).toMatch(/m3.*headline.*70.*60/);
    });

    it("lists all of them, not only the first", () => {
      const all = problems({
        language: "??",
        fields: [
          { key: "title", value: "x" },
          { key: "headline", value: "ح".repeat(61) },
        ],
      });
      expect(all).toHaveLength(3);
    });

    it("a clip for a template that takes pictures only", () => {
      const quote = {
        templateId: "quote",
        fields: [
          { key: "quote", value: "قول" },
          { key: "speaker", value: "قائل" },
        ],
      };
      expect(problems(quote, [clip])).toEqual([
        'media "m1" is a clip and template "quote" takes pictures only',
      ]);
      expect(problems(quote, [media[0] as MediaItem, { ...clip, id: "m2" }])).toEqual([
        'slide 2 (m2): media "m2" is a clip and template "quote" takes pictures only',
      ]);
    });
  });
});

describe("buildJobSpec with clips", () => {
  it("makes a piece for a clip in a template that takes clips", () => {
    const spec = built({}, [clip]);
    expect(spec.media).toEqual([clip]);
    expect(spec.pieces).toEqual([
      {
        id: "p1",
        templateId: "news",
        lang: "ar",
        fields: { headline: "افتتاح الخط الجديد" },
        media: { main: [{ mediaId: "m1" }] },
        sizes: ["9:16", "1:1"],
      },
    ]);
    expect(built({ templateId: "frame", fields: [] }, [clip]).pieces[0]?.media).toEqual({
      main: [{ mediaId: "m1" }],
    });
  });

  it("makes a piece for each file of a request of pictures and clips", () => {
    const mixed: MediaItem[] = [media[0] as MediaItem, { ...clip, id: "m2" }];
    const spec = built({}, mixed);
    expect(spec.pieces.map((p) => [p.id, p.media.main?.[0]?.mediaId, p.identityOnly === true])).toEqual([
      ["p1", "m1", false],
      ["p2", "m2", true],
    ]);
  });

  it("carries a clip's fit and focus as a picture's", () => {
    const spec = built({ placements: [{ mediaId: "m1", fit: "contain-blur", focusX: 0.2, focusY: null }] }, [
      clip,
    ]);
    expect(spec.pieces[0]?.media.main).toEqual([{ mediaId: "m1", fit: "contain-blur", focusX: 0.2 }]);
  });
});

describe("completeDraft", () => {
  const news = catalog.get("news");
  if (!news) throw new Error("the news template is missing");
  const fields = (entries: Draft["fields"]) => completeDraft({ ...draft, fields: entries }, news).fields;

  it("cuts the headline in two for the red box when the draft has nothing for it", () => {
    expect(
      fields([
        { key: "category", value: "متابعة" },
        { key: "headline", value: "تواجد للمستوطنين عند بوابة بلدة قصرة" },
        { key: "highlight", value: " " },
        { key: "source", value: "" },
      ]),
    ).toEqual([
      { key: "category", value: "متابعة" },
      { key: "headline", value: "تواجد للمستوطنين" },
      { key: "highlight", value: "عند بوابة بلدة قصرة" },
      { key: "source", value: "" },
    ]);
  });

  it("leaves a phrase the draft gives, and a headline of one word", () => {
    const given = [
      { key: "headline", value: "افتتاح الخط الجديد" },
      { key: "highlight", value: "اليوم" },
    ];
    expect(fields(given)).toEqual(given);
    expect(fields([{ key: "headline", value: "عاجل" }])).toEqual([{ key: "headline", value: "عاجل" }]);
  });

  it("completes a later slide that has a text of its own", () => {
    const slide = { mediaId: "m2", fields: [{ key: "headline", value: "اجتماع طارئ في القاهرة" }] };
    expect(completeDraft({ ...draft, slideFields: [slide] }, news).slideFields).toEqual([
      {
        mediaId: "m2",
        fields: [
          { key: "headline", value: "اجتماع طارئ" },
          { key: "highlight", value: "في القاهرة" },
        ],
      },
    ]);
  });

  it("leaves a template that has no such field as it is", () => {
    const text = catalog.get("text");
    if (!text) throw new Error("the text template is missing");
    const plain = { ...draft, templateId: "text", fields: headlineOnly };
    expect(completeDraft(plain, text)).toEqual(plain);
  });
});

describe("shownFields", () => {
  const news = catalog.get("news");
  if (!news) throw new Error("no news template");

  it("lists the filled fields with their labels: the main text and what continues it first, then the template's order", () => {
    const shown = shownFields(
      {
        ...draft,
        fields: [
          { key: "source", value: "وكالات" },
          { key: "description", value: "" },
          { key: "category", value: "عاجل" },
          { key: "highlight", value: "من المركز إلى المطار" },
          { key: "headline", value: "افتتاح الخط الجديد" },
        ],
      },
      news,
    );
    expect(shown).toEqual([
      { label: "العنوان", value: "افتتاح الخط الجديد" },
      { label: "العبارة المميّزة", value: "من المركز إلى المطار" },
      { label: "التصنيف", value: "عاجل" },
      { label: "المصدر", value: "وكالات" },
    ]);
  });

  it("leaves out what the template does not have", () => {
    expect(shownFields({ ...draft, fields: [{ key: "title", value: "x" }] }, news)).toEqual([]);
  });
});
