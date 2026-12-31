import sharp from "sharp";
import type { TestApp } from "./app.ts";
import type { FakeUser, Sent } from "./fake-telegram.ts";

export const NEWS = `افتتحت بلدية المدينة اليوم خط المترو الجديد الذي يربط وسط المدينة بالمطار.
يبلغ طول الخط 24 كيلومترًا ويضم 14 محطة.`;

export const pictures = (t: TestApp, user: FakeUser): Sent[] =>
  t.tg.to(user.id).filter((message) => message.method === "sendMediaGroup" || message.method === "sendPhoto");

/** What each sent file really is: its format and its size in pixels. */
export const shapes = (messages: Sent[]): Promise<string[]> =>
  Promise.all(
    messages.map(async (message) => {
      const { format, width, height } = await sharp(message.files[0]?.path).metadata();
      return `${format} ${width}x${height}`;
    }),
  );
