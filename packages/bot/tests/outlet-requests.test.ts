import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DesignInput, TextsInput, UnderstandInput } from "../src/claude/prompts.ts";
import type { DesignOutcome, Draft } from "../src/claude/schemas.ts";
import { jobDir } from "../src/job-files.ts";
import { B, M } from "../src/messages.ts";
import { PLATFORMS } from "../src/platforms.ts";
import type { TestApp } from "./helpers/app.ts";
import { plainScene, shotsListed } from "./helpers/fake-claude.ts";
import type { Sent } from "./helpers/fake-telegram.ts";
import {
  after,
  delivered,
  documents,
  last,
  ONE_SIZE,
  offeredStories,
  posts,
  previewed,
  requested,
  restarted,
  usualDraft,
  withHeadline,
} from "./helpers/flow.ts";
import { addNorth, addSouth, northProfile, onlyNorth } from "./helpers/outlets.ts";
import { tiny } from "./helpers/paths.ts";

const field = (key: string, value: string, draft: Draft = usualDraft): Draft => ({
  ...draft,
  fields: [...draft.fields.filter((entry) => entry.key !== key), { key, value }],
});
const understood = (t: TestApp): UnderstandInput[] => t.claude.inputs("understand");
const brandDir = (t: TestApp): string => path.join(jobDir(t.dataDir, 1), "brand");
/** What stands on a preview: its own words, or those under its pictures. */
const wordsOf = (message: Sent): string => message.text ?? message.caption ?? "";
/** One text for every network that was asked for. */
const textsOf =
  (text: string) =>
  (input: TextsInput): { platform: string; text: string }[] =>
    input.platforms.map(({ id }) => ({ platform: id, text }));

describe("an outlet's own sizes, networks and templates", () => {
  it("takes the place of the settings", async () => {
    const t = await delivered({
      setup: ({ store }) => onlyNorth(store, { sizes: ["1:1"], networks: ["telegram", "x"] }),
    });
    expect(understood(t)[0]?.defaultSizes).toEqual(["1:1"]);
    expect(t.renderer.renders.at(-1)?.spec.pieces[0]?.sizes).toEqual(["1:1"]);
    expect(documents(t)).toHaveLength(1);
    expect(t.claude.inputs("texts")[0]?.platforms.map(({ id }) => id)).toEqual(["telegram", "x"]);
    expect(posts(t)).toHaveLength(2);
    expect(t.store.getJob(1)).toMatchObject({ state: "delivered", outletId: 2, outletVersion: 1 });
  });

  it("gives way to sizes the editor names", async () => {
    const t = await requested({
      setup: ({ store, claude }) => {
        onlyNorth(store, { sizes: ["1:1"] });
        claude.reply("understand", { ...usualDraft, sizes: ["16:9"] });
      },
    });
    expect(t.card.text).toContain("16:9");
    expect(t.card.text).not.toContain("1:1");
  });

  it("offers its templates alone, and every one where none of its can carry the request", async () => {
    const t = await requested({ setup: ({ store }) => onlyNorth(store, { templates: ["frame", "gone"] }) });
    expect(understood(t)[0]?.templates.map(({ id }) => id)).toEqual(["frame"]);
    // Text alone has no place in a frame for pictures.
    await t.app.engine.fromText(t.editor.id, t.editor.id, "افتتاح الخط الجديد اليوم");
    await t.app.settled();
    const alone = understood(t)
      .at(-1)
      ?.templates.map(({ id }) => id);
    expect(alone).toEqual(expect.arrayContaining(["text", "quote", "news", "frame"]));
  });

  it("leaves the settings as they are for the built-in outlet alone", async () => {
    const t = await delivered();
    expect(t.store.getJob(1)).toMatchObject({ outletId: 1, outletVersion: 1 });
    expect(understood(t)[0]).not.toHaveProperty("outlet");
    expect(t.claude.inputs("texts")[0]).not.toHaveProperty("outlet");
    expect(existsSync(brandDir(t))).toBe(false);
    expect(t.renderer.renders.every((render) => render.brand === undefined)).toBe(true);
    expect(documents(t)[0]?.caption).toBe("#1 · 9:16");
  });
});

