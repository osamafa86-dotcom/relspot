# Phase 5: Free Edit and New Style Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An editor asks in words for a change no template field covers, or for a whole new style (described, or shown by a reference picture), gets a preview of it with the request's own content, and after the finals can save the style as a template the whole team uses; an admin can delete saved templates.

**Architecture:** A fourth model step, the designer, writes the files of a template. The bot checks them (allowed names, size, a valid description, no script), puts them in the job's own folder, has the renderer draw a quick check of every size, and shows the model its own result with what the program found, up to a set number of correction rounds. A job's own template lives in the database and is laid out as `<job folder>/custom/`, where the renderer reads it for that job only; the original template never changes. A saved style is a row of the database (so it is in every backup), laid out under `<data>/templates/`, which the renderer loads as a second root and reloads when told.

**Tech Stack:** `@anthropic-ai/sdk` (streamed structured output for the designer) and Gemini's REST API behind the same port, zod 4, better-sqlite3 (schema version 3), grammy, the existing renderer (Playwright Chromium, sharp), vitest.

**Spec:** `docs/superpowers/specs/2026-12-30-relspot-bot-design.md` (sections 2, 4, 7, 8, 11, 14). The template contract the designer writes to: `templates/README.md`.

## Global Constraints

- **The designer has no tools.** Its whole answer is structured output: files as text. The bot writes nothing the check has not passed.
- **What a design may hold:** `template.json`, `index.html`, and files named `[a-z0-9][a-z0-9-]*.(css|svg)`. No script except the shared runtime, no inline event handler, no `javascript:` address. At most 12 files and 256 KB together; both are settings.
- **The original never changes.** A change the fields do not cover is made to a copy that belongs to the one job.
- **Rules of every step hold for the designer:** no added fact, no changed meaning, text in the editor's language. The text on a designed template is the editor's.
- **At most 3 correction rounds** (a setting), then the result goes to the editor. Nothing clipped is ever delivered: the ordinary preview path, with its checks, still runs after the designer.
- **A final the editor never previewed is never delivered:** a designed style reaches the editor as a preview with the usual buttons.
- **Models:** the designer runs on `claude-fable-5-2` by default, the other steps stay on `claude-opus-5-6`. Each is a setting. Usage of every request is recorded with the job.
- **Team templates are in the backup:** they are rows of the database; their folders are only laid out from it.
- **No ceilings in code:** rounds, sizes, time and token limits are settings with defaults.
- **The repository is public:** no secret, no private path, no real footage or reference picture in it.
- **Language:** identifiers, comments and commit messages in English. What an editor reads is Arabic and lives in `messages.ts`. `templates/README.md` and the runbook are Arabic.
- Every task ends with `npm run check && npm test` passing.

## Not in this plan

- Anything that runs on the owner's server. Updating the bot there needs the owner's go-ahead at that time.
- A Claude key: the owner arranges it. Until then the designer runs on the provider the server has, and the live check in CI is Gemini's.
- Editing a saved team template in place, renaming it, or sharing templates between installations.
- Pictures, fonts or other binary files written by the model.

## Review Focus

1. **A design that asks for more than it may:** a file named `../x`, `run.js` or `a.png`, a `<script>` of its own, an `onload=` handler, an address on the internet, 5 MB of CSS. None of it reaches the disk or the renderer; the model is told what was refused and the editor's job goes on. (Task 3)
2. **A designer that never gets it right:** every round overflows, or the description stays invalid. After the last round the job returns to where it was, with its earlier template and preview intact, and the editor is told. (Tasks 1, 6)
3. **Cancel, an edit, or a restart in the middle of designing:** the model call's late answer is dropped, the check render stops, the job's earlier template is back, and after a restart the designing starts again from the request. (Task 6)
4. **A reference picture sent as an album, as a file, or with no words:** the first picture is the reference, the others start no new request, and a picture alone is enough. (Task 7)
5. **A saved template that is deleted while jobs use it, or whose name is taken, empty, or 500 characters long:** deleting is refused while an unfinished job uses it; a finished job that used it cannot be reopened and says why; a bad name is asked for again. (Tasks 8, 9)

---

### Task 1: A job's own template, and the check render

**Files:**
- Modify: `packages/core/src/manifest.ts`, `packages/core/src/index.ts`, `packages/renderer/src/templates.ts`, `packages/renderer/src/job-runner.ts`, `packages/renderer/src/port.ts`, `packages/renderer/src/server.ts` (quality check), `packages/renderer/src/cli.ts` (if it lists qualities), `templates/README.md`
- Test: `packages/renderer/tests/own-template.test.ts`

