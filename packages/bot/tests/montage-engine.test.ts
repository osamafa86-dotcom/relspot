import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { OWN_TEMPLATE_ID } from "@relspot/core";
import { describe, expect, it, vi } from "vitest";
import type { Draft } from "../src/claude/schemas.ts";
import { createDrive, readDriveCredentials } from "../src/drive.ts";
import { jobDir } from "../src/job-files.ts";
import { B, M } from "../src/messages.ts";
import type { RecutOutcome } from "../src/montage/schemas.ts";
import type { Footage } from "../src/montage/stage.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import { shotsListed } from "./helpers/fake-claude.ts";
import { driveFile, type FakeEntry, fakeDrive, folder } from "./helpers/fake-drive.ts";
import { FakeRenderer } from "./helpers/fake-renderer.ts";
import type { Sent } from "./helpers/fake-telegram.ts";
import {
  begunMontage,
  documents,
  labels,
  last,
  now,
  ONE_SIZE,
  offeredStories,
  previewedMontage,
  restarted,
} from "./helpers/flow.ts";
import { huda, lastIn, linkedGroup, salem } from "./helpers/group.ts";
import { rawScene, rawStory } from "./helpers/montage-log.ts";
import { clip } from "./helpers/paths.ts";

const until = (met: () => boolean): Promise<void> =>
  vi.waitFor(() => expect(met()).toBe(true), { timeout: 5000, interval: 5 });
type ShotListed = ReturnType<typeof shotsListed>[number];
const scouts = (t: TestApp): string[][] =>
  t.renderer.calls.flatMap((call) => (call.method === "scout" ? [call.media] : []));
const draftOf = (t: TestApp, jobId = 1): Draft => t.store.getJob(jobId)?.draft as Draft;
const shotsOf = (draft: Draft): number[] => draft.story?.scenes.map((scene) => scene.shot) ?? [];
const footageOf = (t: TestApp): Footage => t.store.footage(1)?.log as Footage;
/** Every text a chat was ever shown, those that were written over included. */
const everSaid = (t: TestApp): string =>
  JSON.stringify([...t.tg.calls("sendMessage"), ...t.tg.calls("editMessageText")]);

