import { readdirSync } from "node:fs";
import path from "node:path";
import { loadRendererConfig } from "@relspot/renderer";
import { describe, expect, it, onTestFinished } from "vitest";
import { createLocalRenderer } from "../src/renderer-port.ts";
import { FakeClaude } from "./helpers/fake-claude.ts";
import { cutsAMontage } from "./helpers/live-montage.ts";
import { tempDir } from "./helpers/temp.ts";

// The case the live checks run against a real provider, here against a stand-in and the real
// renderer: a whole montage, from the clips that were sent to a preview a sentence changed.
describe("the live check of a montage, with the real renderer", () => {
  const renderer = async () => {
    const port = await createLocalRenderer(loadRendererConfig({}));
    onTestFinished(() => port.close());
    return port;
  };

  it("passes for a provider that tells stories of the shots and changes one as it is asked", {
    timeout: 240_000,
  }, async () => {
    const provider = new FakeClaude();
    provider.reply("recut", (input) => ({
      outcome: "story",
      story: { ...input.current, scenes: input.current.scenes.slice(1) },
      note: "حذفت المشهد الأول.",
    }));
    const keep = await tempDir();
    const report = await cutsAMontage({ provider, renderer: await renderer(), model: "a-stand-in", keep });
    // Two shots in each clip, and the picture.
    expect(provider.inputs("footage")).toHaveLength(1);
    expect(report).toMatch(
      /^montage \(a-stand-in\): two stories or more, one previewed, and changed by a sentence in 3 requests/,
    );
    expect(report).toContain("the shots were 1, 2, 3, 4, 5 and are 2, 3, 4, 5");
    expect(
      readdirSync(path.join(keep, "montage-a-stand-in")).filter((name) => name.endsWith(".mp4")),
    ).toHaveLength(2);
  });

  it("fails, with what was said, for a provider that does something else with the sentence", {
    timeout: 240_000,
  }, async () => {
    const failed = cutsAMontage({
      provider: new FakeClaude(),
      renderer: await renderer(),
      model: "a-stand-in",
    });
    await expect(failed).rejects.toThrow(/a sentence did not change the video as it says/);
    await expect(failed).rejects.toThrow(/the shots were 1, 2, 3, 4, 5 and are 1, 2, 3, 4, 5/);
  });
});
