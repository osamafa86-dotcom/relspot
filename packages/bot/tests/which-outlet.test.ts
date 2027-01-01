import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DesignInput } from "../src/claude/prompts.ts";
import type { DesignOutcome, Draft } from "../src/claude/schemas.ts";
import { jobDir } from "../src/job-files.ts";
import { B, M } from "../src/messages.ts";
import { type OutletProfile, plainProfile } from "../src/outlets/profile.ts";
import type { OutletsInput } from "../src/outlets/prompts.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import type { Sent } from "./helpers/fake-telegram.ts";
import {
  begunMontage,
  datas,
  type FlowOptions,
  labels,
  last,
  now,
  ONE_SIZE,
  offeredStories,
  previewed,
  previewedMontage,
  restarted,
  usualDraft,
} from "./helpers/flow.ts";
import { lastIn, linkedGroup, salem } from "./helpers/group.ts";
import { northAndSouth, onlyNorth } from "./helpers/outlets.ts";
import { photo } from "./helpers/paths.ts";

const NORTH = 2;
const SOUTH = 3;
/** A picture with these words, to a bot that works for two pages. */
async function sent(caption: string, opts: FlowOptions = {}): Promise<TestApp & { card: Sent }> {
  const t = await makeApp({ env: ONE_SIZE, ...(opts.env === undefined ? {} : { env: opts.env }) });
  northAndSouth(t.store);
  opts.setup?.(t);
  await t.tg.photo(t.editor, { file: photo, caption });
  await t.app.settled();
  return { ...t, card: last(t) };
}
const draftOf = (t: TestApp): Draft => {
  const draft = t.store.getJob(1)?.draft;
  if (draft === undefined || draft === null) throw new Error("the request has no draft");
  return draft as Draft;
};
const nobody = { outlets: [] };
const job = (t: TestApp, id = 1) => t.store.getJob(id);
const wordsOf = (message: Sent): string => message.text ?? message.caption ?? "";
/** What the chat is shown for this request, the newest last. */
const cardsOf = (t: TestApp, id: number): Sent[] =>
  t.tg.to(t.editor.id).filter((message) => t.store.jobOfMessage(message.chatId, message.id)?.jobId === id);
const press = async (t: TestApp, message: Sent, label: string): Promise<void> => {
  await t.tg.press(t.editor, message, label);
  await t.app.settled();
};
const asksModel: Draft = { ...usualDraft, outcome: "question", question: "من قال هذا؟" };

describe("a request that says which page it is for", () => {
  it("is made for it", async () => {
    const t = await sent("اعمل هذا الخبر لمنصة الشمال: افتتاح الخط الجديد");
    expect(t.claude.inputs("outlets")).toEqual([
      {
        text: "اعمل هذا الخبر لمنصة الشمال: افتتاح الخط الجديد",
        outlets: [
          { id: SOUTH, name: "الجنوب", aliases: ["South"] },
          { id: NORTH, name: "الشمال بوست", aliases: ["الشمال", "North Post"] },
        ],
      } satisfies OutletsInput,
    ]);
    expect(job(t)).toMatchObject({ state: "proposed", outletId: NORTH, outletVersion: 1 });
    expect(t.card.text?.split("\n")[0]).toContain("الشمال بوست");
  });

  it("is asked about when its news only speaks of a name", async () => {
    const t = await sent("عاصفة تضرب الجنوب اليوم", {
      setup: ({ claude }) => claude.reply("outlets", nobody),
    });
    expect(job(t)).toMatchObject({ state: "asking", outletId: null });
    expect(t.card.text).toBe(M.whichOutlet(1, false));
    expect(labels(t.card)).toEqual(["الجنوب", "الشمال بوست", B.allOutlets, B.cancel]);
    expect(t.claude.inputs("understand")).toEqual([]);
  });

  it("is asked about when the model cannot be asked, and never guessed at", async () => {
    const t = await sent("اعمل هذا للشمال", {
      setup: ({ claude }) => claude.fail("outlets", "unavailable"),
    });
    expect(job(t)).toMatchObject({ state: "asking", outletId: null });
  });

  it("is asked about without a word to the model when it names nobody", async () => {
    const t = await sent("افتتاح الخط الجديد");
    expect(t.claude.calls).toEqual([]);
    expect(job(t)?.state).toBe("asking");
  });

  it("is two requests when it is for both, each with a preview and an end of its own", async () => {
    const t = await sent("اعمله للمنصتين: افتتاح الخط الجديد", {
      setup: ({ claude }) => claude.reply("outlets", { outlets: [NORTH, SOUTH] }),
    });
    expect([1, 2, 3].map((id) => job(t, id)?.outletId)).toEqual([SOUTH, NORTH, undefined]);
    expect(job(t, 2)).toMatchObject({
      state: "proposed",
      ownerId: t.editor.id,
      editorText: "اعمله للمنصتين: افتتاح الخط الجديد",
    });
    expect(t.store.listMedia(2)).toMatchObject([{ mediaId: "m1", fileId: t.store.listMedia(1)[0]?.fileId }]);
    // It was told once whom it is for, and is not asked anew for the second.
    expect(t.claude.inputs("outlets")).toHaveLength(1);
    await press(t, cardsOf(t, 1).at(-1) as Sent, B.go);
    await press(t, cardsOf(t, 2).at(-1) as Sent, B.go);
    expect(t.renderer.renders.map((render) => render.brand?.name).sort()).toEqual(["الجنوب", "الشمال بوست"]);
    await press(t, cardsOf(t, 1).at(-1) as Sent, B.approve);
    expect(job(t, 1)?.state).toBe("delivered");
    expect(await t.app.engine.cancel(2, t.editor.id)).toBe(true);
    expect(job(t, 1)?.state).toBe("delivered");
    expect(job(t, 2)?.state).toBe("cancelled");
  });
});

