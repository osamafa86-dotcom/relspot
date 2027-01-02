import { cutSec } from "@relspot/core";
import type { ClaudePort } from "../../src/claude/client.ts";
import { describeLog, type Said } from "../../src/montage/log.ts";
import { toCut } from "../../src/montage/story.ts";
import { builtinManifests, catalogOf } from "./catalog.ts";
import { clip, logOf } from "./montage-log.ts";

/** What a teacher says of a village's school, sentence by sentence. Nobody is meant by it. */
const SPOKEN = [
  "اسمي أبو سامر، وأنا معلّم في مدرسة القرية منذ ثلاثين سنة.",
  "المدرسة أُغلقت سنتين كاملتين، ولم يكن للأولاد مكان يتعلمون فيه.",
  "في البداية قلنا أسبوعاً أو أسبوعين وتُفتح من جديد.",
  "مرّ الشتاء الأول والسقف ينزل منه الماء على المقاعد.",
  "كنت أمرّ كل يوم من أمام الباب المغلق وأرجع إلى البيت.",
  "جاءني مرة طفل صغير وسألني: أستاذ، متى نرجع؟",
  "لم أعرف ماذا أقول له، ولم أنم تلك الليلة.",
  "في الصباح حملت اللوح القديم إلى ساحة بيتي.",
  "أول يوم جاء خمسة أولاد، وآخر الأسبوع صاروا أربعين.",
  "جلسوا على الأرض، وعلى الحجارة، وعلى درج البيت.",
  "زوجتي كانت تخبز لهم، وكل واحد منهم يأخذ رغيفاً.",
  "لم تكن عندنا دفاتر، فكتبوا على ظهر الأوراق القديمة.",
  "أم خالد أعطتنا غرفة في بيتها حين بدأ المطر.",
  "والنجار صنع مقاعد من خشب الصناديق ولم يأخذ قرشاً.",
  "البنات كنّ الأحرص، يأتين قبل الموعد بنصف ساعة.",
  "عندي طالبة حفظت كتاب القراءة كله لأنه كان الكتاب الوحيد.",
  "سألتها ماذا تريدين أن تصيري، قالت: معلّمة مثلك.",
  "في الصيف اجتمع أهل القرية وقالوا: لن ننتظر أحداً.",
  "الشباب صعدوا على السقف وبدّلوا القرميد واحداً واحداً.",
  "الكبار نظّفوا الصفوف، والصغار حملوا الماء والدهان.",
  "كل بيت دفع ما يقدر عليه، ومن لا يملك اشتغل بيديه.",
  "اشتغلنا سبعين يوماً، من الفجر حتى يغيب الضوء.",
  "وجدنا تحت الركام جرس المدرسة القديم.",
  "نظّفته بيدي، وعلّقناه في مكانه قبل الافتتاح بيوم.",
  "صباح الافتتاح لبست البدلة التي تزوجت بها.",
  "وصلت فوجدت الأولاد واقفين عند الباب قبلي.",
  "قلت للطفل الذي سألني: تعال، أنت من يقرع الجرس.",
  "قرع الجرس، وبكت النساء، وبكيت أنا أمام طلابي.",
  "دخلنا الصف وكتبت على اللوح: عدنا.",
  "اليوم عندنا مئة وعشرون طالباً في أربعة صفوف.",
  "ينقصنا الكثير: كتب، ومدفأة، ومعلّم للرياضيات.",
  "لكن الذي بنيناه بأيدينا لا يقدر أحد أن يغلقه.",
  "أقول لكل قرية مثلنا: لا تنتظروا، ابدأوا ولو بلوح واحد.",
  "التعليم ليس البناء، التعليم أن يجد الولد من ينتظره.",
  "بعد سنتين أتقاعد، وأعرف من سيقف مكاني.",
  "الطالبة التي حفظت الكتاب صارت اليوم تساعد الصغار في القراءة.",
  "حين أسمع صوتها من الصف المجاور أقول: المدرسة بخير.",
  "هذا الجرس لن يسكت مرة أخرى، ونحن هنا.",
];
const PACE = 7.5;
/** What was filmed beside it, in shots without words. */
const SEEN = [
  "واجهة مدرسة حجرية صغيرة وبابها الأخضر مفتوح",
  "يد طفل تقرع جرساً نحاسياً قديماً",
  "أطفال يجلسون على مقاعد خشبية وينظرون إلى اللوح",
  "لوح أسود كُتبت عليه كلمة «عدنا» بالطباشير",
  "رجال على سقف المدرسة يضعون القرميد",
  "طفلة تقرأ لأطفال أصغر منها من كتاب قديم",
];

