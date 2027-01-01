import { describe, expect, it } from "vitest";
import type { StoryInput } from "../src/montage/prompts.ts";
import type { StoryOutcome } from "../src/montage/schemas.ts";
import { FakeClaude, shotsListed } from "./helpers/fake-claude.ts";
import { tellsAtLength } from "./helpers/live-length.ts";
import { rawScene, rawStory } from "./helpers/montage-log.ts";

/** So many sentences of the interview, one after another. */
const told = (input: StoryInput, sentences: number, askedSec: number): StoryOutcome => {
  const said = [...input.material.matchAll(/^- ([\d.]+)–([\d.]+) s, speaker/gm)].slice(0, sentences);
  const [first] = shotsListed(input.material);
  const scenes = said.map(([, from, to]) => rawScene(first?.no ?? 1, Number(from), Number(to)));
  return { question: null, askedSec, stories: [rawStory(scenes)] };
};
const wantsTwo = (input: StoryInput): boolean => input.editorText.includes("دقيقتين");

// The case the live checks run against a real provider, here against stand-ins.
describe("the live check of a video's length", () => {
  it("passes for a provider that tells the whole of it, and two minutes where two are asked for", async () => {
    const provider = new FakeClaude();
    const answer = (input: StoryInput): StoryOutcome =>
      wantsTwo(input)
        ? // Too short at first, and right once it is told so.
          told(input, input.problems === undefined ? 6 : 17, 120)
        : told(input, 19, 0);
    provider.reply("story", answer, answer, answer);
    const report = await tellsAtLength({ provider, model: "a-stand-in" });
    expect(report).toMatch(/no length named .*\n {4}129 s, asked for 0/);
    expect(report).toContain("sent back: story 1: the video lasts");
  });

  it("fails for one that makes everything short", async () => {
    const provider = new FakeClaude();
    const answer = (input: StoryInput): StoryOutcome => told(input, 6, wantsTwo(input) ? 120 : 0);
    provider.reply("story", answer, answer, answer);
    await expect(tellsAtLength({ provider, model: "a-stand-in" })).rejects.toThrow(/was cut short: 4\d s/);
  });
});