describe("the request for the other page", () => {
  it("is still owed until it is there: a bot that stops in between makes it after its start", async () => {
    const owed: unknown[] = [];
    const t = await sent("اعمله للمنصتين: افتتاح الخط الجديد", {
      setup: ({ claude, store }) => {
        claude.reply("outlets", { outlets: [NORTH, SOUTH] });
        const copy = store.copyRequest.bind(store);
        store.copyRequest = (id, at) => {
          owed.push(store.getJob(id)?.pending);
          return copy(id, at);
        };
      },
    });
    expect(owed).toEqual([{ alsoFor: [NORTH] }]);
    expect(job(t)?.pending).toBeNull();
    // Cut off after it was made, and before that was noted.
    t.store.moveJob(
      1,
      "proposed",
      "understanding",
      { actor: "test", now: t.clock.now() },
      {
        pending: { alsoFor: [NORTH] },
      },
    );
    const next = await restarted(t);
    await next.app.settled();
    expect(job(next)).toMatchObject({ state: "proposed", outletId: SOUTH, pending: null });
    expect(next.store.listJobs({})).toHaveLength(2);
  });

  it("is made once, however often it is asked for while it is under way", async () => {
    const t = await sent("للشمال: افتتاح الخط الجديد");
    await press(t, t.card, B.go);
    await press(t, last(t), B.approve);
    const { engine } = t.app;
    const twice = [
      engine.chooseOutlets(1, [SOUTH], t.editor.id),
      engine.chooseOutlets(1, [SOUTH], t.editor.id),
    ];
    expect(await Promise.all(twice)).toEqual(["done", "done"]);
    await t.app.settled();
    expect(t.store.listJobs({})).toHaveLength(2);
    // One that was called off may be asked for anew.
    await engine.cancel(2, t.editor.id);
    await engine.chooseOutlets(1, [SOUTH], t.editor.id);
    await t.app.settled();
    expect(job(t, 3)).toMatchObject({ state: "proposed", outletId: SOUTH });
  });
});

