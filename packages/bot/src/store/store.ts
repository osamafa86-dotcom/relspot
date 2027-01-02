import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { FileKind, SubtitleLook } from "@relspot/core";
import Database from "better-sqlite3";
import type { AiProvider, AiStep } from "../ai/steps.ts";
import type { ChatDone } from "../claude/prompts.ts";
import type { StoredFile } from "../design-files.ts";
import { FINISHED, type JobState, MOVES, QUEUED, type Stage } from "../job-states.ts";
import { plainName } from "../narration/pronounce.ts";
import { oneSpelling } from "../outlets/names.ts";
import { filesOf, type OutletProfile, outletProfileSchema, plainProfile } from "../outlets/profile.ts";
import type { OutletSession } from "../outlets/session.ts";
import { type Place, seatOf, type Where } from "../places.ts";
import { MIGRATIONS, SCHEMA, SCHEMA_VERSION, SEED } from "./schema.ts";

export interface UserRow {
  telegramId: number;
  name: string;
  username: string | null;
  role: "admin" | "editor";
  status: "pending" | "allowed" | "denied" | "removed";
}

export interface JobFailure {
  stage: Stage;
  code: string;
  detail: string;
}

export type JobKind = "post" | "montage";

/** What a request asks of language and subtitles. */
export interface Wish {
  /** The language its texts are written in. Null: the editor's own. */
  language: string | null;
  /** What is said in its clips is written under them. */
  subtitles: boolean;
  /** The look of them that was named. Null: the page's, or the usual one. */
  look: SubtitleLook | null;
  /** The clip and its subtitles alone, with nothing of a template's. */
  bare: boolean;
  /** Its words hold something to publish, beside what they ask of the work. */
  material: boolean;
}

/** A word of the glossary: what stands for it in one language. */
export interface TermRow {
  id: number;
  /** As the material writes it. */
  source: string;
  language: string;
  target: string;
  /** Only what an admin approved is used. */
  status: "proposed" | "approved";
  byId: number;
  /** The request whose correction it was learned from. */
  jobId: number | null;
  createdAt: number;
}

export interface JobRow {
  /** The request number the editor sees. */
  id: number;
  ownerId: number;
  chatId: number;
  /** The topic of the group it was asked for in. 0: none, or a private chat. */
  threadId: number;
  /** In a group, the message it began with: all that is said of it is a reply to that one. */
  replyTo: number | null;
  /** `montage`: one video is cut from all its files. */
  kind: JobKind;
  state: JobState;
  editorText: string;
  /** What Claude proposed, as stored JSON. Null until the request is understood. */
  draft: unknown | null;
  /** Grows by one each time the draft changes. A preview belongs to one revision. */
  specRev: number;
  /** Grows by one each time a finished job is opened again. */
  round: number;
  mediaGroupId: string | null;
  /** What the job is waiting for: a question, an edit instruction, where an edit came from. */
  pending: unknown | null;
  failure: JobFailure | null;
  receiptMessageId: number | null;
  statusMessageId: number | null;
  queuedAt: number | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  mediaDeletedAt: number | null;
  /** When the files of the job's last delivery went into the permanent archive. Null until then. */
  archivedAt: number | null;
  /** Disk space the job's folder takes. */
  bytes: number;
  /** The page it is made for, and the version of its identity it began with. Null until that is known. */
  outletId: number | null;
  outletVersion: number | null;
  /** What it asks of language and subtitles. Null until somebody has looked. */
  wish: Wish | null;
}

/** Where a file is that did not come through Telegram. */
export interface MediaSource {
  /** Its number in Google Drive. */
  drive: string;
  resourceKey?: string;
  md5?: string;
}

/** A voice a text can be read in. */
export interface VoiceRow {
  id: number;
  /** What the editors call it: «مراسل جنين». */
  name: string;
  /** Its id at the speech service. */
  voiceId: string;
  /** Whose voice it is agreed to being published with it. Until then it is for trials. */
  agreed: boolean;
  addedBy: number;
  addedAt: number;
}

/** What a template's signature is made of. */
export type SignatureKind = "sound" | "ground";

/** A file that goes with everything made in a template. Its content is asked for by itself. */
export interface SignatureRow {
  templateId: string;
  kind: SignatureKind;
  /** Its name in a job's input folder: another content has another name. */
  file: string;
  seconds: number;
  by: number;
  at: number;
}

/** How a name is said. */
export interface PronunciationRow {
  name: string;
  /** With its vowel marks, as somebody wrote it. Empty: it was given in the phonetic alphabet. */
  marked: string;
  ipa: string;
  /** Who wrote it. Null: it came with the bot. */
  byUser: number | null;
  at: number;
}

/** What a file is that the bot read aloud itself, and somebody approved. */
export interface NarrationOf {
  /** The voice, by its row, and what it was called. */
  voice: number;
  name: string;
  /** What is said in it, and when. */
  lines: { fromSec: number; toSec: number; text: string }[];
}

/** A file named by a link, as it is recorded before it is fetched. */
export interface SourcedFile {
  kind: FileKind | "text";
  fileName: string;
  mime: string | null;
  bytes: number | null;
  source: MediaSource;
}

export interface JobMediaRow {
  jobId: number;
  /** m1, m2… in message order. Stable once the job has left `collecting`. */
  mediaId: string;
  kind: FileKind;
  fileId: string;
  messageId: number;
  /** Name of the downloaded file inside the job's input folder. Null until downloaded. */
  file: string | null;
  fileName: string | null;
  mime: string | null;
  /** Sent as a document, so Telegram did not compress it. */
  sentAsFile: boolean;
  width: number | null;
  height: number | null;
  bytes: number | null;
  /** Of a file that came from elsewhere: its `fileId` is empty, and its number is below zero. */
  source?: MediaSource;
  /** Of an approved narration. */
  narration?: NarrationOf;
}

/** A document that came with a montage: what is written in it is material, and it is no media. */
export type DocumentRow = Pick<
  JobMediaRow,
  "jobId" | "messageId" | "fileId" | "fileName" | "mime" | "bytes"
> &
  Pick<Partial<JobMediaRow>, "source">;

export interface JobEvent {
  id: number;
  jobId: number;
  at: number;
  from: JobState | null;
  to: JobState;
  actor: string;
  note: string | null;
  data: unknown;
}

export type JobPatch = Partial<
  Pick<
    JobRow,
    | "kind"
    | "editorText"
    | "draft"
    | "specRev"
    | "round"
    | "pending"
    | "failure"
    | "receiptMessageId"
    | "statusMessageId"
    | "queuedAt"
    | "finishedAt"
    | "mediaDeletedAt"
    | "archivedAt"
    | "bytes"
    | "outletId"
    | "outletVersion"
    | "wish"
  >
> & {
  /** The files of the template written for this job. Null takes them away. */
  ownTemplate?: StoredFile[] | null;
  /** What the job had before the design it has now. Null forgets it. */
  designBefore?: DesignBefore | null;
};

/**
 * What a job had before the design it has now. It is kept until that design has been previewed
 * once: a design that cannot be drawn is given up, and the job is as it was.
 */
export interface DesignBefore {
  draft: unknown;
  /** Its own template then, or null when it was drawn with one of the team's. */
  files: StoredFile[] | null;
  /** Where the design was asked for: "proposal", "preview" or "render". */
  origin: string;
  /** "style" for a look of its own, "change" for a change to the design. */
  kind: string;
}

/** A template the team saved, as the database keeps it. */
export interface TeamTemplateRow {
  id: string;
  /** The name the team gave it. */
  name: string;
  files: StoredFile[];
  /** The job whose style it was. */
  jobId: number | null;
  savedBy: number;
  savedAt: number;
}

/**
 * "still": a picture of a preview whose clip is still being made. It becomes part of the
 * "preview" when that has arrived whole, which is when it can be approved.
 */
export type MessageRole = "receipt" | "question" | "still" | "preview" | "status" | "final";

/** What one request to a model used. Stored with the job it was made for. */
export interface StepUsage {
  step: AiStep;
  /** The model asked for. */
  model: string;
  /** The model that answered: it differs when a fallback served the request. */
  servedModel: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  stopReason: string;
  /** Who answered, and what it cost in dollars: null when the model's price is not known. */
  provider?: AiProvider;
  costUsd?: number | null;
}

/** Requests to the models, added up by who answered them. */
export interface SpentRow {
  provider: AiProvider | null;
  model: string;
  servedModel: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** In dollars. Null when it was not kept. */
  costUsd: number | null;
}

export interface Awaiting {
  /** An edit by words, an answer to a question, the description of a new style, a template's name. */
  kind: "edit" | "answer" | "style" | "name";
  jobId: number;
}