**Interfaces:**
- Produces:

```ts
// @relspot/core
/** The id, and the folder inside a job's folder, of the template that belongs to that job alone. */
export const OWN_TEMPLATE_ID = "custom";

// @relspot/renderer
/** "check" is a preview's settings, written to output/check/: a clip gives its stills only. */
export type Quality = "preview" | "final" | "check";
export type JobFailureCode = /* existing */ | "invalid_template";
export type TemplateProblemCode = /* existing */ | "reserved_id";
```

- `renderJob`: when `<jobDir>/custom/template.json` exists, the folder is loaded with `loadTemplate` and stands for the id `custom` in that job only. A folder that cannot be loaded fails each piece that names `custom` with `invalid_template` and the loader's message; other pieces render.
- `loadCatalog`: a folder named `custom` under a root is skipped with the problem `reserved_id`.

- [ ] **Step 1: Write the failing tests** in `own-template.test.ts`, with the fixtures helper the renderer tests already use (`tests/helpers`): a job folder with one picture.

```ts
test("a job renders with the template in its own folder", ...)
// custom/ holds a copy of templates/frame with id "custom" and a caption box coloured rgb(255,0,0);
// piece.templateId = "custom" → result.ok, and the pixel at the strip is red-dominant (sharp raw read)
test("the same id means nothing to another job", ...)          // no custom/ → failure code "unknown_template"
test("a broken own template fails only the pieces that use it", ...)
// custom/template.json = "{" ; pieces p1 (custom) and p2 (frame) → failures [{pieceId:"p1", code:"invalid_template"}], p2 drawn
test("a root may not hold a template called custom", ...)      // loadCatalog → problems[0].code === "reserved_id"
test("a check draws stills only and leaves the preview alone", ...)
// job with a clip (helpers' generated clip): render preview, then check →
// output/check holds .jpg for every size and no .mp4; output/preview/result.json is byte-identical to before
```

- [ ] **Step 2: Run** `npx vitest run packages/renderer/tests/own-template.test.ts` — Expected: FAIL (`OWN_TEMPLATE_ID` is not exported; `"check"` is not a quality).
- [ ] **Step 3: Implement.** In `renderJob`, build the job's catalogue once (`new Map(deps.catalog)` plus the own template) and pass `{ ...deps, catalog }` to the piece renderers. `check` uses every preview setting (`scale`, `format`, `jpegQuality`, urgency) and skips the moving clip; `stepsOf` counts accordingly. The HTTP server accepts `"check"` where it validates the quality.
- [ ] **Step 4: Run** the test file — Expected: PASS. Run `npx vitest run packages/renderer` — Expected: PASS.
- [ ] **Step 5:** Add to `templates/README.md` (Arabic), under «قواعد يفرضها النظام»: the name `custom` is reserved for a request's own template. Commit: `renderer: a job's own template and the check render`.

### Task 2: Team templates in the renderer: a second root, reload, previews

**Files:**
- Modify: `packages/renderer/src/config.ts`, `packages/renderer/src/previews.ts`, `packages/renderer/src/port.ts`, `packages/renderer/src/server.ts`, `packages/renderer/src/remote.ts`, `packages/renderer/src/index.ts`, `deploy/env.example`
- Test: `packages/renderer/tests/team-templates.test.ts`, additions to `packages/renderer/tests/config.test.ts` and the server/remote test file

**Interfaces:**
- Produces:

```ts
export interface TemplateInfo { manifest: TemplateManifest; previewFile?: string; builtin: boolean; /** The template's folder. */ dir: string }
export interface RendererPort {
  /* existing */
  /** Reads the template folders again: what was saved or deleted since. Team templates without a preview get one. */
  reload(): Promise<TemplateProblem[]>;
}
/** Draws preview.jpg into the template's folder from its example text and the shared sample photo. */
export function writePreview(deps: RenderDeps, template: LoadedTemplate): Promise<string>;
export type TemplateProblemCode = /* existing */ | "preview_failed";
```

- `loadRendererConfig`: without `RELSPOT_TEMPLATE_ROOTS`, the roots are the repository's `templates` and, when `RELSPOT_DATA_DIR` is set, `<RELSPOT_DATA_DIR>/templates` (not built-in). `RELSPOT_TEMPLATE_ROOTS` still replaces both.
- `POST /v1/reload` answers `{ templates: TemplateInfo[], problems: TemplateProblem[] }`; `connectRenderer(...).reload()` posts it and replaces the list `templates()` returns.
- A reload changes the catalogue in place: a render that already holds a template finishes with it.

- [ ] **Step 1: Write the failing tests.**

```ts
test("without a roots setting, the data folder's templates are the second root", ...)   // config
test("a reload finds a template saved since, and draws its preview", ...)
// local renderer over a temp data dir; copy templates/frame to <data>/templates/team-1 with id "team-1";
// reload() → templates() has team-1, builtin false, previewFile exists on disk, dir is the folder
test("a reload forgets a template whose folder is gone", ...)
test("a team template whose preview cannot be drawn is still offered", ...)
// index.html asks for a missing file → templates() has it without previewFile; problems has code "preview_failed"
test("a reload over HTTP changes what the client lists", ...)   // startRendererServer + connectRenderer
```

- [ ] **Step 2: Run** `npx vitest run packages/renderer/tests/team-templates.test.ts` — Expected: FAIL (`reload` is not a function).
- [ ] **Step 3: Implement.** `writePreviews` becomes a loop over `writePreview` for built-ins. The local renderer runs the same routine at start and on `reload`: load the catalogue, draw the missing previews of team templates (a failure becomes a `preview_failed` problem), rebuild the list.
- [ ] **Step 4: Run** `npx vitest run packages/renderer` — Expected: PASS.
- [ ] **Step 5:** `deploy/env.example`: say that team templates live in the data folder and that `RELSPOT_TEMPLATE_ROOTS` replaces both roots. Commit: `renderer: team templates as a second root, reloaded on request`.

### Task 3: Design files: the check, and folders laid out from stored files

**Files:**
- Create: `packages/bot/src/design-files.ts`
- Test: `packages/bot/tests/design-files.test.ts`

**Interfaces:**
- Produces:

```ts
export interface DesignFile { name: string; content: string }
/** A template's file as the database holds it. */
export interface StoredFile { name: string; base64: string }
export interface DesignLimits { maxFiles: number; maxBytes: number }
export type CheckedDesign =
  | { ok: true; manifest: TemplateManifest; files: StoredFile[] }
  | { ok: false; problems: string[] };
