import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { Draft } from "../src/claude/schemas.ts";
import { B, M } from "../src/messages.ts";
import { Store } from "../src/store/store.ts";
import { makeApp } from "./helpers/app.ts";
import { run } from "./helpers/chat.ts";
import type { FakeUser } from "./helpers/fake-telegram.ts";
import { labels, last, now, usualDraft } from "./helpers/flow.ts";
import { lastIn, linkedGroup } from "./helpers/group.ts";
import { backToVersion9 } from "./helpers/old-schema.ts";
import { clip, photo } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

type T = Awaited<ReturnType<typeof makeApp>>;
const ONE_SIZE = { RELSPOT_DEFAULT_SIZES: "9:16" };
const NEWS: Draft = {
  ...usualDraft,
  templateId: "breaking",
  fields: [
    { key: "headline", value: "افتتاح الخط الجديد" },
    { key: "highlight", value: "وسط المدينة" },
  ],
};

const send = async (t: T, who: FakeUser, kind: "sound" | "ground", caption?: string) => {
  const file =
    kind === "sound" ? { name: "ajel.wav", mime: "audio/wav" } : { name: "city.mp4", mime: "video/mp4" };
  await t.tg.document(who, { file: clip, ...file, ...(caption === undefined ? {} : { caption }) });
  await t.app.settled();
  return last(t, who);
};
const kept = async () => {
  const t = await makeApp({ env: ONE_SIZE });
  await send(t, t.admin, "sound", "/signature عاجل");
  await send(t, t.admin, "ground", "/signature");
  return t;
};
/** A request for breaking news, made until its preview is there. */
const asked = async (t: T, from: "text" | "picture"): Promise<void> => {
  t.claude.reply("understand", NEWS);
  if (from === "picture") await t.tg.photo(t.editor, { file: photo, caption: "نص الخبر" });
  else {
    t.tg.open(t.editor);
    await run(t, { do: "create", text: "نص الخبر" });
  }
  await t.app.settled();
};

describe("/signature", () => {
  it("keeps a sound and a ground for the template, from the file it stands under", async () => {
    const t = await makeApp();
    expect((await send(t, t.admin, "sound", "/signature عاجل")).text).toBe(
      M.signatureSaved("sound", "عاجل", 13),
    );
    expect((await send(t, t.admin, "ground", "/signature")).text).toBe(
      M.signatureSaved("ground", "عاجل", 13),
    );
    expect(t.store.signatures("breaking")).toMatchObject([
      {
        kind: "sound",
        seconds: 13,
        by: t.admin.id,
        file: expect.stringMatching(/^signature-[0-9a-f]{16}\.wav$/),
      },
      { kind: "ground", seconds: 13, file: expect.stringMatching(/^signature-[0-9a-f]{16}\.mp4$/) },
    ]);
    expect(t.store.signatureBytes("breaking", "sound")?.equals(readFileSync(clip))).toBe(true);
    // Nothing but the database has them, and no request was made of the files.
    expect(readdirSync(path.join(t.dataDir, "jobs"))).toEqual([]);
    expect(t.store.getJob(1)).toBeUndefined();
  });

  it("takes a file by an answer to it as well", async () => {
    const t = await makeApp();
    const file = await t.tg.document(t.admin, { file: clip, name: "ajel.mp3", mime: "audio/mpeg" });
    await t.tg.text(t.admin, "/signature", { replyTo: file });
    await t.app.settled();
    expect(t.store.signatures()).toMatchObject([{ templateId: "breaking", kind: "sound" }]);
  });

  it("takes the files that follow the command, as an iPhone sends them", async () => {
    const t = await makeApp();
    await t.tg.text(t.admin, "/signature");
    expect((await send(t, t.admin, "sound")).text).toBe(M.signatureSaved("sound", "عاجل", 13));
    expect((await send(t, t.admin, "ground")).text).toBe(M.signatureSaved("ground", "عاجل", 13));
    expect(t.store.signatures()).toHaveLength(2);
    expect(t.store.getJob(1)).toBeUndefined();
  });

  it.each([
    ["another command", (t: T) => t.tg.text(t.admin, "/montage")],
    ["a while", async (t: T) => t.clock.advance(5 * 60_000)],
    ["words of the file's own", async () => undefined, "نص الخبر"],
    ["another's file", async () => undefined, undefined, "editor" as const],
  ])(
    "leaves a file alone after %s",
    async (_, first, caption?: string, who: "admin" | "editor" = "admin") => {
      const t = await makeApp();
      await t.tg.text(t.admin, "/signature");
      await first(t);
      await send(t, t[who], "ground", caption);
      expect(t.store.signatures()).toEqual([]);
    },
  );

  it("shows what is kept, sends it back, and deletes it", async () => {
    const t = await kept();
    await t.tg.text(t.admin, "/signature");
    await t.app.settled();
    const list = last(t, t.admin);
    expect(list.text).toBe(M.signatures([{ name: "عاجل", sound: 13, ground: 13 }]));
    expect(labels(list)).toEqual([
      M.signatureShow("sound", "عاجل"),
      M.signatureDelete("sound"),
      M.signatureShow("ground", "عاجل"),
      M.signatureDelete("ground"),
    ]);
    await t.tg.press(t.admin, list, M.signatureShow("sound", "عاجل"));
    expect(last(t, t.admin).files).toHaveLength(1);
    await t.tg.press(t.admin, now(t, list), M.signatureDelete("sound"));
    expect(t.store.signatures().map(({ kind }) => kind)).toEqual(["ground"]);
    expect(now(t, list).text).toBe(M.signatures([{ name: "عاجل", ground: 13 }]));
  });

  it("is an admin's, in a chat of their own", async () => {
    const t = await makeApp();
    expect((await send(t, t.editor, "sound", "/signature")).text).toBe(M.adminsOnly);
    const group = linkedGroup(t);
    await t.tg.text(t.admin, "/signature", { chat: group });
    await t.app.settled();
    expect(lastIn(t, group).text).toBe(M.signaturePrivate);
    expect(t.store.signatures()).toEqual([]);
  });

  it("says what it cannot keep", async () => {
    const t = await makeApp();
    const wav = { file: clip, name: "ajel.wav", mime: "audio/wav" };
    const answer = async () => {
      await t.app.settled();
      return last(t, t.admin).text;
    };
    await t.tg.document(t.admin, { ...wav, caption: "/signature خبر" });
    expect(await answer()).toBe(M.signatureWhose(["عاجل"]));
    await t.tg.document(t.admin, { ...wav, caption: "/signature", bytes: 30 * 1024 * 1024 });
    expect(await answer()).toBe(M.signatureTooBig("sound", 20));
    await t.tg.photo(t.admin, { file: photo, caption: "/signature" });
    expect(await answer()).toBe(M.signatureHow);
    await t.tg.text(t.admin, "/signature خبر");
    expect(await answer()).toBe(M.signatureWhose(["عاجل"]));
    t.renderer.clipOf("signature", { durationSec: 2 });
    await t.tg.document(t.admin, { ...wav, caption: "/signature" });
    expect(await answer()).toBe(M.signatureLength("sound", 3, 60));
    expect(t.store.signatures()).toEqual([]);
  });
});