/** A group, or one topic of it, that an admin linked. */
export interface GroupRow extends Place {
  /** The template its requests are made in. Null: the bot chooses one for each. */
  templateId: string | null;
  title: string;
  /** The topic's name, where Telegram said it. */
  topic: string | null;
  linkedBy: number;
  linkedAt: number;
  /** The page its requests are for, when it is linked to one. */
  outletId?: number;
}

/** A page the team publishes on, in one version of its identity. */
export interface OutletRow {
  id: number;
  version: number;
  /** The identity that came with the bot. */
  builtin: boolean;
  profile: OutletProfile;
  /** The name of each of its files, and the number its bytes are kept under. */
  files: Record<string, string>;
  createdAt: number;
  /** When it was taken from the list. What was begun for it goes on. */
  deletedAt: number | null;
}

/** What one version of an outlet is written from: a file is given whole, or by the number it is kept under. */
export interface OutletVersionInput {
  profile: OutletProfile;
  files: Record<string, Buffer | string>;
  by: number | null;
}

type Row = Record<string, unknown>;

/** What a patch holds that is not a column of the job's row. */
type BesideTheRow = "ownTemplate" | "designBefore";

const PATCH_COLUMNS: Record<Exclude<keyof JobPatch, BesideTheRow>, { column: string; json: boolean }> = {
  kind: { column: "kind", json: false },
  editorText: { column: "editor_text", json: false },
  draft: { column: "draft", json: true },
  specRev: { column: "spec_rev", json: false },
  round: { column: "round", json: false },
  pending: { column: "pending", json: true },
  failure: { column: "failure", json: true },
  receiptMessageId: { column: "receipt_message_id", json: false },
  statusMessageId: { column: "status_message_id", json: false },
  queuedAt: { column: "queued_at", json: false },
  finishedAt: { column: "finished_at", json: false },
  mediaDeletedAt: { column: "media_deleted_at", json: false },
  archivedAt: { column: "archived_at", json: false },
  bytes: { column: "bytes", json: false },
  outletId: { column: "outlet_id", json: false },
  outletVersion: { column: "outlet_version", json: false },
  wish: { column: "wish", json: true },
};

const json = (value: unknown): string | null =>
  value === null || value === undefined ? null : JSON.stringify(value);
const parsed = (value: unknown): unknown => (typeof value === "string" ? JSON.parse(value) : null);
const marks = (count: number): string => Array.from({ length: count }, () => "?").join(", ");

const sourceOf = (row: Row): { source?: MediaSource } =>
  row.source === null ? {} : { source: parsed(row.source) as MediaSource };

function toJob(row: Row): JobRow {
  return {
    id: row.id as number,
    ownerId: row.owner_id as number,
    chatId: row.chat_id as number,
    threadId: row.thread_id as number,
    replyTo: row.reply_to as number | null,
    kind: row.kind as JobKind,
    state: row.state as JobState,
    editorText: row.editor_text as string,
    draft: parsed(row.draft),
    specRev: row.spec_rev as number,
    round: row.round as number,
    mediaGroupId: row.media_group_id as string | null,
    pending: parsed(row.pending),
    failure: parsed(row.failure) as JobFailure | null,
    receiptMessageId: row.receipt_message_id as number | null,
    statusMessageId: row.status_message_id as number | null,
    queuedAt: row.queued_at as number | null,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
    finishedAt: row.finished_at as number | null,
    mediaDeletedAt: row.media_deleted_at as number | null,
    archivedAt: row.archived_at as number | null,
    bytes: row.bytes as number,
    outletId: row.outlet_id as number | null,
    outletVersion: row.outlet_version as number | null,
    wish: parsed(row.wish) as Wish | null,
  };
}

function toTerm(row: Row): TermRow {
  return {
    id: row.id as number,
    source: row.source as string,
    language: row.language as string,
    target: row.target as string,
    status: row.status as TermRow["status"],
    byId: row.by_user as number,
    jobId: row.job_id as number | null,
    createdAt: row.created_at as number,
  };
}

function toTeamTemplate(row: Row): TeamTemplateRow {
  return {
    id: row.id as string,
    name: row.name as string,
    files: parsed(row.files) as StoredFile[],
    jobId: row.job_id as number | null,
    savedBy: row.saved_by as number,
    savedAt: row.saved_at as number,
  };
}

function toUser(row: Row): UserRow {
  return {
    telegramId: row.telegram_id as number,
    name: row.name as string,
    username: row.username as string | null,
    role: row.role as UserRow["role"],
    status: row.status as UserRow["status"],
  };
}

function toGroup(row: Row): GroupRow {
  return {
    chatId: row.chat_id as number,
    threadId: row.thread_id as number,
    templateId: row.template_id as string | null,
    title: row.title as string,
    topic: row.topic as string | null,
    linkedBy: row.linked_by as number,
    linkedAt: row.linked_at as number,
    ...(row.outlet_id === null ? {} : { outletId: row.outlet_id as number }),
  };
}

function toOutlet(row: Row): OutletRow {
  return {
    id: row.id as number,
    version: row.at_version as number,
    builtin: row.builtin === 1,
    // Read through its schema: a version written before a part was added has that part unset.
    profile: outletProfileSchema.parse(parsed(row.profile)) as OutletProfile,
    files: parsed(row.files) as Record<string, string>,
    createdAt: row.created_at as number,
    deletedAt: row.deleted_at as number | null,
  };
}

/** One turn of a conversation with the bot, as it is kept. */
export interface TurnRow extends Place {
  id: number;
  userId: number;
  at: number;
  /** A spoken message was written down by a program. */
  heard: "text" | "voice";
  said: string;
  /** Empty when the bot's own message said it all. */
  reply: string;
  /** What the bot was asked to do in the turn, and what became of each. */
  acts: ChatDone[];
  /** What each request to the provider used. */
  usage: StepUsage[];
}

/** Previews first, then the longest wait, then the lowest number. */
const QUEUE_ORDER = "(state = 'preview_queued') DESC, queued_at ASC, id ASC";

/** A database this version of the bot cannot read: written by a newer one, or with no way up to this one. */
export class StoreVersionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreVersionError";
  }
}

/**
 * Everything the bot must not forget: who may use it, every job and each of its moves,
 * what was sent and what Claude used. One SQLite file; every write is a single statement
 * or one transaction, so a crash leaves a job in exactly one state.
 */
export class Store {
  readonly #db: Database.Database;
  readonly #moveListeners = new Set<(jobId: number, state: JobState) => void>();