/**
 * Checks what the designer wrote. `fields` are the request's values for the design's fields: they
 * must suit the description, and become its example. `carried` are files of the template it started
 * from that are not text; they are kept as they are. The id is always set to OWN_TEMPLATE_ID.
 */
export function checkDesign(files: DesignFile[], fields: Record<string, FieldValue>, limits: DesignLimits, carried?: StoredFile[]): CheckedDesign;
/** Lays the files out as a folder, replacing what was there in one move. `as` renames the template. */
export function writeTemplateFolder(dir: string, files: StoredFile[], as?: { id: string; name?: string }): Promise<void>;
/** Every file of a template's folder except its preview. */
export function readTemplateFolder(dir: string): Promise<StoredFile[]>;
/** The files the designer reads and may write: the text ones. */
export function textFiles(files: StoredFile[]): DesignFile[];
export function removeTemplateFolder(dir: string): Promise<void>;
```

- Problems are English sentences for the model, one for each thing wrong, naming the file.
- `index.html` must hold the three head lines of the contract (`/brand/brand.css`, `/shared/base.css`, `/shared/runtime.js` with `defer`), in that order.

- [ ] **Step 1: Write the failing tests.**

```ts
const good = [ {name:"template.json", content: JSON.stringify(frameManifest)}, {name:"index.html", content: frameHtml}, {name:"style.css", content:"..."} ];
test("a sound design passes, with the id custom and the request's text as its example", ...)
test.each([
  ["../evil.css"], ["run.js"], ["a.png"], [".hidden.css"], ["sub/style.css"], ["STYLE.CSS"], ["template.json.bak"],
])("a file named %s is refused", ...)
test("a script of its own is refused, in html and in svg", ...)        // <script>alert(1)</script>, <svg><script/></svg>
test("the shared runtime is the one script allowed", ...)
test("an inline handler and a javascript: address are refused", ...)   // onload="x()", href="javascript:..."
test("more files or more bytes than the limits are refused", ...)      // 13 files; 300 KB of css
test("a description that is not valid is refused with the parser's words", ...)   // maxChars: "many"
test("a value that does not suit a field is refused", ...)             // required field missing; text over maxChars
test("a missing head line is refused", ...)
test("two files of one name are refused", ...)
test("a folder is replaced in one move, and read back as it was written", ...)
test("writing as another id and name changes the description only", ...)
```

- [ ] **Step 2: Run** `npx vitest run packages/bot/tests/design-files.test.ts` — Expected: FAIL (no such module).
- [ ] **Step 3: Implement** `design-files.ts`. Scripts are found with `/<\s*script\b[^>]*>/gi` over every html and svg file, allowing only a tag whose `src` is `/shared/runtime.js` and that has no body; handlers with `/\son[a-z]+\s*=/i`; `javascript:` anywhere. `writeTemplateFolder` writes to `<dir>.new`, removes `<dir>`, renames.
- [ ] **Step 4: Run** the test file — Expected: PASS.
- [ ] **Step 5: Commit** `bot: check what a designer writes before it is laid out`.

### Task 4: The designer step

**Files:**
- Modify: `packages/bot/src/config.ts`, `packages/bot/src/claude/prompts.ts`, `packages/bot/src/claude/schemas.ts`, `packages/bot/src/claude/client.ts`, `packages/bot/src/gemini/client.ts`, `packages/bot/tests/helpers/fake-claude.ts`, `deploy/env.example`
- Test: `packages/bot/tests/design-step.test.ts`, additions to `packages/bot/tests/config.test.ts`

**Interfaces:**
- Consumes: `DesignFile` (Task 3).
- Produces:

```ts
// config.ts
export const CLAUDE_STEPS = ["understand", "edit", "texts", "design"] as const;
interface BotConfig {
  /* claude.models.design defaults to "claude-fable-5-2"; claude.effort.design to "high" */
  design: { rounds: number; maxFiles: number; maxBytes: number; timeoutMs: number; maxTokens: number };
  gemini: { /* existing */ designModel: string };   // RELSPOT_GEMINI_DESIGN_MODEL, default: the model of the other steps
}
// RELSPOT_DESIGN_ROUNDS 3 · RELSPOT_DESIGN_MAX_FILES 12 · RELSPOT_DESIGN_MAX_KB 256
// RELSPOT_DESIGN_TIMEOUT_MS 600000 · RELSPOT_DESIGN_MAX_TOKENS 32000

