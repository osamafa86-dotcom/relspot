# Telegram Groups Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The bot works inside Telegram groups: an admin of the bot links a group (or one topic of it) to a style, and whatever its members send there with a text is made in that style, previewed, changed and approved in the group.

**Architecture:** A *place* is a chat and a topic; a *seat* is one person in a place. Everything that was kept per chat because a chat had one person (the gathering request, the awaited answer, the line of a conversation) is kept per seat; a private chat is a seat named by its number, so nothing changes there. A gate in front of the access gate decides which group updates go on: none in a group nobody linked, and of a linked group's messages only media, commands, presses and what is addressed to the bot. A request remembers its topic and the message it began with, and every message about it carries both.

**Tech Stack:** grammy 1.48, better-sqlite3 (schema version 5), the existing engine, intake and conversation, vitest with the fake Telegram.

**Spec:** `docs/superpowers/specs/2026-12-31-telegram-groups-design.md`

## Global Constraints

- **A private chat behaves as before.** The existing tests stay as they are, apart from the schema's number and the published commands.
- **An unlinked group gets nothing** but the linking itself: `/link`, one message when the bot is added, and the answer to a press.
- **Side talk is not read:** a text or a voice message in a group that is not addressed to the bot reaches neither the database, nor the log, nor a model.
- **Addressed** means: a reply to a message of the bot's; `@username` in the text or caption; a call by name (`RELSPOT_GROUP_NAMES`, default `يا بوت`); or the bot waits for this person's words, for at most `RELSPOT_PENDING_TEXT_MINUTES`.
- **Only a bot admin links, changes or unlinks.** Everything else in a linked group is open to whoever writes there.
- **A group sees only its own place's requests;** no request of a private chat or of another place is shown or touched from a group.
- **Whose text is whose:** a text never joins another person's request unless it replies to the bot's message about that request.
- A group's id is negative, a private chat's positive; a topic is a message's `message_thread_id` only when `is_topic_message` is true; no topic is 0.
- The repository is public: no secret, no private path, no real footage. Identifiers, comments and commits in English; what people read is Arabic in `messages.ts`.
- Every task ends with `npm run check` and the bot's tests passing.

## Not in this plan

Anything on the owner's server; channels; publishing; different rights for asking and approving.

## Review Focus

1. **Two people at once in one group**, one waiting for a text, the other writing. The second's text never becomes the first's. (Tasks 3, 4)
2. **A supergroup reply thread that is not a topic** (`message_thread_id` without `is_topic_message`). It is the group itself, not a topic. (Tasks 1, 2)
3. **The group becomes a supergroup** while requests are open or a file is being sent. The link, the requests and the work go on in the new chat. (Task 5)
4. **A stranger adds the bot, presses an old button, or writes `/link`.** Nothing is linked, no access request is raised, no name kept. (Task 2)
5. **A remark after pressing [تعديل]** that is meant for a colleague. The bot stays silent and still waits. (Task 4)
6. **A style the group's material does not fit, or one deleted since.** The person is told so; nothing is made in another style. (Task 3)

---

### Task 1: Places, seats and schema 5

**Files:** Create `src/places.ts`; modify `src/store/schema.ts`, `src/store/store.ts`; test `tests/places.test.ts`, `tests/store-groups.test.ts` (all below `packages/bot/`).

**Interfaces — produces:**
```ts
// places.ts
export interface Place { chatId: number; threadId: number }           // threadId 0: no topic
export interface Seat extends Place { userId: number }
export type Where = number | Seat                                      // a number: a private chat
export const isGroup: (chatId: number) => boolean                      // chatId < 0
export function seatOf(where: Where): Seat                             // n -> { chatId: n, threadId: 0, userId: n }
export function whereOf(chat: { id: number }, threadId: number, userId: number): Where
export function threadOf(msg: { message_thread_id?: number; is_topic_message?: boolean } | undefined): number
export function addressOf(job: { chatId; threadId; replyTo }): { message_thread_id?; reply_parameters? }  // {} in private
// store.ts
JobRow gains threadId: number, replyTo: number | null
createJob({ ownerId, chatId, threadId?, replyTo?, mediaGroupId?, now })
findCollecting(where), awaiting(where, since?), setAwaiting(where, a, now?), clearAwaiting(jobId, kind?), isAwaited(jobId, kind)
turns(place: number | Place, limit), addTurn({ …, threadId? })
listJobs({ …, place?: Place })
interface GroupRow { chatId; threadId; templateId: string | null; title: string; linkedBy; linkedAt }
linkGroup(row), unlinkGroup(place), unlinkChat(chatId), groupOf(place): GroupRow | undefined, groups(): GroupRow[]
renameGroup(chatId, title), moveChat(from, to): number[]   // the unfinished jobs it moved
sawPerson({ telegramId, name, username }), personName(id): string | undefined
```
- [ ] Tests: `awaiting` and `findCollecting` tell two seats of one place, two topics, and a private chat apart; `awaiting(where, since)` gives nothing older than `since`; `groupOf` gives the topic's own link, else the group's, else nothing; `moveChat` carries links, jobs, waits and turns over, clears the jobs' card and message links, and is harmless the second time; a version-4 file comes up as 5 with its waits, jobs and turns kept, in the same shape as a new one.
- [ ] Implement; migration 4: the two tables, `chat_state` → `chat_waits (chat_id, thread_id, user_id, kind, job_id, at)`, `jobs.thread_id/reply_to`, `chat_turns.thread_id`. Change the version where tests, the smoke and the runbook name it.
- [ ] Commit.

### Task 2: Linking a group