describe("a montage in a private chat", () => {
  it("is read once, and offered as stories with the numbered shots above them", async () => {
    const t = await offeredStories({ text: "افتتاح السوق" });
    expect(scouts(t)).toEqual([["m1", "m2"]]);
    expect(t.claude.inputs("understand")).toHaveLength(0);
    expect(t.claude.inputs("footage")).toHaveLength(1);
    const [told] = t.claude.inputs("story");
    expect(told?.editorText).toBe("افتتاح السوق");
    expect(shotsListed(told?.material ?? "").map((shot) => shot.no)).toEqual([1, 2, 3, 4, 5, 6]);

    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", kind: "montage", draft: null });
    expect(t.card.text).toContain("مونتاج #1");
    expect(t.card.text).toContain("مقطعان");
    expect(t.card.text).toContain("6 لقطات");
    expect(t.card.text).toContain("كما جرت");
    expect(t.card.text).toContain("من النهاية");
    expect(labels(t.card)).toEqual([B.story(1), B.story(2), B.apart, B.cancel]);
    // The sheet with the numbers comes before the card, and a reply to it is for this montage.
    const sheet = t.tg.to(t.editor.id).at(-2) as Sent;
    expect(sheet.files).toHaveLength(1);
    expect(sheet.id).toBeLessThan(t.card.id);
    expect(t.store.jobOfMessage(t.editor.id, sheet.id)?.jobId).toBe(1);
    expect(t.renderer.sheetsAsked.at(-1)).toEqual(["1", "2", "3", "4", "5", "6"]);
  });

  it("previews the story that is chosen, and says scene by scene what it shows", async () => {
    const t = await previewedMontage();
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 1 });
    expect(shotsOf(draftOf(t))).toEqual([1, 2, 3, 4, 5, 6]);
    const [render] = t.renderer.renders;
    expect(render?.quality).toBe("preview");
    expect(render?.spec.cuts).toEqual([draftOf(t).cut]);
    expect(render?.spec.pieces).toHaveLength(1);
    expect(labels(t.preview)).toEqual([B.approve, B.edit, B.otherStory, B.otherTemplate, B.newStyle]);
    const record = now(t, t.card).text ?? "";
    expect(record).toContain("كما جرت");
    expect(record).toMatch(/1 · 0:00 · لقطة 1 · لقطة رقم 1/);
    expect(record).toMatch(/6 · 0:15 · لقطة 6/);
    expect(now(t, t.card).buttons).toEqual([]);
  });

  it("names every scene of a long video, in as many words as one message has room for", async () => {
    const t = await begunMontage({
      setup: ({ claude }) => {
        claude.reply("story", (input) => {
          const shots = shotsListed(input.material);
          const scenes = Array.from({ length: 120 }, (_, index) => {
            const { no, from } = shots[index % shots.length] as ShotListed;
            return rawScene(no, from, from + 2.5);
          });
          return { question: null, askedSec: 0, stories: [rawStory(scenes, { title: "القصة كلها" })] };
        });
      },
    });
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
    const listed = t.tg
      .to(t.editor.id)
      .map((message) => now(t, message).text ?? "")
      .find((text) => text.includes("القصة: القصة كلها"));
    expect(listed?.length).toBeLessThanOrEqual(4096);
    expect(listed).toMatch(/^1 · 0:00 · لقطة 1/m);
    expect(listed).toMatch(/^120 · 4:5\d · لقطة 6/m);
  });

  it("goes back to the stories from a preview, and previews another", async () => {
    const t = await previewedMontage();
    await t.tg.press(t.editor, t.preview, B.otherStory);
    await t.app.settled();
    expect(now(t, t.preview).buttons).toEqual([]);
    const card = last(t);
    expect(card.id).toBeGreaterThan(t.preview.id);
    expect(labels(card)).toEqual([B.story(1), B.story(2), B.apart, B.cancel]);
    await t.tg.press(t.editor, card, B.story(2));
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });
    expect(shotsOf(draftOf(t))).toEqual([6, 5, 4, 3, 2, 1]);
    // The sheets are shown once.
    expect(t.tg.to(t.editor.id).filter((message) => message.caption?.includes(M.sheets(1)))).toHaveLength(1);
  });

  it("offers the story as it was changed, when another was looked at in between", async () => {
    const t = await previewedMontage();
    t.claude.reply("recut", (input) => ({
      outcome: "story",
      story: { ...input.current, scenes: input.current.scenes.slice(0, 4) },
      note: "",
    }));
    await t.tg.text(t.editor, "أقصر", { replyTo: t.preview.id });
    await t.app.settled();
    // By words this time: the choice is the same.
    await t.tg.text(t.editor, "القصة 2", { replyTo: last(t).id });
    await t.app.settled();
    expect(t.claude.inputs("recut")).toHaveLength(1);
    expect(shotsOf(draftOf(t))).toEqual([6, 5, 4, 3, 2, 1]);
    await t.tg.press(t.editor, last(t), B.otherStory);
    await t.tg.press(t.editor, last(t), B.story(1));
    await t.app.settled();
    expect(shotsOf(draftOf(t))).toEqual([1, 2, 3, 4]);
  });

  it("drops a change that is cancelled while it is made", async () => {
    const t = await previewedMontage();
    const held = t.claude.hold("recut");
    await t.tg.text(t.editor, "أقصر", { replyTo: t.preview.id });
    await t.claude.held("recut");
    expect(await t.app.engine.cancel(1, t.editor.id)).toBe(true);
    held.release();
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "cancelled", specRev: 1 });
    expect(t.renderer.renders).toHaveLength(1);
  });

  it("changes the video as the editor's words say, and only what they say", async () => {
    const t = await previewedMontage({ text: "افتتاح السوق" });
    const before = draftOf(t);
    t.claude.reply("recut", (input) => ({
      outcome: "story",
      story: { ...input.current, scenes: input.current.scenes.filter((_, index) => index !== 2) },
      note: "حذفت المشهد الثالث.",
    }));
    await t.tg.text(t.editor, "احذف المشهد الثالث", { replyTo: t.preview.id });
    await t.app.settled();
    const [asked] = t.claude.inputs("recut");
    expect(asked).toMatchObject({
      instruction: "احذف المشهد الثالث",
      current: before.story,
      editorText: "افتتاح السوق",
    });
    expect(asked?.timeline).toContain("scene 3");
    expect(asked?.previews.length).toBeGreaterThan(0);
    expect(t.claude.inputs("edit")).toHaveLength(0);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });
    expect(shotsOf(draftOf(t))).toEqual([1, 2, 4, 5, 6]);
    expect(draftOf(t).cut?.scenes[0]).toEqual(before.cut?.scenes[0]);
    expect(last(t).text).toContain("حذفت المشهد الثالث.");
    expect(scouts(t)).toHaveLength(1);
    // What was asked for may stand in the video from here on.
    await t.tg.text(t.editor, "أضف نصاً", { replyTo: last(t).id });
    await t.app.settled();
    expect(footageOf(t).asked).toEqual(["احذف المشهد الثالث"]);
  });

  it("keeps the video as it is when a change leaves nothing of it, and says so", async () => {
    const t = await previewedMontage();
    const before = draftOf(t);
    const emptied = (input: { current: NonNullable<Draft["story"]> }): RecutOutcome => ({
      ...{ outcome: "story", note: "" },
      story: { ...input.current, scenes: [] },
    });
    t.claude.reply("recut", emptied, emptied);
    await t.tg.text(t.editor, "احذف كل شيء", { replyTo: t.preview.id });
    await t.app.settled();
    expect(t.claude.inputs("recut")).toHaveLength(2);
    expect(t.claude.inputs("recut")[1]?.problems?.join()).toMatch(/second|scene/);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 1, draft: before });
    expect(last(t).text).toBe(M.recutRefused(1, { why: "nothing_left" }));
    expect(last(t).text).toContain("لا يبقي شيئاً");
  });

  it("says which shots there are when a change names one that is not there", async () => {
    const t = await previewedMontage();
    const missing = (input: { current: NonNullable<Draft["story"]> }): RecutOutcome => ({
      ...{ outcome: "story", note: "" },
      story: {
        ...input.current,
        scenes: input.current.scenes.map((scene, index) => (index === 0 ? { ...scene, shot: 40 } : scene)),
      },
    });
    t.claude.reply("recut", missing, missing);
    await t.tg.text(t.editor, "ابدأ باللقطة 40", { replyTo: t.preview.id });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 1 });
    expect(last(t).text).toBe(M.recutRefused(1, { why: "no_shot", shots: 6 }));
    expect(last(t).text).toContain("من 1 إلى 6");
  });

  it("says how long a video may be when a change makes it longer", async () => {
    const t = await previewedMontage({ env: { RELSPOT_MONTAGE_MAX_SECONDS: "20" } });
    const longer = (input: { current: NonNullable<Draft["story"]> }): RecutOutcome => ({
      ...{ outcome: "story", note: "" },
      story: { ...input.current, scenes: [...input.current.scenes, ...input.current.scenes] },
    });
    t.claude.reply("recut", longer, longer);
    await t.tg.text(t.editor, "أطول", { replyTo: t.preview.id });
    await t.app.settled();
    expect(last(t).text).toBe(M.recutRefused(1, { why: "too_long", maxSec: 20 }));
    expect(last(t).text).toContain("0:20");
  });

  it("asks once more for a video as long as the editor said, and says how long it came out", async () => {
    const t = await previewedMontage();
    const shorter = (input: { current: NonNullable<Draft["story"]> }): RecutOutcome => ({
      ...{ outcome: "story", note: "", askedSec: 60 },
      story: { ...input.current, scenes: input.current.scenes.slice(1) },
    });
    t.claude.reply("recut", shorter, shorter);
    await t.tg.text(t.editor, "اجعله دقيقة", { replyTo: t.preview.id });
    await t.app.settled();
    expect(t.claude.inputs("recut")).toHaveLength(2);
    expect(t.claude.inputs("recut")[1]?.problems).toEqual([
      expect.stringMatching(/^the video lasts 15 seconds and the editor asked for 60: /),
    ]);
    // What was made is shown, and that it is not what was asked for is said.
    expect(shotsOf(draftOf(t))).toEqual([2, 3, 4, 5, 6]);
    expect(everSaid(t)).toContain(M.otherLength(15, 60));
    expect(M.otherLength(15, 60)).toContain("0:15");
    expect(everSaid(t)).not.toContain(M.recutPartly);
  });

  it("does not make a video longer than the disk has room for", async () => {
    const t = await previewedMontage({ env: { RELSPOT_MIN_FREE_MB: "1024" } });
    const longer = (input: { current: NonNullable<Draft["story"]> }): RecutOutcome => ({
      ...{ outcome: "story", note: "" },
      story: { ...input.current, scenes: [...input.current.scenes, ...input.current.scenes] },
    });
    t.disk.freeBytes = 1024 ** 3 + 60 * 1024 ** 2;
    t.claude.reply("recut", longer);
    await t.tg.text(t.editor, "أطول", { replyTo: t.preview.id });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 1 });
    expect(last(t).text).toBe(M.recutRefused(1, { why: "no_room" }));
    // One that is no longer than before needs no more than there was.
    await t.tg.text(t.editor, "احذف المشهد الأول", { replyTo: t.preview.id });
    await t.app.settled();
    expect(last(t).text).toBe(M.editNoChange(1));
  });

  it("asks back in words when a change can be read two ways, and says when nothing changed", async () => {
    const t = await previewedMontage();
    t.claude.reply("recut", { outcome: "question", question: "أي متحدث تقصد؟" });
    await t.tg.text(t.editor, "قدّم المتحدث", { replyTo: t.preview.id });
    await t.app.settled();
    expect(last(t).text).toBe(M.editQuestion(1, "أي متحدث تقصد؟"));
    await t.tg.text(t.editor, "اتركه كما هو", { replyTo: t.preview.id });
    await t.app.settled();
    expect(last(t).text).toBe(M.editNoChange(1));
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 1 });
  });

  it("is approved and delivered, with posts written from what the story says", async () => {
    const t = await previewedMontage({ env: ONE_SIZE, text: "افتتاح السوق" });
    await t.tg.press(t.editor, t.preview, B.approve);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("delivered");
    expect(documents(t).length).toBeGreaterThan(0);
    const [posts] = t.claude.inputs("texts");
    expect(posts?.editorText).toContain("افتتاح السوق");
    expect(posts?.editorText).toContain("افتتاح الخط الجديد");
    // What was made on the way is gone, and what came is kept.
    expect(existsSync(path.join(jobDir(t.dataDir, 1), "work"))).toBe(false);
    expect(existsSync(path.join(jobDir(t.dataDir, 1), "input", "m1.mp4"))).toBe(true);
  });

  it("gives a new look to the video and keeps its scenes", async () => {
    const t = await previewedMontage({ env: ONE_SIZE });
    const { cut } = draftOf(t);
    await t.app.engine.requestStyle(1, { words: "بطاقة داكنة" }, t.editor.id);
    await t.app.settled();
    const [asked] = t.claude.inputs("design");
    expect(asked?.media).toMatchObject([{ id: "cut", kind: "video" }]);
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready", specRev: 2 });
    expect(draftOf(t)).toMatchObject({ templateId: OWN_TEMPLATE_ID, cut });
    // Words after that change the scenes inside the new look.
    t.claude.reply("recut", (input) => ({
      outcome: "story",
      story: { ...input.current, scenes: input.current.scenes.slice(0, 4) },
      note: "",
    }));
    await t.app.engine.say(1, "أقصر", t.editor.id);
    await t.app.settled();
    expect(draftOf(t).templateId).toBe(OWN_TEMPLATE_ID);
    expect(draftOf(t).cut?.scenes).toHaveLength(4);
  });

  it("sends a look back that has no place for the texts of the scenes", async () => {
    const t = await previewedMontage({ env: ONE_SIZE, clips: 3 });
    t.claude.reply("recut", (input) => ({
      outcome: "story",
      story: {
        ...input.current,
        scenes: input.current.scenes.map((scene, index) =>
          index === 4 ? { ...scene, text: { kind: "statement", text: "عاد الباعة", detail: "" } } : scene,
        ),
      },
      note: "",
    }));
    await t.app.engine.say(1, "أضف نصاً للمشهد الخامس", t.editor.id);
    await t.app.settled();
    expect(draftOf(t).cut?.scenes[4]?.text?.text).toBe("عاد الباعة");
    t.claude.reply("design", (input) => ({
      outcome: "design",
      files: input.base.files.map((file) => {
        if (file.name !== "template.json") return file;
        const { sceneTexts: _, ...manifest } = JSON.parse(file.content);
        return { ...file, content: JSON.stringify(manifest) };
      }),
      fields: input.current.fields,
      note: "",
    }));
    await t.app.engine.requestStyle(1, { words: "بطاقة داكنة" }, t.editor.id);
    await t.app.settled();
    expect(t.claude.inputs("design")[1]?.review?.problems.join()).toContain('"sceneTexts" is missing');
  });

  it("gives a change of the look that words ask for to the designer", async () => {
    const t = await previewedMontage({ env: ONE_SIZE });
    t.claude.reply("recut", { outcome: "needs_designer", brief: "a green card" });
    await t.tg.text(t.editor, "اجعل البطاقة خضراء", { replyTo: t.preview.id });
    await t.app.settled();
    expect(t.claude.inputs("design")[0]?.brief).toBe("اجعل البطاقة خضراء");
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
  });

  it("puts the same scenes into another template", async () => {
    const t = await previewedMontage();
    t.claude.reply("recut", (input) => ({
      outcome: "story",
      story: { ...input.current, templateId: "frame", fields: [] },
      note: "",
    }));
    await t.tg.press(t.editor, t.preview, B.otherTemplate);
    await t.tg.press(t.editor, last(t), "إطار");
    await t.app.settled();
    expect(t.claude.inputs("recut")[0]).toMatchObject({ pinnedTemplateId: "frame" });
    expect(t.claude.inputs("story")).toHaveLength(1);
    expect(draftOf(t).templateId).toBe("frame");
    expect(shotsOf(draftOf(t))).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

describe("words in place of a choice", () => {
  it("choose a story by its number", async () => {
    const t = await offeredStories();
    await t.tg.text(t.editor, "القصة الثانية", { replyTo: t.card.id });
    await t.app.settled();
    expect(t.claude.inputs("story")).toHaveLength(1);
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
    expect(shotsOf(draftOf(t))).toEqual([6, 5, 4, 3, 2, 1]);
  });

  it("have the stories told again as they ask, without reading the footage again", async () => {
    const t = await offeredStories({ text: "افتتاح السوق" });
    await t.tg.text(t.editor, "أريدها أقصر وتبدأ بالمتحدث", { replyTo: t.card.id });
    await t.app.settled();
    const [, again] = t.claude.inputs("story");
    expect(again?.exchange?.answer).toBe("أريدها أقصر وتبدأ بالمتحدث");
    expect(again?.exchange?.question).toContain("كما جرت");
    expect(scouts(t)).toHaveLength(1);
    expect(t.claude.inputs("footage")).toHaveLength(1);
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", draft: null });
    expect(labels(last(t))).toEqual([B.story(1), B.story(2), B.apart, B.cancel]);
  });

  it("leave the stories as they were when they cannot be told again", async () => {
    const t = await offeredStories();
    t.claude.fail("story", "unavailable");
    await t.tg.text(t.editor, "أقصر", { replyTo: t.card.id });
    await t.app.settled();
    expect(last(t).text).toContain(M.claudeUnavailable(1, t.config.aiName));
    expect(labels(last(t))).toEqual([B.story(1), B.story(2), B.apart, B.cancel]);
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });

  it("cannot ask for a look before there is a video", async () => {
    const t = await offeredStories();
    expect(await t.app.engine.requestStyle(1, { words: "داكن" }, t.editor.id)).toBe("unchosen");
    expect(await t.app.engine.go(1, t.editor.id)).toBe(false);
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });
});

describe("the stories", () => {
  it("are one: it is previewed at once, for there is nothing to choose", async () => {
    const t = await offeredStories({
      clips: 3,
      setup: ({ claude, renderer }) => {
        renderer.scoutingOf("m3", { ok: false, code: "corrupt", message: "broken" } as never);
        claude.reply("story", (input) => ({
          question: null,
          stories: [
            {
              title: "قصة واحدة",
              summary: "",
              language: "ar",
              templateId: "news",
              sizes: [],
              fields: [{ key: "headline", value: "افتتاح" }],
              scenes: shotsListed(input.material).map(({ no, from, to }) => ({
                ...{ shot: no, fromSec: from, toSec: Math.min(to, from + 3), speed: 1, whole: false },
                ...{ join: "cut" as const, sound: "full" as const, voice: { file: "", fromSec: 0 } },
                text: { kind: "none" as const, text: "", detail: "" },
              })),
              music: { file: "", fromSec: 0, level: 1 },
            },
          ],
        }));
      },
    });
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
    expect(labels(last(t))).toEqual([B.approve, B.edit, B.otherTemplate, B.newStyle]);
    // No card of stories said so.
    expect(last(t).text).toContain(M.unreadFiles(["المقطع 3"]));
  });

  it("are asked for once more with what is wrong with them, and what holds of them is offered", async () => {
    const t = await offeredStories({
      setup: ({ claude }) => {
        const wrong = (input: { material: string }) => ({
          question: null,
          stories: [99, 1].map((first) => ({
            title: `تبدأ بـ ${first}`,
            summary: "",
            language: "ar",
            templateId: first === 99 ? "no-such-template" : "news",
            sizes: [],
            fields: [{ key: "headline", value: "افتتاح" }],
            scenes: shotsListed(input.material).map(({ no, from, to }) => ({
              ...{ shot: no, fromSec: from, toSec: Math.min(to, from + 3), speed: 1, whole: false },
              ...{ join: "cut" as const, sound: "full" as const, voice: { file: "", fromSec: 0 } },
              text: { kind: "none" as const, text: "", detail: "" },
            })),
            music: { file: "", fromSec: 0, level: 1 },
          })),
        });
        claude.reply("story", wrong, wrong);
      },
    });
    const told = t.claude.inputs("story");
    expect(told).toHaveLength(2);
    expect(told[1]?.problems?.join()).toContain("story 1: ");
    expect(shotsOf(draftOf(t))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
  });

  it("wait for the answer when the model has to ask, and are then told from what is known", async () => {
    const t = await begunMontage({
      setup: ({ claude }) => claude.reply("story", { question: "من المتحدث؟", stories: [] }),
    });
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("asking");
    expect(last(t).text).toBe(M.question(1, "من المتحدث؟"));
    await t.tg.text(t.editor, "رئيس البلدية");
    await t.app.settled();
    expect(t.claude.inputs("story")[1]?.exchange).toEqual({
      question: "من المتحدث؟",
      answer: "رئيس البلدية",
    });
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(scouts(t)).toHaveLength(1);
  });
});

describe("the material of a montage", () => {
  it("is taken without the files that cannot be read, and they are named", async () => {
    const t = await makeApp();
    const broken = path.join(t.dataDir, "broken.mp4");
    await writeFile(broken, "no clip at all");
    await t.tg.text(t.editor, "/montage");
    await t.tg.video(t.editor, { file: clip });
    await t.tg.document(t.editor, { file: broken, mime: "video/mp4", name: "مقابلة الوزير.mp4" });
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    await t.tg.press(t.editor, last(t), B.beginMontage);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(last(t).text).toContain("مقابلة الوزير.mp4");
  });

  it("is taken without a file Telegram will not hand out, and that one is named", async () => {
    for (const description of [
      "Bad Request: file is too big",
      "Bad Request: wrong file_id or the file is temporarily unavailable",
    ]) {
      const t = await makeApp();
      await t.tg.text(t.editor, "/montage");
      await t.tg.document(t.editor, { file: clip, mime: "video/mp4", name: "مقابلة الوزير.mp4" });
      await t.tg.video(t.editor, { file: clip });
      t.clock.advance(t.config.albumWaitMs);
      await t.app.settled();
      t.tg.failNext("getFile", { code: 400, description });
      await t.tg.press(t.editor, last(t), B.beginMontage);
      await t.app.settled();
      expect(t.store.getJob(1)?.state).toBe("proposed");
      expect(last(t).text).toContain("مقابلة الوزير.mp4");
      expect(scouts(t)).toEqual([["m2"]]);
    }
  });

  it("ends the request when Telegram hands out none of it", async () => {
    const t = await begunMontage({
      setup: ({ tg }) => {
        for (let i = 0; i < 2; i++)
          tg.failNext("getFile", { code: 400, description: "Bad Request: file is too big" });
      },
    });
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("failed");
    expect(last(t).text).toBe(M.nothingToShow(1));
  });

  it("leaves documents unread that are larger than any article, and names them", async () => {
    const { readFileSync } = await import("node:fs");
    const inFolder = "folder-of-the-day";
    const google = await fakeDrive([
      folder(inFolder, "اليوم"),
      driveFile("clip-number-1", "01.mp4", "video/mp4", inFolder, { content: readFileSync(clip) }),
      driveFile("archive", "أرشيف.txt", "text/plain", inFolder, { content: Buffer.alloc(41_000_000, "a") }),
      driveFile("notes", "ملاحظات.txt", "text/plain", inFolder, {
        content: Buffer.from("السوق أُغلق ستة أشهر"),
      }),
    ]);
    const credentials = readDriveCredentials(google.account);
    if (credentials === undefined) throw new Error("no credentials");
    const t = await makeApp({
      drive: createDrive({ credentials, baseUrl: google.url, pause: async () => {} }),
    });
    await t.tg.text(t.editor, `افتتاح السوق https://drive.google.com/drive/folders/${inFolder}`);
    await t.app.settled();
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(last(t).text).toContain(M.unreadFiles(["أرشيف.txt"]));
    expect(t.claude.inputs("story")[0]?.notes).toBe("### ملاحظات.txt\n\nالسوق أُغلق ستة أشهر");
    expect(google.calls.some((call) => call.path.endsWith("/archive"))).toBe(false);
  });

  it("ends the request when none of it can be read", async () => {
    const t = await begunMontage({
      setup: ({ renderer }) => {
        for (const id of ["m1", "m2"]) {
          renderer.scoutingOf(id, { ok: false, code: "corrupt", message: "broken" } as never);
        }
      },
    });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "failed", failure: { code: "nothing_to_show" } });
    expect(last(t).text).toBe(M.nothingToShow(1));
    expect(last(t).buttons).toEqual([]);
  });

  it("names what goes beyond the footage that is read, and the speech nobody wrote out", async () => {
    const t = await offeredStories({
      clips: 3,
      env: { RELSPOT_MONTAGE_MAX_FOOTAGE_MINUTES: "2" },
      setup: ({ renderer }) =>
        renderer.scoutingOf("m2", { ok: false, code: "left_out", message: "too long" } as never),
    });
    expect(t.card.text).toContain(M.leftUnread(2, ["المقطع 2"]));
    expect(t.card.text).toContain(M.unheard(["المقطع 1", "المقطع 3"]));
    const scout = t.renderer.scoutLimits.at(-1);
    expect(scout).toBe(120);
  });

  it("is heard by the model that hears, and what is said goes into the stories", async () => {
    const t = await offeredStories({
      env: { RELSPOT_AI_PROVIDER: "gemini", GEMINI_API_KEY: "made-up-key-for-tests" },
      setup: ({ claude }) =>
        claude.reply("listen", {
          language: "ar",
          lines: [{ fromSec: 1, toSec: 3, speaker: "speaker 1", text: "نفتتح السوق اليوم" }],
        }),
    });
    expect(t.claude.inputs("listen")).toHaveLength(2);
    expect(t.claude.inputs("story")[0]?.material).toContain("نفتتح السوق اليوم");
    expect(t.card.text).not.toContain("لم يُكتب");
  });

  it("is not sent to a model that does not hear", async () => {
    const t = await offeredStories({
      env: { RELSPOT_AI_PROVIDER: "claude", ANTHROPIC_API_KEY: "made-up-key-for-tests" },
    });
    expect(t.claude.inputs("listen")).toHaveLength(0);
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });

  it("is told of without the looks a model refuses", async () => {
    const t = await offeredStories({ setup: ({ claude }) => claude.fail("footage", "refused") });
    // Nothing at all was seen: the one batch there was is asked for again by the button.
    expect(t.store.getJob(1)?.state).toBe("failed");
    const many = await offeredStories({
      clips: 20,
      setup: ({ claude }) => claude.fail("footage", "refused"),
    });
    expect(many.claude.inputs("footage").length).toBeGreaterThan(1);
    expect(many.store.getJob(1)?.state).toBe("proposed");
  });

  it("comes from Drive as well, with the words of its documents", async () => {
    const entries: FakeEntry[] = [
      folder("folder-of-the-day", "افتتاح السوق"),
      driveFile("clip-number-1", "01.mp4", "video/mp4", "folder-of-the-day"),
      driveFile("clip-number-2", "02.mp4", "video/mp4", "folder-of-the-day"),
      driveFile("notes-of-day", "ملاحظات.txt", "text/plain", "folder-of-the-day"),
    ];
    const { readFileSync } = await import("node:fs");
    for (const entry of entries.slice(1, 3)) entry.content = readFileSync(clip);
    (entries[3] as FakeEntry).content = Buffer.from("السوق أُغلق ستة أشهر");
    const google = await fakeDrive(entries);
    const credentials = readDriveCredentials(google.account);
    if (credentials === undefined) throw new Error("no credentials");
    const drive = createDrive({ credentials, baseUrl: google.url, pause: async () => {} });
    const t = await makeApp({ drive });
    await t.tg.text(
      t.editor,
      "افتتاح السوق https://drive.google.com/drive/folders/folder-of-the-day?usp=sharing",
    );
    await t.app.settled();
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(scouts(t)).toEqual([["m1", "m2"]]);
    expect(t.claude.inputs("story")[0]).toMatchObject({ editorText: "افتتاح السوق" });
    expect(t.claude.inputs("story")[0]?.notes).toContain("السوق أُغلق ستة أشهر");
  });

  it("offers no story when the disk has no room to put its video together", async () => {
    const GB = 1024 ** 3;
    let held: { release(): void } | undefined;
    const t = await begunMontage({
      env: { RELSPOT_MIN_FREE_MB: "1024" },
      setup: ({ claude }) => {
        held = claude.hold("story");
      },
    });
    await until(() => t.claude.inputs("story").length === 1);
    // Room for the files themselves, and not for the scenes cut out of them.
    t.disk.freeBytes = GB + 60 * 1024 ** 2;
    held?.release();
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "failed", failure: { code: "no_room" } });
    expect(last(t).text).toBe(M.noRoom);
    expect(labels(last(t))).toEqual([B.retry]);
    t.disk.freeBytes = 50 * GB;
    await t.tg.press(t.editor, last(t), B.retry);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
  });

  it("offers the stories the disk has room for, when one of them is too long for it", async () => {
    let held: { release(): void } | undefined;
    const t = await begunMontage({
      env: { RELSPOT_MIN_FREE_MB: "1024", RELSPOT_DEFAULT_SIZES: "9:16" },
      setup: ({ claude }) => {
        held = claude.hold("story");
      },
    });
    await until(() => t.claude.inputs("story").length === 1);
    t.claude.reply("story", (input) => {
      const scene = (shot: number, from: number, to: number) => rawScene(shot, from, to);
      const [first, second] = shotsListed(input.material) as [ShotListed, ShotListed];
      const short = [scene(first.no, first.from, first.to), scene(second.no, second.from, second.to)];
      const long = Array.from({ length: 20 }, () => short).flat();
      return {
        question: null,
        askedSec: 0,
        stories: [rawStory(long, { title: "كلها" }), rawStory(short, { title: "أقصرها" })],
      };
    });
    // Seconds of the short one fit, and not the two minutes of the long one.
    t.disk.freeBytes = 1024 ** 3 + 400 * 1024 ** 2;
    held?.release();
    await t.app.settled();
    expect(everSaid(t)).toContain("أقصرها");
    expect(everSaid(t)).not.toContain("كلها");
    expect(t.store.getJob(1)?.failure ?? null).toBeNull();
  });

  it("is not fetched when the disk has no room for it", async () => {
    const t = await begunMontage({
      setup: ({ disk }) => {
        disk.freeBytes = 0;
      },
    });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "failed", failure: { code: "no_room" } });
    expect(last(t).text).toBe(M.noRoom);
    expect(labels(last(t))).toEqual([B.retry]);
  });
});