// prompts.ts
export interface DesignInput {
  /** What the editor asked for: the style described, or the change to the design. */
  brief: string;
  /** The editor's reference picture. */
  reference?: Picture;
  editorText: string;
  media: MediaBrief[];
  /** The request's present draft: its text is what the design carries. */
  current: Draft;
  sizes: SizeId[];
  /** templates/README.md and the shared stylesheet. */
  contract: string;
  baseCss: string;
  /** The brand in words: its colours and families, as brand.css names them. */
  brand: string;
  /** "current": the template to change. "example": a template to learn the form from. */
  base: { role: "current" | "example"; files: DesignFile[] };
  /** A correction round: what was written, what the program found, and how each size looks. */
  review?: { files: DesignFile[]; fields: FieldEntry[]; problems: string[]; pictures: Picture[] };
}
export function designRequest(input: DesignInput): StepRequest;

// schemas.ts
export type DesignOutcome =
  | { outcome: "design"; files: DesignFile[]; fields: FieldEntry[]; note: string }
  /** A correction round found nothing to correct. */
  | { outcome: "keep" }
  /** The request cannot be met by a template; `reason` is for the editor, in the editor's language. */
  | { outcome: "cannot"; reason: string };

// client.ts
export interface ClaudePort { /* existing */ design(input: DesignInput): Promise<StepResult<DesignOutcome>> }
```

- The designer's instructions (`DESIGN_TASK`, English) say: write a complete template to the contract; every file whole; text files only, with the allowed names; no script; motion by CSS animations only, as the contract's motion section says; every size listed must work; the media slot takes both pictures and clips unless the request rules one out; an «identity only» slide must draw; `fields` holds the request's own text for every field of the design, taken from the editor's text under the rules; `description` says in the editor's language what content the style suits, since later requests are matched by it; in a correction round look at the pictures, and answer `keep` when nothing is wrong; answer `cannot` when the request needs something a template cannot hold.
- The reference picture is described to the model as a guide to style only: its text and its faces are not content.
- Claude: the designer's request is streamed (`client.beta.messages.stream(...).finalMessage()`), with `max_tokens` and the timeout from `config.design`; the other steps are unchanged. Gemini: the same request with `designModel` and `config.design.timeoutMs`.

- [ ] **Step 1: Write the failing tests** in `design-step.test.ts` (the pattern of `claude-client.test.ts`: a stand-in for the SDK's `beta.messages`).

```ts
test("the designer is asked with the brief, the contract, the base files and the request's text", ...)
// the user turn holds the sealed brief and editor text, each base file under its name; the system holds RULES and the contract
test("a reference picture comes before the request's pictures, and is called a guide to style", ...)
test("a correction round carries the files written, the problems and the check pictures", ...)
test("the reply becomes files, fields and a note", ...)                       // outcome "design"
test("keep and cannot carry no files", ...)
test("the designer's request is streamed, on its own model, effort, token limit and timeout", ...)
// stand-in records: stream() called once with model "claude-fable-5-2", max_tokens 32000; create() not called
test("a refusal, an unreachable API and a broken answer fail as in the other steps", ...)
test("Gemini is asked for the same shape with its design model", ...)        // gemini client over a fake fetch
test("the settings read the designer's limits and models", ...)             // config.test.ts
```

- [ ] **Step 2: Run** `npx vitest run packages/bot/tests/design-step.test.ts` — Expected: FAIL (`design` is not a function).
- [ ] **Step 3: Implement.** Before writing the streamed call, read the SDK's own reference for `beta.messages.stream` with structured output (`typescript/claude-api/streaming.md` of the claude-api skill): the call's shape comes from there, not from memory. `FakeClaude.design` follows the fake's existing `reply/fail/inputs/hold` pattern.
- [ ] **Step 4: Run** `npx vitest run packages/bot/tests/design-step.test.ts packages/bot/tests/config.test.ts` — Expected: PASS.
- [ ] **Step 5:** `deploy/env.example`: the six settings above, with their defaults. Commit: `bot: the designer step, for Claude and for Gemini`.

### Task 5: The database: saved templates, a job's own template

**Files:**
- Modify: `packages/bot/src/store/schema.ts`, `packages/bot/src/store/store.ts`
- Test: `packages/bot/tests/store-templates.test.ts`, additions to the migration test

**Interfaces:**
- Consumes: `StoredFile` (Task 3).
- Produces:

```ts
export const SCHEMA_VERSION = 3;
// MIGRATIONS[2]: ALTER TABLE jobs ADD COLUMN own_template TEXT;
//                CREATE TABLE templates (id TEXT PRIMARY KEY, name TEXT NOT NULL, files TEXT NOT NULL,
//                  job_id INTEGER, saved_by INTEGER NOT NULL, saved_at INTEGER NOT NULL);
export interface TeamTemplateRow { id: string; name: string; files: StoredFile[]; jobId: number | null; savedBy: number; savedAt: number }
export interface Awaiting { kind: "edit" | "answer" | "style" | "name"; jobId: number }
class Store {
  ownTemplate(jobId: number): StoredFile[] | undefined;
  /** JobPatch gains `ownTemplate?: StoredFile[] | null`, written with the move or patch that carries it. */
  teamTemplates(): TeamTemplateRow[];                 // oldest first
  teamTemplate(id: string): TeamTemplateRow | undefined;
  /** False when the id is taken. */
  saveTeamTemplate(row: TeamTemplateRow): boolean;
  deleteTeamTemplate(id: string): boolean;
  /** Unfinished jobs whose draft names the template. */
  jobsUsingTemplate(id: string): number;
}
```

- [ ] **Step 1: Write the failing tests:** a database at version 2 opens at 3 with its jobs intact; own template round-trips through `moveJob` and `patchJob` and clears with `null`; a team template saves once, lists, deletes; a second save of one id is false; `jobsUsingTemplate` counts a `proposed` job and not a `delivered` one; the two new awaiting kinds round-trip.
- [ ] **Step 2: Run** `npx vitest run packages/bot/tests/store-templates.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run packages/bot/tests/store` and the migration and backup tests — Expected: PASS (a backup of version 3 restores; version 2's restore rule still holds).
- [ ] **Step 5: Commit** `bot: schema 3 holds saved templates and each job's own`.