describe("an outlet's own brand", () => {
  it("lies in the folder every picture of the request is drawn from", async () => {
    const t = await delivered({ env: ONE_SIZE, setup: ({ store }) => onlyNorth(store) });
    const brand = {
      name: "الشمال بوست",
      colors: { primary: "#062B1C", accent: "#0A7A4B" },
      logo: { file: "logo.png", fileOnDark: "logo-on-dark.png" },
    };
    expect(t.renderer.renders.map((render) => render.quality)).toEqual(["preview", "final"]);
    expect(t.renderer.renders.map((render) => render.brand)).toEqual([brand, brand]);
    expect(readdirSync(brandDir(t)).sort()).toEqual(["brand.json", "logo-on-dark.png", "logo.png"]);
    expect(readFileSync(path.join(brandDir(t), "logo.png"), "utf8")).toBe("the north's logo");
  });

  it("stays what the preview showed when the outlet changes before the approval", async () => {
    const t = await previewed({ env: ONE_SIZE, setup: ({ store }) => onlyNorth(store) });
    t.store.changeOutlet(
      2,
      {
        profile: northProfile({ colors: { primary: "#111111" } }),
        files: { "logo.png": Buffer.from("another logo"), "logo-on-dark.png": Buffer.from("another") },
        by: 1001,
      },
      5000,
    );
    await t.tg.press(t.editor, t.preview, B.approve);
    await t.app.settled();
    expect(t.renderer.renders.at(-1)).toMatchObject({
      quality: "final",
      brand: { colors: { primary: "#062B1C" } },
    });
    expect(readFileSync(path.join(brandDir(t), "logo.png"), "utf8")).toBe("the north's logo");
  });

  it("stays so for a bot that starts again in between", async () => {
    const old = await previewed({ env: ONE_SIZE, setup: ({ store }) => onlyNorth(store) });
    old.store.changeOutlet(
      2,
      { profile: northProfile({ logo: null, colors: { primary: "#111111" } }), files: {}, by: 1001 },
      5000,
    );
    const t = await restarted(old);
    await t.tg.press(t.editor, old.preview, B.approve);
    await t.app.settled();
    expect(t.renderer.renders.at(-1)).toMatchObject({
      quality: "final",
      brand: { colors: { primary: "#062B1C" }, logo: { file: "logo.png" } },
    });
  });

  it("is what the designer of a new style is told of", async () => {
    const t = await previewed({
      env: ONE_SIZE,
      setup: ({ store, claude }) => {
        const logo = readFileSync(tiny);
        onlyNorth(
          store,
          { notes: "شريط العنوان أسفل التصميم دائماً" },
          { "logo.png": logo, "logo-on-dark.png": logo },
        );
        claude.reply(
          "design",
          (input: DesignInput): DesignOutcome => ({
            outcome: "design",
            files: input.base.files,
            fields: input.current.fields,
            note: "",
          }),
        );
      },
    });
    await t.app.engine.requestStyle(1, { words: "بطاقة داكنة بخط عريض" }, t.editor.id);
    await t.app.settled();
    const [asked] = t.claude.inputs("design");
    expect(asked?.brand).toContain('The brand is "الشمال بوست"');
    expect(asked?.brand).toContain("#0A7A4B");
    expect(asked?.outlet).toContain("شريط العنوان أسفل التصميم دائماً");
    expect(t.renderer.renders.find((render) => render.quality === "check")?.brand).toMatchObject({
      colors: { accent: "#0A7A4B" },
    });
  });
});