describe("the question which page a request is for", () => {
  it("is answered by a button, and the request goes on", async () => {
    const t = await sent("افتتاح الخط الجديد");
    await t.tg.press(t.editor, t.card, "الجنوب");
    // Whoever presses another one a moment later comes too late.
    await t.tg.press(t.editor, t.card, "الشمال بوست");
    expect(t.tg.calls("answerCallbackQuery").at(-1)).toMatchObject({ text: M.stale });
    await t.app.settled();
    expect(job(t)).toMatchObject({ state: "proposed", outletId: SOUTH, outletVersion: 1 });
    expect(t.claude.inputs("understand")).toHaveLength(1);
    expect(now(t, t.card).buttons).toEqual([]);
    expect(wordsOf(last(t)).split("\n")[0]).toContain("الجنوب");
  });

  it("is answered by the name alone, without a word to the model", async () => {
    for (const answer of ["الشمال", "للشمال بوست", "north post"]) {
      const t = await sent("افتتاح الخط الجديد");
      await t.tg.text(t.editor, answer);
      await t.app.settled();
      expect(job(t), answer).toMatchObject({ state: "proposed", outletId: NORTH });
      expect(t.claude.inputs("outlets"), answer).toEqual([]);
      expect(t.claude.inputs("understand")[0]).not.toHaveProperty("aside");
    }
  });

  it("is answered in any words, and what else they say is not lost", async () => {
    const t = await sent("افتتاح الخط الجديد", {
      setup: ({ claude }) => claude.reply("outlets", { outlets: [SOUTH] }),
    });
    await t.tg.text(t.editor, "مو الشمال، الثانية، وخلي العنوان قصير", { replyTo: t.card.id });
    await t.app.settled();
    expect(t.claude.inputs("outlets")).toMatchObject([
      { text: "مو الشمال، الثانية، وخلي العنوان قصير", asked: true },
    ]);
    expect(job(t)).toMatchObject({ state: "proposed", outletId: SOUTH });
    expect(t.claude.inputs("understand")[0]).toMatchObject({
      editorText: "افتتاح الخط الجديد",
      aside: "مو الشمال، الثانية، وخلي العنوان قصير",
    });
  });

  it("stays open when the words name no page", async () => {
    const t = await sent("افتتاح الخط الجديد");
    await t.tg.text(t.editor, "عنوان قصير لو سمحت");
    await t.app.settled();
    expect(job(t)?.state).toBe("asking");
    expect(last(t).text).toBe(M.outletNotNamed(1, ["الجنوب", "الشمال بوست"]));
    await t.tg.text(t.editor, "الجنوب");
    await t.app.settled();
    expect(job(t)).toMatchObject({ state: "proposed", outletId: SOUTH });
  });

  it("leaves the model its own one question", async () => {
    const t = await sent("افتتاح الخط الجديد", {
      setup: ({ claude }) => claude.reply("understand", asksModel, usualDraft),
    });
    await press(t, t.card, "الشمال بوست");
    expect(job(t)?.state).toBe("asking");
    expect(last(t).text).toContain("من قال هذا؟");
    await t.tg.text(t.editor, "رئيس البلدية");
    await t.app.settled();
    expect(t.claude.inputs("understand")[1]).toMatchObject({
      exchange: { question: "من قال هذا؟", answer: "رئيس البلدية" },
    });
    expect(job(t)).toMatchObject({ state: "proposed", outletId: NORTH });
  });

  it("takes all of them as well", async () => {
    const t = await sent("افتتاح الخط الجديد");
    await press(t, t.card, B.allOutlets);
    expect([1, 2].map((id) => job(t, id))).toMatchObject([
      { state: "proposed", outletId: SOUTH },
      { state: "proposed", outletId: NORTH },
    ]);
  });

  it("says so when the page was deleted since", async () => {
    const t = await sent("افتتاح الخط الجديد");
    t.store.deleteOutlet(SOUTH, 5000);
    await t.tg.press(t.editor, t.card, "الجنوب");
    expect(t.tg.calls("answerCallbackQuery").at(-1)).toMatchObject({ text: M.outletGone });
    expect(job(t)?.state).toBe("asking");
    await press(t, t.card, "الشمال بوست");
    expect(job(t)).toMatchObject({ state: "proposed", outletId: NORTH });
  });

  it("stands after a restart, and is asked again when it never arrived", async () => {
    const old = await sent("افتتاح الخط الجديد");
    old.store.patchJob(1, { receiptMessageId: null }, 5000);
    const t = await restarted(old);
    await t.app.settled();
    expect(last(t).text).toBe(M.whichOutlet(1, false));
    expect(labels(last(t))).toContain("الجنوب");
    await press(t, last(t), "الجنوب");
    expect(job(t)).toMatchObject({ state: "proposed", outletId: SOUTH });
  });

  it("is never asked while there is one page, and no button speaks of pages", async () => {
    const t = await previewed({ env: ONE_SIZE, setup: ({ store }) => onlyNorth(store) });
    expect(t.claude.inputs("outlets")).toEqual([]);
    expect(labels(t.card)).not.toContain(B.outlet);
    expect(labels(t.preview)).not.toContain(B.outlet);
  });
});