### Task 6: Designing a request: the loop, and a change the fields do not cover

**Files:**
- Create: `packages/bot/src/designing.ts` (what the designer is given: contract, brand in words, base files)
- Modify: `packages/bot/src/job-states.ts`, `packages/bot/src/engine.ts`, `packages/bot/src/messages.ts`, `packages/bot/src/job-files.ts`, `packages/bot/tests/helpers/fake-renderer.ts`, `packages/bot/tests/helpers/flow.ts`
- Test: `packages/bot/tests/designing.test.ts`

**Interfaces:**
- Consumes: Tasks 1 to 5.
- Produces:

```ts
// job-states.ts: a new state "designing", between "editing" and "final_queued" in JOB_STATES
// MOVES: proposed, preview_queued, previewing, preview_ready, editing → designing;
//        designing → preview_queued, proposed, preview_ready, cancelled
export type Stage = /* existing */ | "design";

// engine.ts — Notes gains:
//   design?: { kind: "style" | "change"; brief: string; reference?: string /* a file of the job's input folder */ }
class JobEngine {
  /** A new style, asked for in words, by a picture, or both. Said like requestEdit. */
  requestStyle(jobId: number, asked: { words: string; reference?: string }, by: number): Promise<Said>;
}

// designing.ts
export interface DesignerBasics { contract: string; baseCss: string; brand: string; example: DesignFile[] }
/** Read once: the contract, the shared stylesheet, the brand in words, and the built-in `frame` as the example. */
export function loadDesignerBasics(renderer: Pick<RendererPort, "templates" | "brandDir">): Promise<DesignerBasics>;
```