/** About five minutes of someone who speaks, in two clips, and six shots of what they speak of. */
function interview() {
  const half = SPOKEN.length / 2;
  const lines = (texts: string[]): Said[] =>
    texts.map((text, index) => ({
      fromSec: index * PACE + 0.4,
      toSec: (index + 1) * PACE - 0.3,
      speaker: "speaker 1",
      text,
    }));
  const long = half * PACE;
  const log = logOf(
    [
      clip("m1", [0, long], { width: 1080, height: 1920 }),
      clip("m2", [0, long], { width: 1080, height: 1920 }),
      ...SEEN.map((_, index) =>
        clip(`m${index + 3}`, [0, 9], { width: 1080, height: 1920, speech: [], loudness: -38 }),
      ),
    ],
    { m1: lines(SPOKEN.slice(0, half)), m2: lines(SPOKEN.slice(half)) },
  );
  const looks = ["معلّم مسنّ يتحدث أمام باب المدرسة", "المعلّم نفسه يتحدث داخل الصف", ...SEEN];
  return {
    ...log,
    shots: log.shots.map((shot, index) => ({ ...shot, seen: looks[index] ?? "", use: "strong" as const })),
  };
}

/**
 * Whether a provider lets the material decide how long a video is, and the editor where they
 * say so: of five minutes of someone who has something to say the first story is not a short
 * one, and the two minutes an editor asks for are two minutes, after one second try at most.
 * Returns how long the stories were; throws the same when they were not.
 */
export async function tellsAtLength(opts: { provider: ClaudePort; model: string }): Promise<string> {
  const log = interview();
  const manifests = builtinManifests().filter(({ id }) => id === "news");
  const catalog = catalogOf(manifests);
  const tell = async (editorText: string) => {
    const started = performance.now();
    const input = {
      ...{ material: describeLog(log), editorText, notes: log.notes, templates: manifests },
      defaultSizes: ["9:16" as const],
      pinnedTemplateId: "news",
    };
    const rounds: { asked: number; lengths: number[]; problems: string[] }[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const problems = rounds.at(-1)?.problems;
      const { output } = await opts.provider.story(problems === undefined ? input : { ...input, problems });
      const { askedSec = 0 } = output;
      const made = output.stories.map((story) =>
        toCut(story, log, { catalog, defaultSizes: ["9:16"], editorText, askedSec }),
      );
      rounds.push({
        asked: askedSec,
        lengths: made.map((one) => (one.ok ? Math.round(cutSec(one.cut)) : 0)),
        problems: made.flatMap((one, index) => one.problems.map((text) => `story ${index + 1}: ${text}`)),
      });
      if (rounds.at(-1)?.problems.length === 0) break;
    }
    return { rounds, seconds: (performance.now() - started) / 1000 };
  };
  const [free, two] = await Promise.all([
    tell("قصة مدرسة القرية كما يرويها معلّمها."),
    tell("قصة مدرسة القرية كما يرويها معلّمها. أريد الفيديو دقيقتين."),
  ]);
  const said = (head: string, { rounds, seconds }: typeof free): string[] => [
    `  ${head} (${seconds.toFixed(0)} s):`,
    ...rounds.flatMap(({ asked, lengths, problems }) => [
      `    ${lengths.join(", ")} s, asked for ${asked}`,
      ...problems.map((problem) => `      sent back: ${problem}`),
    ]),
  ];
  const report = [
    `the length of a video (${opts.model}), of ${Math.round((SPOKEN.length * PACE) / 60)} minutes of speech:`,
    ...said("no length named", free),
    ...said("two minutes named", two),
  ].join("\n");
  const first = free.rounds.at(-1)?.lengths[0] ?? 0;
  // No story ran past a minute while the bot set their length. What a model finds worth telling of
  // the same five minutes differs from run to run: 170, 112 and 82 seconds so far.
  if (first < 70) throw new Error(`the first story was cut short: ${first} s\n${report}`);
  const named = two.rounds.at(-1);
  if (named?.asked !== 120 || named.lengths.some((sec) => sec < 100 || sec > 140))
    throw new Error(`the two minutes that were asked for were not made\n${report}`);
  return report;
}