**Files:** Create `src/groups.ts`; modify `src/app.ts`, `src/access.ts`, `src/config.ts` (`groupNames: string[]`), `src/messages.ts`, `src/commands.ts`, `deploy/env.example`, `deploy/compose.yml`; test `tests/helpers/fake-telegram.ts` (groups, topics, membership, `getChatMember`), `tests/fake-telegram.test.ts`, `tests/groups.test.ts`.

**Interfaces — produces:**
```ts
export function registerGroups(bot: Bot, deps: AppDeps, engine: () => JobEngine): void   // before registerAccess
export function callsBot(msg: Message, me: { id; username; }, names: string[]): boolean    // reply, @mention or name
export function withoutCall(text: string, username: string, names: string[]): string       // what is left for the bot
// callback data: g:<thread>:set:<templateId> | g:<thread>:any | g:<thread>:off | gx:<chatId>:<thread>
```
- [ ] Tests: added by an admin → the styles are offered; by someone else → one line, and nothing after; `/link` by an admin, by a member, by an anonymous admin; a press by a non-admin changes nothing; the link says when the bot is not an administrator and when the group is public; `/link` in a topic links that topic, a reply thread is not a topic; an unlinked group's text, picture and press get nothing and leave no user, no job and no access notice; being made administrator says the bot now sees everything; removal unlinks; `/groups` lists and unlinks in private only.
- [ ] Implement. `allowed_updates` gains `my_chat_member`. The access gate lets group updates pass: the group gate has decided.
- [ ] Commit.

### Task 3: A request in a group

**Files:** Modify `src/intake.ts`, `src/engine.ts`, `src/delivery.ts`, `src/cards.ts`, `src/actions.ts`, `src/messages.ts`; test `tests/group-requests.test.ts`.

**Interfaces — consumes** Task 1's store and places, Task 2's gate. **Produces:** `engine.fromText(by, where, text, templateId?, replyTo?)`, `engine.askEdit(jobId, by?)`, `askStyle(jobId, by?)`, `askTemplateName(jobId, by?)`, `withdraw(jobId, by?)`, `answer(jobId, text, by?)`, each `by` defaulting to the owner; `answerIn(ctx, text, extra?)` in `places.ts`, which replies to the message in a group.

- [ ] Tests: a clip with a caption → no proposal, a preview in the link's style, every message a reply to the clip and in its topic; an album; a picture without a text is asked for it, and the person's next text starts it while another person's does not; two people's requests side by side; every member's press works, and the approver's name stands on the delivered card; [تعديل] waits for the presser, by name, and no longer than the setting; another member's cancel is named; a style that does not take the material, and one deleted since, are said; a request whose text does not fit returns to a proposal with its button; stickers and other files get silence.
- [ ] Implement. `#conclude` moves a group's proposal on by itself; the pinned style comes from the link when the request starts.
- [ ] Commit.

### Task 4: The conversation in a group

**Files:** Modify `src/chat/conversation.ts`, `src/chat/state.ts`, `src/chat/actions.ts`, `src/claude/prompts.ts`, `src/voice.ts`, `src/app.ts`; test `tests/group-conversation.test.ts`, `tests/prompts.test.ts`, a group case in the live conversation test.

**Interfaces — produces:** `ChatInput.group: boolean`, `ChatTurn.by?: string`; `ChatState.group?: { title; style: { id; name } | null }`, `RequestState.owner?`, `RequestState.in?`, `ChatState.quoted?: { by: string; text: string }`.

- [ ] Tests: a reply to a preview, a mention and a call by name are answered under the person's message; side talk is not seen by the model, the store or the log; an awaited person's message the model gives no answer to gets silence and the wait stays; two people's turns run together, one person's in order; the state holds the place's requests with owners and none of a private chat; actions on another chat's request are turned away; `create` takes the group's style and replies to the message; `start` with another member's reply gives the waiting request its text; earlier turns carry names; a colleague's quoted text reaches the model; the model being down leaves the reply an edit and an unclaimed message unanswered.
- [ ] Implement, with the group's own section in the instructions.
- [ ] Commit.

### Task 5: The group changes its number, or lets the bot go

**Files:** Modify `src/groups.ts`, `src/engine.ts`, `src/app.ts`; test `tests/group-moves.test.ts`.

**Interfaces — produces:** `engine.movedChat(from, to): Promise<void>`, `engine.leftChat(chatId): Promise<void>`.

- [ ] Tests: `migrate_to_chat_id` moves the link, and an open preview and a question appear again in the new chat; a send refused with `parameters.migrate_to_chat_id` is made again to the new chat, once; both service messages do the work once; a group that was only offered the styles is offered them again; leaving cancels what is unfinished without a message.
- [ ] Implement: an API transformer for the refused send; `movedChat` shows resting jobs again through `#resume`.
- [ ] Commit.

### Task 6: Commands, documents, smoke, live

**Files:** Modify `src/commands.ts`, `src/doctor.ts`, `scripts/stack-smoke.ts`, `deploy/README.md`, `README.md`, `docs/superpowers/rulings.md`; test `tests/commands.test.ts`, `tests/doctor.test.ts`, `deploy/tests/runbook.test.ts`.

- [ ] Tests: `/status`, `/history` and `/cancel` in a group speak of its place; `/users` and `/deltemplate` point to the private chat; the group's command menu; the doctor says whether the bot may join groups and whether it reads them without being an administrator.
- [ ] Implement; runbook section «الجروبات» for the owner, step by step.
- [ ] Whole suite, stack smoke, one fresh review of the branch, one fix pass, PR body, report.
