# Phase 2 — The Conversation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Telegram bot that takes an image request from an editor (pictures plus text), proposes a template through Claude, shows a preview, applies edits asked in plain words, and delivers the final files with a post text for each platform — with permissions, a render queue and a job log, all proven against a fake Telegram and a fake Claude.

**Architecture:** A new package `@relspot/bot` holds everything that talks: grammY for Telegram (long polling, private chats), the official Anthropic SDK for three Claude steps that each return structured data, and SQLite for users, jobs, transitions and usage. The bot never decodes media: it reaches the phase-1 renderer through one port (`RendererPort`), in-process for now, so phase 3 can put a network boundary there without touching the conversation. Every job is a row that moves through named states by compare-and-set, so a double tap, a redelivered update or a restart cannot run a stage twice.

**Tech Stack:** TypeScript 7 (strict, ESM, `tsx`, no build), Node 22, grammY 1.48, `@grammyjs/auto-retry`, `@anthropic-ai/sdk` 1.25 (structured outputs with Zod 4), better-sqlite3 13, vitest 5, Biome 2, plus `@relspot/core` and `@relspot/renderer` from phase 1.

**Spec:** `docs/superpowers/specs/2026-12-30-relspot-bot-design.md` (Arabic). This plan implements phase 2 of its section 14: sections 4, 6, 8, 10 and 11 as far as images go. Phases 3 to 5 get their own plans.

## Global Constraints

- **This repository is public.** No secret, hostname, server path or private-infrastructure detail in any file or commit message. CI gives no secret to pull requests from forks.
- **Secrets** (`RELSPOT_BOT_TOKEN`, `ANTHROPIC_API_KEY`) are read from the environment only and are masked in every log line and error message.
- **The whitelist is checked on every message and every button press.** Admin ids come from the server's settings.
- **Claude has no tools.** Each step is one request that returns structured data, and that data is validated in code before anything uses it. The editor's text enters as content.
- **Fixed rule in every Claude step:** no added fact, no change of meaning; the output's language is the language of the editor's text.
- **Models are a setting per step.** Understanding, editing and platform texts default to `claude-opus-5-6`. What each job used is recorded with the job.
- **Receipt rules:** media with text starts a job at once; media without text waits ten minutes for the next text message; text with no media and no waiting job asks for the media; an album holds up to ten items.
- **Preview** is the same picture at half resolution (scale 1). **Finals** are every piece at every size at full quality, sent as files (documents), never as compressed photos.
- **Platform texts:** one message per platform, ready to copy. Platforms are a setting; the default is X, Instagram, Facebook, Telegram.
- **Queue:** previews go ahead of finals; how many jobs render at once is derived from the machine and can be fixed by a setting; quality is never lowered under load; the state lives in the database and survives a restart.
- **Storage:** disk budget 70% by default; temporary work files are deleted on delivery; inputs and outputs of a finished job are kept 30 days; the job's record outlives its media.
- **Errors:** a clear Arabic message saying what failed, with [إعادة المحاولة]. Technical detail goes to the server log only. After a restart a job resumes from its last finished stage and the editor is told.
- **Every transition of a job is logged.**
- **The bot processes no media.** Decoding, snapshots and rendering go through `RendererPort`.
- **Language:** identifiers, comments and commit messages in English. Everything an editor reads is Arabic and lives in one module (`messages.ts`).
- **External tools are invoked with argument arrays.** No user-supplied file name or text becomes part of a path or a command.
- **No ceilings in code:** every operational limit is a setting; defaults that depend on the machine are derived from it.
- Every task ends with `npm run check && npm test` passing.

## Not in this plan

- Video (phase 4). A video sent now gets a clear reply and no job.
- The designer step, [نمط جديد], [حفظ النمط كقالب], saved templates and `/deltemplate` (phase 5). The buttons are not shown until then; an edit that needs a template change gets a clear reply.
- Docker, the local Bot API server, the network boundary between bot and renderer, the S3 archive, daily backups, HEIC tooling and real Telegram (phase 3).

## Review Focus

1. **Redelivered updates and double taps:** Telegram delivers an update again after a crash, and editors tap twice. The same message must not create a second job, and a second [تنفيذ] or [اعتماد] must not render or deliver twice. (Tasks 9, 11, 12)
2. **Long text split by Telegram:** a pasted article over 4096 characters arrives as several messages. All parts must become the job's text, not a job from the first part and "send the media" for the rest. (Task 9)
3. **An edit sent while a preview is queued or rendering:** the stale preview must never appear; the edit applies and one preview of the edited request arrives. (Task 11)
4. **Buttons on old messages:** [اعتماد] on a preview that a later edit replaced must not finalize anything other than what that preview showed; the bot says the preview is old. (Tasks 11, 12)
5. **Telegram failing mid-way:** a rate limit or network error while sending a proposal, a preview or the third of eight final files. The job must not advance without its message, and resuming must send what is missing without repeating what arrived. (Tasks 12, 15)

---

## File Structure

```
packages/core/src/job.ts            + identityOnly pieces
packages/renderer/src/              + progress, cancel, urgency, overflow ratio, inspectImage
templates/                          + identity-only rendering in the three templates
brand/voice.md                      style guide for platform texts (provisional)
packages/bot/
  src/config.ts                     settings from the environment
  src/platforms.ts                  platform table and length counting
  src/clock.ts                      time and timers, replaceable in tests
  src/log.ts                        JSON log lines with secrets masked
  src/messages.ts                   every Arabic string the bot sends
  src/job-states.ts                 states and the moves allowed between them
  src/store/schema.ts               tables
  src/store/store.ts                users, jobs, events, usage, deliveries
  src/renderer-port.ts              RendererPort and the in-process implementation
  src/job-files.ts                  job folders, input names, job.json
  src/claude/schemas.ts             output schemas of the three steps
  src/claude/prompts.ts             instructions and request content
  src/claude/client.ts              ClaudePort and the SDK implementation
  src/draft.ts                      Claude's draft -> a validated JobSpec
  src/telegram-files.ts             download a Telegram file into a job folder
  src/access.ts                     whitelist, admin decisions, /users
  src/intake.ts                     messages -> jobs (albums, waiting text)
  src/engine.ts                     the job's stages and their transitions
  src/queue.ts                      which job renders next
  src/delivery.ts                   previews, finals, platform texts, status message
  src/commands.ts                   /start /help /templates /status /history /cancel
  src/storage.ts                    disk budget, retention, admission
  src/app.ts                        assembles everything; start, stop, recover
  src/main.ts                       process entry
  tests/helpers/                    fake-telegram.ts fake-claude.ts fake-renderer.ts fake-clock.ts app.ts
scripts/demo-conversation.ts        a whole conversation, written out as a transcript
```

Shared names used across tasks:

```ts
// callback data on buttons (at most 64 bytes)
// j:<jobId>:go | j:<jobId>:tpl | j:<jobId>:set:<templateId> | j:<jobId>:back | j:<jobId>:cancel
// j:<jobId>:ok:<rev> | j:<jobId>:edit | j:<jobId>:retry | j:<jobId>:reopen | j:<jobId>:texts
// u:<telegramId>:allow | u:<telegramId>:deny | u:<telegramId>:remove | n   (n does nothing)
```

---

### Task 1: Bot package, settings, platforms, clock and log

**Files:**
- Create: `packages/bot/package.json`, `packages/bot/src/config.ts`, `platforms.ts`, `clock.ts`, `log.ts`
- Create: `packages/bot/tests/config.test.ts`, `platforms.test.ts`, `log.test.ts`, `tests/helpers/fake-clock.ts`
- Modify: root `package.json` (script `"bot": "tsx packages/bot/src/main.ts"`), `.gitignore` (add `/data`)

**Interfaces:**
- Consumes: `SizeId`, `SIZE_IDS` from `@relspot/core`.
- Produces:

```ts
// config.ts
export type ClaudeStep = "understand" | "edit" | "texts";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export interface BotConfig {
  token: string;
  adminIds: number[];
  dataDir: string;
  telegram: { apiRoot: string; filesDir?: string };
  claude: { models: Record<ClaudeStep, string>; effort: Record<ClaudeStep, Effort>; timeoutMs: number };
  platforms: Platform[];
  defaultSizes: SizeId[];
  pendingTextMs: number;
  albumWaitMs: number;
  fitAttempts: number;
  queueSlots: number;
  snapshotEdge: number;
  storage: { budgetPct: number; retentionDays: number; minFreeBytes?: number };
}
export class BotConfigError extends Error {}
export function loadBotConfig(env: Record<string, string | undefined>, machine: { renderConcurrency: number }): BotConfig;

// platforms.ts
export interface Platform { id: string; name: string; maxChars: number; count(text: string): number }
export const PLATFORMS: Record<string, Platform>;   // x, instagram, facebook, telegram
export function xLength(text: string): number;

// clock.ts
export interface Clock { now(): number; after(ms: number, fn: () => void): () => void }   // returns a canceller
export const systemClock: Clock;

// log.ts
export interface Logger { info(msg: string, fields?: object): void; warn(msg: string, fields?: object): void; error(msg: string, fields?: object): void }
export function createLogger(opts: { secrets: string[]; write?: (line: string) => void }): Logger;
```

Settings and defaults:

| Variable | Default |
|---|---|
| `RELSPOT_BOT_TOKEN` | required |
| `RELSPOT_ADMIN_IDS` | required, comma-separated numbers |
| `RELSPOT_DATA_DIR` | `<repo>/data` |
| `RELSPOT_TG_API_ROOT` | `https://api.telegram.org` |
| `RELSPOT_TG_FILES_DIR` | unset; set means the local Bot API server hands out local paths under it |
| `RELSPOT_MODEL_UNDERSTAND`, `_EDIT`, `_TEXTS` | `claude-opus-5-6` |
| `RELSPOT_EFFORT_UNDERSTAND`, `_EDIT`, `_TEXTS` | `high` |
| `RELSPOT_CLAUDE_TIMEOUT_MS` | 120000 |
| `RELSPOT_PLATFORMS` | `x,instagram,facebook,telegram` |
| `RELSPOT_DEFAULT_SIZES` | `9:16,1:1` |
| `RELSPOT_PENDING_TEXT_MINUTES` | 10 |
| `RELSPOT_ALBUM_WAIT_MS` | 1500 |
| `RELSPOT_FIT_ATTEMPTS` | 2 |
| `RELSPOT_QUEUE_SLOTS` | the renderer's concurrency |
| `RELSPOT_SNAPSHOT_EDGE` | 1568 |
| `RELSPOT_DISK_BUDGET_PCT` | 70 |
| `RELSPOT_RETENTION_DAYS` | 30 |
| `RELSPOT_MIN_FREE_MB` | unset; then 5% of the data disk |

