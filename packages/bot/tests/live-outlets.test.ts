import { describe, expect, it } from "vitest";
import type { ChatInput } from "../src/claude/prompts.ts";
import type { OutletsInput } from "../src/outlets/prompts.ts";
import type { OutletAnswer } from "../src/outlets/schemas.ts";
import { say } from "./helpers/chat.ts";
import { FakeClaude } from "./helpers/fake-claude.ts";
import { addsAPage, knowsWhichPage, speaksOfPages } from "./helpers/live-outlets.ts";
import { identityAnswer } from "./helpers/outlets.ts";

/** Right for every sentence: what stands before the news, or says where to put it. */
const sorted = ({ text }: OutletsInput): { outlets: number[] } => {
  if (text.startsWith("لكل الصفحات")) return { outlets: [1, 2, 3] };
  if (text.startsWith("للشمال والجنوب")) return { outlets: [3, 2] };
  if (/^للشمال|صفحة الشمال|^الشمال بوست:/.test(text)) return { outlets: [2] };
  return { outlets: /صفحة الجنوب|South Post/.test(text) ? [3] : [] };
};
const named = (outlets: number[], times: number, answer: typeof sorted): (typeof sorted)[] => {
  let left = times;
  return Array.from(
    { length: 14 },
    () => (input: OutletsInput) => (left-- > 0 ? { outlets } : answer(input)),
  );
};

const NEWS = "أعلنت البلدية فتح الجسر أمام المركبات ابتداءً من صباح الغد.";
const talks = (said: string): ReturnType<typeof say> =>
  said.startsWith("اعمل")
    ? say("", { do: "create", outlets: ["الجنوب"], text: NEWS })
    : said.startsWith("بدي")
      ? say("", { do: "outlet_open" })
      : said.startsWith("اسمها")
        ? say("", { do: "outlet_tell" })
        : said.startsWith("خلص")
          ? say("", { do: "outlet_later" })
          : say("لا طلبات اليوم.");

const whole: Partial<OutletAnswer> = {
  logo: "f1",
  headlineMax: 50,
  banned: ["عاجل"],
  sizes: ["1:1", "9:16"],
  signature: "تابعونا على الشمال بوست",
};

// The cases the live checks run against a real provider, here against stand-ins.
describe("the live checks of the pages", () => {
  it("pass a provider that tells a request for a page from news that speaks of one", async () => {
    const provider = new FakeClaude();
    provider.reply("outlets", ...Array.from({ length: 14 }, () => sorted));
    expect(await knowsWhichPage(provider)).toContain("14 of 14 right");
  });

  it("let one request go by, and fail at two", async () => {
    const provider = new FakeClaude();
    provider.reply("outlets", ...named([1], 1, sorted));
    expect(await knowsWhichPage(provider)).toContain("13 of 14 right");
    provider.reply("outlets", ...named([1], 2, sorted));
    await expect(knowsWhichPage(provider)).rejects.toThrow("2 of 14 are wrong");
  });

  it("fail for a provider that takes the place a story comes from for a page", async () => {
    const provider = new FakeClaude();
    const answer = (input: OutletsInput) =>
      input.text.startsWith("الجنوب:") ? { outlets: [3] } : sorted(input);
    provider.reply("outlets", ...Array.from({ length: 14 }, () => answer));
    await expect(knowsWhichPage(provider)).rejects.toThrow("1 of 14 are wrong");
  });

  it("pass a conversation that makes a post for a page, and adds one", async () => {
    const provider = new FakeClaude();
    const answer = ({ said }: ChatInput) => talks(said);
    provider.reply("chat", answer, answer, answer, answer, answer);
    expect(await speaksOfPages(provider)).toContain("outlet_tell");
  });

  it("fail for one that takes a question for a rule of the page", async () => {
    const provider = new FakeClaude();
    const answer = ({ said }: ChatInput) => (said.startsWith("كم") ? talks("اسمها") : talks(said));
    provider.reply("chat", answer, answer, answer, answer, answer);
    await expect(speaksOfPages(provider)).rejects.toThrow();
  });

  it("pass a provider that writes an identity down, and changes the one part that is asked for", async () => {
    const provider = new FakeClaude();
    provider.reply("outlet", identityAnswer(whole), identityAnswer({ ...whole, primary: "#0B1F4D" }));
    const report = await addsAPage({ provider, model: "a-stand-in" });
    expect(report).toContain("الشمال بوست");
    expect(provider.inputs("outlet")[1]?.present).toMatchObject({ headlineMax: 50 });
    expect(provider.inputs("outlet")[0]?.pictures).toHaveLength(2);
  });

  it("fail for one that changes more, and for one that leaves a rule out", async () => {
    const provider = new FakeClaude();
    const changed = { ...whole, primary: "#0B1F4D" };
    provider.reply("outlet", identityAnswer(whole), identityAnswer({ ...changed, banned: [] }));
    await expect(addsAPage({ provider, model: "a-stand-in" })).rejects.toThrow(
      "more than the colour changed",
    );
    const without = identityAnswer({ ...whole, headlineMax: 0 });
    provider.reply("outlet", without, { ...without, primary: "#0B1F4D" });
    await expect(addsAPage({ provider, model: "a-stand-in" })).rejects.toThrow("headlines may have null");
  });
});
