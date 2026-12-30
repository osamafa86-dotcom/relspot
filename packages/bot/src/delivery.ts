import path from "node:path";
import type { JobResult } from "@relspot/renderer";
import { type Api, InputFile, InputMediaBuilder } from "grammy";
import { previewButtons } from "./cards.ts";
import { M } from "./messages.ts";
import type { JobRow } from "./store/store.ts";

/** Telegram takes at most this many pictures in one album. */
const ALBUM = 10;

const chunks = <T>(items: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

/**
 * Sends a job's preview pictures, in the order the renderer listed them (piece, then size).
 * One picture goes as a photo with the text and the buttons under it; several go as
 * albums of up to ten, followed by one message that carries the text and the buttons.
 * Gives the ids of the messages sent; the buttons are under the last one.
 */
export async function sendPreview(
  api: Api,
  job: JobRow,
  result: JobResult,
  opts: { dir: string; note?: string; lowRes: "none" | "photo" | "file" },
): Promise<number[]> {
  const notes = [
    ...(opts.note === undefined ? [] : [opts.note]),
    ...(opts.lowRes === "photo" ? [M.sendAsFile] : opts.lowRes === "file" ? [M.lowResFile] : []),
  ];
  const text = M.preview(job.id, notes);
  const buttons = previewButtons(job.id, job.specRev);
  const picture = (file: string): InputFile => new InputFile(path.join(opts.dir, file));

  const [only] = result.outputs;
  if (result.outputs.length === 1 && only !== undefined) {
    const sent = await api.sendPhoto(job.chatId, picture(only.file), {
      caption: text,
      reply_markup: buttons,
    });
    return [sent.message_id];
  }

  const pieces = [...new Set(result.outputs.map((output) => output.pieceId))];
  const label = (pieceId: string, size: string): string =>
    M.pictureLabel(size, pieces.length > 1 ? pieces.indexOf(pieceId) + 1 : undefined);
  const ids: number[] = [];
  for (const group of chunks(result.outputs, ALBUM)) {
    const [single] = group;
    if (group.length === 1 && single !== undefined) {
      const sent = await api.sendPhoto(job.chatId, picture(single.file), {
        caption: label(single.pieceId, single.size),
      });
      ids.push(sent.message_id);
      continue;
    }
    const sent = await api.sendMediaGroup(
      job.chatId,
      group.map((output) =>
        InputMediaBuilder.photo(picture(output.file), { caption: label(output.pieceId, output.size) }),
      ),
    );
    ids.push(...sent.map((message) => message.message_id));
  }
  const closing = await api.sendMessage(job.chatId, text, { reply_markup: buttons });
  ids.push(closing.message_id);
  return ids;
}