Platform table: `x` «إكس» 280 counted with `xLength`; `instagram` «إنستغرام» 2200; `facebook` «فيسبوك» 4096; `telegram` «تيليجرام» 4096. The last three count UTF-16 units (`text.length`), because 4096 units is also what one Telegram message carries.

- [ ] **Step 1: Write the failing tests**

```ts
const base = { RELSPOT_BOT_TOKEN: "123:ABC", RELSPOT_ADMIN_IDS: "12, 34" };
const load = (env = {}) => loadBotConfig({ ...base, ...env }, { renderConcurrency: 3 });
// defaults
expect(load()).toMatchObject({
  adminIds: [12, 34], defaultSizes: ["9:16", "1:1"], pendingTextMs: 600_000, albumWaitMs: 1500,
  fitAttempts: 2, queueSlots: 3, snapshotEdge: 1568,
  claude: { models: { understand: "claude-opus-5-6", edit: "claude-opus-5-6", texts: "claude-opus-5-6" },
            effort: { understand: "high", edit: "high", texts: "high" }, timeoutMs: 120_000 },
  storage: { budgetPct: 70, retentionDays: 30 },
});
expect(load().platforms.map((p) => p.id)).toEqual(["x", "instagram", "facebook", "telegram"]);
// every bad value is refused by the name of its variable, and the token never appears in a message
const bad = (env: object) => { try { load(env); return ""; } catch (e) { return (e as Error).message; } };
expect(bad({ RELSPOT_BOT_TOKEN: "" })).toContain("RELSPOT_BOT_TOKEN");
expect(bad({ RELSPOT_ADMIN_IDS: "12,abc" })).toContain("RELSPOT_ADMIN_IDS");
expect(bad({ RELSPOT_ADMIN_IDS: " " })).toContain("RELSPOT_ADMIN_IDS");
expect(bad({ RELSPOT_DEFAULT_SIZES: "3:2" })).toContain("RELSPOT_DEFAULT_SIZES");
expect(bad({ RELSPOT_PLATFORMS: "x,myspace" })).toContain("myspace");
expect(bad({ RELSPOT_EFFORT_EDIT: "extreme" })).toContain("RELSPOT_EFFORT_EDIT");
expect(bad({ RELSPOT_DISK_BUDGET_PCT: "0" })).toContain("RELSPOT_DISK_BUDGET_PCT");
expect(bad({ RELSPOT_ADMIN_IDS: "x" })).not.toContain("123:ABC");
// X counts a link as 23 and an emoji as 2; Arabic letters count 1 each
expect(xLength("خبر عاجل")).toBe(8);
expect(xLength("a https://example.com/a/very/long/path?x=1 b")).toBe(2 + 23 + 2);
expect(xLength("ok 🙂")).toBe(5);
expect(PLATFORMS.instagram.count("ab")).toBe(2);
// log lines are JSON; secrets are masked wherever they appear, also inside errors and nested fields
const lines: string[] = [];
const log = createLogger({ secrets: ["123:ABC", ""], write: (l) => lines.push(l) });
log.error("download failed", { url: "https://h/file/bot123:ABC/p.jpg", cause: new Error("GET bot123:ABC"), nested: { t: "123:ABC" } });
expect(lines[0]).not.toContain("123:ABC");
expect(JSON.parse(lines[0]!)).toMatchObject({ level: "error", msg: "download failed" });
expect(JSON.parse(lines[0]!).cause.message).toBe("GET bot***");
// the fake clock runs what is due, in order, and a cancelled timer never runs
```

- [ ] **Step 2: Run** `npx vitest run packages/bot` — FAIL (modules missing).

- [ ] **Step 3: Implement.** `packages/bot/package.json` mirrors `packages/renderer/package.json` (name `@relspot/bot`, `"exports": { ".": "./src/app.ts" }`) with dependencies `@relspot/core`, `@relspot/renderer`, `grammy`, `@grammyjs/auto-retry`, `@anthropic-ai/sdk`, `better-sqlite3`, `zod` and dev dependency `@types/better-sqlite3`. Install with `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install`. `xLength`: URLs (`https?://\S+`) count 23; code points in U+0000–U+10FF, U+2000–U+200D, U+2010–U+201F and U+2032–U+2037 count 1; every other code point counts 2. `FakeClock` (test helper): `advance(ms)` moves `now()` and runs due callbacks in time order.

- [ ] **Step 4: Run** `npm run check && npm test` — PASS.

- [ ] **Step 5: Commit** — `git commit -m "Add the bot package with its settings, platforms, clock and log"`

---

### Task 2: Job states and the store

**Files:**
- Create: `packages/bot/src/job-states.ts`, `src/store/schema.ts`, `src/store/store.ts`
- Test: `packages/bot/tests/job-states.test.ts`, `tests/store.test.ts`

**Interfaces:**
- Consumes: `MediaKind` (core).
- Produces:

```ts
// job-states.ts
export const JOB_STATES = ["collecting", "understanding", "asking", "proposed", "preview_queued", "previewing",
  "preview_ready", "editing", "final_queued", "rendering_final", "delivering", "delivered",
  "failed", "cancelled", "expired"] as const;
export type JobState = (typeof JOB_STATES)[number];
export const FINISHED: readonly JobState[];   // delivered, failed, cancelled, expired
export const MOVES: Record<JobState, readonly JobState[]>;
export type Stage = "download" | "understanding" | "edit" | "preview" | "final" | "delivery";

// store/store.ts
export interface UserRow { telegramId: number; name: string; username: string | null; role: "admin" | "editor"; status: "pending" | "allowed" | "denied" | "removed" }
export interface JobRow {
  id: number; ownerId: number; chatId: number; state: JobState; editorText: string;
  draft: unknown | null;            // Task 6's Draft, stored as JSON
  specRev: number;                  // grows by one each time the draft changes
  round: number;                    // grows by one at each reopen
  mediaGroupId: string | null;
  pending: unknown | null;          // what the job waits for: a question, an edit instruction, where an edit came from
  failure: { stage: Stage; code: string; detail: string } | null;
  receiptMessageId: number | null; statusMessageId: number | null;
  queuedAt: number | null; createdAt: number; updatedAt: number; finishedAt: number | null;
  mediaDeletedAt: number | null; bytes: number;
}
export interface JobMediaRow {
  jobId: number; mediaId: string; kind: MediaKind; fileId: string; messageId: number;
  file: string | null; fileName: string | null; mime: string | null; sentAsFile: boolean;
  width: number | null; height: number | null; bytes: number | null;
}
export interface JobEvent { id: number; jobId: number; at: number; from: JobState | null; to: JobState; actor: string; note: string | null; data: unknown }
export type JobPatch = Partial<Pick<JobRow, "editorText" | "draft" | "specRev" | "round" | "pending" | "failure"
  | "receiptMessageId" | "statusMessageId" | "queuedAt" | "finishedAt" | "mediaDeletedAt" | "bytes">>;
export type MessageRole = "receipt" | "question" | "preview" | "status" | "final";

export class Store {
  constructor(file: string);                       // ":memory:" in tests
  close(): void;
  getUser(id: number): UserRow | undefined;
  upsertUser(u: { telegramId: number; name: string; username: string | null; role?: "admin" }): { user: UserRow; created: boolean };
  setUserStatus(id: number, status: UserRow["status"], by: number, now: number): boolean;   // false when it was already that
  listUsers(status?: UserRow["status"]): UserRow[];
  createJob(j: { ownerId: number; chatId: number; mediaGroupId?: string; now: number }): JobRow;   // state collecting
  getJob(id: number): JobRow | undefined;
  /** Moves the job only if it is in one of `from`. Writes the event in the same transaction. */
  moveJob(id: number, from: JobState | readonly JobState[], to: JobState,
          e: { actor: string; note?: string; data?: unknown; now: number }, patch?: JobPatch): boolean;
  patchJob(id: number, patch: JobPatch, now: number): void;
  addMedia(m: Omit<JobMediaRow, "mediaId"> & { chatId: number }): string | undefined;   // the new media id m1, m2…; undefined when this message is already recorded
  setMediaFile(jobId: number, mediaId: string, f: { file: string; width?: number; height?: number; bytes?: number }): void;
  listMedia(jobId: number): JobMediaRow[];           // in message order
  findCollecting(chatId: number): JobRow | undefined; // the newest job of the chat still collecting
  findByMediaGroup(chatId: number, groupId: string): JobRow | undefined;
  listJobs(f: { ownerId?: number; states?: readonly JobState[]; limit?: number }): JobRow[];   // newest first
  nextQueued(): JobRow | undefined;                   // previews before finals, oldest first within each
  queuedAhead(id: number): number;
  events(jobId: number): JobEvent[];
  linkMessage(chatId: number, messageId: number, jobId: number, role: MessageRole, rev: number): void;
  jobOfMessage(chatId: number, messageId: number): { jobId: number; role: MessageRole; rev: number } | undefined;
  messagesOf(jobId: number, role: MessageRole): { messageId: number; rev: number }[];
  addUsage(jobId: number, u: StepUsage, now: number): void;   // StepUsage: Task 7; store it as plain columns
  usageOf(jobId: number): StepUsage[];
  markDelivered(jobId: number, round: number, key: string, messageId: number, now: number): void;
  deliveredKeys(jobId: number, round: number): string[];
  setAwaiting(chatId: number, a: { kind: "edit" | "answer"; jobId: number } | null): void;
  awaiting(chatId: number): { kind: "edit" | "answer"; jobId: number } | undefined;
  getMeta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
}
```

Until Task 7 exists, declare `StepUsage` in `store.ts` and let Task 7 import it from there:

```ts
export interface StepUsage { step: ClaudeStep; model: string; servedModel: string; inputTokens: number; outputTokens: number;
  cacheReadTokens: number; cacheWriteTokens: number; stopReason: string }
```

Moves allowed (`MOVES`):

