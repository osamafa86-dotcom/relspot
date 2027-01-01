import { describe, expect, it } from "vitest";
import type { RawWish } from "../src/translation/schemas.ts";
import { FakeClaude } from "./helpers/fake-claude.ts";
import { knowsWhatIsAsked, translatesAPost } from "./helpers/live-translation.ts";

const nothing: RawWish = { languages: [], subtitles: false, look: "", bare: false, material: true };
const sorted = ({ text, media }: { text: string; media: string }): RawWish => {
  if (/^(?:الوزير|صدور|دورة|وصل)/.test(text)) return nothing;
  const named: [RegExp, string][] = [
    [/ترك|Türk/, "tr"],
    [/[إا]نجليز/, "en"],
    [/عربي/, "ar"],
  ];
  return {
    languages: named.filter(([word]) => word.test(text)).map(([, tag]) => tag),
    subtitles: media === "clips",
    look: text.includes("المانشيت") ? "headline" : "",
    bare: text.includes("بدون قالب"),
    material: !/^سبتايتل تركي$/.test(text),
  };
};

// The cases the live checks run against a real provider, here against stand-ins.
describe("the live checks of the translation", () => {
  it("pass a provider that tells a request from news that speaks of a people", async () => {
    const provider = new FakeClaude();
    provider.reply("wish", ...Array.from({ length: 12 }, () => sorted));
    expect(await knowsWhatIsAsked(provider)).toContain("12 of 12 right");
  });

  it("fail for one that takes the news for a request", async () => {
    const provider = new FakeClaude();
    const always = (): RawWish => ({ ...nothing, languages: ["tr"] });
    provider.reply("wish", ...Array.from({ length: 12 }, () => always));
    await expect(knowsWhatIsAsked(provider)).rejects.toThrow(/of 12 are wrong/);
  });

  it("pass a translation that keeps the figures and the glossary, and fail for one that does not", async () => {
    expect(await translatesAPost(new FakeClaude())).toContain("into tr");
    const careless = new FakeClaude();
    const answer = ({ units }: { units: readonly { id: string }[] }) => ({
      texts: units.map(({ id }) => ({ id, text: "Köprü açık" })),
      doubts: [],
    });
    careless.reply("translate", answer, answer, answer, answer);
    await expect(translatesAPost(careless)).rejects.toThrow(/figure/);
  });
});