describe("a montage that is interrupted", () => {
  it("goes on after a restart from what is on the disk, and is never scouted twice", async () => {
    const t = await begunMontage({ setup: ({ claude }) => void claude.hold("footage") });
    await t.claude.held("footage");
    const next = await restarted(t);
    await next.app.settled();
    expect(scouts(next)).toEqual([]);
    expect(next.claude.inputs("footage")).toHaveLength(1);
    expect(next.store.getJob(1)?.state).toBe("proposed");

    // Waiting for the choice, it waits on.
    const third = await restarted(next);
    await third.app.settled();
    expect(third.claude.calls).toEqual([]);
    await third.tg.press(third.editor, last(third), B.story(2));
    await third.app.settled();
    expect(third.store.getJob(1)?.state).toBe("preview_ready");
  });

  it("is scouted again when what scouting left is gone", async () => {
    const t = await begunMontage({ setup: ({ claude }) => void claude.hold("footage") });
    await t.claude.held("footage");
    const { rm } = await import("node:fs/promises");
    await rm(path.join(jobDir(t.dataDir, 1), "work"), { recursive: true, force: true });
    const next = await restarted(t);
    await next.app.settled();
    expect(scouts(next)).toEqual([["m1", "m2"]]);
    expect(next.store.getJob(1)?.state).toBe("proposed");
  });

  it("is tried again by the button from where it failed", async () => {
    const t = await begunMontage({ setup: ({ claude }) => claude.fail("story", "unavailable") });
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("failed");
    await t.tg.press(t.editor, last(t), B.retry);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(scouts(t)).toHaveLength(1);
    expect(t.claude.inputs("footage")).toHaveLength(1);
  });

  it("stops at once when it is cancelled", async () => {
    const renderer = new FakeRenderer();
    const held = renderer.hold();
    const t = await begunMontage({ renderer });
    await renderer.held();
    await t.tg.press(t.editor, last(t), B.cancel);
    await t.app.settled();
    held.release();
    expect(t.store.getJob(1)?.state).toBe("cancelled");
    expect(last(t).text).toBe(M.cancelled(1));
    expect(t.claude.calls).toEqual([]);
  });

  it("stops with the bot, and its work is not lost", async () => {
    const renderer = new FakeRenderer();
    renderer.hold();
    const t = await begunMontage({ renderer });
    await renderer.held();
    const moves: (string | undefined)[] = [];
    t.store.onMove((jobId) => moves.push(t.store.getJob(jobId)?.state));
    // The renderer is still held: what the bot has in hand does not keep it from stopping.
    await t.app.stop();
    expect(moves).toEqual([]);
  });
});