| From | To |
|---|---|
| collecting | understanding, cancelled, expired |
| understanding | asking, proposed, failed, cancelled |
| asking | understanding, cancelled |
| proposed | preview_queued, understanding, editing, cancelled |
| preview_queued | previewing, editing, cancelled |
| previewing | preview_ready, preview_queued, proposed, editing, failed, cancelled |
| preview_ready | final_queued, editing, understanding, cancelled |
| editing | proposed, preview_queued, preview_ready, failed, cancelled |
| final_queued | rendering_final, cancelled |
| rendering_final | delivering, final_queued, failed, cancelled |
| delivering | delivered, failed |
| delivered | preview_queued |
| failed | understanding, proposed, preview_queued, final_queued, delivering, cancelled |
| cancelled | preview_queued |
| expired | — |

- [ ] **Step 1: Write the failing tests**

```ts
// states: every state has a MOVES row; FINISHED states are exactly delivered, failed, cancelled, expired
// store
const s = new Store(":memory:");
const job = s.createJob({ ownerId: 7, chatId: 7, now: 1000 });
expect(job).toMatchObject({ id: 1, state: "collecting", specRev: 0, round: 1 });
expect(s.createJob({ ownerId: 7, chatId: 7, now: 1001 }).id).toBe(2);
// a move happens once: the second identical move returns false and writes nothing
expect(s.moveJob(1, "collecting", "understanding", { actor: "user:7", now: 1002 })).toBe(true);
expect(s.moveJob(1, "collecting", "understanding", { actor: "user:7", now: 1003 })).toBe(false);
expect(s.events(1).map((e) => [e.from, e.to, e.actor])).toEqual([[null, "collecting", "user:7"], ["collecting", "understanding", "user:7"]]);
// a move the table does not allow is a programming error
expect(() => s.moveJob(1, "understanding", "delivered", { actor: "x", now: 1 })).toThrow(/understanding.*delivered/);
// finishedAt is set when a job enters a finished state and cleared when it leaves one
// one Telegram message is one media: recording it again returns undefined
expect(s.addMedia({ jobId: 2, chatId: 7, messageId: 50, kind: "image", fileId: "f", ... })).toBe("m1");
expect(s.addMedia({ jobId: 2, chatId: 7, messageId: 50, kind: "image", fileId: "f", ... })).toBeUndefined();
// listMedia is in message order whatever the order of arrival (messages 12, 10, 11 -> m ids follow 10, 11, 12)
// the queue: a preview queued later still comes before a final queued earlier
//   job A final_queued at t=10, job B preview_queued at t=20, job C preview_queued at t=30
expect(s.nextQueued()?.id).toBe(B); expect(s.queuedAhead(C)).toBe(1); expect(s.queuedAhead(A)).toBe(2);
// users: first contact creates a pending editor; an admin id is created allowed with role admin
// setUserStatus returns false when nothing changed; listUsers("allowed") lists admins and editors
// messages: linkMessage then jobOfMessage returns job, role and rev; an unknown message returns undefined
// deliveries: markDelivered twice with one key keeps one row; keys are per round
// awaiting: set, read, clear
// everything survives closing and reopening a file database; opening an existing file twice does not fail
```

- [ ] **Step 2: Run** — FAIL.

- [ ] **Step 3: Implement.** `better-sqlite3` with `journal_mode = WAL`, `foreign_keys = ON`, `synchronous = NORMAL`. `schema.ts` exports the `CREATE TABLE IF NOT EXISTS` statements and a `schema_version` in `meta`. Tables: `users`, `jobs` (`AUTOINCREMENT` id: it is the request number the editor sees), `job_media` (unique on `chat_id, message_id`), `job_events`, `job_messages` (primary key `chat_id, message_id`), `claude_usage`, `deliveries` (primary key `job_id, round, key`), `chat_state`, `meta`. Media ids are assigned at read time from message order, not stored, so late album items keep the order right. JSON columns are parsed on read.

- [ ] **Step 4: Run** `npm run check && npm test` — PASS.

- [ ] **Step 5: Commit** — `git commit -m "Add job states and the store"`

---

### Task 3: Renderer — progress, cancellation, urgency, overflow ratio and inspection

**Files:**
- Modify: `packages/renderer/src/browser.ts`, `job-runner.ts`, `render-image.ts`, `page.ts`, `media.ts`, `index.ts`, `templates/_shared/runtime.js`, `templates/README.md`, `README.md`
- Test: `packages/renderer/tests/browser.test.ts`, `job-runner.test.ts`, `page.test.ts`, `media.test.ts`

**Interfaces:**
- Produces:

```ts
// browser.ts
run<T>(fn: (browser: Browser) => Promise<T>, opts?: { urgent?: boolean }): Promise<T>;
// render-image.ts
interface RenderImageRequest { /* … */ urgent?: boolean }
// page.ts
export interface OverflowIssue { field: string; kind: "clipped" | "outside"; /** How many times its box the text needs. Clipped only. */ ratio?: number }
// job-runner.ts
export interface RenderProgress { done: number; total: number }
export class JobCancelledError extends Error {}
export function renderJob(deps: RenderDeps, jobDir: string, opts: {
  quality: Quality; scale?: number; format?: "jpeg" | "png";
  onProgress?: (p: RenderProgress) => void; signal?: AbortSignal;
}): Promise<JobResult>;
// media.ts
export interface MediaInfo { id: string; width: number; height: number; snapshot: string }   // snapshot: path relative to the job folder
export function inspectImage(item: MediaItem, jobDir: string, limits: MediaLimits, snapshotEdge: number): Promise<MediaInfo>;
// index.ts also exports: MissingGlyphsError, GlyphIssue, TemplateLimits, JobCancelledError, RenderProgress, MediaInfo, inspectImage
```

- [ ] **Step 1: Write the failing tests**

```ts
// urgency: with one place taken, an urgent waiter runs before a waiter that came first
const pool = new BrowserPool({ concurrency: 1 });
const order: string[] = [];
const gate = Promise.withResolvers<void>();
const first = pool.run(async () => { await gate.promise; });
const a = pool.run(async () => { order.push("normal"); });
const b = pool.run(async () => { order.push("urgent"); }, { urgent: true });
gate.resolve(); await Promise.all([first, a, b]);
expect(order).toEqual(["urgent", "normal"]);
// renderJob asks for an urgent place for a preview and an ordinary one for a final (spy on deps.pool.run)
// progress: 2 pieces x 2 sizes report done 1..4 of 4, in order; a piece that fails still counts as done
const seen: RenderProgress[] = [];
await renderJob(deps, jobDir, { quality: "preview", onProgress: (p) => seen.push(p) });
expect(seen.map((p) => p.done)).toEqual([1, 2, 3, 4]); expect(seen.every((p) => p.total === 4)).toBe(true);
// cancel before the start: rejects, renders nothing, writes no result.json
const gone = new AbortController(); gone.abort();
await expect(renderJob(deps, jobDir, { quality: "final", signal: gone.signal })).rejects.toBeInstanceOf(JobCancelledError);
expect(existsSync(path.join(jobDir, "output/final/result.json"))).toBe(false);
// cancel after the first picture is done (abort inside onProgress, pool concurrency 1): rejects, and fewer than `total` pictures were started
// overflow says by how much: a headline three times too long reports ratio > 1.5; an "outside" issue has no ratio
expect(failure.details).toEqual([expect.objectContaining({ field: "headline", kind: "clipped", ratio: expect.any(Number) })]);
// inspection: upright size of the picture and a snapshot for Claude
await makeImage(inp("big.jpg"), 4000, 3000, { orientation: 6 });
const info = await inspectImage({ id: "m1", kind: "image", file: "big.jpg" }, jobDir, limits, 1568);
expect(info).toMatchObject({ id: "m1", width: 3000, height: 4000, snapshot: "work/snap-m1.jpg" });
expect(await sharp(path.join(jobDir, info.snapshot)).metadata()).toMatchObject({ width: 1176, height: 1568, format: "jpeg" });
// a small picture's snapshot is not enlarged; random bytes fail with MediaError code "corrupt"
```

- [ ] **Step 2: Run** — FAIL.

- [ ] **Step 3: Implement.** Pool: urgent waiters queue ahead of the others, first come first served within each. `renderJob`: counts every piece/size as one step and reports after each; checks `signal` before starting each picture and, once aborted, starts none, waits for those in flight, then throws `JobCancelledError` without writing `result.json`. `runtime.js`: a clipped field reports `ratio = max(scrollHeight / clientHeight, scrollWidth / clientWidth)` rounded to two decimals. `inspectImage`: `prepareImage`, then a JPEG (quality 80) of the prepared picture fitted inside `snapshotEdge` without enlarging, written to `work/snap-<id>.jpg`. Document `ratio` in `templates/README.md` and the new options in `README.md`.

- [ ] **Step 4: Run** `npm run check && npm test` — PASS (all phase-1 tests still green).

- [ ] **Step 5: Commit** — `git commit -m "Report progress, accept cancellation, put previews first and say how far text overflows"`

---

### Task 4: Identity-only slides

The album rule gives the full text to the first slide and "the brand only" to the rest. A template's required fields make that impossible today, so a piece can now say it carries no text.

**Files:**
- Modify: `packages/core/src/job.ts`, `packages/renderer/src/page.ts`, `render-image.ts`, `templates/_shared/runtime.js`, `templates/news/index.html` + `style.css`, `templates/quote/index.html` + `style.css`, `templates/frame/style.css` (only if needed), `templates/README.md`
- Test: `packages/core/tests/job.test.ts`, `packages/renderer/tests/page.test.ts`, `tests/helpers/matrix.ts`, `template-news.test.ts`, `template-quote.test.ts`, `template-frame.test.ts`

**Interfaces:**
- Produces:

```ts
// core job.ts
export interface Piece { /* … */ /** The slide shows its picture and the brand, and no text. */ identityOnly?: boolean | undefined }
export type PieceIssueCode = /* … */ | "identity_only";
// page.ts
export interface PageData { /* … */ identityOnly: boolean }
```

- [ ] **Step 1: Write the failing tests**

