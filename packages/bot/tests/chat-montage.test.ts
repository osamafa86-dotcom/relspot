import { describe, expect, it } from "vitest";
import { type ChatState, chatState } from "../src/chat/state.ts";
import type { ChatInput } from "../src/claude/prompts.ts";
import { CHAT_RULES, chatRequest } from "../src/claude/prompts.ts";
import { type Draft, keptDraftSchema } from "../src/claude/schemas.ts";
import { B } from "../src/messages.ts";
import { makeApp, type TestApp } from "./helpers/app.ts";
import { run, say } from "./helpers/chat.ts";
import type { FakeUser } from "./helpers/fake-telegram.ts";
import {
  begunMontage,
  labels,
  last,
  now,
  ONE_SIZE,
  offeredStories,
  previewedMontage,
} from "./helpers/flow.ts";
import { lastIn, linkedGroup, salem } from "./helpers/group.ts";
import { clip, photo } from "./helpers/paths.ts";

const CHAT = { ...ONE_SIZE, RELSPOT_CHAT: "on" };

const state = (t: TestApp, by: FakeUser = t.editor): ChatState =>
  chatState(t, t.app.engine, { chatId: by.id, by: by.id, voice: false });
const request = (t: TestApp, id = 1) => {
  const found = state(t).requests.find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`the state holds no request ${id}`);
  return found;
};
const stateOf = (t: TestApp, id = 1): string | undefined => t.store.getJob(id)?.state;
const draftOf = (t: TestApp, id = 1): Draft => keptDraftSchema.parse(t.store.getJob(id)?.draft);
const shotsOf = (t: TestApp): number[] => draftOf(t).story?.scenes.map((scene) => scene.shot) ?? [];

/** A montage that gathers two clips, and whatever else was said of it. */
async function gathering(words?: string): Promise<TestApp> {
  const t = await makeApp({ env: ONE_SIZE });
  await t.tg.text(t.editor, "/montage");
  for (let i = 0; i < 2; i++) await t.tg.video(t.editor, { file: clip, seconds: 13 });
  if (words !== undefined) await t.tg.text(t.editor, words);
  t.clock.advance(t.config.albumWaitMs);
  await t.app.settled();
  return t;
}

describe("what the state says of a montage", () => {
  it("is what it has gathered, and that it takes words, its beginning or a video for each clip", async () => {
    const t = await gathering();
    await t.tg.photo(t.editor, { file: photo });
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    expect(request(t)).toMatchObject({ clips: 2, pictures: 1, can: ["start", "go", "apart", "cancel"] });
    expect(request(t).state).toContain("montage");
    expect(state(t).waitingFor).toEqual({ what: "material", jobId: 1 });
  });

  it("goes on taking words once it has some, until it is told to begin", async () => {
    const t = await gathering("عن السوق");
    expect(request(t).can).toEqual(["start", "go", "apart", "cancel"]);
    expect(state(t).waitingFor).toEqual({ what: "material", jobId: 1 });
  });

  it("offers no beginning while nothing has come that can be shown", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    await t.tg.text(t.editor, "/montage");
    await t.app.settled();
    expect(request(t).can).toEqual(["start", "cancel"]);
  });

  it("counts its sounds and documents, and no sound as a clip", async () => {
    const t = await gathering();
    await t.tg.document(t.editor, { file: clip, name: "voice.mp3", mime: "audio/mpeg" });
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    expect(request(t)).toMatchObject({ clips: 2, sounds: 1 });
    expect(request(t).can).not.toContain("apart");
  });

  it("is that its footage is being read, which takes minutes", async () => {
    const t = await begunMontage({
      env: ONE_SIZE,
      setup: ({ claude }) => void claude.hold("footage"),
    });
    await t.claude.held("footage");
    expect(request(t).state).toContain("minutes");
    expect(request(t).can).toEqual(["apart", "cancel"]);
  });

  it("names the stories it offers by number", async () => {
    const t = await offeredStories({ env: ONE_SIZE });
    const { montage, can, state: where } = request(t);
    expect(where).toContain("stories");
    expect(can).toEqual(["story", "edit", "apart", "subtitles", "cancel"]);
    expect(montage?.stories).toMatchObject([{ no: 1 }, { no: 2 }]);
    expect(montage?.stories[0]).toMatchObject({
      title: expect.stringMatching(/./),
      seconds: expect.any(Number),
      scenes: 6,
    });
    expect(montage?.story).toBeUndefined();
    expect(montage?.scenes).toBeUndefined();
  });

  it("names the story its video is made from and its scenes, each with its time, its shot and its text", async () => {
    const t = await previewedMontage({ env: ONE_SIZE });
    const { montage, can } = request(t);
    expect(can).toEqual([
      ...["approve", "edit", "template", "style", "stories", "story"],
      ...["languages", "subtitles", "cancel"],
    ]);
    expect(montage?.story).toBe(1);
    expect(montage?.scenes?.map((scene) => [scene.no, scene.shot])).toEqual([
      [1, 1],
      [2, 2],
      [3, 3],
      [4, 4],
      [5, 5],
      [6, 6],
    ]);
    expect(montage?.scenes?.[0]).toMatchObject({ from: 0, shows: expect.stringMatching(/./) });
    const [first, second] = montage?.scenes ?? [];
    expect(second?.from).toBe(first?.to);
  });

  it("leaves the scenes out once the request is over", async () => {
    const t = await previewedMontage({ env: ONE_SIZE });
    await t.app.engine.cancel(1, t.editor.id);
    expect(request(t).montage).toBeUndefined();
  });

  it("says with whom a folder of Drive is shared, and null where the bot reads none", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    expect(state(t).drive).toBeNull();
    const drive = { account: "bot@example.iam.gserviceaccount.com" } as never;
    const seen = chatState({ ...t, drive }, t.app.engine, {
      chatId: t.editor.id,
      by: t.editor.id,
      voice: false,
    });
    expect(seen.drive).toEqual({ shareWith: "bot@example.iam.gserviceaccount.com" });
  });
});