describe("a group that works for a page", () => {
  async function inGroup(caption: string, setup?: (t: TestApp) => void) {
    const t = await makeApp({ env: ONE_SIZE });
    northAndSouth(t.store);
    const group = linkedGroup(t, { templateId: null });
    const link = t.store.groupOf({ chatId: group.id, threadId: 0 });
    if (link === undefined) throw new Error("the group is not linked");
    t.store.linkGroup({ ...link, outletId: NORTH });
    setup?.(t);
    await t.tg.photo(salem, { chat: group, file: photo, caption });
    await t.app.settled();
    return { ...t, group };
  }

  it("is not asked", async () => {
    const t = await inGroup("افتتاح الخط الجديد");
    expect(job(t)).toMatchObject({ state: "preview_ready", outletId: NORTH });
    expect(t.claude.inputs("outlets")).toEqual([]);
    expect(wordsOf(lastIn(t, t.group))).toContain("الشمال بوست");
  });

  it("can ask for the other page in words", async () => {
    const t = await inGroup("للجنوب: افتتاح الخط الجديد");
    expect(job(t)).toMatchObject({ state: "preview_ready", outletId: SOUTH });
  });

  it("is not taken elsewhere by a name in the news", async () => {
    const t = await inGroup("عاصفة تضرب الجنوب", ({ claude }) => claude.reply("outlets", nobody));
    expect(job(t)?.outletId).toBe(NORTH);
  });

  it("is asked where its page is gone, and whoever is there may answer", async () => {
    const t = await inGroup("افتتاح الخط الجديد", ({ store }) => {
      store.deleteOutlet(NORTH, 5000);
      store.addOutlet({ profile: plainProfile("الشرق"), files: {}, by: 1 }, 5000);
    });
    expect(job(t)?.state).toBe("asking");
    expect(labels(lastIn(t, t.group))).toContain("الشرق");
  });
});

