import { describe, expect, it, vi } from "vitest";
import { ClaudeError } from "../src/claude/client.ts";
import type { WishInput } from "../src/translation/prompts.ts";
import type { RawWish } from "../src/translation/schemas.ts";
import { speaksOfLanguages, wishIn } from "../src/translation/wish.ts";

const nothing: RawWish = { languages: [], subtitles: false, look: "", bare: false, material: true };
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
const asking = (answer: RawWish | ClaudeError) => {
  const ask = vi.fn(async (_: WishInput) => {
    if (answer instanceof ClaudeError) throw answer;
    return answer;
  });
  return { ask, log, media: "clips" as const };
};

describe("what a request asks of language and subtitles", () => {
  it.each([
    "اعملها بالتركي",
    "ترجم للإنجليزية",
    "نسخة فرنسية لو سمحت",
    "سبتايتل عربي",
    "حط سب تايتل",
    "ترجم كلامه",
    "مترجم",
    "بالعربي والتركي",
    "Türkçe altyazı",
    "with English subtitles",
    "الوزير التركي يزور العاصمة",
  ])("may be in a text with such a word: %s", (text) => {
    expect(speaksOfLanguages(text)).toBe(true);
  });

  it.each(["افتتاح الخط الجديد", "", "الجامعة العربية تعقد قمتها", "المتحدث باسم البلدية يعلن"])(
    "is not looked for in one without: %s",
    async (text) => {
      const at = asking(nothing);
      expect(speaksOfLanguages(text)).toBe(false);
      expect(await wishIn(text, at)).toBeUndefined();
      expect(at.ask).not.toHaveBeenCalled();
    },
  );

  it("is nothing where the news itself speaks of a people", async () => {
    const at = asking(nothing);
    expect(await wishIn("الوزير التركي يزور العاصمة", at)).toBeUndefined();
    expect(at.ask).toHaveBeenCalledWith({ text: "الوزير التركي يزور العاصمة", media: "clips" });
  });

  it("is what the model says, in tags that are known", async () => {
    const at = asking({
      languages: ["TR", "tr-TR", "en", "x", "not a language"],
      subtitles: true,
      look: "headline",
      bare: false,
      material: false,
    });
    expect(await wishIn("سبتايتل تركي وانجليزي بشكل المانشيت", at)).toEqual({
      languages: ["tr", "en"],
      subtitles: true,
      look: "headline",
      bare: false,
      material: false,
    });
  });

  it("has no look and is not bare where there are no subtitles", async () => {
    const at = asking({ languages: ["tr"], subtitles: false, look: "line", bare: true, material: true });
    expect(await wishIn("بالتركي", at)).toMatchObject({ look: null, bare: false });
  });

  it("is taken from words that leave no doubt when the model cannot be asked", async () => {
    const down = () => asking(new ClaudeError("unavailable", "down", []));
    expect(await wishIn("سبتايتل بالتركي", down())).toEqual({
      languages: ["tr"],
      subtitles: true,
      look: null,
      bare: false,
      material: true,
    });
    expect(await wishIn("الوزير التركي يزور العاصمة", down())).toBeUndefined();
  });
});