describe("what an outlet holds to", () => {
  const warned = (t: TestApp): string => wordsOf(last(t));

  it("is told to whoever writes the design and the posts, each what it needs", async () => {
    const t = await delivered({
      env: ONE_SIZE,
      setup: ({ store }) =>
        onlyNorth(store, {
          language: "tr",
          headlineMax: 45,
          sourceRequired: true,
          banned: ["انتحاري"],
          notes: "لا صور لأطفال",
          style: "جمل قصيرة بلا مبالغة",
          signature: "الشمال بوست · معكم",
        }),
    });
    const design = understood(t)[0]?.outlet ?? "";
    for (const part of ["الشمال بوست", "45", "انتحاري", "لا صور لأطفال", "جمل قصيرة بلا مبالغة"]) {
      expect(design, part).toContain(part);
    }
    expect(design).toMatch(/source/i);
    // Both write in the editor's words: the translator puts them in the language of the page.
    expect(design).not.toContain("(tr)");
    expect(understood(t)[0]?.translatedTo).toBe("tr");
    expect(t.claude.inputs("texts")[0]?.translatedTo).toBe("tr");
    const written = t.claude.inputs("texts")[0]?.outlet ?? "";
    for (const part of ["انتحاري", "جمل قصيرة بلا مبالغة", "معكم"]) {
      expect(written, part).toContain(part);
    }
    expect(written).not.toContain("45");
  });

  it("sends a banned word back once, and takes the draft without it", async () => {
    const t = await previewed({
      env: ONE_SIZE,
      setup: ({ store, claude }) => {
        onlyNorth(store, { banned: ["صادم"] });
        claude.reply("understand", withHeadline("خبر صادم اليوم"), usualDraft);
      },
    });
    const asks = understood(t);
    expect(asks).toHaveLength(2);
    expect(asks[1]?.problems?.join(" ")).toContain("صادم");
    expect(warned(t)).not.toContain("صادم");
    expect(t.store.getJob(1)).toMatchObject({ draft: usualDraft });
  });

  it("finds a banned word with what Arabic writes onto it, and leaves a longer word alone", async () => {
    const t = await requested({
      env: ONE_SIZE,
      setup: ({ store, claude }) => {
        onlyNorth(store, { banned: ["صادم"] });
        claude.reply("understand", withHeadline("التصادم على الطريق"));
      },
    });
    expect(understood(t)).toHaveLength(1);
    const other = await requested({
      env: ONE_SIZE,
      setup: ({ store, claude }) => {
        onlyNorth(store, { banned: ["صادم"] });
        claude.reply("understand", withHeadline("والصّادم في الخبر"));
      },
    });
    expect(understood(other)).toHaveLength(2);
  });

  it("warns above the preview of what the second draft still has", async () => {
    const long = withHeadline("افتتاح الخط الجديد بين المركز والمطار صباحاً");
    const t = await previewed({
      env: ONE_SIZE,
      setup: ({ store, claude }) => {
        onlyNorth(store, { headlineMax: 50, sourceRequired: true, banned: ["المركز"] });
        claude.reply("understand", long, long);
      },
    });
    expect(understood(t)).toHaveLength(2);
    // The headline and the phrase that goes on from it are one headline to a reader.
    const chars = [..."افتتاح الخط الجديد بين المركز والمطار صباحاً من المركز إلى المطار"].length;
    expect(understood(t)[1]?.problems?.join(" ")).toContain(String(chars));
    expect(warned(t)).toContain(M.outletNotice({ code: "long", chars, max: 50 }));
    expect(warned(t)).toContain(M.outletNotice({ code: "banned", words: ["المركز"] }));
    expect(warned(t)).toContain(M.outletNotice({ code: "source" }));
  });

  it("is satisfied by a source the draft has", async () => {
    const t = await previewed({
      env: ONE_SIZE,
      setup: ({ store, claude }) => {
        onlyNorth(store, { sourceRequired: true });
        claude.reply("understand", field("source", "بلدية المدينة"));
      },
    });
    expect(understood(t)).toHaveLength(1);
    expect(warned(t)).not.toContain(M.outletNotice({ code: "source" }));
  });

  it("keeps the first draft when the second cannot be used", async () => {
    const t = await requested({
      env: ONE_SIZE,
      setup: ({ store, claude }) => {
        onlyNorth(store, { sourceRequired: true });
        claude.reply("understand", usualDraft, { ...usualDraft, templateId: "no-such" });
      },
    });
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", draft: usualDraft });
  });

  it("does not ask an edit for what the draft lacked before it", async () => {
    const t = await previewed({
      env: ONE_SIZE,
      setup: ({ store, claude }) => {
        onlyNorth(store, { sourceRequired: true, banned: ["صادم"] });
        claude.reply(
          "edit",
          withHeadline("الخط الجديد يعمل"),
          withHeadline("خبر صادم"),
          withHeadline("الخط يعمل"),
        );
      },
    });
    await t.app.engine.requestEdit(1, "غيّر العنوان", t.editor.id);
    await t.app.settled();
    expect(t.claude.inputs("edit")).toHaveLength(1);
    expect(t.claude.inputs("edit")[0]?.outlet).toContain("صادم");
    // What the change itself brings in is sent back.
    await t.app.engine.requestEdit(1, "اجعله أقوى", t.editor.id);
    await t.app.settled();
    expect(t.claude.inputs("edit")).toHaveLength(3);
    expect(t.store.getJob(1)).toMatchObject({ draft: withHeadline("الخط يعمل") });
  });

  it("draws in the outlet's language, and says that the text is a translation", async () => {
    const t = await previewed({
      env: ONE_SIZE,
      setup: ({ store, claude }) => {
        onlyNorth(store, { language: "ar" });
        const fields = [{ key: "headline", value: "Yeni hat bugün açıldı" }];
        claude.reply("understand", { ...usualDraft, language: "tr", fields });
      },
    });
    expect(t.renderer.renders.at(-1)?.spec.pieces[0]?.lang).toBe("ar");
    expect(warned(t)).toContain(M.outletNotice({ code: "translated", language: "ar" }));
    const same = await previewed({
      env: ONE_SIZE,
      setup: ({ store }) => onlyNorth(store, { language: "ar" }),
    });
    expect(wordsOf(last(same))).not.toContain(M.outletNotice({ code: "translated", language: "ar" }));
  });
});