describe("[المنصة]", () => {
  it("takes a proposal to the other page", async () => {
    const t = await sent("للشمال: افتتاح الخط الجديد");
    expect(labels(t.card)).toContain(B.outlet);
    await press(t, t.card, B.outlet);
    const menu = now(t, t.card);
    expect(menu.text).toBe(M.chooseOutlet(1));
    expect(labels(menu)).toEqual(["الجنوب", "✓ الشمال بوست", B.allOutlets, B.back]);
    await press(t, menu, "الجنوب");
    expect(job(t)).toMatchObject({ state: "proposed", outletId: SOUTH, specRev: 2 });
    expect(t.claude.inputs("understand")).toHaveLength(2);
    expect(wordsOf(now(t, t.card)).split("\n")[0]).toContain("الجنوب");
  });

  it("gives the proposal back when its own page is chosen, or none", async () => {
    const t = await sent("للشمال: افتتاح الخط الجديد");
    for (const choice of ["✓ الشمال بوست", B.back]) {
      await press(t, now(t, t.card), B.outlet);
      await press(t, now(t, t.card), choice);
      expect(now(t, t.card).text).toBe(t.card.text);
      expect(labels(now(t, t.card))).toEqual(labels(t.card));
    }
    expect(t.claude.inputs("understand")).toHaveLength(1);
  });

  it("takes the newest version of a page that was changed meanwhile", async () => {
    const t = await sent("للشمال: افتتاح الخط الجديد");
    const north = t.store.outlet(NORTH);
    if (north === undefined) throw new Error("there is no north");
    t.store.changeOutlet(
      NORTH,
      {
        profile: { ...north.profile, headlineMax: 50 },
        files: { "logo.png": Buffer.from("a"), "logo-on-dark.png": Buffer.from("b") },
        by: 1,
      },
      5000,
    );
    await press(t, t.card, B.outlet);
    await press(t, now(t, t.card), "✓ الشمال بوست");
    expect(job(t)).toMatchObject({ state: "proposed", outletVersion: 2 });
  });

  it("takes a preview to the other page, whose own can no longer be approved", async () => {
    const t = await sent("للشمال: افتتاح الخط الجديد");
    await press(t, t.card, B.go);
    const preview = last(t);
    expect(labels(preview)).toContain(B.outlet);
    await press(t, preview, B.outlet);
    await press(t, last(t), "الجنوب");
    expect(job(t)).toMatchObject({ state: "proposed", outletId: SOUTH });
    expect(datas(now(t, preview)).some((data) => data.startsWith("j:1:ok"))).toBe(false);
    await press(t, last(t), B.go);
    expect(t.renderer.renders.at(-1)?.brand?.name).toBe("الجنوب");
  });

  it("keeps the template the editor chose", async () => {
    const t = await sent("للشمال: افتتاح الخط الجديد");
    await t.app.engine.chooseTemplate(1, "frame", t.editor.id);
    await t.app.settled();
    await t.app.engine.chooseOutlets(1, [SOUTH], t.editor.id);
    await t.app.settled();
    expect(t.claude.inputs("understand").at(-1)).toMatchObject({ pinnedTemplateId: "frame" });
  });

  describe("of a request in a design of its own", () => {
    /** The present template back, with a rule of its own. */
    const design = (input: DesignInput): DesignOutcome => ({
      outcome: "design",
      files: input.base.files.map((file) =>
        file.name === "style.css" ? { ...file, content: `${file.content}\n.band { color: teal; }\n` } : file,
      ),
      fields: input.current.fields,
      note: "",
    });
    async function styled(south: Partial<OutletProfile> = {}): Promise<TestApp> {
      const t = await makeApp({ env: ONE_SIZE });
      northAndSouth(t.store, { south });
      t.claude.reply("design", design);
      await t.tg.photo(t.editor, { file: photo, caption: "للشمال: افتتاح الخط الجديد" });
      await t.app.settled();
      await press(t, last(t), B.newStyle);
      await t.tg.text(t.editor, "بطاقة داكنة");
      await t.app.settled();
      expect(job(t)).toMatchObject({ state: "preview_ready", draft: { templateId: "custom" } });
      return t;
    }

    it("keeps the design, in the other page's look", async () => {
      const t = await styled();
      const files = t.store.ownTemplate(1);
      expect(await t.app.engine.chooseOutlets(1, [SOUTH], t.editor.id)).toBe("done");
      await t.app.settled();
      expect(job(t)).toMatchObject({
        state: "preview_ready",
        outletId: SOUTH,
        draft: { templateId: "custom" },
      });
      expect(t.store.ownTemplate(1)).toEqual(files);
      expect(t.claude.inputs("understand")).toHaveLength(1);
      expect(t.renderer.renders.at(-1)?.brand?.name).toBe("الجنوب");
    });

    it("gives the design to the request for the other page as well", async () => {
      const t = await styled();
      const rounds = t.claude.inputs("design").length;
      await t.app.engine.chooseOutlets(1, [NORTH, SOUTH], t.editor.id);
      await t.app.settled();
      expect(job(t, 2)).toMatchObject({
        state: "preview_ready",
        outletId: SOUTH,
        draft: { templateId: "custom" },
      });
      expect(t.store.ownTemplate(2)).toEqual(t.store.ownTemplate(1));
      expect(t.claude.inputs("understand")).toHaveLength(1);
      expect(t.claude.inputs("design")).toHaveLength(rounds);
    });

    it("keeps the design for a page that writes in another language, and translates its texts", async () => {
      const t = await styled({ language: "tr" });
      const files = t.store.ownTemplate(1);
      const rounds = t.claude.inputs("design").length;
      await t.app.engine.chooseOutlets(1, [SOUTH], t.editor.id);
      await t.app.settled();
      expect(job(t)).toMatchObject({
        state: "proposed",
        outletId: SOUTH,
        draft: { templateId: "custom", language: "tr", translation: { from: "ar", to: "tr" } },
      });
      expect(t.store.ownTemplate(1)).toEqual(files);
      expect(t.claude.inputs("understand")).toHaveLength(1);
      expect(t.claude.inputs("design")).toHaveLength(rounds);
    });
  });

  it("makes a request for the other page beside this one", async () => {
    const t = await sent("للشمال: افتتاح الخط الجديد");
    await press(t, t.card, B.outlet);
    await press(t, now(t, t.card), B.allOutlets);
    expect(job(t, 1)).toMatchObject({ state: "proposed", outletId: NORTH, specRev: 1 });
    expect(labels(now(t, t.card))).toContain(B.go);
    expect(job(t, 2)).toMatchObject({ state: "proposed", outletId: SOUTH });
  });

  it("leaves what was delivered as it is, and makes another for the other page", async () => {
    const t = await sent("للشمال: افتتاح الخط الجديد");
    await press(t, t.card, B.go);
    await press(t, last(t), B.approve);
    expect(job(t)?.state).toBe("delivered");
    expect(await t.app.engine.chooseOutlets(1, [NORTH], t.editor.id)).toBe("stale");
    expect(await t.app.engine.chooseOutlets(1, [SOUTH], t.editor.id)).toBe("done");
    await t.app.settled();
    expect(job(t, 1)).toMatchObject({ state: "delivered", outletId: NORTH });
    expect(job(t, 2)).toMatchObject({ state: "proposed", outletId: SOUTH });
    // The files that are on the disk are not fetched again.
    expect(existsSync(path.join(jobDir(t.dataDir, 2), "input", "m1.jpg"))).toBe(true);
    expect(t.tg.calls("getFile")).toHaveLength(1);
  });
});