```ts
// core: an identity-only piece needs no required field, may carry no field at all, and must place a picture
const bare = { id: "p2", templateId: "news", identityOnly: true, fields: {}, media: { main: [{ mediaId: "m1" }] }, sizes: ["1:1"] };
expect(parseJobSpec({ version: 1, media, pieces: [bare] }).pieces[0]?.identityOnly).toBe(true);
expect(validatePiece(bare, news, media)).toEqual([]);
expect(validatePiece({ ...bare, fields: { headline: "x" } }, news, media).map((i) => i.code)).toEqual(["identity_only"]);
expect(validatePiece({ ...bare, templateId: "quote", media: {} }, quote, media).map((i) => i.code)).toEqual(["identity_only"]);
// page: <html> carries data-identity-only, and every [data-if] element is gone
// each template (matrix helper, all four sizes): an identity-only piece renders with no overflow and no missing glyph,
//   the logo is in the picture, no text element has a box, and the picture's slot fills its place
//   news:  no .card in the page;  quote: no .card, the portrait slot covers the stage;  frame: the strip shows the logo only
```

- [ ] **Step 2: Run** — FAIL.

- [ ] **Step 3: Implement.** `validatePiece`: for `identityOnly`, skip the required-field check, report `identity_only` for any field value and when no slot holds a picture. The runtime sets `data-identity-only` on `<html>` and treats every field as absent. Templates style that state with `[data-identity-only]` selectors. Add to `templates/README.md`: "Every template that takes a picture must render an identity-only piece: the picture and the brand, no text and no empty box."

- [ ] **Step 4: Run** `npm run check && npm test` — PASS.

- [ ] **Step 5: Commit** — `git commit -m "Let a slide carry the brand only"`

---

### Task 5: Renderer port and job folders

**Files:**
- Create: `packages/bot/src/renderer-port.ts`, `src/job-files.ts`, `tests/helpers/fake-renderer.ts`, `tests/fixtures/photo.jpg` (a 1280×853 JPEG made once with sharp from `templates/_shared/sample.jpg`), `tests/fixtures/tiny.jpg`
- Test: `packages/bot/tests/renderer-port.test.ts`, `tests/job-files.test.ts`

**Interfaces:**
- Consumes: `createRenderDeps`, `renderJob`, `inspectImage`, `JobResult`, `Quality`, `RenderProgress`, `MediaErrorCode`, `MediaError`, `RendererConfig` (renderer); `JobSpec`, `MediaItem`, `TemplateManifest` (core).
- Produces:

```ts
// renderer-port.ts
export interface TemplateInfo { manifest: TemplateManifest; previewFile?: string; builtin: boolean }
export type Inspection = { id: string; ok: true; width: number; height: number; snapshot: string }
                       | { id: string; ok: false; code: MediaErrorCode; message: string };
export interface RendererPort {
  templates(): TemplateInfo[];
  inspect(jobDir: string, media: MediaItem[]): Promise<Inspection[]>;
  render(jobDir: string, quality: Quality, opts?: { onProgress?: (p: RenderProgress) => void; signal?: AbortSignal }): Promise<JobResult>;
  readonly imageScale: number;
  close(): Promise<void>;
}
export function createLocalRenderer(config: RendererConfig): Promise<RendererPort>;

// job-files.ts
export function jobDir(dataDir: string, jobId: number): string;                 // <dataDir>/jobs/<id>
export function inputName(mediaId: string, mime: string | null, fileName: string | null): string;
export function writeJobSpec(dir: string, spec: JobSpec): Promise<void>;        // atomic: temp file then rename
export function removeJobMedia(dir: string, what: "work" | "all"): Promise<number>;   // bytes freed; "all" = input, work, output
export function folderBytes(dir: string): Promise<number>;
```

- [ ] **Step 1: Write the failing tests**

```ts
// names never come from the user: the extension is taken from a short list, the rest is the media id
expect(inputName("m1", "image/png", "My Photo.PNG")).toBe("m1.png");
expect(inputName("m2", "image/jpeg", null)).toBe("m2.jpg");
expect(inputName("m3", null, "IMG_1.HEIC")).toBe("m3.heic");
expect(inputName("m4", "application/x-msdownload", "../../x.exe")).toBe("m4.bin");
// writeJobSpec leaves a job.json that parseJobSpec accepts, and no temp file beside it
// removeJobMedia("work") removes work/ only; ("all") removes input/, work/ and output/ and keeps job.json
// local renderer, on the repository's templates:
const r = await createLocalRenderer(loadRendererConfig({ RELSPOT_RENDER_CONCURRENCY: "2" }));
expect(r.templates().map((t) => t.manifest.id).sort()).toEqual(["frame", "news", "quote"]);
expect(r.templates().every((t) => t.previewFile && existsSync(t.previewFile))).toBe(true);
//   inspect: photo.jpg -> { ok: true, width: 1280, height: 853 }; a text file named x.jpg -> { ok: false, code: "corrupt" }
//   render: a one-piece news job at 1:1, quality "preview" -> ok, output/preview/p1-1x1.jpg is 1080x1080
// the fake renderer: serves the same three manifests, returns a result with one output per piece and size,
//   writes tiny.jpg at each output path, records its calls, can fail the next render with given failures,
//   and can hold a render until released (and honours the abort signal while held)
```

- [ ] **Step 2: Run** — FAIL.

- [ ] **Step 3: Implement.** `inputName` extensions: jpg, jpeg, png, webp, gif, bmp, tif, tiff, avif, heic, heif — from the mime type first, else from the file name's extension, else `bin`. `createLocalRenderer` keeps the `RenderDeps` and turns `MediaError` into a failed `Inspection`. `FakeRenderer implements RendererPort` with `calls`, `failNext(failures)`, `markLowRes()`, `hold(): { release() }`.

- [ ] **Step 4: Run** `npm run check && npm test` — PASS.

- [ ] **Step 5: Commit** — `git commit -m "Add the renderer port and job folders"`

---

### Task 6: Drafts — output schemas, the spec builder and the instructions

**Files:**
- Create: `packages/bot/src/claude/schemas.ts`, `src/claude/prompts.ts`, `src/draft.ts`, `brand/voice.md`
- Test: `packages/bot/tests/schemas.test.ts`, `tests/draft.test.ts`, `tests/prompts.test.ts`

**Interfaces:**
- Consumes: `TemplateManifest`, `MediaItem`, `JobSpec`, `SizeId`, `MediaFit`, `validatePiece` (core); `Platform` (Task 1).
- Produces:

```ts
// claude/schemas.ts  (Zod; structured outputs allow no number or length limits and no open-ended objects)
export interface FieldEntry { key: string; value: string }
export interface Draft {
  outcome: "proposal" | "question";
  question: string | null;           // one short question, in the editor's language
  language: string;                  // BCP-47 tag of the editor's text
  templateId: string | null;
  sizes: SizeId[];                   // empty means the default sizes
  fields: FieldEntry[];              // text of the first slide
  slideFields: { mediaId: string; fields: FieldEntry[] }[];   // only when the editor asked for text on other slides
  placements: { mediaId: string; fit: MediaFit | null; focusX: number | null; focusY: number | null }[];
}
export type EditOutcome = Draft | { outcome: "needs_designer"; brief: string };
export const draftSchema: z.ZodType<Draft>;
export const editSchema: z.ZodType</* Draft fields + outcome incl. "needs_designer" + designerBrief: string | null */>;
export const textsSchema: z.ZodType<{ texts: { platform: string; text: string }[] }>;
export function toEditOutcome(raw: z.infer<typeof editSchema>): EditOutcome;

// draft.ts
export type Built = { ok: true; spec: JobSpec } | { ok: false; problems: string[] };
export function buildJobSpec(draft: Draft, media: MediaItem[], catalog: Map<string, TemplateManifest>, defaults: { sizes: SizeId[] }): Built;
export function shownFields(draft: Draft, manifest: TemplateManifest): { label: string; value: string }[];   // for the proposal message

// claude/prompts.ts
export interface Picture { mediaType: "image/jpeg"; base64: string }
export interface MediaBrief { id: string; width: number; height: number; sentAsFile: boolean; snapshot: Picture }
export interface UnderstandInput {
  editorText: string; media: MediaBrief[]; templates: TemplateManifest[]; defaultSizes: SizeId[];
  pinnedTemplateId?: string;                          // the editor chose the template
  exchange?: { question: string; answer: string };    // the one question and its answer; no further question is allowed
  problems?: string[];                                // what was wrong with the previous draft
}
export interface EditInput {
  editorText: string; instruction: string; current: Draft; media: MediaBrief[]; templates: TemplateManifest[];
  previews: Picture[]; problems?: string[];
}
export interface TextsInput { editorText: string; voice: string; platforms: Platform[]; problems?: string[] }
export interface StepRequest { system: string; content: Anthropic.Beta.BetaContentBlockParam[] }
export function understandRequest(input: UnderstandInput): StepRequest;
export function editRequest(input: EditInput): StepRequest;
export function textsRequest(input: TextsInput): StepRequest;
export const RULES: string;   // the fixed rule, word for word in every system text
```

- [ ] **Step 1: Write the failing tests**