describe("what is asked for a montage in words", () => {
  it("opens one, with what it is to tell", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    await t.tg.text(t.editor, "/start");
    expect(await run(t, { do: "montage", text: "عن افتتاح السوق" })).toMatchObject({ done: true, jobId: 1 });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({
      kind: "montage",
      state: "collecting",
      editorText: "عن افتتاح السوق",
    });
    await t.tg.video(t.editor, { file: clip, seconds: 13 });
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    // It waits for the word to begin, with its button under the card.
    expect(stateOf(t)).toBe("collecting");
    expect(labels(last(t))).toContain(B.beginMontage);
  });

  it("makes one of the picture that waited for its text", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    await t.tg.photo(t.editor, { file: photo });
    expect(await run(t, { do: "montage" })).toMatchObject({ done: true, jobId: 1 });
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ kind: "montage", state: "collecting" });
  });

  it("is turned away when the disk has no room", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    await t.tg.text(t.editor, "/start");
    t.disk.freeBytes = 0;
    expect(await run(t, { do: "montage" })).toMatchObject({ done: false });
    expect(t.store.getJob(1)).toBeUndefined();
  });

  it("adds words to what it gathers without beginning it", async () => {
    const t = await gathering();
    const done = await run(t, { do: "start", jobId: 1 }, { said: "الافتتاح كان صباحاً" });
    expect(done).toMatchObject({ done: true });
    expect(done.result).toContain("go");
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ state: "collecting", editorText: "الافتتاح كان صباحاً" });
  });

  it("begins it, and says that the stories come later", async () => {
    const t = await gathering();
    const done = await run(t, { do: "go", jobId: 1 });
    expect(done).toMatchObject({ done: true });
    expect(done.result).toContain("minutes");
    await t.app.settled();
    expect(stateOf(t)).toBe("proposed");
    expect(labels(last(t))).toContain(B.story(1));
    // Said again once its stories are there, it is no choice of one.
    const again = await run(t, { do: "go", jobId: 1 });
    expect(again).toMatchObject({ done: false });
    expect(again.result).toContain("story");
    expect(stateOf(t)).toBe("proposed");
  });

  it("begins one that waited too long for more, with what it has", async () => {
    const t = await gathering();
    t.store.moveJob(1, "collecting", "expired", { actor: "bot", now: t.clock.now() });
    expect(request(t).can).toEqual(["go"]);
    expect(request(t).state).toContain("waited too long");
    expect(await run(t, { do: "go", jobId: 1 })).toMatchObject({ done: true });
    await t.app.settled();
    expect(stateOf(t)).toBe("proposed");
  });

  it("does not begin one that has nothing to show", async () => {
    const t = await makeApp({ env: ONE_SIZE });
    await t.tg.text(t.editor, "/montage");
    expect(await run(t, { do: "go", jobId: 1 })).toMatchObject({ done: false });
    expect(stateOf(t)).toBe("collecting");
  });

  it("chooses a story by its number, from its stories and from its preview", async () => {
    const t = await offeredStories({ env: ONE_SIZE });
    expect(await run(t, { do: "story", jobId: 1, text: "2" })).toMatchObject({ done: true });
    await t.app.settled();
    expect(stateOf(t)).toBe("preview_ready");
    expect(shotsOf(t)).toEqual([6, 5, 4, 3, 2, 1]);
    const second = last(t);
    expect(await run(t, { do: "story", jobId: 1, text: "1" })).toMatchObject({ done: true });
    await t.app.settled();
    expect(shotsOf(t)).toEqual([1, 2, 3, 4, 5, 6]);
    // The preview of the other story approves nothing any more.
    expect(now(t, second).buttons.flat()).toEqual([]);
  });

  it.each(["3", "0", "الثانية", "", "1.5"])("chooses none for «%s»", async (text) => {
    const t = await offeredStories({ env: ONE_SIZE });
    const done = await run(t, { do: "story", jobId: 1, text });
    expect(done).toMatchObject({ done: false });
    expect(done.result).toContain("2");
    expect(stateOf(t)).toBe("proposed");
  });

  it("does not make the video again that the preview shows already", async () => {
    const t = await previewedMontage({ env: ONE_SIZE });
    expect(await run(t, { do: "story", jobId: 1, text: "1" })).toMatchObject({ done: false });
    expect(stateOf(t)).toBe("preview_ready");
    expect(t.renderer.renders).toHaveLength(1);
  });

  it("goes back to the stories", async () => {
    const t = await previewedMontage({ env: ONE_SIZE });
    expect(await run(t, { do: "stories", jobId: 1 })).toMatchObject({ done: true });
    expect(stateOf(t)).toBe("proposed");
    expect(labels(last(t))).toContain(B.story(2));
    expect(await run(t, { do: "stories", jobId: 1 })).toMatchObject({ done: false });
  });

  it("makes a video of each clip instead, while it gathers and after", async () => {
    const t = await gathering();
    expect(await run(t, { do: "apart", jobId: 1 })).toMatchObject({ done: true });
    expect(t.store.getJob(1)).toMatchObject({ kind: "post", state: "collecting" });

    const later = await offeredStories({ env: ONE_SIZE, text: "نص الخبر" });
    expect(await run(later, { do: "apart", jobId: 1 })).toMatchObject({ done: true });
    await later.app.settled();
    expect(later.store.getJob(1)).toMatchObject({ kind: "post", state: "proposed" });
    expect(await run(later, { do: "apart", jobId: 1 })).toMatchObject({ done: false });
  });

  it("has its stories told anew, and its video changed", async () => {
    const t = await offeredStories({ env: ONE_SIZE });
    const told = await run(t, { do: "edit", jobId: 1, text: "ركّز على الباعة" });
    expect(told).toMatchObject({ done: true });
    expect(told.result).toContain("stories");
    await t.app.settled();
    expect(t.claude.inputs("story")).toHaveLength(2);
  });

  it("gets no template and no look before one of its stories is chosen", async () => {
    const t = await offeredStories({ env: ONE_SIZE });
    for (const action of [
      { do: "template", templateId: "frame" },
      { do: "style", text: "بطاقة داكنة" },
      { do: "style" },
    ] as const) {
      const done = await run(t, { ...action, jobId: 1 });
      expect(done).toMatchObject({ done: false });
      expect(done.result).toContain("story");
    }
    expect(stateOf(t)).toBe("proposed");
  });

  it("goes into another template as the one video it is", async () => {
    const t = await previewedMontage({ env: ONE_SIZE });
    t.claude.reply("recut", (input) => ({
      outcome: "story",
      story: { ...input.current, templateId: "frame", fields: [] },
      note: "",
    }));
    const wrong = await run(t, { do: "template", jobId: 1, templateId: "text" });
    expect(wrong).toMatchObject({ done: false });
    expect(wrong.result).toContain("clip");
    expect(await run(t, { do: "template", jobId: 1, templateId: "frame" })).toMatchObject({ done: true });
    await t.app.settled();
    expect(draftOf(t).templateId).toBe("frame");
    expect(t.claude.inputs("recut")).toHaveLength(1);
  });

  it("is not waited for while its footage is read", async () => {
    const t = await begunMontage({ env: ONE_SIZE, setup: ({ claude }) => void claude.hold("footage") });
    await t.claude.held("footage");
    for (const action of [
      { do: "edit", text: "أقصر" },
      { do: "story", text: "1" },
    ] as const) {
      const done = await run(t, { ...action, jobId: 1 });
      expect(done).toMatchObject({ done: false });
      expect(done.result).toContain("minutes");
    }
  });
});