describe("a montage for more than one page", () => {
  const both = ({ store, claude }: TestApp): void => {
    northAndSouth(store, { south: { maxVideoSec: 20 } });
    claude.reply("outlets", { outlets: [NORTH, SOUTH] });
  };

  it("is read once, and told for each", async () => {
    const t = await begunMontage({ env: ONE_SIZE, text: "مونتاج للمنصتين", setup: both });
    await t.app.settled();
    expect([1, 2].map((id) => job(t, id))).toMatchObject([
      { kind: "montage", state: "proposed", outletId: SOUTH },
      { kind: "montage", state: "proposed", outletId: NORTH },
    ]);
    expect(t.claude.inputs("footage")).toHaveLength(1);
    expect(t.claude.inputs("story").map((input) => input.maxSec)).toEqual([20, undefined]);
    await press(t, cardsOf(t, 2).at(-1) as Sent, B.story(1));
    expect(job(t, 2)?.state).toBe("preview_ready");
    expect(t.renderer.renders.at(-1)?.brand?.name).toBe("الشمال بوست");
  });

  const chosen = ({ store, claude }: TestApp): void => {
    northAndSouth(store);
    claude.reply("outlets", { outlets: [NORTH] });
  };

  it("keeps its video when its preview goes to the other page", async () => {
    const t = await previewedMontage({ env: ONE_SIZE, text: "مونتاج للشمال", setup: chosen });
    const { cut } = draftOf(t);
    await press(t, t.preview, B.outlet);
    await press(t, last(t), "الجنوب");
    expect(job(t)).toMatchObject({ state: "preview_ready", outletId: SOUTH, draft: { cut } });
    expect(t.claude.inputs("story")).toHaveLength(1);
    expect(t.renderer.renders.at(-1)?.brand?.name).toBe("الجنوب");
  });

  it("gives that video to the other page as well", async () => {
    const t = await previewedMontage({ env: ONE_SIZE, text: "مونتاج للشمال", setup: chosen });
    const { cut } = draftOf(t);
    await t.app.engine.chooseOutlets(1, [NORTH, SOUTH], t.editor.id);
    await t.app.settled();
    expect(job(t, 1)).toMatchObject({ state: "preview_ready", outletId: NORTH });
    expect(job(t, 2)).toMatchObject({ state: "preview_ready", outletId: SOUTH, draft: { cut } });
    expect(t.claude.inputs("story")).toHaveLength(1);
  });

  it("keeps its video for a page that writes in another language, with its texts translated", async () => {
    const t = await previewedMontage({
      env: ONE_SIZE,
      text: "مونتاج للشمال",
      setup: (app) => {
        northAndSouth(app.store, { south: { language: "tr" } });
        app.claude.reply("outlets", { outlets: [NORTH] });
      },
    });
    const cut = (job(t)?.draft as Draft | undefined)?.cut;
    await t.app.engine.chooseOutlets(1, [SOUTH], t.editor.id);
    await t.app.settled();
    expect(job(t)).toMatchObject({ state: "preview_ready", outletId: SOUTH, draft: { language: "tr", cut } });
    expect(t.claude.inputs("translate")).toHaveLength(1);
    expect(t.claude.inputs("story")).toHaveLength(1);
    expect(t.claude.inputs("footage")).toHaveLength(1);
  });

  it("is asked about before its material is read", async () => {
    const t = await offeredStories({ env: ONE_SIZE, setup: ({ store }) => void northAndSouth(store) });
    expect(job(t)?.state).toBe("asking");
    expect(t.claude.calls).toEqual([]);
    await press(t, t.card, "الجنوب");
    expect(job(t)).toMatchObject({ state: "proposed", outletId: SOUTH });
  });
});

describe("a request that is being drawn", () => {
  it("is not taken to another page meanwhile", async () => {
    const t = await sent("للشمال: افتتاح الخط الجديد");
    const gate = t.renderer.hold();
    await t.tg.press(t.editor, t.card, B.go);
    expect(await t.app.engine.chooseOutlets(1, [SOUTH], t.editor.id)).toBe("stale");
    expect(await t.app.engine.chooseOutlets(1, [99], t.editor.id)).toBe("gone");
    gate.release();
    await t.app.settled();
    expect(job(t)).toMatchObject({ state: "preview_ready", outletId: NORTH });
  });
});
