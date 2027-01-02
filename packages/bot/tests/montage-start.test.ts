import { describe, expect, it } from "vitest";
import { B } from "../src/messages.ts";
import { makeApp } from "./helpers/app.ts";
import { labels, last } from "./helpers/flow.ts";
import { clip, photo } from "./helpers/paths.ts";

describe("the buttons of a gathering", () => {
  it("begin it once there is something to show, in the card it was gathered under", async () => {
    const t = await makeApp();
    await t.tg.text(t.editor, "/montage");
    await t.tg.video(t.editor, { file: clip });
    await t.tg.photo(t.editor, { file: photo });
    t.clock.advance(t.config.albumWaitMs);
    await t.app.settled();
    const card = last(t);
    expect(labels(card)).toEqual([B.beginMontage, B.cancel]);
    await t.tg.press(t.editor, card, B.beginMontage);
    expect(t.store.getJob(1)?.state).not.toBe("collecting");
    expect(last(t).id).toBe(card.id);
    await t.app.settled();
  });
});