describe("a video for each clip instead", () => {
  it("is made while the montage is under way", async () => {
    const renderer = new FakeRenderer();
    const held = renderer.hold();
    const t = await begunMontage({ renderer, text: "نص الخبر" });
    await renderer.held();
    t.clock.advance(5000);
    await expect.poll(() => labels(last(t))).toEqual([B.apart, B.cancel]);
    held.release();
    const again = renderer.hold();
    again.release();
    await t.tg.press(t.editor, last(t), B.apart);
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", kind: "post" });
    expect(t.claude.inputs("understand")).toHaveLength(1);
    expect(last(t).text).toContain("شريحتان، منها 2 فيديو");
  });

  it("is made in place of the stories", async () => {
    const t = await offeredStories({ text: "نص الخبر" });
    await t.tg.press(t.editor, t.card, B.apart);
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", kind: "post" });
    expect(labels(last(t))).toContain(B.go);
    await t.tg.press(t.editor, last(t), B.go);
    await t.app.settled();
    expect(t.renderer.renders.at(-1)?.spec.pieces).toHaveLength(2);
  });
});

describe("a preview of a montage that cannot be drawn", () => {
  it("has the text of a scene made shorter, and names the scene when that does not help", async () => {
    const withText = (input: { current: NonNullable<Draft["story"]> }, text: string) => ({
      ...input.current,
      scenes: input.current.scenes.map((scene, index) =>
        index === 4 ? { ...scene, text: { kind: "statement" as const, text, detail: "" } } : scene,
      ),
    });
    const t = await previewedMontage({
      env: { ...ONE_SIZE, RELSPOT_FIT_ATTEMPTS: "1" },
      clips: 3,
    });
    t.claude.reply(
      "recut",
      (input) => ({ outcome: "story", story: withText(input, "عاد الباعة"), note: "" }),
      (input) => ({ outcome: "story", story: withText(input, "عادوا"), note: "" }),
    );
    const tight = {
      pieceId: "p1",
      size: "1:1" as const,
      code: "overflow" as const,
      message: "does not fit",
      details: [{ field: "scene:s5", kind: "clipped", ratio: 1.3 }],
    };
    t.renderer.failNext([tight]);
    await t.tg.text(t.editor, "أضف نصاً للمشهد الخامس", { replyTo: t.preview.id });
    await t.app.settled();
    expect(t.claude.inputs("recut")[1]?.instruction).toContain("the text of scene 5");
    expect(t.store.getJob(1)).toMatchObject({ state: "preview_ready" });
    expect(draftOf(t).cut?.scenes[4]?.text?.text).toBe("عادوا");

    t.renderer.failNext([tight]);
    t.renderer.failNext([tight]);
    t.claude.reply("recut", (input) => ({
      outcome: "story",
      story: withText(input, "عاد الباعة إلى السوق"),
      note: "",
    }));
    await t.tg.text(t.editor, "نص أطول", { replyTo: last(t).id });
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(last(t).text).toContain(M.overflow("نص المشهد 5", "1:1"));
    expect(labels(last(t))).toContain(B.story(1));
  });

  it("goes back to the stories from finals that are too large to be sent", async () => {
    const t = await previewedMontage({ env: ONE_SIZE, text: "افتتاح السوق" });
    t.renderer.failNext([
      {
        ...{ pieceId: "p1", size: "1:1", code: "media_error", message: "too long" },
        details: { mediaId: "cut", code: "too_large", maxSec: 20 },
      },
    ]);
    await t.tg.press(t.editor, t.preview, B.approve);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(last(t).text).toContain(M.cutTooLong(50, 20));
    // Words change the video there is, and its posts are written anew with its approval.
    t.claude.reply("recut", (input) => ({
      outcome: "story",
      story: { ...input.current, scenes: input.current.scenes.slice(0, 4) },
      note: "",
    }));
    await t.tg.text(t.editor, "أقصر", { replyTo: last(t).id });
    await t.app.settled();
    await t.tg.press(t.editor, last(t), B.approve);
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("delivered");
    expect(t.claude.inputs("texts")).toHaveLength(2);
  });

  it("offers the stories again when the video is too long to be sent", async () => {
    const t = await offeredStories({
      setup: ({ renderer }) =>
        renderer.failNext([
          {
            pieceId: "p1",
            size: "9:16",
            code: "media_error",
            message: "too long",
            details: { mediaId: "cut", code: "too_large", maxSec: 40 },
          },
        ]),
    });
    await t.tg.press(t.editor, t.card, B.story(1));
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("proposed");
    expect(last(t).text).toContain(M.cutTooLong(50, 40));
    expect(labels(last(t))).toContain(B.story(2));
  });
});