describe("the posts of an outlet", () => {
  it("end with its signature and its hashtags, within each network's limit", async () => {
    const t = await delivered({
      env: ONE_SIZE,
      setup: ({ store, claude }) => {
        onlyNorth(store, {
          networks: ["x", "telegram"],
          signature: "الشمال بوست · معكم أينما كنتم",
          hashtags: ["#الشمال", "#أخبار"],
        });
        claude.reply("texts", (input) =>
          input.platforms.map(({ id, maxChars }) => ({
            platform: id,
            text: id === "x" ? "س".repeat(maxChars) : "افتتاح الخط الجديد #الشمال",
          })),
        );
      },
    });
    const [x, telegram] = posts(t);
    expect(t.claude.inputs("texts")).toHaveLength(1);
    expect(x?.text?.endsWith("\n\nالشمال بوست · معكم أينما كنتم\n#الشمال #أخبار")).toBe(true);
    expect(PLATFORMS.x?.count(x?.text ?? "")).toBe(280);
    // A hashtag the text has already is not written twice.
    expect(telegram?.text).toBe("افتتاح الخط الجديد #الشمال\n\nالشمال بوست · معكم أينما كنتم\n#أخبار");
  });

  it("do without the signature where it would take most of the room", async () => {
    const t = await delivered({
      env: ONE_SIZE,
      setup: ({ store, claude }) => {
        onlyNorth(store, { networks: ["x", "telegram"], signature: "ش".repeat(200), hashtags: ["#أخبار"] });
        claude.reply("texts", textsOf("الخبر"));
      },
    });
    expect(posts(t).map((post) => post.text)).toEqual([
      "الخبر\n\n#أخبار",
      `الخبر\n\n${"ش".repeat(200)}\n#أخبار`,
    ]);
  });

  it("are sent back once over a banned word, and the chat is told when it stays", async () => {
    const t = await delivered({
      env: ONE_SIZE,
      setup: ({ store, claude }) => {
        onlyNorth(store, { networks: ["telegram"], banned: ["صادم"] });
        claude.reply("texts", textsOf("خبر صادم"), textsOf("خبر صادم جداً"));
      },
    });
    expect(t.claude.inputs("texts")[1]?.problems?.join(" ")).toContain("صادم");
    expect(posts(t).map((post) => post.text)).toEqual(["خبر صادم جداً"]);
    expect(after(t).filter((message) => message.text === M.postsBanned(1, ["صادم"]))).toHaveLength(1);
  });
});

