# Translation and Subtitles Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A request written in Arabic comes out in Turkish, English or another language, and a clip in which people speak Arabic carries their words, translated and in time, at the foot of the screen in one of the two looks the owner chose.

**Architecture:** What an editor asks of language and subtitles is a **wish**, found once per request and kept on it. A draft is written in the editor's language as today; a translator step and an independent reviewer step then turn its texts into the wished language, and the program checks what it can count. Speech is written out with the times of its words, translated into **cues** that name the words they cover, and drawn by the page itself as a layer of the piece, over any template that declares it takes subtitles.

**Tech Stack:** TypeScript (strict ESM, plain node 22), zod 4, better-sqlite3, grammY, Playwright/Chromium, sharp, ffmpeg, vitest 5, Biome 2.

**Spec:** `docs/superpowers/specs/2027-01-01-translation-design.md` (Arabic)

## Global Constraints

- A request with no wish, for a page without a language of its own or with the language its text is in, goes the way it went before: no step more, no second more, no existing test changed for it.
- The editor always sees the Arabic beside its translation, and nothing is published that nobody approved (in a group: previewed).
- What the program can check is not left to the model (spec 3): figures, glossary, letters of another script, banned words, lengths, times of cues. What stays wrong after one correction is told to the editor and stops nothing.
- A speaker's words are translated as said. Nothing is added, softened or explained.
- No ceiling on the length of a clip.
- Any BCP-47 language, not only tr and en.
- Looks are `line` («شرطة الشعار») and `headline` («المانشيت»); `line` unless the page or the request says otherwise. Colours and typefaces are the outlet's.
- Code says **wish**, **cue**, **look**, **term**. Arabic for people in `messages.ts`.
- No picture, sound, transcript or term of the team's in the repository: tests make theirs up.
- Identifiers, comments and commits in English. `npm run check` exits 0 and the touched tests pass before each commit.

## Review Focus

1. **News that speaks of a language or a people** («الوزير التركي», «ترجمة كتاب»): it stays in Arabic, unasked. (Task 6)
2. **Word order**: a cue never shows words before they are said by more than its own sentence, and no word of the speech is lost between two cues. (Task 7)
3. **Speech that is not clean**: no speech at all, music only, two people at once, a speaker who switches to another language, a clip without a sound track, a transcription service that is down. Each ends in a request that can go on, or in one sentence that says why not. (Tasks 7, 8)
4. **A correction by line** after the lines were numbered anew (an earlier correction, another look, a re-cut montage): it reaches the line the editor sees, and no other. (Task 8)
5. **Long text in a look**: Turkish words of 25 letters, a cue of three lines, an outlet's wide typeface, Arabic right to left: it shrinks or is reported, and never leaves the frame. (Task 2)

---

## File Structure

```
packages/core/src/
  subtitles.ts      new: Cue, Subtitles, their schema, lead and key, SRT
  job.ts, manifest.ts   piece.subtitles; manifest.subtitles; the checks between them
templates/_shared/subtitles.js   new: the two looks, their motion, their stretches
templates/speech/   new built-in template
templates/news/     takes subtitles
packages/renderer/src/
  page.ts, render-image.ts, templates.ts   the layer in a page
  scout/scout.ts, port.ts, server.ts, remote.ts   scouting the sound alone
packages/bot/src/translation/
  wish.ts           what a request asks of language and subtitles
  prompts.ts, schemas.ts   the steps: wish, translate texts, translate speech, review, lines, learn
  units.ts          the texts of a draft as units, and back
  checks.ts         figures, letters, terms, banned words, lengths
  terms.ts          the glossary: matching, proposing, its cards
  translator.ts     translator, checks, reviewer, checks
  cues.ts           words to numbered sentences; spans to cues; their times; speakers
  lines.ts          «السطر 3: …»; the lines as the editor reads them
  stage.ts          a subtitled request: hear, translate, correct, another look
packages/bot/src/store/{schema,store}.ts   schema 8: jobs.wish, terms
packages/bot/src/ai/{steps,port,routes}.ts, claude/{client,prompts,schemas}.ts   two steps more
packages/bot/src/{engine,cards,messages,delivery,commands,actions,config,doctor}.ts
packages/bot/src/chat/{actions,state,conversation}.ts
packages/bot/src/outlets/{profile,schemas,answer,prompts}.ts   the page's look
```

---

### Task 1: Subtitles in a piece

**Files:** Create `packages/core/src/subtitles.ts` + test. Modify `job.ts`, `manifest.ts`, `index.ts` + tests.