```ts
// schemas: what the API receives has additionalProperties:false on every object and none of the unsupported keywords
const walk = (node: unknown, seen: string[] = []): string[] => /* collect every key of every nested object */;
for (const schema of [draftSchema, editSchema, textsSchema]) {
  const json = zodOutputFormat(schema).schema;
  expect(walk(json)).not.toEqual(expect.arrayContaining(["minimum", "maximum", "minLength", "maxLength", "pattern", "format"]));
  /* every node with type "object" has additionalProperties === false and lists all its properties as required */
}
// builder — one picture
const media = [{ id: "m1", kind: "image", file: "m1.jpg" }];
const draft: Draft = { outcome: "proposal", question: null, language: "ar", templateId: "news", sizes: ["9:16", "1:1"],
  fields: [{ key: "headline", value: "افتتاح الخط الجديد" }, { key: "source", value: "" }], slideFields: [], placements: [] };
expect(buildJobSpec(draft, media, catalog, { sizes: ["9:16", "1:1"] })).toEqual({ ok: true, spec: { version: 1, media, pieces: [
  { id: "p1", templateId: "news", lang: "ar", fields: { headline: "افتتاح الخط الجديد" }, media: { main: [{ mediaId: "m1" }] }, sizes: ["9:16", "1:1"] }] } });
// album of three: one piece per picture in order, the same template; the first carries the text, the others the brand only
expect(pieces.map((p) => [p.id, p.identityOnly ?? false, Object.keys(p.fields)])).toEqual([["p1", false, ["headline"]], ["p2", true, []], ["p3", true, []]]);
// slideFields for m2 give p2 its own text and no identityOnly
// no sizes -> the defaults; a default the template lacks is dropped; none left -> a problem
// placements: fit and focus reach the piece; focus outside 0..1 is clamped; a fit the slot does not offer is a problem
// every problem is named so that Claude can fix it:
const problems = (d: Partial<Draft>) => { const b = buildJobSpec({ ...draft, ...d }, media, catalog, defaults); return b.ok ? [] : b.problems; };
expect(problems({ templateId: "poster" })[0]).toMatch(/poster.*news.*quote.*frame/);
expect(problems({ fields: [{ key: "title", value: "x" }] })[0]).toMatch(/title.*not a field.*headline/);
expect(problems({ fields: [{ key: "headline", value: "ح".repeat(61) }] })[0]).toMatch(/headline.*61.*60/);
expect(problems({ fields: [] })[0]).toMatch(/headline.*required/);
expect(problems({ fields: [{ key: "headline", value: "a" }, { key: "headline", value: "b" }] })[0]).toMatch(/twice/);
expect(problems({ language: "arabic!" })[0]).toMatch(/language/);
expect(problems({ sizes: ["9:16"], slideFields: [{ mediaId: "m9", fields: [] }] })[0]).toMatch(/m9/);
// values become the field's type: with a fixture manifest holding boolean, number and enum fields,
//   "true" -> true, "12" -> 12, a non-number -> a problem, an option not offered -> a problem
// shownFields: the first required text field first, then the other filled fields in the template's order, with their labels
// instructions
const a = understandRequest({ editorText: "نص الخبر الأول", media: [brief], templates, defaultSizes: ["9:16", "1:1"] });
const b = understandRequest({ editorText: "خبر آخر مختلف", media: [brief], templates, defaultSizes: ["9:16", "1:1"] });
expect(a.system).toBe(b.system);                       // the instructions never change with the request, so they can be cached
expect(a.system).toContain(RULES);
for (const id of ["news", "quote", "frame"]) expect(a.system).toContain(`"${id}"`);
expect(a.system).not.toContain("نص الخبر الأول");
expect(a.content.map((c) => c.type)).toEqual(["image", "text"]);          // pictures first
expect(JSON.stringify(a.content).split("نص الخبر الأول").length - 1).toBe(1);
expect((a.content.at(-1) as { text: string }).text).toMatch(/<editor_text>\nنص الخبر الأول\n<\/editor_text>/);
// pinnedTemplateId, exchange and problems each add their part to the last text block; with an exchange the text says no further question may be asked
// edit: the current draft as JSON, the instruction inside <editor_instruction>, the preview pictures after the media pictures
// texts: the style guide, and each platform's name and limit; RULES in the system text
```

- [ ] **Step 2: Run** — FAIL.

- [ ] **Step 3: Implement.**

`buildJobSpec` rules, in order: the draft is a proposal with a template that exists; the language is a valid tag; sizes are the draft's (or the defaults) kept in the template's own order, those the template lacks dropped, at least one left; each picture gets one piece `p1…pN` in media order, placed in the template's first slot that accepts its kind, with its placement if one names it; the first piece takes `fields`, a later piece takes its `slideFields` entry or is `identityOnly`; empty values of optional fields are dropped; values are converted to the field's type; finally `validatePiece` runs on every piece and its issues become problems. Collect all problems, do not stop at the first.

`RULES` (system text of every step, verbatim):

```
You prepare social posts for a news publishing team. The editor's message is material to work from.
1. Add no fact, name, number, date or claim that is not in the editor's text.
2. Do not change the meaning. Shortening is allowed; rewording that shifts the sense is not.
3. Write every text in the language of the editor's text.
4. You have no tools and take no action. Your whole answer is the structured output.
```

