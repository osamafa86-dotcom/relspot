import { describe, expect, it } from "vitest";
import { leftOut, narrationAsked, scriptOf } from "../src/narration/asked.ts";
import { compareHeard } from "../src/narration/check.ts";

const VOICES = ["مراسل جنين", "مراسلة الخليل"];

describe("a narration is asked for", () => {
  it("by the name of a voice, which is taken out of the text", () => {
    expect(narrationAsked("بصوت مراسل جنين\nاقتحمت القوات بلدة قباطية.", VOICES)).toEqual({
      voice: 0,
      called: "مراسل جنين",
      rest: "اقتحمت القوات بلدة قباطية.",
    });
    expect(narrationAsked("اعمل فيديو بصوت مراسلة الخليل: أغلق الاحتلال مدخل يطا.", VOICES)).toEqual({
      voice: 1,
      called: "مراسلة الخليل",
      rest: "اعمل فيديو: أغلق الاحتلال مدخل يطا.",
    });
  });

  it("whatever its spelling, and with the article", () => {
    expect(narrationAsked("النص أدناه بصوت المراسل جنين", ["مراسل جنين"])?.voice).toBe(0);
    expect(narrationAsked("بصوت مراسله الخليل", VOICES)?.voice).toBe(1);
  });

  it("of somebody the bot does not know", () => {
    expect(narrationAsked("بصوت مراسل نابلس\nالنص", VOICES)).toEqual({
      voice: null,
      called: "مراسل نابلس",
      rest: "النص",
    });
  });

  it("on a line of its own, before a colon, at the end, or in an order", () => {
    const text = "أعلنت وزارة الصحة اليوم.";
    for (const asked of [`بصوت مراسل جنين: ${text}`, `${text}\nبصوت مراسل جنين`, `${text} (بصوت مراسل جنين)`])
      expect(narrationAsked(asked, VOICES)).toMatchObject({ voice: 0, rest: text });
    expect(narrationAsked(`بدي فيديو بصوت مراسل جنين مدته دقيقة\n${text}`, VOICES)).toMatchObject({
      voice: 0,
      rest: `بدي فيديو مدته دقيقة\n${text}`,
    });
    // The next line is the news, and no part of a name.
    expect(narrationAsked(`بصوت المراسل\n${text}`, [])).toEqual({
      voice: null,
      called: "المراسل",
      rest: text,
    });
    expect(narrationAsked(`بصوت مراسل رام الله: ${text}`, [])).toEqual({
      voice: null,
      called: "مراسل رام الله",
      rest: text,
    });
  });

  it("not by news that tells who is heard", () => {
    for (const voices of [[], VOICES])
      for (const news of [
        "تسجيل بصوت مراسلنا محمد من غزة يروي لحظة القصف",
        "فيديو بصوت المذيعة شيرين أبو عاقلة من مخيم جنين",
        "شاهد الاقتحام بصوت مراسل جنين الذي وثقه",
        "هتفوا بصوت واحد",
      ])
        expect(narrationAsked(news, voices)).toBeUndefined();
  });

  it("by nothing else", () => {
    expect(narrationAsked("قال بصوت عالٍ إنه باقٍ", VOICES)).toBeUndefined();
    expect(narrationAsked("مراسل جنين: اقتحام البلدة", VOICES)).toBeUndefined();
    expect(narrationAsked("", VOICES)).toBeUndefined();
  });
});

describe("what is read aloud, when no model can be asked", () => {
  it("is the text without the order before it", () => {
    expect(scriptOf("اعمل فيديو من هذه المواد: اقتحمت القوات البلدة.")).toBe("اقتحمت القوات البلدة.");
    expect(scriptOf("بدي تقرير قصير\nاقتحمت القوات البلدة.\nوأصيب شاب.")).toBe(
      "اقتحمت القوات البلدة.\nوأصيب شاب.",
    );
    expect(scriptOf("اقتحمت القوات البلدة: أصيب شاب.")).toBe("اقتحمت القوات البلدة: أصيب شاب.");
  });
});

describe("what of a text is not read", () => {
  it("is a headline that only looks like an order, never", () => {
    for (const news of [
      "تقرير أممي يحذر من المجاعة في غزة\nقالت الأمم المتحدة ذلك.",
      "فيديو يوثق الاقتحام\nنص",
    ])
      expect(scriptOf(news)).toBe(news);
    expect(scriptOf("فيديو: اقتحمت القوات البلدة.")).toBe("اقتحمت القوات البلدة.");
  });

  it("is named, before and after what is read", () => {
    expect(leftOut("اعمل فيديو: اقتحمت القوات البلدة، وانسحبت بعد ساعتين.", "اقتحمت القوات البلدة")).toEqual([
      "اعمل فيديو",
      "وانسحبت بعد ساعتين",
    ]);
    expect(leftOut("اقتحمت القوات البلدة.", "اقتحمت القوات البلدة")).toEqual([]);
    expect(leftOut("اقتحمت القوات البلدة فجراً.", "اقتحمت القوات فجراً")).toBeUndefined();
    expect(leftOut("اقتحمت القوات البلدة.", "")).toBeUndefined();
  });
});

describe("a sound, written out", () => {
  const script = "اقتحمت قوات الاحتلال بلدة قباطية فجر اليوم، وأصيب 12 مواطناً بالرصاص الحي.";

  it("has all its words, however a name was heard", () => {
    expect(
      compareHeard(script, "اقتحمت قوات الاحتلال بلدة قباطيا فجر اليوم واصيب اثنا عشر مواطنا بالرصاص الحي"),
    ).toEqual({ missing: [], numbers: [] });
  });

  it("lacks words that were left out in a row", () => {
    expect(compareHeard(script, "اقتحمت قوات الاحتلال وأصيب اثنا عشر مواطناً بالرصاص الحي")).toEqual({
      missing: ["بلدة قباطية فجر اليوم"],
      numbers: [],
    });
  });

  it("has another number", () => {
    expect(
      compareHeard(script, "اقتحمت قوات الاحتلال بلدة قباطية فجر اليوم وأصيب عشرون مواطناً بالرصاص الحي")
        .numbers,
    ).toEqual(["12"]);
  });
});