describe("the longest video of an outlet", () => {
  it("is a word above the preview of a clip, which is not cut", async () => {
    const t = await previewed({
      env: ONE_SIZE,
      clip: true,
      setup: ({ store }) => onlyNorth(store, { maxVideoSec: 10 }),
    });
    expect(wordsOf(last(t))).toContain(M.outletNotice({ code: "length", sec: 13, max: 10 }));
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
  });

  it("is the limit a montage is told within", async () => {
    const t = await offeredStories({
      env: ONE_SIZE,
      setup: ({ store, claude }) => {
        onlyNorth(store, { maxVideoSec: 6, notes: "لا موسيقى صاخبة" });
        claude.reply("story", (input) => {
          const [first, second] = shotsListed(input.material);
          if (first === undefined || second === undefined) throw new Error("there are no two shots");
          return {
            question: null,
            askedSec: 0,
            stories: [
              {
                title: "الافتتاح",
                summary: "",
                language: "ar",
                templateId: "news",
                sizes: [],
                fields: usualDraft.fields,
                scenes: [
                  plainScene(first.no, first.from, first.from + 2),
                  plainScene(second.no, second.from, second.from + 2),
                ],
                music: { file: "", fromSec: 0, level: 1 },
              },
            ],
          };
        });
      },
    });
    const [told] = t.claude.inputs("story");
    expect(told).toMatchObject({ maxSec: 6, defaultSizes: ["1:1"] });
    expect(told?.outlet).toContain("لا موسيقى صاخبة");
  });

  it("does not stretch the limit of the settings", async () => {
    const t = await offeredStories({
      env: { ...ONE_SIZE, RELSPOT_MONTAGE_MAX_SECONDS: "20" },
      setup: ({ store }) => onlyNorth(store, { maxVideoSec: 600 }),
    });
    expect(t.claude.inputs("story")[0]?.maxSec).toBe(20);
  });
});

describe("the name of the outlet", () => {
  it("is not written anywhere while there is one", async () => {
    const t = await delivered({ env: ONE_SIZE, setup: ({ store }) => onlyNorth(store) });
    const words = t.tg.to(t.editor.id).map(wordsOf).join("\n");
    expect(words).not.toContain("الشمال بوست");
  });

  it("is on the proposal, the preview, the files and the posts when there are several", async () => {
    const t = await requested({
      env: ONE_SIZE,
      setup: ({ store }) => {
        const north = addNorth(store);
        addSouth(store);
        const create = store.createJob.bind(store);
        store.createJob = (job) => {
          const { id } = create(job);
          store.patchJob(id, { outletId: north.id, outletVersion: 1 }, job.now);
          return store.getJob(id) as ReturnType<typeof create>;
        };
      },
    });
    expect(t.card.text?.split("\n")[0]).toContain("الشمال بوست");
    await t.tg.press(t.editor, t.card, B.go);
    await t.app.settled();
    expect(wordsOf(last(t))).toContain("الشمال بوست");
    await t.tg.press(t.editor, last(t), B.approve);
    await t.app.settled();
    expect(documents(t)[0]?.caption).toBe("#1 · 1:1 · الشمال بوست");
    for (const post of posts(t)) expect(post.buttons.flat()[0]?.label).toContain("الشمال بوست");
  });
});