  /**
   * Opens the database file, creating it and its folder if needed. `":memory:"` keeps it in
   * memory. A database of an older version is brought up to this one first; one written by
   * a newer version is refused and left untouched. `opts` is for tests of exactly that.
   */
  constructor(file: string, opts: { version?: number; migrations?: Record<number, string> } = {}) {
    const version = opts.version ?? SCHEMA_VERSION;
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.#db = new Database(file);
    try {
      const found = this.#foundVersion();
      if (found !== undefined && found > version) {
        throw new StoreVersionError(
          `the database is at version ${found}; this version reads up to ${version}`,
        );
      }
      this.#db.pragma("journal_mode = WAL");
      this.#db.pragma("synchronous = NORMAL");
      this.#db.pragma("foreign_keys = ON");
      if (found !== undefined && found < version) {
        this.#migrate(found, version, opts.migrations ?? MIGRATIONS);
      }
      this.#db.exec(SCHEMA);
      if (found === undefined) {
        this.#db.exec(SEED);
        this.setMeta("schema_version", String(version));
      }
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  /** The version the file says it has. Undefined for a database nothing was written to yet. */
  #foundVersion(): number | undefined {
    const meta = this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
    if (meta === undefined) return undefined;
    const value = this.getMeta("schema_version");
    if (value === undefined) return undefined;
    const version = Number(value);
    if (!Number.isInteger(version) || version < 1) {
      throw new StoreVersionError(`the database names its version as "${value}", which is not one`);
    }
    return version;
  }

  /** Every step from `from` to `to`, or none of them. */
  #migrate(from: number, to: number, migrations: Record<number, string>): void {
    const steps: string[] = [];
    for (let at = from; at < to; at++) {
      const step = migrations[at];
      if (step === undefined) {
        throw new StoreVersionError(
          `the database is at version ${from}, and there is no way up from version ${at} to ${at + 1}`,
        );
      }
      steps.push(step);
    }
    this.#db.transaction(() => {
      for (const step of steps) this.#db.exec(step);
      this.setMeta("schema_version", String(to));
    })();
  }

  close(): void {
    this.#db.close();
  }

  /** Copies the whole database into `file` while it stays in use (SQLite's online backup). */
  async backup(file: string): Promise<void> {
    await this.#db.backup(file);
  }

  // ----- users

  getUser(id: number): UserRow | undefined {
    const row = this.#db.prepare("SELECT * FROM users WHERE telegram_id = ?").get(id) as Row | undefined;
    return row === undefined ? undefined : toUser(row);
  }

  /**
   * Records a user on first contact and keeps the name current after that. A new user is a
   * pending editor; `role: "admin"` (an id from the settings) is allowed at once.
   */
  upsertUser(u: { telegramId: number; name: string; username: string | null; role?: "admin" }): {
    user: UserRow;
    created: boolean;
  } {
    const admin = u.role === "admin";
    const created =
      this.#db
        .prepare(
          `INSERT INTO users (telegram_id, name, username, role, status)
           VALUES (?, ?, ?, ?, ?) ON CONFLICT (telegram_id) DO NOTHING`,
        )
        .run(u.telegramId, u.name, u.username, admin ? "admin" : "editor", admin ? "allowed" : "pending")
        .changes === 1;
    if (!created) {
      this.#db
        .prepare("UPDATE users SET name = ?, username = ? WHERE telegram_id = ?")
        .run(u.name, u.username, u.telegramId);
      if (admin) {
        this.#db
          .prepare("UPDATE users SET role = 'admin', status = 'allowed' WHERE telegram_id = ?")
          .run(u.telegramId);
      }
    }
    return { user: this.getUser(u.telegramId) as UserRow, created };
  }

  /** Changes a user's status. False when the user is unknown or already has that status. */
  setUserStatus(id: number, status: UserRow["status"], by: number, now: number): boolean {
    const result = this.#db
      .prepare(
        "UPDATE users SET status = ?, decided_by = ?, decided_at = ? WHERE telegram_id = ? AND status <> ?",
      )
      .run(status, by, now, id, status);
    return result.changes === 1;
  }

  listUsers(status?: UserRow["status"]): UserRow[] {
    const rows =
      status === undefined
        ? this.#db.prepare("SELECT * FROM users ORDER BY telegram_id").all()
        : this.#db.prepare("SELECT * FROM users WHERE status = ? ORDER BY telegram_id").all(status);
    return (rows as Row[]).map(toUser);
  }

  // ----- jobs

  /** Opens a job in `collecting` and logs its first event. */
  createJob(j: {
    ownerId: number;
    chatId: number;
    threadId?: number;
    replyTo?: number | null;
    mediaGroupId?: string;
    kind?: JobKind;
    now: number;
  }): JobRow {
    const create = this.#db.transaction((): number => {
      const id = this.#db
        .prepare(
          `INSERT INTO jobs (owner_id, chat_id, thread_id, reply_to, state, media_group_id, kind, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'collecting', ?, ?, ?, ?)`,
        )
        .run(
          j.ownerId,
          j.chatId,
          j.threadId ?? 0,
          j.replyTo ?? null,
          j.mediaGroupId ?? null,
          j.kind ?? "post",
          j.now,
          j.now,
        ).lastInsertRowid as number;
      this.#db
        .prepare(
          "INSERT INTO job_events (job_id, at, from_state, to_state, actor) VALUES (?, ?, NULL, 'collecting', ?)",
        )
        .run(id, j.now, `user:${j.ownerId}`);
      return id;
    });
    return this.getJob(create()) as JobRow;
  }

  /**
   * A request like this one, for the same person and place: its text, its kind and its files,
   * which are not fetched yet. Of Telegram's messages each brings one file to one request, so
   * these stand under numbers of their own, as files of a link do. It is `collecting`: whoever
   * asked for it sends it on.
   */
  copyRequest(id: number, now: number): JobRow {
    return this.#db
      .transaction((): JobRow => {
        const from = this.getJob(id);
        if (from === undefined) throw new Error(`there is no job ${id}`);
        const { ownerId, chatId, threadId, replyTo, kind, editorText } = from;
        const copy = this.createJob({ ownerId, chatId, threadId, replyTo, kind, now });
        this.patchJob(copy.id, { editorText }, now);
        const files = [
          ...this.listMedia(id),
          ...this.listDocuments(id).map((row) => ({
            ...row,
            kind: "text" as const,
            sentAsFile: true,
            width: null,
            height: null,
          })),
        ].sort((a, b) => a.messageId - b.messageId);
        let messageId = this.#lastUnsent(chatId);
        for (const file of files) {
          messageId += 1;
          this.addMedia({ ...file, jobId: copy.id, chatId, messageId, file: null });
        }
        return this.getJob(copy.id) as JobRow;
      })
      .immediate();
  }

  /** The highest number below zero a file of this chat has: no message of Telegram brought those. */
  #lastUnsent(chatId: number): number {
    const { last } = this.#db
      .prepare("SELECT MAX(message_id) AS last FROM job_media WHERE chat_id = ? AND message_id < 0")
      .get(chatId) as Row;
    return (last as number | null) ?? -1_000_000_000_000;
  }

  getJob(id: number): JobRow | undefined {
    const row = this.#db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as Row | undefined;
    return row === undefined ? undefined : toJob(row);
  }

  /**
   * Moves the job to `to` only if it is now in one of `from`, and logs the move in the same
   * transaction. Returns false when the job was somewhere else: someone got there first.
   * Entering a finished state stamps the finish time, leaving one clears it, and entering
   * the queue stamps the queue time unless the patch carries one.
   */
  moveJob(
    id: number,
    from: JobState | readonly JobState[],
    to: JobState,
    e: { actor: string; note?: string; data?: unknown; now: number },
    patch: JobPatch = {},
  ): boolean {
    const sources = typeof from === "string" ? [from] : [...from];
    for (const source of sources) {
      if (!MOVES[source].includes(to)) throw new Error(`A job cannot move from ${source} to ${to}`);
    }
    const full: JobPatch = { ...patch };
    if (full.finishedAt === undefined) full.finishedAt = FINISHED.includes(to) ? e.now : null;
    if (QUEUED.includes(to) && full.queuedAt === undefined) full.queuedAt = e.now;

    const move = this.#db.transaction((): boolean => {
      const current = this.#db.prepare("SELECT state FROM jobs WHERE id = ?").get(id) as Row | undefined;
      if (current === undefined || !sources.includes(current.state as JobState)) return false;
      const { assignments, values } = this.#assignments(full);
      this.#db
        .prepare(`UPDATE jobs SET state = ?, updated_at = ?${assignments} WHERE id = ?`)
        .run(to, e.now, ...values, id);
      this.#writeOwnTemplate(id, full.ownTemplate);
      this.#writeDesignBefore(id, full.designBefore);
      this.#db
        .prepare(
          "INSERT INTO job_events (job_id, at, from_state, to_state, actor, note, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(id, e.now, current.state, to, e.actor, e.note ?? null, json(e.data));
      return true;
    });
    const moved = move.immediate();
    if (moved) {
      for (const listener of [...this.#moveListeners]) {
        try {
          listener(id, to);
        } catch {
          // A listener's trouble is its own: the move is made and the others are told.
        }
      }
    }
    return moved;
  }

  /** Calls `listener` after every change of a job's state. Returns what stops it. */
  onMove(listener: (jobId: number, state: JobState) => void): () => void {
    this.#moveListeners.add(listener);
    return () => {
      this.#moveListeners.delete(listener);
    };
  }

  /** Changes fields of a job without moving it. */
  patchJob(id: number, patch: JobPatch, now: number): void {
    const { assignments, values } = this.#assignments(patch);
    this.#db
      .transaction(() => {
        this.#db.prepare(`UPDATE jobs SET updated_at = ?${assignments} WHERE id = ?`).run(now, ...values, id);
        this.#writeOwnTemplate(id, patch.ownTemplate);
        this.#writeDesignBefore(id, patch.designBefore);
      })
      .immediate();
  }

  /** The files of the template written for this job. Undefined when it has none. */
  ownTemplate(jobId: number): StoredFile[] | undefined {
    const row = this.#db.prepare("SELECT files FROM job_templates WHERE job_id = ?").get(jobId) as
      | Row
      | undefined;
    return row === undefined ? undefined : (parsed(row.files) as StoredFile[]);
  }

  /** Inside the transaction of the move or patch that carries it. Undefined leaves it as it is. */
  #writeOwnTemplate(jobId: number, files: StoredFile[] | null | undefined): void {
    if (files === undefined) return;
    if (files === null) {
      this.#db.prepare("DELETE FROM job_templates WHERE job_id = ?").run(jobId);
      return;
    }
    this.#db
      .prepare(
        `INSERT INTO job_templates (job_id, files) VALUES (?, ?)
         ON CONFLICT (job_id) DO UPDATE SET files = excluded.files`,
      )
      .run(jobId, JSON.stringify(files));
  }

  /** What the job had before the design it has now. Undefined when that design has been previewed, or there is none. */
  designBefore(jobId: number): DesignBefore | undefined {
    const row = this.#db.prepare("SELECT before FROM job_templates WHERE job_id = ?").get(jobId) as
      | Row
      | undefined;
    const before = row === undefined ? null : parsed(row.before);
    return before === null ? undefined : (before as DesignBefore);
  }

  /** Beside the job's own template, in the same transaction. Undefined leaves it as it is. */
  #writeDesignBefore(jobId: number, before: DesignBefore | null | undefined): void {
    if (before === undefined) return;
    this.#db
      .prepare("UPDATE job_templates SET before = ? WHERE job_id = ?")
      .run(before === null ? null : JSON.stringify(before), jobId);
  }

  #assignments(patch: JobPatch): { assignments: string; values: unknown[] } {
    let assignments = "";
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined || key === "ownTemplate" || key === "designBefore") continue;
      const target = PATCH_COLUMNS[key as Exclude<keyof JobPatch, BesideTheRow>];
      assignments += `, ${target.column} = ?`;
      values.push(target.json ? json(value) : value);
    }
    return { assignments, values };
  }

  /** The newest job of the person there that is still collecting its media or text. */
  findCollecting(where: Where): JobRow | undefined {
    const { chatId, threadId, userId } = seatOf(where);
    const row = this.#db
      .prepare(
        `SELECT * FROM jobs WHERE chat_id = ? AND thread_id = ? AND owner_id = ? AND state = 'collecting'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(chatId, threadId, userId) as Row | undefined;
    return row === undefined ? undefined : toJob(row);
  }

  /** The job an album belongs to, whatever state it is in. */
  findByMediaGroup(chatId: number, groupId: string): JobRow | undefined {
    const row = this.#db
      .prepare("SELECT * FROM jobs WHERE chat_id = ? AND media_group_id = ? ORDER BY id DESC LIMIT 1")
      .get(chatId, groupId) as Row | undefined;
    return row === undefined ? undefined : toJob(row);
  }

  /** Jobs, newest first. */
  listJobs(f: {
    ownerId?: number;
    /** A whole chat, with all its topics. */
    chatId?: number;
    place?: Place;
    states?: readonly JobState[];
    limit?: number;
  }): JobRow[] {
    if (f.states !== undefined && f.states.length === 0) return [];
    const where: string[] = [];
    const values: unknown[] = [];
    if (f.ownerId !== undefined) {
      where.push("owner_id = ?");
      values.push(f.ownerId);
    }
    if (f.chatId !== undefined) {
      where.push("chat_id = ?");
      values.push(f.chatId);
    }
    if (f.place !== undefined) {
      where.push("chat_id = ? AND thread_id = ?");
      values.push(f.place.chatId, f.place.threadId);
    }
    if (f.states !== undefined) {
      where.push(`state IN (${marks(f.states.length)})`);
      values.push(...f.states);
    }
    const sql = `SELECT * FROM jobs${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC${
      f.limit === undefined ? "" : " LIMIT ?"
    }`;
    if (f.limit !== undefined) values.push(f.limit);
    return (this.#db.prepare(sql).all(...values) as Row[]).map(toJob);
  }

  // ----- the disk

  /** Disk space the jobs' folders take, as recorded on the jobs. */
  usedBytes(): number {
    const row = this.#db.prepare("SELECT COALESCE(SUM(bytes), 0) AS total FROM jobs").get() as Row;
    return row.total as number;
  }

  /** Finished jobs that still have their media, the longest finished first. */
  finishedWithMedia(): JobRow[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM jobs WHERE state IN (${marks(FINISHED.length)}) AND media_deleted_at IS NULL
         ORDER BY finished_at, id`,
      )
      .all(...FINISHED) as Row[];
    return rows.map(toJob);
  }

  /**
   * Records that a finished job's media was deleted. False, and nothing is recorded, when
   * the job is not finished (it was opened again) or its media is already gone.
   */
  dropMedia(id: number, now: number): boolean {
    return this.#db
      .transaction((): boolean => {
        const done = this.#db
          .prepare(
            `UPDATE jobs SET media_deleted_at = ?, bytes = 0, updated_at = ?
             WHERE id = ? AND media_deleted_at IS NULL AND state IN (${marks(FINISHED.length)})`,
          )
          .run(now, now, id, ...FINISHED);
        // What was seen in the footage names files that are gone with it.
        if (done.changes === 1) this.#db.prepare("DELETE FROM job_footage WHERE job_id = ?").run(id);
        return done.changes === 1;
      })
      .immediate();
  }

  // ----- what is known of a montage's footage

  /** What was measured, heard and seen in a job's footage, and the stories offered from it. */
  footage(jobId: number): { log: unknown; stories: unknown | null } | undefined {
    const row = this.#db.prepare("SELECT log, stories FROM job_footage WHERE job_id = ?").get(jobId) as
      | Row
      | undefined;
    return row === undefined ? undefined : { log: parsed(row.log), stories: parsed(row.stories) };
  }

  /** Keeps what is given and leaves the rest as it is. The log comes first: stories are told from it. */
  setFootage(jobId: number, f: { log?: unknown; stories?: unknown | null }, now: number): void {
    this.#db
      .transaction(() => {
        const known = this.footage(jobId);
        const log = f.log ?? known?.log;
        if (log === undefined) throw new Error(`job ${jobId} has no log of its footage yet`);
        const stories = f.stories === undefined ? (known?.stories ?? null) : f.stories;
        this.#db
          .prepare(
            `INSERT INTO job_footage (job_id, log, stories, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT (job_id) DO UPDATE
             SET log = excluded.log, stories = excluded.stories, updated_at = excluded.updated_at`,
          )
          .run(jobId, json(log), json(stories), now);
      })
      .immediate();
  }

  // ----- narrations

  #toVoice(row: Row): VoiceRow {
    return {
      id: row.id as number,
      name: row.name as string,
      voiceId: row.voice_id as string,
      agreed: row.agreed === 1,
      addedBy: row.added_by as number,
      addedAt: row.added_at as number,
    };
  }

  /** What is kept for a template, or for every one. */
  signatures(templateId?: string): SignatureRow[] {
    const columns = "template_id, kind, file, seconds, by_user, at";
    const rows = this.#db
      .prepare(
        `SELECT ${columns} FROM signatures WHERE ? IS NULL OR template_id = ? ORDER BY template_id, kind DESC`,
      )
      .all(templateId ?? null, templateId ?? null) as Row[];
    return rows.map((row) => ({
      templateId: row.template_id as string,
      kind: row.kind as SignatureKind,
      file: row.file as string,
      seconds: row.seconds as number,
      by: row.by_user as number,
      at: row.at as number,
    }));
  }

  signatureBytes(templateId: string, kind: SignatureKind): Buffer | undefined {
    const row = this.#db
      .prepare("SELECT bytes FROM signatures WHERE template_id = ? AND kind = ?")
      .get(templateId, kind) as Row | undefined;
    return row?.bytes as Buffer | undefined;
  }

  /** Keeps a file for a template, in the place of the one it had. */
  setSignature(s: Omit<SignatureRow, "at"> & { bytes: Buffer }, now: number): void {
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO signatures (template_id, kind, file, seconds, bytes, by_user, at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(s.templateId, s.kind, s.file, s.seconds, s.bytes, s.by, now);
  }

  deleteSignature(templateId: string, kind: SignatureKind): boolean {
    return (
      this.#db.prepare("DELETE FROM signatures WHERE template_id = ? AND kind = ?").run(templateId, kind)
        .changes === 1
    );
  }

  /** The voices a text can be read in, the oldest first. */
  voices(): VoiceRow[] {
    return (this.#db.prepare("SELECT * FROM voices ORDER BY id").all() as Row[]).map(this.#toVoice);
  }

  voice(id: number): VoiceRow | undefined {
    const row = this.#db.prepare("SELECT * FROM voices WHERE id = ?").get(id) as Row | undefined;
    return row === undefined ? undefined : this.#toVoice(row);
  }

  /**
   * Keeps a voice under a name. A name that is there gets the new id. Another voice is
   * somebody else's: whether its owner agreed is asked anew.
   */
  setVoice(v: { name: string; voiceId: string; by: number }, now: number): VoiceRow {
    return this.#db
      .transaction((): VoiceRow => {
        const known = this.voices().find((voice) => plainName(voice.name) === plainName(v.name));
        if (known === undefined) {
          const { lastInsertRowid } = this.#db
            .prepare("INSERT INTO voices (name, voice_id, added_by, added_at) VALUES (?, ?, ?, ?)")
            .run(v.name, v.voiceId, v.by, now);
          return this.voice(Number(lastInsertRowid)) as VoiceRow;
        }
        this.#db
          .prepare(
            `UPDATE voices SET name = ?, agreed = CASE WHEN voice_id = ? THEN agreed ELSE 0 END, voice_id = ?
             WHERE id = ?`,
          )
          .run(v.name, v.voiceId, v.voiceId, known.id);
        return this.voice(known.id) as VoiceRow;
      })
      .immediate();
  }

  setVoiceAgreed(id: number, agreed: boolean): boolean {
    return (
      this.#db.prepare("UPDATE voices SET agreed = ? WHERE id = ?").run(agreed ? 1 : 0, id).changes === 1
    );
  }

  deleteVoice(id: number): boolean {
    return this.#db.prepare("DELETE FROM voices WHERE id = ?").run(id).changes === 1;
  }

  /** How names are said, by the alphabet. */
  pronunciations(): PronunciationRow[] {
    return (this.#db.prepare("SELECT * FROM pronunciations ORDER BY plain").all() as Row[]).map((row) => ({
      name: row.name as string,
      marked: row.marked as string,
      ipa: row.ipa as string,
      byUser: row.by_user as number | null,
      at: row.at as number,
    }));
  }

  /** Keeps how a name is said, in place of what was known of it. */
  setPronunciation(p: { name: string; marked: string; ipa: string; by: number }, now: number): void {
    this.#db
      .prepare(
        `INSERT INTO pronunciations (plain, name, marked, ipa, by_user, at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (plain) DO UPDATE SET
           name = excluded.name, marked = excluded.marked, ipa = excluded.ipa,
           by_user = excluded.by_user, at = excluded.at`,
      )
      .run(plainName(p.name), p.name, p.marked, p.ipa, p.by, now);
  }

  deletePronunciation(name: string): boolean {
    return this.#db.prepare("DELETE FROM pronunciations WHERE plain = ?").run(plainName(name)).changes === 1;
  }

  /** What is known of the narration of a request, as it was kept. */
  narration(jobId: number): unknown | undefined {
    const row = this.#db.prepare("SELECT data FROM job_narrations WHERE job_id = ?").get(jobId) as
      | Row
      | undefined;
    return row === undefined ? undefined : parsed(row.data);
  }

  setNarration(jobId: number, data: unknown, now: number): void {
    this.#db
      .prepare(
        `INSERT INTO job_narrations (job_id, data, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (job_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      )
      .run(jobId, json(data), now);
  }

  /** Takes the approved narration out of a request's material, before another takes its place. */
  dropNarration(jobId: number): void {
    this.#db.prepare("DELETE FROM job_media WHERE job_id = ? AND narration IS NOT NULL").run(jobId);
  }

  /** The requests that are still gathering and have a narration of their own. */
  narrated(): number[] {
    const rows = this.#db
      .prepare(
        `SELECT n.job_id FROM job_narrations n JOIN jobs j ON j.id = n.job_id
         WHERE j.state IN ('collecting', 'expired') ORDER BY n.job_id`,
      )
      .all() as Row[];
    return rows.map((row) => row.job_id as number);
  }

  // ----- the permanent archive

  /** Delivered jobs whose files are on the disk and not yet in the archive, the longest delivered first. */
  unarchived(): JobRow[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM jobs WHERE state = 'delivered' AND archived_at IS NULL AND media_deleted_at IS NULL
         ORDER BY finished_at, id`,
      )
      .all() as Row[];
    return rows.map(toJob);
  }

  /**
   * Records that the files of this round's delivery are in the archive. False, and nothing
   * is recorded, when the job has moved on since: it was opened again, or delivered anew.
   */
  markArchived(id: number, round: number, now: number): boolean {
    const done = this.#db
      .prepare(
        `UPDATE jobs SET archived_at = ?
         WHERE id = ? AND state = 'delivered' AND round = ? AND archived_at IS NULL`,
      )
      .run(now, id, round);
    return done.changes === 1;
  }

  /**
   * Records that a job's inputs are back on the disk, taking this many bytes. False, and
   * nothing is recorded, when its media was not gone.
   */
  restoreMedia(id: number, bytes: number, now: number): boolean {
    const done = this.#db
      .prepare(
        `UPDATE jobs SET media_deleted_at = NULL, bytes = ?, updated_at = ?
         WHERE id = ? AND media_deleted_at IS NOT NULL`,
      )
      .run(bytes, now, id);
    return done.changes === 1;
  }

  // ----- the render queue: derived from the jobs' states, so it survives a restart

  /** The job to render next: previews before finals, the longest wait first within each. */
  nextQueued(): JobRow | undefined {
    const row = this.#db
      .prepare(
        `SELECT * FROM jobs WHERE state IN ('preview_queued', 'final_queued') ORDER BY ${QUEUE_ORDER} LIMIT 1`,
      )
      .get() as Row | undefined;
    return row === undefined ? undefined : toJob(row);
  }

  /** How many queued jobs will be taken before this one. */
  queuedAhead(id: number): number {
    const order = (
      this.#db
        .prepare(
          `SELECT id FROM jobs WHERE state IN ('preview_queued', 'final_queued') ORDER BY ${QUEUE_ORDER}`,
        )
        .all() as Row[]
    ).map((row) => row.id as number);
    const place = order.indexOf(id);
    return place === -1 ? order.length : place;
  }

  /** Writes into the log of a job what was done to it where it stands. */
  noteJob(id: number, e: { actor: string; now: number; note: string; data?: unknown }): void {
    this.#db
      .prepare(
        `INSERT INTO job_events (job_id, at, from_state, to_state, actor, note, data)
         SELECT id, ?, state, state, ?, ?, ? FROM jobs WHERE id = ?`,
      )
      .run(e.now, e.actor, e.note, json(e.data), id);
  }

  events(jobId: number): JobEvent[] {
    const rows = this.#db
      .prepare("SELECT * FROM job_events WHERE job_id = ? ORDER BY id")
      .all(jobId) as Row[];
    return rows.map((row) => ({
      id: row.id as number,
      jobId: row.job_id as number,
      at: row.at as number,
      from: row.from_state as JobState | null,
      to: row.to_state as JobState,
      actor: row.actor as string,
      note: row.note as string | null,
      data: parsed(row.data),
    }));
  }

  // ----- media

  /** Records one media of a job. False when that Telegram message is already recorded. */
  addMedia(m: Omit<JobMediaRow, "mediaId" | "kind"> & { chatId: number; kind: FileKind | "text" }): boolean {
    const result = this.#db
      .prepare(
        `INSERT INTO job_media
           (chat_id, message_id, job_id, kind, file_id, file, file_name, mime, sent_as_file, width, height, bytes,
            source, narration)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (chat_id, message_id) DO NOTHING`,
      )
      .run(
        m.chatId,
        m.messageId,
        m.jobId,
        m.kind,
        m.fileId,
        m.file,
        m.fileName,
        m.mime,
        m.sentAsFile ? 1 : 0,
        m.width,
        m.height,
        m.bytes,
        json(m.source),
        json(m.narration),
      );
    return result.changes === 1;
  }

  /**
   * Records files that a link led to, in this order. Those the job has already are left out.
   * Gives how many are new. No message brought them: they get numbers below zero, far from
   * any of Telegram's, each higher than the one before.
   */
  addSourced(jobId: number, files: readonly SourcedFile[]): number {
    return this.#db
      .transaction((): number => {
        const chatId = this.getJob(jobId)?.chatId;
        if (chatId === undefined) return 0;
        const known = new Set(
          [...this.listMedia(jobId), ...this.listDocuments(jobId)].map((m) => m.source?.drive),
        );
        let messageId = this.#lastUnsent(chatId);
        let added = 0;
        for (const file of files) {
          if (known.has(file.source.drive)) continue;
          known.add(file.source.drive);
          messageId += 1;
          this.addMedia({
            ...file,
            jobId,
            chatId,
            messageId,
            fileId: "",
            file: null,
            sentAsFile: true,
            width: null,
            height: null,
          });
          added += 1;
        }
        return added;
      })
      .immediate();
  }

  /** The job that holds the media of this Telegram message, if any does. */
  jobOfMedia(chatId: number, messageId: number): number | undefined {
    const row = this.#db
      .prepare("SELECT job_id FROM job_media WHERE chat_id = ? AND message_id = ?")
      .get(chatId, messageId) as Row | undefined;
    return row?.job_id as number | undefined;
  }

  /** Records where a media's file landed, and its size when the caller learned it. */
  setMediaFile(
    jobId: number,
    mediaId: string,
    f: { file: string; width?: number; height?: number; bytes?: number },
  ): void {
    const target = this.listMedia(jobId).find((m) => m.mediaId === mediaId);
    if (target === undefined) throw new Error(`Job ${jobId} has no media ${mediaId}`);
    this.#db
      .prepare(
        `UPDATE job_media SET file = ?, width = COALESCE(?, width), height = COALESCE(?, height),
           bytes = COALESCE(?, bytes) WHERE job_id = ? AND message_id = ?`,
      )
      .run(f.file, f.width ?? null, f.height ?? null, f.bytes ?? null, jobId, target.messageId);
  }

  /** The documents that came with a montage, in message order. */
  listDocuments(jobId: number): DocumentRow[] {
    const rows = this.#db
      .prepare("SELECT * FROM job_media WHERE job_id = ? AND kind = 'text' ORDER BY message_id")
      .all(jobId) as Row[];
    return rows.map((row) => ({
      jobId: row.job_id as number,
      messageId: row.message_id as number,
      fileId: row.file_id as string,
      fileName: row.file_name as string | null,
      mime: row.mime as string | null,
      bytes: row.bytes as number | null,
      ...sourceOf(row),
    }));
  }

  /** A job's media in message order, which is the order the editor sent them in. */
  listMedia(jobId: number): JobMediaRow[] {
    const rows = this.#db
      .prepare("SELECT * FROM job_media WHERE job_id = ? AND kind <> 'text' ORDER BY message_id")
      .all(jobId) as Row[];
    return rows.map((row, index) => ({
      jobId: row.job_id as number,
      mediaId: `m${index + 1}`,
      kind: row.kind as FileKind,
      fileId: row.file_id as string,
      messageId: row.message_id as number,
      file: row.file as string | null,
      fileName: row.file_name as string | null,
      mime: row.mime as string | null,
      sentAsFile: row.sent_as_file === 1,
      width: row.width as number | null,
      height: row.height as number | null,
      bytes: row.bytes as number | null,
      ...sourceOf(row),
      ...(row.narration === null ? {} : { narration: parsed(row.narration) as NarrationOf }),
    }));
  }

  // ----- messages the bot sent for a job

  /** Remembers which job a message belongs to, so a reply or a button on it finds the job. */
  linkMessage(chatId: number, messageId: number, jobId: number, role: MessageRole, rev: number): void {
    this.#db
      .prepare(
        `INSERT INTO job_messages (chat_id, message_id, job_id, role, rev)
         VALUES (COALESCE((SELECT chat_id FROM jobs WHERE id = ? AND chat_id < 0), ?), ?, ?, ?, ?)
         ON CONFLICT (chat_id, message_id) DO UPDATE SET job_id = excluded.job_id, role = excluded.role, rev = excluded.rev`,
      )
      .run(jobId, chatId, messageId, jobId, role, rev);
  }

  jobOfMessage(
    chatId: number,
    messageId: number,
  ): { jobId: number; role: MessageRole; rev: number } | undefined {
    const row = this.#db
      .prepare("SELECT job_id, role, rev FROM job_messages WHERE chat_id = ? AND message_id = ?")
      .get(chatId, messageId) as Row | undefined;
    if (row === undefined) return undefined;
    return { jobId: row.job_id as number, role: row.role as MessageRole, rev: row.rev as number };
  }

  messagesOf(jobId: number, role: MessageRole): { messageId: number; rev: number }[] {
    const rows = this.#db
      .prepare("SELECT message_id, rev FROM job_messages WHERE job_id = ? AND role = ? ORDER BY message_id")
      .all(jobId, role) as Row[];
    return rows.map((row) => ({ messageId: row.message_id as number, rev: row.rev as number }));
  }

  // ----- Claude usage

  addUsage(jobId: number, u: StepUsage, now: number): void {
    this.#db
      .prepare(
        `INSERT INTO claude_usage (job_id, at, step, model, served_model, input_tokens, output_tokens,
           cache_read_tokens, cache_write_tokens, stop_reason, provider, cost_usd)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        jobId,
        now,
        u.step,
        u.model,
        u.servedModel,
        u.inputTokens,
        u.outputTokens,
        u.cacheReadTokens,
        u.cacheWriteTokens,
        u.stopReason,
        u.provider ?? null,
        u.costUsd ?? null,
      );
  }

  /**
   * What the models were used for since this moment, for requests and in conversations,
   * added up by who answered. Requests whose cost was not kept stand on lines of their own.
   */
  usageSince(at: number): SpentRow[] {
    const rows = this.#db
      .prepare(
        `WITH used AS (
           SELECT provider, model, served_model, input_tokens, output_tokens, cache_read_tokens,
             cache_write_tokens, cost_usd FROM claude_usage WHERE at >= @at
           UNION ALL
           SELECT u.value ->> 'provider', u.value ->> 'model', u.value ->> 'servedModel',
             u.value ->> 'inputTokens', u.value ->> 'outputTokens', u.value ->> 'cacheReadTokens',
             u.value ->> 'cacheWriteTokens', u.value ->> 'costUsd'
           FROM (SELECT at, usage FROM chat_turns UNION ALL SELECT at, usage FROM outlet_usage) AS turns,
             json_each(turns.usage) AS u WHERE turns.at >= @at
         )
         SELECT provider, model, served_model, COUNT(*) AS requests, SUM(input_tokens) AS input_tokens,
           SUM(output_tokens) AS output_tokens, SUM(cache_read_tokens) AS cache_read_tokens,
           SUM(cache_write_tokens) AS cache_write_tokens, SUM(cost_usd) AS cost_usd
         FROM used GROUP BY provider, model, served_model, cost_usd IS NULL`,
      )
      .all({ at }) as Row[];
    return rows.map((row) => ({
      provider: row.provider as AiProvider | null,
      model: row.model as string,
      servedModel: row.served_model as string,
      requests: row.requests as number,
      inputTokens: row.input_tokens as number,
      outputTokens: row.output_tokens as number,
      cacheReadTokens: row.cache_read_tokens as number,
      cacheWriteTokens: row.cache_write_tokens as number,
      costUsd: row.cost_usd as number | null,
    }));
  }

  usageOf(jobId: number): StepUsage[] {
    const rows = this.#db
      .prepare("SELECT * FROM claude_usage WHERE job_id = ? ORDER BY id")
      .all(jobId) as Row[];
    return rows.map((row) => ({
      step: row.step as AiStep,
      model: row.model as string,
      servedModel: row.served_model as string,
      inputTokens: row.input_tokens as number,
      outputTokens: row.output_tokens as number,
      cacheReadTokens: row.cache_read_tokens as number,
      cacheWriteTokens: row.cache_write_tokens as number,
      stopReason: row.stop_reason as string,
      ...(row.provider === null ? {} : { provider: row.provider as AiProvider }),
      ...(row.cost_usd === null ? {} : { costUsd: row.cost_usd as number }),
    }));
  }

  // ----- conversations

  addTurn(turn: Omit<TurnRow, "id" | "threadId"> & { threadId?: number }): number {
    const { lastInsertRowid } = this.#db
      .prepare(
        `INSERT INTO chat_turns (chat_id, thread_id, user_id, at, heard, said, reply, acts, usage)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        turn.chatId,
        turn.threadId ?? 0,
        turn.userId,
        turn.at,
        turn.heard,
        turn.said,
        turn.reply,
        JSON.stringify(turn.acts),
        JSON.stringify(turn.usage),
      );
    return Number(lastInsertRowid);
  }

  /** The place's last `limit` turns, whoever spoke, oldest first. A number is a private chat. */
  turns(place: number | Place, limit: number): TurnRow[] {
    const { chatId, threadId } = typeof place === "number" ? seatOf(place) : place;
    const rows = this.#db
      .prepare("SELECT * FROM chat_turns WHERE chat_id = ? AND thread_id = ? ORDER BY id DESC LIMIT ?")
      .all(chatId, threadId, Math.max(0, limit)) as Row[];
    return rows.reverse().map((row) => ({
      id: row.id as number,
      chatId: row.chat_id as number,
      threadId: row.thread_id as number,
      userId: row.user_id as number,
      at: row.at as number,
      heard: row.heard as TurnRow["heard"],
      said: row.said as string,
      reply: row.reply as string,
      acts: JSON.parse(row.acts as string) as ChatDone[],
      usage: JSON.parse(row.usage as string) as StepUsage[],
    }));
  }

  /** Removes the turns before this time. Gives how many went. */
  dropTurnsBefore(at: number): number {
    return this.#db.prepare("DELETE FROM chat_turns WHERE at < ?").run(at).changes;
  }

  // ----- deliveries

  /** Remembers that one piece of a delivery arrived. Marking the same key again changes nothing. */
  markDelivered(jobId: number, round: number, key: string, messageId: number, now: number): void {
    this.#db
      .prepare(
        `INSERT INTO deliveries (job_id, round, key, message_id, at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (job_id, round, key) DO NOTHING`,
      )
      .run(jobId, round, key, messageId, now);
  }

  deliveredKeys(jobId: number, round: number): string[] {
    const rows = this.#db
      .prepare("SELECT key FROM deliveries WHERE job_id = ? AND round = ? ORDER BY rowid")
      .all(jobId, round) as Row[];
    return rows.map((row) => row.key as string);
  }

  // ----- the team's saved templates

  /** Every saved template, the oldest first. */
  teamTemplates(): TeamTemplateRow[] {
    const rows = this.#db.prepare("SELECT * FROM templates ORDER BY saved_at, rowid").all() as Row[];
    return rows.map(toTeamTemplate);
  }

  teamTemplate(id: string): TeamTemplateRow | undefined {
    const row = this.#db.prepare("SELECT * FROM templates WHERE id = ?").get(id) as Row | undefined;
    return row === undefined ? undefined : toTeamTemplate(row);
  }

  /** False when the id is taken: the one saved first stays. */
  saveTeamTemplate(t: TeamTemplateRow): boolean {
    const result = this.#db
      .prepare(
        `INSERT INTO templates (id, name, files, job_id, saved_by, saved_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
      )
      .run(t.id, t.name, JSON.stringify(t.files), t.jobId, t.savedBy, t.savedAt);
    return result.changes === 1;
  }

  /** False when there was none of that id. */
  deleteTeamTemplate(id: string): boolean {
    return this.#db.prepare("DELETE FROM templates WHERE id = ?").run(id).changes === 1;
  }

  /**
   * How many unfinished jobs are made in the template: their draft names it, or they are
   * being understood again with it chosen.
   */
  jobsUsingTemplate(id: string): number {
    const row = this.#db
      .prepare(
        `SELECT COUNT(*) AS n FROM jobs
         WHERE state NOT IN (${marks(FINISHED.length)})
           AND (json_extract(draft, '$.templateId') = ? OR json_extract(pending, '$.pinnedTemplateId') = ?)`,
      )
      .get(...FINISHED, id, id) as Row;
    return row.n as number;
  }

  // ----- outlets: the pages the team publishes on

  /** Those requests can be made for: the built-in first, then by name. */
  outlets(): OutletRow[] {
    const rows = this.#db
      .prepare(
        `SELECT o.*, v.version AS at_version, v.profile, v.files FROM outlets o
         JOIN outlet_versions v ON v.outlet_id = o.id AND v.version = o.version
         WHERE o.deleted_at IS NULL`,
      )
      .all() as Row[];
    return rows
      .map(toOutlet)
      .sort(
        (a, b) =>
          Number(b.builtin) - Number(a.builtin) ||
          a.profile.name.localeCompare(b.profile.name, "ar") ||
          a.id - b.id,
      );
  }

  /** One outlet as it is now, or in the version asked for. Also of one that was deleted. */
  outlet(id: number, version?: number): OutletRow | undefined {
    const row = this.#db
      .prepare(
        `SELECT o.*, v.version AS at_version, v.profile, v.files FROM outlets o
         JOIN outlet_versions v ON v.outlet_id = o.id AND v.version = COALESCE(?, o.version)
         WHERE o.id = ?`,
      )
      .get(version ?? null, id) as Row | undefined;
    return row === undefined ? undefined : toOutlet(row);
  }

  addOutlet(o: OutletVersionInput & { builtin?: boolean }, now: number): OutletRow {
    const add = this.#db.transaction((): number => {
      const id = this.#db
        .prepare("INSERT INTO outlets (builtin, version, created_at) VALUES (?, 1, ?)")
        .run(o.builtin ? 1 : 0, now).lastInsertRowid as number;
      this.#writeOutletVersion(id, 1, o, now);
      return id;
    });
    return this.outlet(add.immediate()) as OutletRow;
  }

  /** Writes a new version of it. The requests that began with an older one keep that one. */
  changeOutlet(id: number, o: OutletVersionInput, now: number): OutletRow {
    this.#db
      .transaction(() => {
        const row = this.#db.prepare("SELECT version FROM outlets WHERE id = ?").get(id) as Row | undefined;
        if (row === undefined) throw new Error(`there is no outlet ${id}`);
        const version = (row.version as number) + 1;
        this.#writeOutletVersion(id, version, o, now);
        this.#db.prepare("UPDATE outlets SET version = ? WHERE id = ?").run(version, id);
      })
      .immediate();
    return this.outlet(id) as OutletRow;
  }

  #writeOutletVersion(id: number, version: number, o: OutletVersionInput, now: number): void {
    const files: Record<string, string> = {};
    for (const name of filesOf(o.profile)) {
      const given = o.files[name];
      if (given === undefined) throw new Error(`the outlet names the file "${name}", which it was not given`);
      const sha = typeof given === "string" ? given : createHash("sha256").update(given).digest("hex");
      if (typeof given !== "string") {
        this.#db
          .prepare("INSERT INTO outlet_files (sha256, bytes) VALUES (?, ?) ON CONFLICT (sha256) DO NOTHING")
          .run(sha, given);
      } else if (this.outletFile(sha) === undefined) {
        throw new Error(`the file "${name}" of the outlet is not kept`);
      }
      files[name] = sha;
    }
    this.#db
      .prepare(
        "INSERT INTO outlet_versions (outlet_id, version, profile, files, by_user, at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(id, version, JSON.stringify(o.profile), JSON.stringify(files), o.by, now);
  }

  /** Takes it from the list. False when it was gone already, or is the last one. */
  deleteOutlet(id: number, now: number): boolean {
    return (
      this.#db
        .prepare(
          `UPDATE outlets SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL
             AND (SELECT COUNT(*) FROM outlets WHERE deleted_at IS NULL) > 1`,
        )
        .run(now, id).changes === 1
    );
  }

  outletFile(sha: string): Buffer | undefined {
    const row = this.#db.prepare("SELECT bytes FROM outlet_files WHERE sha256 = ?").get(sha) as
      | Row
      | undefined;
    return row?.bytes as Buffer | undefined;
  }

  /** What an admin is gathering for a page. */
  outletSession(userId: number): OutletSession | undefined {
    const row = this.#db.prepare("SELECT * FROM outlet_sessions WHERE user_id = ?").get(userId) as
      | Row
      | undefined;
    return row === undefined
      ? undefined
      : { ...(JSON.parse(row.data as string) as OutletSession), updatedAt: row.updated_at as number };
  }

  saveOutletSession(userId: number, session: OutletSession): void {
    this.#db
      .prepare(
        `INSERT INTO outlet_sessions (user_id, data, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      )
      .run(userId, JSON.stringify(session), session.updatedAt);
  }

  dropOutletSession(userId: number): void {
    this.#db.prepare("DELETE FROM outlet_sessions WHERE user_id = ?").run(userId);
  }

  /** Who is gathering something for a page. */
  outletSessionsOpen(): number[] {
    const rows = this.#db.prepare("SELECT user_id FROM outlet_sessions ORDER BY user_id").all() as Row[];
    return rows.map((row) => row.user_id as number);
  }

  /** What asking a model for a page's identity used: it belongs to no request. */
  addOutletUsage(userId: number, usage: StepUsage[], now: number): void {
    if (usage.length === 0) return;
    this.#db
      .prepare("INSERT INTO outlet_usage (user_id, at, usage) VALUES (?, ?, ?)")
      .run(userId, now, JSON.stringify(usage));
  }

  /**
   * Makes an outlet of the identity the bot came with, once: it can be changed like any other,
   * and one that was deleted stays away.
   */
  ensureBuiltinOutlet(name: string, now: number): void {
    const there = this.#db.prepare("SELECT 1 FROM outlets WHERE builtin = 1").get();
    if (there === undefined)
      this.addOutlet({ profile: plainProfile(name), files: {}, builtin: true, by: null }, now);
  }

  // ----- the glossary

  /** Its words, in the order they were added. */
  terms(of: { language?: string; status?: TermRow["status"] } = {}): TermRow[] {
    const rows = this.#db.prepare("SELECT * FROM terms ORDER BY id").all() as Row[];
    return rows
      .map(toTerm)
      .filter(
        (term) =>
          (of.language === undefined || term.language === of.language) &&
          (of.status === undefined || term.status === of.status),
      );
  }

  term(id: number): TermRow | undefined {
    const row = this.#db.prepare("SELECT * FROM terms WHERE id = ?").get(id) as Row | undefined;
    return row === undefined ? undefined : toTerm(row);
  }

  /**
   * Adds a word, or gives back the one that says the same already. An approved word takes the
   * place of whatever stood for the same one in its language.
   */
  addTerm(t: Omit<TermRow, "id" | "createdAt">, now: number): TermRow {
    return this.#db
      .transaction((): TermRow => {
        const spelled = oneSpelling(t.source);
        const same = this.terms({ language: t.language }).find(
          (one) =>
            oneSpelling(one.source) === spelled &&
            one.target === t.target &&
            (one.status === "approved" || t.status === "proposed"),
        );
        if (same !== undefined) return same;
        const id = this.#db
          .prepare(
            `INSERT INTO terms (source, spelled, language, target, status, by_user, job_id, created_at)
             VALUES (?, ?, ?, ?, 'proposed', ?, ?, ?)`,
          )
          .run(t.source, spelled, t.language, t.target, t.byId, t.jobId, now).lastInsertRowid as number;
        if (t.status === "approved") this.approveTerm(id);
        return this.term(id) as TermRow;
      })
      .immediate();
  }

  /** False when it is gone, or was approved already. */
  approveTerm(id: number): boolean {
    const approve = this.#db.transaction((): boolean => {
      const done = this.#db
        .prepare("UPDATE terms SET status = 'approved' WHERE id = ? AND status = 'proposed'")
        .run(id);
      if (done.changes === 0) return false;
      this.#db
        .prepare(
          `DELETE FROM terms WHERE id <> @id
             AND (language, spelled) = (SELECT language, spelled FROM terms WHERE id = @id)
             AND (status = 'approved' OR target = (SELECT target FROM terms WHERE id = @id))`,
        )
        .run({ id });
      return true;
    });
    return approve();
  }

  /** False when it was gone already. */
  removeTerm(id: number): boolean {
    return this.#db.prepare("DELETE FROM terms WHERE id = ?").run(id).changes === 1;
  }

  // ----- what a person's next text is for

  setAwaiting(where: Where, a: Awaiting | null, now = 0): void {
    const { chatId, threadId, userId } = seatOf(where);
    if (a === null) {
      this.#db
        .prepare("DELETE FROM chat_waits WHERE chat_id = ? AND thread_id = ? AND user_id = ?")
        .run(chatId, threadId, userId);
      return;
    }
    this.#db
      .prepare(
        `INSERT INTO chat_waits (chat_id, thread_id, user_id, kind, job_id, at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (chat_id, thread_id, user_id)
         DO UPDATE SET kind = excluded.kind, job_id = excluded.job_id, at = excluded.at`,
      )
      .run(chatId, threadId, userId, a.kind, a.jobId, now);
  }

  /** What the bot waits for from this person there. With `since`, only what it asked for from then on. */
  awaiting(where: Where, since = 0): Awaiting | undefined {
    const { chatId, threadId, userId } = seatOf(where);
    const row = this.#db
      .prepare(
        "SELECT kind, job_id FROM chat_waits WHERE chat_id = ? AND thread_id = ? AND user_id = ? AND at >= ?",
      )
      .get(chatId, threadId, userId, since) as Row | undefined;
    return row === undefined
      ? undefined
      : { kind: row.kind as Awaiting["kind"], jobId: row.job_id as number };
  }

  /** Whether anyone's words are waited for about this job, of this kind if one is named. */
  isAwaited(jobId: number, kind?: Awaiting["kind"]): boolean {
    return (
      this.#db
        .prepare("SELECT 1 FROM chat_waits WHERE job_id = ? AND kind = COALESCE(?, kind) LIMIT 1")
        .get(jobId, kind ?? null) !== undefined
    );
  }

  /** Nobody's words are waited for about this job any more, or none of this kind. */
  clearAwaiting(jobId: number, kind?: Awaiting["kind"]): void {
    this.#db
      .prepare("DELETE FROM chat_waits WHERE job_id = ? AND kind = COALESCE(?, kind)")
      .run(jobId, kind ?? null);
  }

  // ----- groups

  /** Links a group or a topic, or changes the link it has. */
  linkGroup(g: GroupRow): void {
    this.#db
      .prepare(
        `INSERT INTO groups (chat_id, thread_id, template_id, title, topic, linked_by, linked_at, outlet_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (chat_id, thread_id) DO UPDATE SET template_id = excluded.template_id, title = excluded.title,
           topic = COALESCE(excluded.topic, topic), linked_by = excluded.linked_by, linked_at = excluded.linked_at,
           outlet_id = excluded.outlet_id`,
      )
      .run(g.chatId, g.threadId, g.templateId, g.title, g.topic, g.linkedBy, g.linkedAt, g.outletId ?? null);
  }

  /** False when that place itself was not linked. */
  unlinkGroup(place: Place): boolean {
    return (
      this.#db
        .prepare("DELETE FROM groups WHERE chat_id = ? AND thread_id = ?")
        .run(place.chatId, place.threadId).changes === 1
    );
  }

  /** The group and every topic of it. Gives how many links went. */
  unlinkChat(chatId: number): number {
    return this.#db.prepare("DELETE FROM groups WHERE chat_id = ?").run(chatId).changes;
  }

  /** The link that holds there: the topic's own, else the whole group's. */
  groupOf(place: Place): GroupRow | undefined {
    const row = this.#db
      .prepare(
        "SELECT * FROM groups WHERE chat_id = ? AND thread_id IN (0, ?) ORDER BY thread_id DESC LIMIT 1",
      )
      .get(place.chatId, place.threadId) as Row | undefined;
    return row === undefined ? undefined : toGroup(row);
  }

  /**
   * The outlet a place is for: the topic's own, else the whole group's. Undefined when it is
   * for none, or for one that was deleted: the group's is not put in the place of a topic's.
   */
  outletOf(place: Place): OutletRow | undefined {
    const row = this.#db
      .prepare(
        `SELECT outlet_id FROM groups WHERE chat_id = ? AND thread_id IN (0, ?) AND outlet_id IS NOT NULL
         ORDER BY thread_id DESC LIMIT 1`,
      )
      .get(place.chatId, place.threadId) as Row | undefined;
    return this.outlets().find(({ id }) => id === row?.outlet_id);
  }

  groups(): GroupRow[] {
    const rows = this.#db.prepare("SELECT * FROM groups ORDER BY title, chat_id, thread_id").all() as Row[];
    return rows.map(toGroup);
  }

  renameGroup(chatId: number, title: string): void {
    this.#db.prepare("UPDATE groups SET title = ? WHERE chat_id = ?").run(title, chatId);
  }

  /**
   * Telegram gave a group a new number. All that is kept under the old one goes to the new one,
   * except what names messages of the old chat, which cannot be reached any more. Gives the
   * unfinished jobs that moved. Done again it changes nothing.
   */
  moveChat(from: number, to: number): number[] {
    return this.#db
      .transaction((): number[] => {
        // A link or a wait that is there under the new number already is the newer one.
        for (const table of ["groups", "chat_waits"]) {
          this.#db.prepare(`UPDATE OR IGNORE ${table} SET chat_id = ? WHERE chat_id = ?`).run(to, from);
          this.#db.prepare(`DELETE FROM ${table} WHERE chat_id = ?`).run(from);
        }
        const open = this.#db
          .prepare(
            `SELECT id FROM jobs WHERE chat_id = ? AND state NOT IN (${marks(FINISHED.length)}) ORDER BY id`,
          )
          .all(from, ...FINISHED) as Row[];
        this.#db.prepare("DELETE FROM job_messages WHERE chat_id = ?").run(from);
        this.#db
          .prepare(
            `UPDATE jobs SET chat_id = ?, reply_to = NULL, receipt_message_id = NULL, status_message_id = NULL
             WHERE chat_id = ?`,
          )
          .run(to, from);
        this.#db.prepare("UPDATE chat_turns SET chat_id = ? WHERE chat_id = ?").run(to, from);
        return open.map((row) => row.id as number);
      })
      .immediate();
  }

  /** Keeps the name of a person who spoke to the bot in a group. It makes no user of them. */
  sawPerson(p: { telegramId: number; name: string; username: string | null }): void {
    const known = this.#db
      .prepare("UPDATE users SET name = ?, username = ? WHERE telegram_id = ?")
      .run(p.name, p.username, p.telegramId);
    if (known.changes === 1) return;
    this.#db
      .prepare(
        `INSERT INTO people (telegram_id, name, username) VALUES (?, ?, ?)
         ON CONFLICT (telegram_id) DO UPDATE SET name = excluded.name, username = excluded.username`,
      )
      .run(p.telegramId, p.name, p.username);
  }

  /** What the person is called, as a user of the bot or as someone who spoke to it in a group. */
  personName(id: number): string | undefined {
    const row = this.#db
      .prepare(
        "SELECT COALESCE((SELECT name FROM users WHERE telegram_id = ?), (SELECT name FROM people WHERE telegram_id = ?)) AS name",
      )
      .get(id, id) as Row;
    return (row.name as string | null) ?? undefined;
  }

  // ----- small named values

  getMeta(key: string): string | undefined {
    const row = this.#db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as Row | undefined;
    return row?.value as string | undefined;
  }

  setMeta(key: string, value: string): void {
    this.#db
      .prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }
}