**Interfaces — Produces:**

```ts
SUBTITLE_LOOKS = ["line", "headline"]; type SubtitleLook
interface Cue { id: string; fromSec: number; toSec: number; text: string; key?: string; speaker?: string }
interface Subtitles { look: SubtitleLook; cues: Cue[] }
subtitlesSchema                       // strict; cues in order, none over another, ids once
cueParts(cue: Cue): { lead: string; key: string }   // key is the text's end; without one the whole text is the key
srtOf(cues: readonly Cue[]): string
Piece.subtitles?: Subtitles
TemplateManifest.subtitles?: { raisedUntilSec?: number }
PieceIssueCode += "subtitles_unsupported" | "subtitles_no_clip"
```

- [ ] Tests: two cues that overlap, a cue that ends before it begins, a `key` that is not the text's end, a repeated id are each refused by path; a cue may begin where the one before ends; `srtOf` writes `00:01:02,500 --> …` with numbers from 1 and a blank line between; a piece with subtitles on a template that does not declare them gives `subtitles_unsupported`, on a piece of a picture `subtitles_no_clip`.
- [ ] Run, see them fail; implement; run, see them pass; commit.

### Task 2: The layer that draws them

**Files:** Create `templates/_shared/subtitles.js`. Modify `templates/_shared/{runtime.js,base.css}`, `packages/renderer/src/{page,render-image,templates}.ts`. Test: `packages/renderer/src/subtitles.test.ts` with a fixture template.

**Interfaces — Consumes:** Task 1. **Produces:**
- A template marks the place with `<div data-subtitles></div>`; the layer fills it. CSS variables a template may set: `--subs-edge`, `--subs-bottom`, `--subs-raised` (the bottom while raised).
- `PageData.subtitles?: { look; cues; raisedUntilSec? }`. The script reaches the page through `addInitScript`, so a design of the team's own needs no other script rule.
- Root attribute `data-subtitles="line|headline"` while the piece has any.
- Overflow names a cue: `cue:<id>`.

Geometry and motion are the owner's approved clips, in page pixels of 1080 (16:9: of 1920):

| | 9:16 | 4:5 | 1:1 | 16:9 |
|---|---|---|---|---|
| block's bottom from the frame's | 420 | 110 | 84 | 88 |
| `line` type / line height | 66/82 | 62/78 | 56/70 | 60/74 |
| `line` edge, widest | 72, 936 | 72, 936 | 64, 952 | 96, 1728 |
| `headline` lead / key | 50/62, 112/108 | 48/60, 104/100 | 44/54, 92/90 | 48/60, 104/100 |

`line`: body typeface 700, −0.5 %, bar 57×13 in the accent, 11 px after the last letter, on the baseline; typed over `min(1.15, .45 + chars × .0135)` s from .04 s after the cue begins, eased `x + (1−x)·x·.35`, whole letters only, the bar at the edge; speaker 34/40 condensed 700, 86 % white, 12 px above, in .3 s; out in .18 s before a gap, .08 s where the next cue joins (gap ≤ .06 s). `headline`: lead 600 in sentence case, in .16 s with a rise of 14 px over .32 s; key in the heading typeface and its language's capitals, each word rising 132 px out of a clipped edge over .42 s, .06 s apart, from .07 s; band 33 px high, 9 px above the box's bottom, drawn from the start side from .24 s over .5 s; the whole out in the last .1 s. Right-to-left mirrors both.

- [ ] Tests (drawn frames, measured): nothing of a cue before its start and after its end; both looks at a cue's rest have their block's bottom within 2 px of the table in four sizes; typing shows whole letters only and the bar right of the last one; `i` is `İ` in Turkish capitals and `I` in English; an Arabic cue starts at the right edge; a 25-letter word and a 120-character cue shrink, and what still does not fit is an overflow of `cue:<id>`; cues that begin before `raisedUntilSec` stand at `--subs-raised`; the report's timeline holds every moving stretch and no frame at rest is drawn twice.
- [ ] Implement; the approved clip's first 20 seconds drawn through the layer and laid beside the approved clip: same places, same letters at the same moments (local check, nothing of it committed).
- [ ] Commit.

### Task 3: The template «حديث», and «خبر» with subtitles

**Files:** Create `templates/speech/{template.json,index.html,style.css,preview.jpg}`. Modify `templates/news/{template.json,index.html,style.css}`, `templates/README.md`, the template tests.