- The loop, for a job in `designing` (one piece of exclusive work, like an edit):
  1. Lay the job's stored own template out again (or remove `custom/` when it has none): a restart or an abandoned attempt leaves no trace.
  2. Ask the designer. `cannot` → the editor is told `reason`; the job returns to where it was.
  3. `checkDesign`; then `buildJobSpec` with the draft `{ ...current, templateId: "custom", fields, slideFields: [] }` against the catalogue plus the design's description. Problems of either go into the next round.
  4. Lay the design out in `custom/`, write `job.json`, render `check`. Failures become problems in the model's words (overflow with field, size and ratio; missing characters; a blocked address; a timeout; a page error). The check's pictures (at most 4) go with them.
  5. With problems or not, while rounds remain: ask again with `review`. `keep` ends the loop when the last check had no failure. After `config.design.rounds` corrections the loop ends.
  6. A design whose last check has no failure other than overflow is kept: `ownTemplate`, the draft and `specRev + 1` are stored with the move to `preview_queued`, and the ordinary preview follows (overflow is then shortened as for any template). Otherwise the attempt is dropped: step 1 again, `job.json` rewritten from the stored draft, and the job returns to its origin with `M.designFailed`.
- A cancel or an edit during designing aborts the check render (`AbortController` kept for the job) and the late answer is dropped by the state check, as in `#concludeEdit`. `#resume` starts `designing` again after a restart.
- `needs_designer` from the edit step (origin not `shorten`) moves `editing → designing` with `{ kind: "change", brief }`; the base is the job's present template (its own, or the catalogue's folder read with `readTemplateFolder`), given as `current`.
- `#manifests(job)` adds the job's own description when its stored own template has one; `#design`, `#revise` and the cards use it. The understanding step is given the catalogue only.
- Before any render of a job whose draft names `custom`, `custom/` is laid out if it is missing (a reopened or fetched job).
- `removeJobMedia` leaves `custom/` alone.

- [ ] **Step 1: Write the failing tests** in `designing.test.ts` with `makeApp`, `FakeClaude` and `FakeRenderer` (the fake renderer learns `check`: it validates pieces against its manifests plus `<jobDir>/custom/template.json`, and `failNext` works for it).

```ts
test("a change the fields do not cover goes to the designer, and comes back as a preview", ...)
// edit → needs_designer → design reply (frame with another css) → states: editing, designing, preview_queued…preview_ready;
// the designer's input: base.role "current" with frame's files, brief = the edit's brief; store.ownTemplate(job) is set;
// the draft's templateId is "custom"; templates/frame on disk is byte-identical to before
test("a new style is designed from words and previewed with the request's text", ...)     // requestStyle from "proposed"
test("the designer is shown its check and corrects it", ...)
// check fails once with overflow {field:"headline", size:"1:1", ratio:1.4} → second input.review.problems names all three,
// review.pictures.length ≥ 1 → second reply → preview
test("keep after a clean check ends the rounds", ...)                        // 2 design calls, not 4
test("after the last round an overflowing design still goes to the ordinary preview", ...)
test("a design that never renders is dropped: the job, its template and its preview are as they were", ...)
// every check fails with template_error → 1 + 3 calls → state back to preview_ready, ownTemplate unchanged,
// output/preview/result.json unchanged, custom/ absent, the editor told M.designFailed
test("files the check refuses never reach the job's folder", ...)           // reply with run.js → next input.review.problems names it; no custom/run.js at any time
test("cannot tells the editor why and changes nothing", ...)
test("a refusal or an unreachable provider leaves the design as it was", ...)
test("cancel during designing stops the check and drops the late answer", ...)   // hold the fake renderer; cancel; release → cancelled, no preview sent
test("designing starts again after a restart", ...)                         // restarted() while held → design asked again → preview
test("an edit of a designed request sees its own template's fields", ...)   // edit input.templates includes id "custom"
test("every designer request is recorded as usage of the job", ...)         // step "design"
```

