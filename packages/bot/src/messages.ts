/**
 * Everything an editor or an admin reads, in one place. The button labels are fixed by the
 * design; the rest is wording.
 */

export const B = {
  go: "تنفيذ",
  otherTemplate: "قالب آخر",
  cancel: "إلغاء",
  approve: "اعتماد",
  edit: "تعديل",
  retry: "إعادة المحاولة",
  allow: "سماح",
  deny: "رفض",
  reopen: "إعادة فتح",
  remove: "إزالة",
  back: "رجوع",
} as const;

/** Who a message about a user is about. */
export interface Person {
  telegramId: number;
  name: string;
  username: string | null;
}

/** Button labels and list lines stay readable whatever a user called themselves. */
const short = (name: string, max = 32): string => {
  const clean = name.replace(/\s+/g, " ").trim() || "بلا اسم";
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

const person = (p: Person): string =>
  [short(p.name, 64), p.username ? `@${p.username}` : null, String(p.telegramId)].filter(Boolean).join(" · ");

const numbered = (people: Person[]): string => people.map((p, i) => `${i + 1}. ${person(p)}`).join("\n");

export const M = {
  // ----- permissions
  notAllowed: "عذراً، هذا البوت خاص بفريق النشر. وصل طلبك إلى المسؤول، وسأخبرك عند السماح لك.",
  denied: "عذراً، لم يُسمح لك باستخدام هذا البوت.",
  welcome: "أهلاً بك. سُمح لك باستخدام البوت.\nأرسل صورة ومعها نص الخبر لنبدأ، أو /help للشرح.",
  adminsOnly: "هذا للمسؤولين فقط.",
  alreadyDecided: "سبق البتّ في هذا.",
  adminsStay: "المسؤولون يُحدَّدون في إعداد السيرفر ولا يُزالون من هنا.",
  accessRequest: (p: Person): string =>
    `طلب استخدام البوت\nالاسم: ${short(p.name, 64)}\nالمعرّف: ${p.username ? `@${p.username}` : "—"}\nالرقم: ${p.telegramId}`,
  accessClosed: (p: Person, decision: "allow" | "deny", by: string): string =>
    `${M.accessRequest(p)}\n\n${decision === "allow" ? `✓ ${B.allow}` : `✗ ${B.deny}`} — ${short(by, 64)}`,
  removeButton: (name: string): string => `${B.remove}: ${short(name)}`,
  removed: (name: string): string => `أُزيل ${short(name)}.`,
  users: (lists: { allowed: Person[]; denied: Person[]; pending: number; hidden: number }): string => {
    const parts = [
      lists.allowed.length > 0
        ? `المصرّح لهم (${lists.allowed.length}):\n${numbered(lists.allowed)}`
        : "لا محررين مصرّح لهم بعد.",
    ];
    if (lists.denied.length > 0) {
      parts.push(
        `المرفوضون (${lists.denied.length}) — إزالة أحدهم تتيح له طلب الإذن من جديد:\n${numbered(lists.denied)}`,
      );
    }
    if (lists.hidden > 0) parts.push(`وآخرون (${lists.hidden}) لا تتسع لهم الرسالة.`);
    if (lists.pending > 0) parts.push(`طلبات تنتظر قرارك: ${lists.pending} (تجدها أدناه).`);
    parts.push("المسؤولون يُحدَّدون في إعداد السيرفر.");
    return parts.join("\n\n");
  },

  // ----- receiving a request
  sendText: (jobId: number): string => `استلمت المادة للطلب #${jobId}. أرسل نص الخبر الآن لأبدأ.`,
  sendMedia: "لا مادة تنتظر نصاً. أرسل الصورة ومعها نص الخبر، أو أرسل الصورة ثم النص بعدها.",
  tooMany: (max: number): string => `يتسع الطلب الواحد لـ ${max} صور، فلم تُضف هذه الصورة.`,
  lateMedia: (jobId: number): string =>
    `وصلت هذه الصورة بعد أن بدأ العمل على الطلب #${jobId}، فلم تُضف إليه. أرسلها مع نصها طلباً جديداً إن أردت.`,
  unsupportedKind: "هذا النوع من الملفات غير مدعوم. أرسل صورة (JPEG أو PNG أو WebP)، صورةً أو ملفاً.",
  videoLater: "الفيديو يُدعم في نسخة لاحقة. أرسل الآن صورة ومعها نص الخبر.",
  videoSkipped: (count: number): string =>
    `تجاوزتُ مقاطع الفيديو في الألبوم (${count}): الفيديو يُدعم في نسخة لاحقة.`,
  filesSkipped: (count: number): string => `تجاوزتُ ملفات في الألبوم ليست صوراً (${count}).`,
  unknownCommand: "أمر غير معروف. أرسل /help للشرح.",

  // ----- understanding and the proposal
  receiptWorking: (jobId: number): string => `استلمت الطلب #${jobId}. أعمل عليه…`,
  /** The first field is the template's main text: the words the design will carry. */
  proposal(p: {
    jobId: number;
    template: string;
    sizes: string[];
    slides: number;
    fields: { label: string; value: string }[];
  }): string {
    const head = [
      `استلمت الطلب #${p.jobId}`,
      `القالب المقترح: «${p.template}»`,
      `المقاسات: ${p.sizes.join(" و ")}`,
    ];
    if (p.slides > 1) head.push(p.slides === 2 ? "شريحتان" : `${p.slides} شرائح`);
    const lines = p.fields.map(
      (field, index) => `${field.label}${index === 0 ? " على التصميم" : ""}: «${short(field.value, 280)}»`,
    );
    return [head.join(" · "), ...lines].join("\n");
  },
  question: (jobId: number, question: string): string =>
    `الطلب #${jobId} · سؤال قبل أن أبدأ:\n${short(question, 1000)}\n\nأرسل الجواب في رسالة.`,
  chooseTemplate: (jobId: number): string => `الطلب #${jobId} · اختر القالب:`,
  cancelled: (jobId: number): string => `أُلغي الطلب #${jobId}.`,
  stale: "هذا الزر لم يعد صالحاً.",
  notYours: "هذا الطلب لزميل آخر.",
  claudeRefused: (jobId: number): string =>
    `الطلب #${jobId}: اعتذر Claude عن معالجة هذا النص. عدّل صياغته وأرسله مع الصورة من جديد.`,
  claudeUnavailable: (jobId: number): string =>
    `الطلب #${jobId}: تعذّر الوصول إلى Claude الآن. حاول بعد قليل.`,
  adminClaudeAuth:
    "تنبيه للمسؤولين: مفتاح Claude مرفوض (غير صالح أو بلا صلاحية). الطلبات متوقفة حتى يُصحَّح في إعداد السيرفر.",
  /** `index` counts the request's pictures from one, in the order they were sent. */
  mediaProblem(code: "corrupt" | "unsupported" | "too_large", index: number): string {
    switch (code) {
      case "corrupt":
        return `تعذّرت قراءة الصورة رقم ${index}: الملف تالف أو غير مكتمل. أرسلها من جديد مع النص.`;
      case "unsupported":
        return `الصورة رقم ${index} بصيغة غير مدعومة. أرسلها بصيغة JPEG أو PNG أو WebP مع النص.`;
      case "too_large":
        return `الصورة رقم ${index} أكبر مما يُعالَج. أرسل نسخة بأبعاد أصغر مع النص.`;
    }
  },
  tooBig: (jobId: number): string =>
    `الطلب #${jobId}: أحد الملفات أكبر مما يتيحه تيليجرام للتنزيل. أرسل نسخة أصغر مع النص.`,
  failed: {
    download: (jobId: number): string => `الطلب #${jobId}: تعذّر تنزيل الملفات من تيليجرام.`,
    understanding: (jobId: number): string => `الطلب #${jobId}: تعذّر تجهيز الاقتراح.`,
  },

  // ----- general
  help: [
    "أرسل صورة (أو ألبوماً حتى عشر صور) ومعها نص الخبر. أقترح قالباً ومقاسات، ثم أعرض معاينة، وبعد اعتمادك أرسل النسخة النهائية ملفات مع نص المنشور لكل منصة.",
    "• التعديل بالكلام العادي: ردّ على المعاينة بما تريد تغييره.\n• للحصول على أعلى جودة أرسل الصورة كملف.",
    "/templates — القوالب المتاحة\n/status — طلباتك الجارية\n/history — آخر طلباتك\n/cancel — إلغاء طلب جارٍ\n/users — المصرّح لهم (للمسؤولين)",
  ].join("\n\n"),
  unexpected: "حدث خطأ غير متوقع. حاول مرة أخرى، وإن تكرر فأخبر المسؤول.",
};