**Interfaces — Produces:** template id `speech`: kinds video; fields `category` (24), `headline` (70, for the opening, at the top), `source` (60), all optional; `bare` (boolean: the clip and its subtitles alone); motion with a tail and the brand's end card; `subtitles: {}`. `news` declares `subtitles: { raisedUntilSec }` from the moment its card has folded.

- [ ] Tests: the template matrix covers `speech` in four sizes, ltr and rtl, with and without each field; no text of it stands within the subtitles' place; in `news` a cue under the open card's time stands above the card and a later one at the usual place; `bare` draws no logo and no shade but the subtitles' own.
- [ ] Look at every size at its key moments; commit.

### Task 4: Hearing a clip without looking at it

**Files:** Modify `packages/renderer/src/scout/scout.ts`, `port.ts`, `server.ts`, `remote.ts` + tests; `packages/bot/src/montage/{log,listen}.ts` + tests.

**Interfaces — Produces:** `ScoutOptions.soundOnly?: true` (no frame is read, `shots: []`); `Said.words?: [text: string, fromSec: number, toSec: number][]`, on the file's clock, when a speech service gave them; `hearAll` unchanged for a montage.

- [ ] Tests: a clip scouted for its sound has its speech parts and pauses and no shots, in a fraction of the time; over the service port too; words land on the whole file's clock across two parts; a clip without a track has no speech.
- [ ] Commit.

### Task 5: Schema 8, the wish and the glossary

**Files:** Modify `packages/bot/src/store/{schema,store}.ts` + tests, `outlets/{profile,schemas,answer,prompts}.ts` + tests.

**Interfaces — Produces:**

```ts
interface Wish { language: string | null; subtitles: boolean; look: SubtitleLook | null; bare: boolean }
JobRow.wish: Wish | null            // null: nobody looked yet
interface TermRow { id; source; language; target; status: "proposed" | "approved"; byId; jobId | null; createdAt }
store.terms({ language?, status? }), store.addTerm(...), store.approveTerm(id), store.removeTerm(id)
OutletProfile.subtitleLook: SubtitleLook | null
```

- [ ] Tests: a version-7 database moves to 8 with its jobs, and back from its backup; one term per source and language, a second replaces the first once approved; a profile without the new key reads as null; `/outlets` takes «السبتايتل بشكل المانشيت».
- [ ] Commit.

### Task 6: The steps, and texts in another language

**Files:** Create `translation/{wish,prompts,schemas,units,checks,terms,translator}.ts` + tests. Modify `ai/*`, `claude/*`, `config.ts`, `messages.ts` (labels), `test/{fake-claude,ai-servers}.ts`.

**Interfaces — Produces:**

```ts
CLAUDE_STEPS += "translate" | "review"
ClaudePort.wish(input): { languages: string[]; subtitles: boolean; look: SubtitleLook | null; bare: boolean; material: boolean }
ClaudePort.translate(input, signal): { texts: { id; text }[]; doubts: string[] }
ClaudePort.translateSpeech(input, signal): { cues: { from; to; text; key }[]; speakers: { speaker; name; role }[]; names: string[]; doubts: string[] }
ClaudePort.review(input, signal): { texts: { id; text; key }[]; doubts: string[] }   // only what it changed
ClaudePort.lines(input, signal), ClaudePort.learn(input)
interface Unit { id: string; what: string; text: string; maxChars?: number }
unitsOf(draft, manifest): Unit[]; withUnits(draft, texts): Draft    // fields, slides, scenes
textProblems(unit, text, { from, to, terms, banned }): string[]
termsIn(text, terms): TermRow[]
class Translator { texts(input): Promise<Translated> }   // translate → check → once more → review → check
Translated { texts: Map<string, string>; doubts: string[]; reviewed: boolean }
```

`wish()` is asked only when the program finds a word of a language, of translation or of subtitles in the text.

- [ ] Tests: «الوزير التركي يزور…» asks the model and, answered with nothing, leaves no wish; a text without such a word asks nothing; figures in Arabic digits match Latin ones, with separators, and a missing one is named; a term counts with a Turkish suffix; a unit still wrong after the second answer is kept and told; a reviewer that fails or is refused leaves the translator's text and says it was not reviewed; a review that breaks a check is not taken for that unit; units go back to the same fields, slides and scenes.
- [ ] Live test files for the two steps on the provider in use.
- [ ] Commit.

### Task 7: From words to cues

**Files:** Create `translation/cues.ts` + test.

**Interfaces — Produces:**