- [ ] **Step 2: Run** `npx vitest run packages/bot/tests/designing.test.ts` — Expected: FAIL (`requestStyle` is not a function).
- [ ] **Step 3: Implement.** New Arabic texts in `messages.ts`: `designWorking`, `designRound`, `designFailed`, `designCannot`, and `state.designing: "يُصمَّم"`. `M.needsDesigner` goes.
- [ ] **Step 4: Run** `npx vitest run packages/bot` — Expected: PASS (`edit.test.ts`'s needs_designer case now expects the designer).
- [ ] **Step 5: Commit** `bot: the designer loop, for a free edit and a new style`.

### Task 7: [نمط جديد]: asking for a style in words or with a reference picture

**Files:**
- Modify: `packages/bot/src/cards.ts`, `packages/bot/src/actions.ts`, `packages/bot/src/intake.ts`, `packages/bot/src/engine.ts` (`askStyle`), `packages/bot/src/messages.ts`
- Test: `packages/bot/tests/new-style.test.ts`

**Interfaces:**
- Produces: button `B.newStyle = "نمط جديد"` with data `j:<id>:style` on the proposal card (`[تنفيذ] [قالب آخر] [نمط جديد] [إلغاء]`, two rows) and under a preview (`[اعتماد] [تعديل]` / `[قالب آخر] [نمط جديد]`); `engine.askStyle(jobId): Promise<boolean>` sets `Awaiting { kind: "style" }` and sends `M.typeStyle`.
- A text while the chat awaits a style → `requestStyle({ words })`. A photo, or a picture sent as a file, while it awaits one → downloaded to `input/reference.<ext>` of that job, then `requestStyle({ words: caption ?? "", reference })`; it starts no request. Other pictures of the same album are dropped.
- The reference is inspected with `renderer.inspect` like any input and its small copy is what the model sees. It is not a medium of the job.

- [ ] **Step 1: Write the failing tests:** the proposal and the preview carry the button; pressing it asks for the description; a text answer starts designing; a photo answer becomes the reference (the designer's input has `reference`, the job's media count is unchanged, no new job exists); an album of three as the answer makes one reference and no new job; a picture without words is enough (`brief` is then `M.styleFromPicture`'s English counterpart in the request: "Follow the style of the reference picture."); a clip as the answer is refused with `M.styleNeedsPicture` and the wait stays; the button on a job being designed answers "جارٍ".
- [ ] **Step 2: Run** `npx vitest run packages/bot/tests/new-style.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run packages/bot` — Expected: PASS.
- [ ] **Step 5: Commit** `bot: the new-style button, by words or by a reference picture`.

### Task 8: [حفظ النمط كقالب]: a style becomes a template of the team

**Files:**
- Create: `packages/bot/src/team-templates.ts`
- Modify: `packages/bot/src/engine.ts`, `packages/bot/src/actions.ts`, `packages/bot/src/cards.ts`, `packages/bot/src/app.ts`, `packages/bot/src/commands.ts`, `packages/bot/src/messages.ts`, `packages/bot/tests/helpers/fake-renderer.ts`
- Test: `packages/bot/tests/save-style.test.ts`

**Interfaces:**
- Consumes: `Store` team templates (Task 5), `writeTemplateFolder` (Task 3), `RendererPort.reload` (Task 2).
- Produces:

```ts
// team-templates.ts
export const teamTemplatesDir = (dataDir: string): string => path.join(dataDir, "templates");
/** Lays every saved template out under the data folder and removes folders that belong to none. Previews are kept. */
export function layOutTeamTemplates(store: Store, dataDir: string): Promise<void>;
/** A name the team can read in a menu: one line, 1 to 40 characters, not the name of another template. */
export function checkTemplateName(name: string, taken: string[]): "ok" | "empty" | "long" | "taken";

class JobEngine {
  /** Asks for the name. False unless the job was delivered with its own template and that is not saved yet. */
  askTemplateName(jobId: number): Promise<boolean>;
  nameTemplate(jobId: number, name: string, by: number): Promise<"saved" | "empty" | "long" | "taken" | "gone">;
}
```

- After delivery, the job's status card carries `[حفظ النمط كقالب]` (`j:<id>:save`) when the delivered draft names `custom`. The id of the saved template is `team-<jobId>`, with `-2`, `-3`… when that job saved one before.
- Saving: the row is written, the folder laid out with the new id and name, the renderer reloaded, the editor told `M.templateSaved(name)`. The button goes.
- At start, `createApp` lays the saved templates out and reloads the renderer before it listens.
- `/templates` lists team templates after the built-in ones, marked «قالب الفريق».

- [ ] **Step 1: Write the failing tests:** the button shows only for a delivered job whose style is its own; pressing asks for a name; a name saves the template (row, folder with id `team-<job>` and the name, `reload` called once, the template listed by `/templates` and offered in `[قالب آخر]` of another request); an empty name, one of 41 characters and a taken one are asked for again; a second request rendered in the saved template draws with it (fake renderer validates against it); a restart lays the folder out again after it was removed by hand; saving twice from one delivery is refused.
- [ ] **Step 2: Run** `npx vitest run packages/bot/tests/save-style.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run packages/bot` — Expected: PASS.
- [ ] **Step 5: Commit** `bot: a delivered style is saved as a template of the team`.

### Task 9: `/deltemplate`

**Files:**
- Modify: `packages/bot/src/commands.ts`, `packages/bot/src/actions.ts` (or a small `template-actions.ts`), `packages/bot/src/messages.ts`, `packages/bot/src/engine.ts` (a reopened job whose template is gone)
- Test: `packages/bot/tests/deltemplate.test.ts`

**Interfaces:**
- Produces: `/deltemplate` in `ADMIN_COMMANDS`; buttons `t:del:<id>` (asks) and `t:delok:<id>` (deletes), admins only.

- [ ] **Step 1: Write the failing tests:** an editor's `/deltemplate` is refused like other admin commands; an admin sees one button for each saved template, and `M.noTeamTemplates` when there is none; a press asks «حذف القالب «X»؟» with [حذف] [رجوع]; the confirmation deletes the row and the folder, reloads the renderer and says so; a template used by an unfinished job is refused with the count; a built-in id in the button data is refused; a delivered job that used the deleted template is not reopenable and `/history` says `M.templateGone`.
- [ ] **Step 2: Run** `npx vitest run packages/bot/tests/deltemplate.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run packages/bot` — Expected: PASS.
- [ ] **Step 5: Commit** `bot: admins delete saved templates`.

### Task 10: The doctor, the whole stack, a live designer, the runbook

**Files:**
- Modify: `packages/bot/src/doctor.ts`, `scripts/` stack smoke and its stand-ins, the live check the CI already runs for a provider, `.github/workflows/*` only where the live check's step list needs the new case, `deploy/README.md`, `README.md`, `packages/bot/src/messages.ts` (`help`, command menu), `docs/superpowers/specs/2026-12-30-relspot-bot-design.md` (only a dated note where the built thing differs)
- Test: `packages/bot/tests/doctor.test.ts` additions; the stack smoke itself

- [ ] **Step 1: Doctor (test first):** a line for team templates (how many are saved, and that the folder can be written); a line that names the designer's model, checked like the other steps' models.
- [ ] **Step 2: Stack smoke:** with the real containers and the stand-in provider answering a design, a request gets a new style, is delivered, the style is saved, and a second request is rendered in the saved template by the renderer container. Run `npm run stack-smoke` — Expected: every step passes, including the new ones.
- [ ] **Step 3: Live designer:** the live check gains one designer case against the real provider and the real renderer: a new style for a sample request must pass the file check and render every size within the rounds; it prints rounds, problems per round, tokens and seconds for the model in use. It runs where the provider's key is, as the existing live check does.
- [ ] **Step 4: Runbook (Arabic):** what the designer needs (a key; the model settings), the six settings, where team templates live and that they are in the backup, `/deltemplate`, and what the editor sees. `M.help` and the command menu name the new buttons and the command.
- [ ] **Step 5:** `npm run check && npm test` — Expected: PASS. Commit: `phase 5: doctor, stack smoke, live designer, runbook`.

## After the last task

- `npm run check` — Expected: no finding.
- `npm test` — Expected: every file passes.
- `npm run stack-smoke` — Expected: passes.
- The pull request's title and description name phase 5, its rulings and its deferred items.
