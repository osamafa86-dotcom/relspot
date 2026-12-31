import { describe, expect, it } from "vitest";
import { splitPhrase } from "../src/split.ts";

const cut = (text: string, most = 40) => {
  const parts = splitPhrase(text, most);
  return parts && `${parts.lead} | ${parts.phrase}`;
};

describe("splitPhrase", () => {
  it("cuts a headline in two parts of about the same length", () => {
    expect(cut("Gözyaşlarıyla Son veda")).toBe("Gözyaşlarıyla | Son veda");
    expect(cut("Son dakika")).toBe("Son | dakika");
    expect(cut("City council approves the new transport plan")).toBe(
      "City council approves | the new transport plan",
    );
  });

  it("cuts before a short joining word, never after it", () => {
    expect(cut("تواجد للمستوطنين عند بوابة بلدة قصرة")).toBe("تواجد للمستوطنين | عند بوابة بلدة قصرة");
    expect(cut("إصابة شاب برصاص الاحتلال في الخليل")).toBe("إصابة شاب برصاص الاحتلال | في الخليل");
    expect(cut("اجتماع طارئ في القاهرة")).toBe("اجتماع طارئ | في القاهرة");
  });

  it("prefers the place where the text itself pauses", () => {
    expect(cut("القدس: إصابة ثلاثة شبان خلال مواجهات")).toBe("القدس: | إصابة ثلاثة شبان خلال مواجهات");
    expect(cut("بعد عام من الانتظار، افتتاح المعبر")).toBe("بعد عام من الانتظار، | افتتاح المعبر");
  });

  it("keeps the phrase within the most it may hold", () => {
    const parts = splitPhrase("انطلاق أعمال القمة العربية الطارئة في العاصمة السعودية الرياض", 16);
    expect([...(parts?.phrase ?? "")].length).toBeLessThanOrEqual(16);
    expect(`${parts?.lead} ${parts?.phrase}`).toBe(
      "انطلاق أعمال القمة العربية الطارئة في العاصمة السعودية الرياض",
    );
  });

  it("adds, drops and reorders nothing", () => {
    const text = "  وزارة   الصحة: 33 شهيداً\nو 120 جريحاً خلال 24 ساعة ";
    const parts = splitPhrase(text, 40);
    expect(`${parts?.lead} ${parts?.phrase}`).toBe(text.trim().replace(/\s+/g, " "));
  });

  it("leaves a text it cannot cut", () => {
    expect(splitPhrase("عاجل", 40)).toBeUndefined();
    expect(splitPhrase("   ", 40)).toBeUndefined();
    expect(splitPhrase("كلمة أطولمماتحتملهالعبارة", 10)).toBeUndefined();
  });

  it("does not leave a lone sign or number as the phrase when another cut is there", () => {
    expect(cut("ارتفاع حصيلة الشهداء إلى 45")).toBe("ارتفاع حصيلة الشهداء | إلى 45");
    expect(cut("Zam oranı belli oldu %")).toBe("Zam oranı | belli oldu %");
  });
});