```ts
interface Spoken { no: number; speaker: string; fromSec; toSec; words: { no; text; fromSec; toSec }[] }   // times shared out by letters where a service gave none
spokenOf(said: readonly Said[]): Spoken[]
spanProblems(cues, spoken, look): string[]       // order, overlap, words no cue covers, lengths
cuesFrom(spans, spoken, { speakers, endSec }): Cue[]
partsOf(spoken, maxSec): Spoken[][]              // cut at a silence or a change of speaker
```

A cue lasts at least 1.2 s and what its text needs at 17 letters a second where the silence after it allows, never past the next one's start; a gap under .25 s is closed. A speaker's name stands over the cues that begin in the first 6 s of their turn, and not over one that says the name.

- [ ] Tests for each rule above, and for a span that leaves words out, runs backwards or covers another's.
- [ ] Commit.

### Task 8: A request in another language, and a subtitled one

**Files:** Create `translation/{lines,stage}.ts` + tests. Modify `engine.ts`, `draft.ts`, `cards.ts`, `messages.ts`, `delivery.ts`, `intake.ts`, `claude/schemas.ts` (kept draft) + `engine.translation.test.ts`.

**Interfaces — Produces:** kept draft gains

```ts
translation?: { from: string; to: string; source: Record<string, string>; first: Record<string, string>; doubts: string[]; reviewed: boolean }
subtitles?: { mediaId: string; language: string; lines: { fromSec; toSec; source: string; text: string; key?: string; speaker?: string }[] }[]
```

and the engine `setLook(jobId, look, by)`, `inLanguages(jobId, languages, by)`. Callbacks `j:<id>:look:<look>`. SRT delivered under the key `srt:<mediaId>:<language>`.

- [ ] Tests: «بالتركي» with a picture gives a proposal with both texts and posts in Turkish; two languages give two requests, and a failure of one leaves the other; a page's language translates by itself, and a language said wins over it; a clip with «سبتايتل تركي» alone goes to `speech` without asking for a draft; with news in its text the draft is asked for among the templates that take subtitles; a clip without speech ends in a sentence and can be sent with a text; «السطر 2: …» changes that line without a model, the same in Arabic words goes to the `lines` step and nothing but the named lines changes; another look keeps the approved words; lines longer than a message come as a file too; a restart in the middle of hearing goes on; a group gets its preview with the lines; the finals are followed by the SRT.
- [ ] Commit.

### Task 9: The conversation, the glossary, `/terms`

**Files:** Modify `chat/{actions,state}.ts`, `claude/{prompts,schemas}.ts`, `commands.ts`, `actions.ts`, `translation/terms.ts` + tests.

**Interfaces — Produces:** chat actions `translate` (words alone, answered with one message a language), `languages`, `subtitles`, `term`, `remove_term`, `terms`; `ChatAction.languages: string[]`, `ChatAction.look`. Callbacks `t:<id>:ok|no`.

- [ ] Tests: words alone come back translated, reviewed and with the glossary; an admin's term counts at once and an editor's waits for an admin, who sees two buttons; a request approved after a corrected translation proposes its terms once; a correction of style proposes none; a group's member reaches only the requests of the group.
- [ ] Commit.

### Task 10: Montage

**Files:** Modify `montage/{stage,log}.ts`, `translation/{cues,stage}.ts`, `engine.ts` + tests.

**Interfaces — Produces:** `spokenInCut(cut, log): Spoken[]` (on the finished video's clock, scenes whose sound is heard only); lines remember `of: { mediaId, fromSec, toSec }`, so that a re-cut keeps those whose words are still there and translates the others.

- [ ] Tests: a word cut in half by a scene's edge is left out; a faster scene shortens its cues; a re-cut that takes a scene out asks the model for nothing; a scene that comes in is translated alone.
- [ ] Commit.

### Task 11: Documents, smoke, live checks, final review

**Files:** `README.md`, `deploy/{README.md,env.example}`, `templates/README.md`, `packages/bot/README.md`, `doctor.ts`, `deploy/smoke/standins.ts`, `scripts/stack-smoke.ts`, `docs/superpowers/rulings.md`, the roadmap in the first design document.

- [ ] A subtitled request goes through the whole stack against the stand-ins; the doctor tries the two steps with `--live`.
- [ ] A clip of ten minutes end to end: its time and memory measured and written into the runbook.
- [ ] Both suites, `npm run check`, the smoke, CI.
- [ ] One fresh review of the whole branch since `f011bc1`, one fix pass, the pull request's text, the report with the question for the server.
