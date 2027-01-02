import { describe, expect, it } from "vitest";
import type { SpeechInput } from "../src/translation/prompts.ts";
import type { RawSpeech, RawWish } from "../src/translation/schemas.ts";
import { FakeClaude } from "./helpers/fake-claude.ts";
import { knowsWhatIsAsked, subtitlesAClip, translatesAPost } from "./helpers/live-translation.ts";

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

  it("pass lines that name who speaks, and fail where nobody is named", async () => {
    const provider = new FakeClaude();
    const answer = ({ spoken, to, look }: SpeechInput): RawSpeech => ({
      cues: spoken.map(({ words }) => {
        const source = words.map(({ text }) => text).join(" ");
        const council = source.includes("التل الأخضر")
          ? [to === "tr" ? "Yeşiltepe Belediyesi" : "Green Hill Municipality"]
          : [];
        const text = ["Satır", ...council, ...(source.match(/\d+/g) ?? [])].join(" ");
        const key = look === "headline" ? (text.split(" ").at(-1) ?? "") : "";
        return { from: words[0]?.no ?? 0, to: words.at(-1)?.no ?? 0, text, key };
      }),
      speakers: [{ speaker: "speaker_0", name: "Kemal Haddad", role: "" }],
      names: [],
      doubts: [],
    });
    provider.reply("speech", answer, answer, answer);
    expect(await subtitlesAClip(provider)).toContain("(Kemal Haddad)");
    await expect(subtitlesAClip(new FakeClaude())).rejects.toThrow(/nobody is named/);
  });
});
