import type { BotConfig } from "../config.ts";
import { type Drive, DriveError, type DriveErrorCode, type DriveFile, type DriveLink } from "../drive.ts";
import type { Gathered } from "../messages.ts";
import { isGroup } from "../places.ts";
import type { JobRow, Store } from "../store/store.ts";

/** How long a montage waits for the next file before it counts as left: an hour. */
export const GATHERING_MS = 3_600_000;
/** A request that is no montage holds as many pictures and clips as an album does. */
export const MAX_MEDIA = 10;

/** What a request that still gathers keeps beside its row. */
export interface GatheringNotes {
  /**
   * "text": it was asked for its text, which begins it. "button": files and words go on
   * coming, and only the button begins it. "begun": the button was pressed while something
   * was still on its way; it begins when that is here.
   */
  kind: "text" | "button" | "begun";
  /** The editor wants a video of each clip. Nothing makes a montage of it any more. */
  apart?: boolean;
}

export const gatheringNotes = (job: Pick<JobRow, "pending">): GatheringNotes | undefined =>
  (job.pending as GatheringNotes | null) ?? undefined;

/** What has come for a request. */
export function gathered(store: Store, job: JobRow): Gathered {
  const media = store.listMedia(job.id);
  const of = (kind: string): number => media.filter((file) => file.kind === kind).length;
  return {
    jobId: job.id,
    clips: of("video"),
    pictures: of("image"),
    sounds: of("audio"),
    documents: store.listDocuments(job.id).length,
    text: job.editorText !== "",
    waits: ["button", "begun"].includes(gatheringNotes(job)?.kind ?? "") ? "button" : "text",
    ...(isGroup(job.chatId) ? { inGroup: true } : {}),
  };
}

/** Whether a montage has anything to show. */
export const hasFootage = (g: Pick<Gathered, "clips" | "pictures">): boolean => g.clips + g.pictures > 0;

/** Whether a montage could as well be a request with a video for each clip: what came is what an album holds. */
export function canBeApart(store: Store, job: JobRow): boolean {
  const media = store.listMedia(job.id);
  return (
    job.kind === "montage" &&
    media.length <= MAX_MEDIA &&
    media.filter((file) => file.kind === "video").length > 1 &&
    media.every((file) => file.kind !== "audio" && file.source === undefined) &&
    store.listDocuments(job.id).length === 0
  );
}

/** What came of reading links to Drive. */
export interface DriveOutcome {
  added: number;
  /** Files it has no use for. */
  others: number;
  /** Files that would have been too many, or too much. */
  left: number;
  /** Why a link could not be read. */
  troubles: DriveErrorCode[];
  /** A link led to nothing the bot can use. */
  empty: boolean;
  room: "ok" | "disk_guard" | "over_budget";
}

/** Records the files that links lead to in a montage, up to what it may hold. Nothing of them is fetched yet. */
export async function takeFromDrive(
  deps: {
    store: Store;
    drive: Drive;
    limits: BotConfig["montage"];
    admit(bytes: number): Promise<DriveOutcome["room"]>;
  },
  jobId: number,
  links: readonly DriveLink[],
  signal?: AbortSignal,
): Promise<DriveOutcome> {
  const { store, drive, limits } = deps;
  const outcome: DriveOutcome = { added: 0, others: 0, left: 0, troubles: [], empty: false, room: "ok" };
  for (const link of links) {
    let found: DriveFile[];
    try {
      const listing = await drive.list(link, signal);
      found = listing.files;
      outcome.others += listing.others;
      if (found.length === 0) outcome.empty = true;
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof DriveError)) throw error;
      outcome.troubles.push(error.code);
      continue;
    }
    const media = store.listMedia(jobId);
    const documents = store.listDocuments(jobId);
    const known = new Set([...media, ...documents].map((file) => file.source?.drive));
    let files = media.length;
    let words = documents.length;
    let bytes = media.reduce((sum, file) => sum + (file.bytes ?? 0), 0);
    const fits: DriveFile[] = [];
    for (const file of found) {
      if (known.has(file.id)) continue;
      // A document is words: it takes none of the places of the footage, and there are as many for documents.
      const isMedia = file.kind !== "text";
      const full = isMedia
        ? files >= limits.maxFiles || bytes + (file.bytes ?? 0) > limits.maxBytes
        : words >= limits.maxFiles;
      if (full) {
        outcome.left += 1;
        continue;
      }
      if (isMedia) files += 1;
      else words += 1;
      bytes += file.bytes ?? 0;
      fits.push(file);
    }
    if (fits.length === 0) continue;
    outcome.room = await deps.admit(bytes);
    if (outcome.room !== "ok") break;
    outcome.added += store.addSourced(
      jobId,
      fits.map((file) => ({
        kind: file.kind,
        fileName: file.name,
        mime: file.mime,
        bytes: file.bytes ?? null,
        source: {
          drive: file.id,
          ...(file.resourceKey === undefined ? {} : { resourceKey: file.resourceKey }),
          ...(file.md5 === undefined ? {} : { md5: file.md5 }),
        },
      })),
    );
  }
  return outcome;
}