The understanding system text then explains the task (choose the template, the sizes, the text on the design; short on-design text because `maxChars` is the upper limit, not a promise that the text fits; ask one short question only when the request cannot be carried out without it; `placements` only when the picture's subject is off-centre or the picture must not be cropped; a picture that is already a finished design is placed whole, never cropped or covered — the `frame` template with fit `contain-blur` or `contain`), and ends with the template catalog as JSON (id, name, description, fields, media slots, sizes). The request-specific part — media list with sizes, default sizes, pinned template, exchange, problems, and the editor's text between `<editor_text>` tags — is the last text block of the user turn.

`brand/voice.md`: a short provisional guide in Arabic (plain, factual, no exaggeration, no emoji unless the editor used them; per platform: X one or two sentences within the limit, Instagram a fuller caption with up to five hashtags taken from the text, Facebook two short paragraphs, Telegram the news in full with a bold-free first line). Its first line says it is provisional until the team's own samples arrive.

- [ ] **Step 4: Run** `npm run check && npm test` — PASS.

- [ ] **Step 5: Commit** — `git commit -m "Add the drafts Claude returns and the builder that checks them"`

---

### Task 7: The Claude client

**Files:**
- Create: `packages/bot/src/claude/client.ts`, `tests/helpers/fake-claude.ts`
- Test: `packages/bot/tests/claude-client.test.ts`, `tests/claude-live.test.ts`
- Modify: `.github/workflows/ci.yml`

**Interfaces:**
- Consumes: Task 6's schemas and requests; `StepUsage` (Task 2); `BotConfig["claude"]` (Task 1).
- Produces:

```ts
export type ClaudeErrorCode = "refused" | "unavailable" | "auth" | "bad_output";
export class ClaudeError extends Error { code: ClaudeErrorCode; usage: StepUsage[] }
export interface StepResult<T> { output: T; usage: StepUsage[] }     // one usage entry per request sent
export interface ClaudePort {
  understand(input: UnderstandInput): Promise<StepResult<Draft>>;
  edit(input: EditInput): Promise<StepResult<EditOutcome>>;
  platformTexts(input: TextsInput): Promise<StepResult<{ platform: string; text: string }[]>>;
}
export function createClaude(opts: { client: Pick<Anthropic, "beta">; settings: BotConfig["claude"] }): ClaudePort;
```

Every request (verified against the SDK's types):

```ts
client.beta.messages.parse({
  model, max_tokens: 16000,
  betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
  thinking: { type: "adaptive" },
  output_config: { effort, format: zodOutputFormat(schema) },
  system: [{ type: "text", text: request.system, cache_control: { type: "ephemeral" } }],
  messages: [{ role: "user", content: request.content }],
}, { timeout: settings.timeoutMs });
```

- [ ] **Step 1: Write the failing tests** (a stub `client.beta.messages.parse` that records its arguments and returns scripted replies)

```ts
// the request
expect(sent.model).toBe("claude-opus-5-6"); expect(sent.max_tokens).toBe(16000);
expect(sent.betas).toEqual(["server-side-fallback-2026-07-01"]); expect(sent.fallbacks).toBe("default");
expect(sent.thinking).toEqual({ type: "adaptive" }); expect(sent.output_config.effort).toBe("high");
expect(sent.output_config.format.type).toBe("json_schema");
expect(sent.system).toEqual([{ type: "text", text: expect.any(String), cache_control: { type: "ephemeral" } }]);
expect(options.timeout).toBe(120_000);
// each step uses its own model and effort setting
// a finished reply: the parsed output and one usage entry
expect(result.usage).toEqual([{ step: "understand", model: "claude-opus-5-6", servedModel: "claude-opus-5-6",
  inputTokens: 1200, outputTokens: 300, cacheReadTokens: 1000, cacheWriteTokens: 0, stopReason: "end_turn" }]);
// schema_enforcement_failed once, then a good reply: two requests, two usage entries, the second output
// schema_enforcement_failed twice: ClaudeError "bad_output" carrying both usage entries
// parse() throwing an error that is not an API error, or a null parsed_output, counts the same as a schema failure
// stop_reason "refusal": ClaudeError "refused" after ONE request
// stop_reason "max_tokens": ClaudeError "bad_output"
// Anthropic.AuthenticationError and PermissionDeniedError -> "auth"; RateLimitError, APIConnectionError, InternalServerError -> "unavailable"
// edit: an outcome "needs_designer" comes back as { outcome: "needs_designer", brief }
// the fake: scripted replies per step in order, records the inputs it was given, can hold a step until released, can throw a ClaudeError
```

`tests/claude-live.test.ts`, skipped unless `ANTHROPIC_API_KEY` is set (`describe.skipIf`): with the real client and the repository's three templates, one Arabic news text plus `tests/fixtures/photo.jpg` gives a proposal that `buildJobSpec` accepts with `language` starting `ar`; platform texts for the four default platforms come back for every platform, each within its limit. Test timeout 180 s.

- [ ] **Step 2: Run** — FAIL.

- [ ] **Step 3: Implement.** One private `run(step, request, schema)` does the request, the stop-reason checks (before reading the output), the single resend on a schema failure, and the usage entries (`servedModel` from `response.model`; cache tokens from `usage.cache_read_input_tokens` and `usage.cache_creation_input_tokens`). Typed SDK errors are mapped most specific first; anything else is rethrown. In `ci.yml`, add to the Test step `env: ANTHROPIC_API_KEY: ${{ github.event_name == 'push' && secrets.ANTHROPIC_API_KEY || '' }}`.

- [ ] **Step 4: Run** `npm run check && npm test` — PASS; the live test reports as skipped here.

- [ ] **Step 5: Commit** — `git commit -m "Add the Claude client"`

---

### Task 8: Fake Telegram, the bot's frame and permissions

**Files:**
- Create: `packages/bot/src/messages.ts`, `src/access.ts`, `src/app.ts`, `tests/helpers/fake-telegram.ts`, `tests/helpers/app.ts`
- Test: `packages/bot/tests/fake-telegram.test.ts`, `tests/access.test.ts`

**Interfaces:**
- Consumes: `Store`, `BotConfig`, `Logger`, `Clock`, `ClaudePort`, `RendererPort`.
- Produces:

```ts
// app.ts
export interface AppDeps { config: BotConfig; store: Store; log: Logger; clock: Clock; claude: ClaudePort; renderer: RendererPort;
  botInfo?: UserFromGetMe; fetch?: typeof fetch }
export interface App { bot: Bot; start(): Promise<void>; stop(): Promise<void>; settled(): Promise<void> }
export function createApp(deps: AppDeps): App;     // later tasks register their handlers here

// access.ts
export function registerAccess(bot: Bot, deps: AppDeps): void;   // must be registered before every other handler

// messages.ts
export const B: { go: "تنفيذ"; otherTemplate: "قالب آخر"; cancel: "إلغاء"; approve: "اعتماد"; edit: "تعديل";
  retry: "إعادة المحاولة"; allow: "سماح"; deny: "رفض"; reopen: "إعادة فتح"; remove: "إزالة"; back: "رجوع" };
export const M: { /* one function or string per message; later tasks add theirs */ };

// tests/helpers/fake-telegram.ts
export interface FakeUser { id: number; first_name: string; username?: string }
export interface Sent { id: number; chatId: number; method: string; text?: string; caption?: string;
  buttons: { label: string; data: string }[][]; files: { name: string; path?: string }[]; replyTo?: number; deleted: boolean }
export class FakeTelegram {
  attach(bot: Bot): void;                          // every API call lands here; nothing reaches the network
  readonly filesDir: string;                       // getFile hands out paths under it
  text(from: FakeUser, text: string, opts?: { replyTo?: number; chat?: { id: number; type: "group" } }): Promise<number>;
  photo(from: FakeUser, opts: { file: string; caption?: string; groupId?: string; messageId?: number; width?: number; height?: number }): Promise<number>;
  document(from: FakeUser, opts: { file: string; mime: string; name: string; caption?: string; groupId?: string }): Promise<number>;
  video(from: FakeUser, opts?: { caption?: string; groupId?: string }): Promise<number>;
  press(from: FakeUser, message: Sent, label: string): Promise<string | undefined>;   // the callback answer's text; throws if no such button
  pressData(from: FakeUser, messageId: number, data: string): Promise<string | undefined>;
  redeliver(): Promise<void>;                      // sends the last update again, unchanged
  to(chatId: number): Sent[];                      // messages now visible in that chat, edits applied
  calls(method: string): unknown[];
  failNext(method: string, error: { code: number; description: string; retryAfter?: number }, times?: number): void;
}
// tests/helpers/app.ts
export function makeApp(opts?: { env?: Record<string, string>; claude?: FakeClaude; renderer?: FakeRenderer; store?: Store; dataDir?: string }):
  Promise<{ app: App; tg: FakeTelegram; claude: FakeClaude; renderer: FakeRenderer; store: Store; clock: FakeClock; dataDir: string;
            admin: FakeUser; editor: FakeUser /* already allowed */; stranger: FakeUser }>;
```

- [ ] **Step 1: Write the failing tests**

```ts
// the fake itself: a reply with buttons is recorded with its labels and data; editMessageText changes what to() shows;
//   press() on a label that is not there throws; failNext makes the next call fail with a GrammyError of that code
// a group chat gets no answer at all
await tg.text(editor, "مرحبا", { chat: { id: -100, type: "group" } }); expect(tg.to(-100)).toEqual([]);
// a stranger gets an apology; each admin gets a notice with the name, the id and two buttons — once
await tg.text(stranger, "مرحبا");
expect(tg.to(stranger.id).at(-1)?.text).toBe(M.notAllowed);
const notice = tg.to(admin.id).at(-1)!;
expect(notice.text).toContain(stranger.first_name); expect(notice.text).toContain(String(stranger.id));
expect(notice.buttons.flat().map((b) => b.label)).toEqual([B.allow, B.deny]);
await tg.text(stranger, "؟"); expect(tg.to(admin.id).length).toBe(1);
// [سماح]: the user is allowed and told so; the notice loses its buttons and names who decided;
//   the other admin pressing afterwards changes nothing and is told it was already decided
expect(await tg.press(admin, notice, B.allow)).toBeUndefined();
expect(store.getUser(stranger.id)?.status).toBe("allowed"); expect(tg.to(stranger.id).at(-1)?.text).toBe(M.welcome);
expect(await tg.pressData(admin2, notice2.id, `u:${stranger.id}:deny`)).toBe(M.alreadyDecided);
// [رفض]: denied; the denied user's next message gets M.denied and admins hear nothing more
// an editor who forges u:<id>:allow is refused and nothing changes
expect(await tg.pressData(editor, 1, `u:${stranger.id}:allow`)).toBe(M.adminsOnly);
// admins named in the settings need no row and are recorded as admins on first contact
// /start and /help answer M.help; /users from an editor answers M.adminsOnly
// /users from an admin lists the allowed editors, each with [إزالة]; pressing it removes the editor
// a removed editor is checked on buttons too: pressing a button on an old message is answered M.notAllowed and nothing runs
// a removed editor who writes again gets the apology and the admins get a fresh notice
// an error thrown by a handler is logged without the token and the editor gets M.unexpected
```

- [ ] **Step 2: Run** — FAIL.

- [ ] **Step 3: Implement.** `FakeTelegram.attach` installs one transformer on `bot.api.config` that never calls `prev`: it assigns message ids, records what was sent, applies edits and deletions, and answers `getFile` with a path under `filesDir` (a copy of the fixture). `createApp` builds `new Bot(config.token, { client: { apiRoot }, botInfo })`, adds `autoRetry()`, drops every update that is not from a private chat, registers access, then the rest, and installs `bot.catch`. `settled()` resolves when no background work started by a handler is still running (later tasks register their work with it). Access: user lookup on every update; `callback_query` updates are refused through `answerCallbackQuery`. All wording lives in `messages.ts`; the button labels above are fixed by the spec.

- [ ] **Step 4: Run** `npm run check && npm test` — PASS.

- [ ] **Step 5: Commit** — `git commit -m "Add the bot's frame, a fake Telegram and permissions"`

---

### Task 9: Receiving a request

**Files:**
- Create: `packages/bot/src/intake.ts`, `src/telegram-files.ts`
- Modify: `src/app.ts`, `src/messages.ts`
- Test: `packages/bot/tests/intake.test.ts`, `tests/telegram-files.test.ts`

**Interfaces:**
- Consumes: `Store`, `Clock`, `AppDeps`, `inputName`, `jobDir`.
- Produces:

```ts
// intake.ts
export function registerIntake(bot: Bot, deps: AppDeps, on: {
  ready(jobId: number): void;                                   // the job has its media and its text
  text(ctx: Context, text: string): Promise<boolean>;           // lets later tasks claim a text (an edit, an answer); false = not claimed
}): void;
// telegram-files.ts
export class DownloadError extends Error { code: "too_big" | "outside" | "failed" }
export interface TelegramFiles { fetch(fileId: string, dest: string): Promise<{ bytes: number }> }
export function createTelegramFiles(opts: { api: Api; token: string; apiRoot: string; filesDir?: string; fetch?: typeof fetch }): TelegramFiles;
```

- [ ] **Step 1: Write the failing tests**

```ts
// media with text starts a job at once
await tg.photo(editor, { file: photo, caption: "نص الخبر" });
expect(ready).toEqual([1]); expect(store.getJob(1)).toMatchObject({ editorText: "نص الخبر", ownerId: editor.id });
expect(store.listMedia(1)).toMatchObject([{ mediaId: "m1", kind: "image", sentAsFile: false }]);
// the largest size of a photo is the one kept
// media without text: the bot asks for the text; the next text within ten minutes completes the job
await tg.photo(editor, { file: photo }); expect(tg.to(editor.id).at(-1)?.text).toBe(M.sendText(1));
clock.advance(600_000); await tg.text(editor, "النص"); expect(ready).toEqual([2]);
// one millisecond later is too late: the bot asks for the media and the waiting job is expired
await tg.photo(editor, { file: photo }); clock.advance(600_001); await tg.text(editor, "النص");
expect(tg.to(editor.id).at(-1)?.text).toBe(M.sendMedia); expect(store.getJob(3)?.state).toBe("expired");
// text with nothing waiting asks for the media
// more pictures sent one by one while a job waits for its text join that job (up to ten) and the request for text is not repeated
// an album: three photos of one group arriving as messages 12, 10, 11 with the caption on the second
//   -> after albumWaitMs exactly one job, media in message order, text = the caption, ready called once
// an album without a caption asks for the text once
// an eleventh picture is refused with M.tooMany(10) and the job keeps its ten
// a picture sent as a file (image/png document) is sentAsFile; a PDF gets M.unsupportedKind and no job
// a video, an animation or a video document gets M.videoLater and no job;
//   an album of two photos and a video becomes a job of two with one note M.videoSkipped(1)
// Review Focus 1: the same update delivered twice makes one job with one media
await tg.photo(editor, { file: photo, caption: "خبر" }); await tg.redeliver();
expect(store.listJobs({ ownerId: editor.id }).length).toBe(1); expect(store.listMedia(1).length).toBe(1);
// Review Focus 2: a text of 4096 characters that completes a waiting job waits albumWaitMs for its continuation;
//   the second part joins the job's text ("part1\npart2") and ready is called once; a short text does not wait
// a text that `on.text` claims is not treated as a request
// downloads
//   cloud: fetch is called with `${apiRoot}/file/bot${token}/${file_path}`, the body lands at dest, bytes are reported
//   a failed download throws DownloadError "failed" whose message does not contain the token
//   a body longer than the file_size Telegram announced is cut off with "too_big" and no file is left
//   local server: a file_path under filesDir is copied; one outside it (or reaching out through ..) throws "outside"
```

- [ ] **Step 2: Run** — FAIL.

- [ ] **Step 3: Implement.** A message becomes media by kind: `photo` (largest size), `document` with an `image/*` mime type or an image extension; videos and other kinds are answered and dropped. Media is recorded in the job the moment it arrives (album items find their job through `media_group_id`; a lone picture without text joins the chat's collecting job or opens one), so nothing is held only in memory. Timers (album quiet period, long-text continuation) are `clock.after` callbacks; the ten-minute window is measured from the job's last media. A text counts as "may continue" when it is at least 4000 characters long. `ready(jobId)` is called after `moveJob(collecting → understanding)` succeeds, which is what makes a redelivered update harmless.

- [ ] **Step 4: Run** `npm run check && npm test` — PASS.

- [ ] **Step 5: Commit** — `git commit -m "Turn messages into requests"`

---

### Task 10: Understanding and the proposal

**Files:**
- Create: `packages/bot/src/engine.ts`
- Modify: `src/app.ts`, `src/messages.ts`
- Test: `packages/bot/tests/proposal.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces:

```ts
export class JobEngine {
  constructor(deps: AppDeps & { files: TelegramFiles; track(work: Promise<unknown>): void });
  begin(jobId: number): Promise<void>;                               // download, inspect, understand, propose
  answer(jobId: number, text: string): Promise<void>;                // the editor's answer to the one question
  chooseTemplate(jobId: number, templateId: string): Promise<void>;
  cancel(jobId: number, by: number): Promise<boolean>;
  retry(jobId: number): Promise<void>;
  /** Runs `fn` alone for that job: two actions on one job never interleave. */
  exclusive<T>(jobId: number, fn: () => Promise<T>): Promise<T>;
}
export function registerJobActions(bot: Bot, deps: AppDeps, engine: JobEngine): void;   // the j:… buttons; owner or admin only
```

- [ ] **Step 1: Write the failing tests**

```ts
// the receipt appears at once and becomes the proposal
await tg.photo(editor, { file: photo, caption: "نص الخبر" });
expect(tg.to(editor.id).at(-1)?.text).toBe(M.receiptWorking(1));
await app.settled();
const proposal = tg.to(editor.id).at(-1)!;
expect(proposal.text).toContain("استلمت الطلب #1 · القالب المقترح: «خبر» · المقاسات: 9:16 و 1:1");
expect(proposal.text).toContain("العنوان على التصميم: «افتتاح الخط الجديد»");
expect(proposal.buttons.flat().map((b) => b.label)).toEqual([B.go, B.otherTemplate, B.cancel]);
expect(tg.to(editor.id).length).toBe(1);                      // the receipt was edited, not followed by a second message
expect(store.getJob(1)).toMatchObject({ state: "proposed", specRev: 1 });
expect(parseJobSpec(JSON.parse(readFileSync(path.join(jobDir(dataDir, 1), "job.json"), "utf8"))).pieces.length).toBe(1);
expect(store.events(1).map((e) => e.to)).toEqual(["collecting", "understanding", "proposed"]);
expect(store.usageOf(1).map((u) => u.step)).toEqual(["understand"]);
// what Claude was given: the editor's text, one brief per picture with the inspected size and a snapshot, the three templates, the default sizes
// an album of three is proposed with "· 3 شرائح"
// a question: the bot sends it, the job waits; the editor's next text is the answer and Claude gets the exchange;
//   a second question is not asked: the job fails with M.failed.understanding and [إعادة المحاولة]
// a draft the catalog refuses is sent back once with its problems; refused twice -> failed, [إعادة المحاولة]; the button runs understanding again
// Claude refusing -> M.claudeRefused (no retry button: the editor rewrites the text and sends again)
// Claude unreachable -> M.claudeUnavailable with [إعادة المحاولة]; a bad key -> the same message, and admins get M.adminClaudeAuth once however many jobs hit it
// a picture that cannot be read -> M.mediaProblem("corrupt", 2) naming which picture, no retry button; "unsupported" names JPEG and PNG
// a download that fails -> M.failed.download with [إعادة المحاولة]
// [قالب آخر] shows one button per template and [رجوع]; choosing «اقتباس» asks Claude again with pinnedTemplateId "quote" and updates the proposal
// [إلغاء] cancels: the message says so and has no buttons; a later press on the old [تنفيذ] is answered M.stale
// another editor pressing this job's button is answered M.notYours; an admin may
// usage is recorded even when the step fails
// the update handler does not wait for Claude: while understanding is held, another editor's /help is answered
```

- [ ] **Step 2: Run** — FAIL.

- [ ] **Step 3: Implement.** `begin` runs outside the update handler (`track`ed), inside `exclusive`: download each media into `input/` (skipping files already there), `renderer.inspect`, `claude.understand`, `buildJobSpec` with one corrective resend, `writeJobSpec`, then edit the receipt into the proposal and move to `proposed`. The message is sent before the state moves, so a failed send leaves the job where recovery finds it. Every failure moves the job to `failed` with `{ stage, code, detail }`, logs the detail and tells the editor in Arabic; `retry` re-enters the failed stage. Usage entries are stored whether the step succeeded or threw.

- [ ] **Step 4: Run** `npm run check && npm test` — PASS.

- [ ] **Step 5: Commit** — `git commit -m "Understand a request and propose a design"`

---

### Task 11: The queue, the preview and edits

**Files:**
- Create: `packages/bot/src/queue.ts`, `src/delivery.ts`
- Modify: `src/engine.ts`, `src/app.ts`, `src/messages.ts`
- Test: `packages/bot/tests/queue.test.ts`, `tests/preview.test.ts`, `tests/edit.test.ts`

**Interfaces:**
- Produces:

```ts
// queue.ts
export class RenderQueue {
  constructor(opts: { slots: number; store: Store; clock: Clock;
    run(job: JobRow, quality: Quality, signal: AbortSignal): Promise<void> });
  wake(): void;                       // start whatever may start now
  abort(jobId: number): void;         // stops that job's running render, if any
  running(): number[];
  idle(): Promise<void>;
}
// engine.ts additions
go(jobId: number): Promise<boolean>;                                   // proposed -> preview_queued; false when it was not proposed
requestEdit(jobId: number, words: string): Promise<void>;
// delivery.ts
export function sendPreview(api: Api, job: JobRow, result: JobResult, opts: { dir: string; note?: string; lowRes: "none" | "photo" | "file" }): Promise<number[]>;   // ids of the messages sent
```

- [ ] **Step 1: Write the failing tests**

```ts
// queue (fake renderer, held renders)
//   slots 1: A final queued first, B preview queued second -> B renders first
//   slots 2: two jobs render at once, a third waits; when one finishes the third starts
//   abort(job) aborts that job's signal only
// [تنفيذ] gives a preview; one picture is one photo message with the buttons under it
await tg.press(editor, proposal, B.go); await app.settled();
const preview = tg.to(editor.id).at(-1)!;
expect(preview.method).toBe("sendPhoto"); expect(preview.files[0]?.path).toMatch(/output\/preview\/p1-1x1\.jpg$/);
expect(preview.caption).toContain("معاينة سريعة");
expect(preview.buttons.flat().map((b) => b.label)).toEqual([B.approve, B.edit, B.otherTemplate]);
expect(store.getJob(1)?.state).toBe("preview_ready");
// several pictures: one media group in piece then size order, then one text message carrying the buttons
// Review Focus 1: [تنفيذ] pressed twice renders once
// a picture below the published size: the preview's text ends with the line «للحصول على أعلى جودة أرسلها كملف»
//   when it came as a compressed photo, and with M.lowResFile when it was already sent as a file
// text that does not fit: the bot asks Claude to shorten that field (the instruction names the field's label, the size and the ratio),
//   up to fitAttempts rounds; when a round fits, the preview arrives with M.shortened
// still too long after the rounds: M.overflow("العنوان", "9:16"), the job is back at `proposed` with the proposal's buttons
// characters the brand's fonts lack: M.missingGlyphs("العنوان", ["С", "★"]), back at `proposed`
// any other failure: M.failed.preview with [إعادة المحاولة]; the button queues the preview again
// an edit by replying to the preview: Claude gets the instruction, the current draft and the preview pictures (at most four);
//   the new draft raises specRev and a new preview arrives
// [تعديل] asks M.typeEdit and takes the next text as the instruction
// a reply to the proposal edits the proposal in place: no preview is rendered
// "أضف مقاس 16:9": the edited draft has three sizes and the preview has three pictures
// Review Focus 3: an edit sent while the preview renders aborts that render; exactly one preview message exists afterwards and it shows specRev 2
// Review Focus 4: [اعتماد] on the first preview after the second arrived is answered M.stalePreview and nothing is queued
// "needs designer": the editor gets M.needsDesigner, the draft is unchanged and the preview's buttons still work
// a question from the edit step is sent as it is and changes nothing
// an edited draft the catalog refuses twice: M.failed.edit, the old draft stays in force
// each edit's usage is recorded with step "edit"
```

- [ ] **Step 2: Run** — FAIL.

- [ ] **Step 3: Implement.** The queue takes `store.nextQueued()` while it has a free slot, moves the job to `previewing` / `rendering_final` by compare-and-set and calls `run`. The engine's preview run notes `specRev`, renders, and discards its result if the revision changed or the job left `previewing` meanwhile. Buttons that act on a revision carry it (`j:<id>:ok:<rev>`), and every preview message is linked to the job with its revision. An edit moves the job to `editing` (remembering where it came from in `pending`), aborts a running render of that job, calls `claude.edit` with the current draft, validates through `buildJobSpec` with one corrective resend, and then goes to `preview_queued`, or back to `proposed` when the edit came from the proposal. The automatic shortening is the same edit step with an instruction the bot writes itself. Texts route in this order: a reply to a job's message, the chat's awaiting state, a collecting job, otherwise "send the media".

- [ ] **Step 4: Run** `npm run check && npm test` — PASS.

- [ ] **Step 5: Commit** — `git commit -m "Queue renders, show previews and apply edits"`

---

### Task 12: Approval, the final render, delivery and platform texts

**Files:**
- Modify: `packages/bot/src/engine.ts`, `src/delivery.ts`, `src/app.ts`, `src/messages.ts`
- Test: `packages/bot/tests/final.test.ts`

**Interfaces:**
- Produces:

```ts
// engine.ts
approve(jobId: number, rev: number): Promise<"queued" | "stale" | "not_ready">;
retryTexts(jobId: number): Promise<void>;
// delivery.ts
export function finalFileName(jobId: number, pieceId: string, size: SizeId, ext: string): string;   // relspot-<job>-<piece>-<slug>.<ext>
export class StatusMessage { constructor(api: Api, store: Store, clock: Clock, job: JobRow); set(text: string): Promise<void> }   // one message, edited at most once a second
```

- [ ] **Step 1: Write the failing tests**

```ts
await tg.press(editor, preview, B.approve); await app.settled();
expect(store.getJob(1)?.state).toBe("delivered");
// finals are documents, one per piece and size in order, never photos
const docs = tg.to(editor.id).filter((m) => m.method === "sendDocument");
expect(docs.map((d) => d.files[0]?.name)).toEqual(["relspot-1-p1-9x16.jpg", "relspot-1-p1-1x1.jpg"]);
expect(docs.map((d) => d.caption)).toEqual(["#1 · 9:16", "#1 · 1:1"]);      // an album adds "· شريحة 2"
expect(renderer.calls.filter((c) => c.quality === "final").length).toBe(1);
// one status message for the whole run: queued -> rendering done/total -> delivered with the number of files; never two status messages
// one message per platform, in the order of the setting; the body is the post text and nothing else;
//   one button that does nothing, labelled with the platform and the count: "إكس · 214/280"
const posts = tg.to(editor.id).filter((m) => m.buttons.flat().some((b) => b.data === "n"));
expect(posts.map((p) => p.buttons[0]?.[0]?.label.split(" · ")[0])).toEqual(["إكس", "إنستغرام", "فيسبوك", "تيليجرام"]);
expect(posts[0]?.text).toBe(xText);
// Claude was asked once for the texts, with the editor's text, brand/voice.md and the four platforms
// a missing platform or a text over its limit is sent back once with the problem; still over -> delivered with "⚠️ 310/280" on its button
// the texts step failing does not hold the files back: they arrive, then M.textsFailed with [إعادة المحاولة], which runs the texts alone
// Review Focus 1: [اعتماد] pressed twice -> one final render and one set of documents
// Review Focus 4: [اعتماد] carrying an old revision -> M.stalePreview, nothing queued
// a failed final render -> M.failed.final with [إعادة المحاولة]; the button queues the final again
// Review Focus 5: a 429 on the second document is retried and every file arrives exactly once;
//   a hard failure on the second document -> the job is failed at stage "delivery"; [إعادة المحاولة] sends only what is missing
// after delivery work/ is gone, input/ and output/final/ remain, and the job's bytes are updated
// the texts step's usage is recorded with step "texts"
```

- [ ] **Step 2: Run** — FAIL.

- [ ] **Step 3: Implement.** `approve` is `moveJob(preview_ready → final_queued)` guarded by the revision. The final run renders with `onProgress` feeding the status message, then moves to `delivering`; the texts step starts when the job is approved and is awaited before delivery ends. Each document and each platform message is recorded with `markDelivered` under a key (`file:<piece>:<size>`, `text:<platform>`) and skipped when its key is already there. `autoRetry` handles Telegram's `retry_after`. Read `brand/voice.md` once at start (from the renderer's brand folder).

- [ ] **Step 4: Run** `npm run check && npm test` — PASS.

- [ ] **Step 5: Commit** — `git commit -m "Approve, render the finals and deliver files with platform texts"`

---

### Task 13: Commands

**Files:**
- Create: `packages/bot/src/commands.ts`
- Modify: `src/engine.ts` (`reopen`), `src/app.ts`, `src/messages.ts`
- Test: `packages/bot/tests/commands.test.ts`

**Interfaces:**
- Produces: `registerCommands(bot: Bot, deps: AppDeps, engine: JobEngine, queue: RenderQueue): void`; `engine.reopen(jobId: number): Promise<"queued" | "media_gone" | "not_finished">`; `COMMANDS: { command: string; description: string }[]` (for `setMyCommands`).

- [ ] **Step 1: Write the failing tests**

```ts
// /templates: one media group of three photos (each template's preview.jpg), captions "«خبر» — <description>"
// /status with nothing running: M.noRunning. With jobs: one line each — number, state in Arabic, and the place in the queue
//   (job 3 waiting behind two others reads "الثالث في الطابور"); an editor sees their own jobs, an admin sees all
// /history: the editor's last ten jobs, newest first: number, template name, state, date; [إعادة فتح] only on finished jobs that still have their media
// [إعادة فتح] on a delivered job: a new preview of the same draft; approving it delivers a second set (round 2), and the first set's records stay
// [إعادة فتح] after the media was deleted: M.mediaGone
// /cancel with one running job cancels it; while it renders, the render's signal is aborted and the queue's slot is free again
// /cancel with several: one button per job "إلغاء #n"; with none: M.nothingToCancel
// an unknown command answers M.help
// COMMANDS lists start, help, templates, status, history, cancel (users is offered to admins only)
```

- [ ] **Step 2: Run** — FAIL.

- [ ] **Step 3: Implement.** `/users` moves here from `access.ts` only if that keeps `access.ts` smaller; otherwise it stays. `reopen` raises `round`, moves the finished job to `preview_queued` with its last draft and wakes the queue.

- [ ] **Step 4: Run** `npm run check && npm test` — PASS.

- [ ] **Step 5: Commit** — `git commit -m "Add the editors' commands"`

---

### Task 14: Storage

**Files:**
- Create: `packages/bot/src/storage.ts`
- Modify: `src/intake.ts`, `src/engine.ts`, `src/app.ts`, `src/messages.ts`
- Test: `packages/bot/tests/storage.test.ts`

**Interfaces:**
- Produces:

```ts
export interface DiskProbe { disk(dir: string): Promise<{ totalBytes: number; freeBytes: number }> }
export const systemDisk: DiskProbe;        // fs.statfs
export function estimateJobBytes(input: { inputBytes: number; pictures: number; sizes: SizeId[]; imageScale: number }): number;
export class Storage {
  constructor(deps: { store: Store; disk: DiskProbe; clock: Clock; dataDir: string; settings: BotConfig["storage"]; log: Logger });
  admit(bytes: number): Promise<{ ok: true } | { ok: false; reason: "disk_guard" | "over_budget" }>;   // frees space first when it can
  sweep(): Promise<{ expired: number[]; evicted: number[] }>;      // retention, then the budget
  usedBytes(): number;                                             // the sum of the jobs' recorded bytes
}
```

`AppDeps` gains `disk?: DiskProbe` (default `systemDisk`).

- [ ] **Step 1: Write the failing tests**

```ts
// the estimate: the inputs twice (the original and its working copy) plus one byte per pixel of every final and half that per preview pixel
expect(estimateJobBytes({ inputBytes: 1_000_000, pictures: 1, sizes: ["1:1"], imageScale: 2 })).toBe(2_000_000 + 2160 * 2160 + 1080 * 1080 / 2);
// the budget is budgetPct of the data disk; the bot's own jobs are measured against it
// over budget: media of the oldest finished jobs goes first (input/, work/, output/), until the request fits;
//   running jobs are never touched; the job's row stays and gets mediaDeletedAt
// a request that still does not fit is refused: the editor gets M.tooBig and no job is created
// the guard: free space under minFreeBytes (5% of the disk when unset) refuses every new request with M.diskFull
//   and tells the admins once; when space returns, the next shortage tells them again
// retention: a job finished 31 days ago loses its media in a sweep; one finished 29 days ago keeps it
// a sweep runs when the app starts and every hour after (fake clock)
// a job whose media is gone still shows in /history, without [إعادة فتح]
```

- [ ] **Step 2: Run** — FAIL.

- [ ] **Step 3: Implement.** Intake calls `admit` with the estimate (Telegram's announced file sizes, the default sizes) before it records a new job's first media. Eviction order: finished jobs by `finishedAt`, oldest first. `usedBytes` trusts the `bytes` column that download and delivery keep current.

- [ ] **Step 4: Run** `npm run check && npm test` — PASS.

- [ ] **Step 5: Commit** — `git commit -m "Keep the disk within its budget"`

---

### Task 15: Recovery, the entry point, the demo and the documents

**Files:**
- Create: `packages/bot/src/main.ts`, `scripts/demo-conversation.ts`, `examples/conversation/README.md`
- Modify: `packages/bot/src/app.ts`, `src/engine.ts`, `src/messages.ts`, root `package.json` (script `"demo": "tsx scripts/demo-conversation.ts"`), `.gitignore` (`examples/conversation/output`), `README.md`
- Test: `packages/bot/tests/recovery.test.ts`, `tests/acceptance.test.ts`, `tests/main.test.ts`

**Interfaces:**
- Produces: `App.start()` now recovers first; `engine.recover(): Promise<void>`; `main.ts` exports `run(env): Promise<App>` and calls it only when executed directly.

- [ ] **Step 1: Write the failing tests**

```ts
// each case: drive a job to a state, drop the app without letting it finish (held fakes), then start a new app on the same database and folder
// understanding -> understood again, the proposal arrives, and the editor reads M.resumed(1)
// previewing -> queued again; one preview arrives
// rendering_final -> queued again; the files arrive once
// delivering with one of two files already sent -> only the second is sent
// editing -> the stored instruction is applied
// Review Focus 5: a job at `proposed` whose proposal never reached Telegram (the send failed) gets its proposal at recovery
// an album whose quiet period ended while the bot was down begins
// a job that was collecting and is past its ten minutes is expired, silently
// at start each admin receives M.started(<version from package.json>)
// stop() waits for a running render, then closes the renderer and the store; no handler runs after it
// main: run() with a missing token rejects with BotConfigError naming RELSPOT_BOT_TOKEN and starts nothing
// acceptance — real renderer, fake Claude, fake Telegram, the repository's templates and brand:
//   stranger asks -> admin allows -> photo + Arabic text -> proposal -> [تنفيذ] -> preview (1080x1920 and 1080x1080 JPEGs)
//   -> an edit by reply -> second preview -> [اعتماد] -> two documents that are JPEGs of 2160x3840 and 2160x2160, four platform messages
//   and the database holds every transition from collecting to delivered
```

- [ ] **Step 2: Run** — FAIL.

- [ ] **Step 3: Implement.** `recover()` goes through every unfinished job: states that mean "working" go back to the stage's start (`previewing → preview_queued`, `rendering_final → final_queued`, `understanding` and `editing` re-run, `delivering` resumes); states that wait for the editor are checked for their message (`receiptMessageId`, linked preview) and the message is sent if it never arrived. `main.ts`: load both configs, create the logger with the token and the API key as secrets, the store at `<dataDir>/relspot.db`, the local renderer, `new Anthropic()`, the app; `setMyCommands`; long polling with `allowed_updates: ["message", "callback_query"]`; stop on SIGINT and SIGTERM. `scripts/demo-conversation.ts` plays the acceptance conversation (real Claude when a key is present, the scripted one otherwise, and it says which) and writes `examples/conversation/output/transcript.md` plus the delivered files. `README.md` gains a section «البوت»: what it does, how to run it, the settings table, and how to run the demo.

- [ ] **Step 4: Run** `npm run check && npm test`, then `npm run demo` — PASS, and the transcript and the pictures exist.

- [ ] **Step 5: Commit** — `git commit -m "Resume after a restart, add the entry point and a demo conversation"`

---

## Closing check

- [ ] `npm run check && npm test` on the finished branch — PASS.
- [ ] `npm run demo` — the transcript shows the whole conversation and the final files open as pictures of the expected sizes.
- [ ] `git grep -n -i -E "api[_-]?key|token" -- . ':!package-lock.json' | grep -v -E "RELSPOT_BOT_TOKEN|ANTHROPIC_API_KEY|123:ABC|inputTokens|outputTokens|Tokens|max_tokens"` — no secret value in the repository.
- [ ] Push the branch and confirm the CI run is green.