describe("the signature in what is made", () => {
  it("goes with breaking news of text alone, its files laid out for the renderer", async () => {
    const t = await kept();
    await asked(t, "text");
    await t.tg.press(t.editor, last(t), B.go);
    await t.app.settled();
    const { spec, jobDir } = t.renderer.renders.at(-1) ?? {};
    expect(spec?.media.map(({ id, kind }) => [id, kind])).toEqual([
      ["signature-sound", "audio"],
      ["signature-ground", "video"],
    ]);
    expect(spec?.pieces[0]?.sound).toEqual({ mediaId: "signature-sound" });
    for (const { file } of spec?.media ?? []) {
      expect(readFileSync(path.join(jobDir as string, "input", file)).equals(readFileSync(clip))).toBe(true);
    }
  });

  it("gives its sound to a picture too, and is there again after the folder was lost", async () => {
    const t = await kept();
    await asked(t, "picture");
    await t.tg.press(t.editor, last(t), B.go);
    await t.app.settled();
    const { spec, jobDir } = t.renderer.renders.at(-1) ?? {};
    expect(spec?.media.map(({ id }) => id)).toEqual(["m1", "signature-sound"]);
    expect(existsSync(path.join(jobDir as string, "input", spec?.media[1]?.file as string))).toBe(true);
  });

  it("is missed on the card until the team has given its sound", async () => {
    const without = await makeApp({ env: ONE_SIZE });
    await asked(without, "picture");
    expect(last(without).text).toContain(M.signatureMissing);
    const t = await kept();
    await asked(t, "picture");
    expect(last(t).text).not.toContain(M.signatureMissing);
  });
});

describe("where the signature is kept", () => {
  it("is in the database, which a backup is a copy of, and comes to an older one", async () => {
    const file = path.join(await tempDir(), "relspot.db");
    new Store(file).close();
    const raw = new Database(file);
    backToVersion9(raw);
    raw.close();
    const store = new Store(file);
    expect(store.getMeta("schema_version")).toBe("10");
    const row = { templateId: "breaking", kind: "sound" as const, file: "a.wav", seconds: 9.6, by: 1 };
    store.setSignature({ ...row, bytes: Buffer.from("one") }, 1);
    store.setSignature({ ...row, file: "b.wav", bytes: Buffer.from("two") }, 2);
    store.close();
    const again = new Store(file);
    expect(again.signatures()).toEqual([{ ...row, file: "b.wav", at: 2 }]);
    expect(again.signatures("news")).toEqual([]);
    expect(again.signatureBytes("breaking", "sound")?.toString()).toBe("two");
    expect(again.deleteSignature("breaking", "sound")).toBe(true);
    expect(again.deleteSignature("breaking", "sound")).toBe(false);
    again.close();
  });
});