describe("a conversation about a montage", () => {
  it("opens it, takes its words, begins it, chooses a story and approves, all in words", async () => {
    const t = await makeApp({ env: CHAT });
    const turn = async (words: string, ...answers: Parameters<typeof t.claude.reply<"chat">>[1][]) => {
      t.claude.reply("chat", ...answers);
      await t.tg.text(t.editor, words);
      await t.app.settled();
    };
    await turn("بدي أعمل مونتاج", say("تمام، أرسل المقاطع", { do: "montage" }));
    for (let i = 0; i < 2; i++) await t.tg.video(t.editor, { file: clip, seconds: 13 });
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    await turn("القصة عن افتتاح السوق", say("", { do: "start", jobId: 1 }));
    expect(stateOf(t)).toBe("collecting");
    // Said right after: the words that begin it are not taken for more of what it tells.
    await turn("يلا ابدأ", say("بدأت", { do: "go", jobId: 1 }));
    expect(t.store.getJob(1)).toMatchObject({ state: "proposed", editorText: "القصة عن افتتاح السوق" });
    await turn("الثانية أحلى", say("", { do: "story", jobId: 1, text: "2" }));
    expect(stateOf(t)).toBe("preview_ready");
    await turn("ممتاز اعتمد", say("تم", { do: "approve", jobId: 1 }));
    expect(stateOf(t)).toBe("delivered");
  });

  it("begins the one just opened when both are asked for at once", async () => {
    const t = await makeApp({ env: CHAT });
    await t.tg.photo(t.editor, { file: photo });
    t.claude.reply("chat", say("", { do: "montage" }, { do: "go" }));
    await t.tg.text(t.editor, "اعمل منها فيديو");
    await t.app.settled();
    expect(t.store.getJob(1)).toMatchObject({ kind: "montage" });
    expect(t.claude.inputs("story")).toHaveLength(1);
  });

  it("is led in a group as in a private chat", async () => {
    const t = await makeApp({ env: CHAT });
    const group = linkedGroup(t);
    const turn = async (words: string, answer: ReturnType<typeof say>) => {
      t.claude.reply("chat", answer);
      await t.tg.text(salem, `@relspot_test_bot ${words}`, { chat: group });
      await t.app.settled();
    };
    await turn("بدنا مونتاج", say("", { do: "montage" }));
    for (let i = 0; i < 2; i++) await t.tg.video(salem, { chat: group, file: clip, seconds: 13 });
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    await turn("ابدأ", say("", { do: "go", jobId: 1 }));
    expect(stateOf(t)).toBe("proposed");
    expect(labels(lastIn(t, group))).toContain(B.story(1));
    await turn("القصة الأولى", say("", { do: "story", jobId: 1, text: "1" }));
    expect(stateOf(t)).toBe("preview_ready");
  });

  it("takes what follows a file at once as a message, not as more of what the montage tells", async () => {
    const t = await makeApp({ env: CHAT });
    await t.tg.text(t.editor, "/montage عن السوق");
    await t.tg.video(t.editor, { file: clip, seconds: 13 });
    t.claude.reply("chat", say("", { do: "go", jobId: 1 }));
    // The quiet period after the file is not over yet.
    await t.tg.text(t.editor, "ابدأ");
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    expect(t.claude.inputs("chat")).toHaveLength(1);
    expect(t.store.getJob(1)?.editorText).toBe("عن السوق");
    expect(stateOf(t)).not.toBe("collecting");
  });
});

describe("the conversation's instructions about a montage", () => {
  const system = (group: boolean): string =>
    chatRequest({
      state: {},
      history: [],
      said: "x",
      heard: "text",
      group,
      called: true,
      done: [],
      last: false,
      timeZone: "UTC",
    } as unknown as ChatInput).system;

  it("say what it is, how it begins and how a story is chosen", () => {
    for (const text of [system(false), system(true)]) {
      expect(text).toMatch(/montage/);
      expect(text).toContain("`story`");
      expect(text).toContain("`stories`");
      expect(text).toContain("`apart`");
      expect(text).toContain('"material"');
      expect(text).not.toContain("cut footage");
    }
    expect(system(false)).toContain(CHAT_RULES);
  });

  it("say that in a group too its stories wait for a choice", () => {
    expect(system(true)).toMatch(/in a group too the stories of a montage/);
  });
});