describe("a montage in a group", () => {
  it("offers its stories to everyone there, in the group's style", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    const group = linkedGroup(t, { templateId: "news" });
    for (const caption of ["افتتاح السوق", undefined]) {
      await t.tg.video(salem, {
        chat: group,
        file: clip,
        groupId: "album",
        ...(caption === undefined ? {} : { caption }),
      });
    }
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    expect(t.claude.inputs("story")[0]).toMatchObject({
      pinnedTemplateId: "news",
      editorText: "افتتاح السوق",
    });
    const card = lastIn(t, group);
    expect(labels(card)).toEqual([B.story(1), B.story(2), B.apart, B.cancel]);
    await t.tg.press(huda, card, B.story(2));
    await t.app.settled();
    expect(t.store.getJob(1)?.state).toBe("preview_ready");
    expect(labels(lastIn(t, group))).toContain(B.otherStory);
  });

  it("is not begun in a style that takes no clips", async () => {
    const t = await makeApp();
    const group = linkedGroup(t, { templateId: "quote" });
    for (let i = 0; i < 2; i++) {
      await t.tg.video(salem, { chat: group, file: clip, groupId: "album", caption: "نص" });
    }
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "failed", failure: { code: "style_misfit" } });
    expect(scouts(t)).toEqual([]);
  });
});

describe("the progress of a montage", () => {
  it("is told on its card, step by step", async () => {
    const t = await begunMontage({ setup: ({ claude }) => void claude.hold("story") });
    await t.claude.held("story");
    t.clock.advance(5000);
    await expect.poll(() => last(t).text).toBe(M.montageStep(1, { step: "telling" }));
    expect(labels(last(t))).toEqual([B.apart, B.cancel]);
    expect(everSaid(t)).toContain("مونتاج #1");
  });
});
