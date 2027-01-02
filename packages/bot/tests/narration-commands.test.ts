import { describe, expect, it } from "vitest";
import { M } from "../src/messages.ts";
import { makeApp } from "./helpers/app.ts";
import type { FakeUser } from "./helpers/fake-telegram.ts";
import { labels, now } from "./helpers/flow.ts";
import { lastIn, linkedGroup, salem } from "./helpers/group.ts";

type T = Awaited<ReturnType<typeof makeApp>>;
const ask = async (t: T, who: FakeUser, text: string) => {
  await t.tg.text(who, text);
  await t.app.settled();
  const answer = t.tg.to(who.id).at(-1);
  if (answer === undefined) throw new Error("no answer");
  return answer;
};
const ipaOfName = (t: T, name: string) => t.store.pronunciations().find((one) => one.name === name)?.ipa;

describe("/names", () => {
  it("shows the dictionary, which begins with the names that were approved", async () => {
    const t = await makeApp();
    const { text } = await ask(t, t.editor, "/names");
    expect(text).toContain("عدد الأسماء: 9");
    expect(text).toContain("قَبَاطْيَة");
  });

  it("is filled and corrected by anyone of the team", async () => {
    const t = await makeApp();
    expect((await ask(t, t.editor, "/names رَابَا، زَبُوبَا")).text).toBe(M.namesSaved(["رَابَا", "زَبُوبَا"]));
    expect(ipaOfName(t, "رابا")).toBe("ˈraːba");
    await ask(t, t.editor, "/names رابا = /ˈraba/");
    expect(ipaOfName(t, "رابا")).toBe("ˈraba");
    expect((await ask(t, t.editor, "/names حذف رابا")).text).toBe(M.nameDeleted("رابا"));
    expect(ipaOfName(t, "رابا")).toBeUndefined();
    expect((await ask(t, t.editor, "/names حذف رابا")).text).toBe(M.nameUnknown("رابا"));
  });

  it("keeps no name without its marks", async () => {
    const t = await makeApp();
    expect((await ask(t, t.editor, "/names رابا")).text).toBe(M.nameHow);
    expect(ipaOfName(t, "رابا")).toBeUndefined();
  });

  it("is there for a linked group as well", async () => {
    const t = await makeApp();
    const group = linkedGroup(t);
    await t.tg.text(salem, "/names رَابَا", { chat: group });
    await t.app.settled();
    expect(lastIn(t, group).text).toBe(M.namesSaved(["رَابَا"]));
    expect(ipaOfName(t, "رابا")).toBe("ˈraːba");
  });

  it("is said in as many messages as it takes", async () => {
    const t = await makeApp();
    for (let no = 0; no < 100; no++) {
      const name = `بلدة${"ا".repeat(no % 10)}${"ب".repeat(Math.floor(no / 10) + 1)}`;
      t.store.setPronunciation({ name, marked: name, ipa: "a", by: 1 }, 1);
    }
    const before = t.tg.to(t.editor.id).length;
    await ask(t, t.editor, "/names");
    expect(t.tg.to(t.editor.id).length - before).toBe(2);
  });
});

describe("/voices", () => {
  const ID = "AbCdEfGhIjKlMnOpQrSt";

  it("keeps a voice for an admin, for trials only until its owner agrees", async () => {
    const t = await makeApp();
    const list = await ask(t, t.admin, `/voices مراسل جنين = ${ID}`);
    expect(list.text).toContain("للتجربة الداخلية فقط");
    expect(t.store.voices()).toMatchObject([{ name: "مراسل جنين", voiceId: ID, agreed: false }]);
    expect(labels(list)).toEqual([M.voiceAgrees("مراسل جنين"), M.voiceDelete("مراسل جنين")]);
    await t.tg.press(t.admin, list, M.voiceAgrees("مراسل جنين"));
    expect(t.store.voice(1)?.agreed).toBe(true);
    await t.tg.press(t.admin, now(t, list), M.voiceTakesBack("مراسل جنين"));
    expect(t.store.voice(1)?.agreed).toBe(false);
    await t.tg.press(t.admin, now(t, list), M.voiceDelete("مراسل جنين"));
    expect(t.store.voices()).toEqual([]);
  });

  it("asks the consent anew when the voice behind a name becomes another", async () => {
    const t = await makeApp();
    await ask(t, t.admin, `/voices مراسل جنين = ${ID}`);
    t.store.setVoiceAgreed(1, true);
    await ask(t, t.admin, `/voices مراسل جنين = ${ID}`);
    expect(t.store.voice(1)?.agreed).toBe(true);
    await ask(t, t.admin, `/voices مراسل جنين = ${ID}2`);
    expect(t.store.voice(1)?.agreed).toBe(false);
  });

  it("says how it is written when it is written otherwise", async () => {
    const t = await makeApp();
    for (const wrong of ["مراسل جنين", "مراسل جنين = ../x", "= AbCdEfGhIjKlMnOpQrSt"]) {
      expect((await ask(t, t.admin, `/voices ${wrong}`)).text).toBe(M.voiceHow);
    }
    expect(t.store.voices()).toEqual([]);
  });

  it("is an admin's, in their own chat", async () => {
    const t = await makeApp();
    expect((await ask(t, t.editor, `/voices أنا = ${ID}`)).text).toBe(M.adminsOnly);
    t.store.setVoice({ name: "مراسل جنين", voiceId: ID, by: 1 }, 1);
    expect(await t.tg.pressData(t.editor, 1, "v:1:agree")).toBe(M.adminsOnly);
    expect(t.store.voice(1)?.agreed).toBe(false);
  });

  it("is not shown to a group", async () => {
    const t = await makeApp();
    const group = linkedGroup(t);
    for (const [who, answer] of [
      [salem, M.adminsOnly],
      [t.admin, M.voicesPrivate],
    ] as const) {
      await t.tg.text(who, "/voices", { chat: group });
      await t.app.settled();
      expect(lastIn(t, group).text).toBe(answer);
    }
  });
});
