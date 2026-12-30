import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { JobSpec, MediaItem, TemplateManifest } from "@relspot/core";
import { type Api, GrammyError } from "grammy";
import type { AppDeps } from "./app.ts";
import { type Card, failureCard, proposalCard, questionCard, templateMenu } from "./cards.ts";
import { ClaudeError, type StepResult } from "./claude/client.ts";
import type { MediaBrief, UnderstandInput } from "./claude/prompts.ts";
import { type Draft, draftSchema } from "./claude/schemas.ts";
import { buildJobSpec } from "./draft.ts";
import { inputName, jobDir, writeJobSpec } from "./job-files.ts";
import { type JobState, MOVES, type Stage } from "./job-states.ts";
import { M } from "./messages.ts";
import type { JobFailure, JobMediaRow, JobRow } from "./store/store.ts";
import { DownloadError, type TelegramFiles } from "./telegram-files.ts";

export type EngineDeps = AppDeps & {
  api: Api;
  files: TelegramFiles;
  /** Runs work outside the update that started it. */
  track(work: Promise<unknown>): void;
};

/** What a job that is being understood carries along: the template the editor chose, the question it was asked. */
interface Notes {
  pinnedTemplateId?: string;
  question?: string;
}

/** How a piece of work on a job ended. */
type Outcome =
  | { kind: "proposal"; draft: Draft; spec: JobSpec; manifest: TemplateManifest }
  | { kind: "question"; question: string }
  | { kind: "failed"; failure: JobFailure; text: string; retry: boolean };

/** A failure the work foresaw: it knows what to tell the editor and whether trying again can help. */
class Stop extends Error {
  code: string;
  text: string;
  retry: boolean;
  stage: Stage | undefined;
  constructor(code: string, detail: string, text: string, retry: boolean, stage?: Stage) {
    super(detail);
    this.code = code;
    this.text = text;
    this.retry = retry;
    this.stage = stage;
  }
}

const CANCELLABLE = (Object.keys(MOVES) as JobState[]).filter((state) => MOVES[state].includes("cancelled"));

const notesOf = (job: JobRow): Notes => {
  const pending = (job.pending ?? {}) as Record<string, unknown>;
  return {
    ...(typeof pending.pinnedTemplateId === "string" ? { pinnedTemplateId: pending.pinnedTemplateId } : {}),
    ...(typeof pending.question === "string" ? { question: pending.question } : {}),
  };
};

/** Telegram no longer has the message, or no longer lets it change: the card goes into a new one. */
const gone = (error: unknown): boolean =>
  error instanceof GrammyError &&
  error.error_code === 400 &&
  /message to edit not found|message can't be edited|message_id_invalid/i.test(error.description);
const unchanged = (error: unknown): boolean =>
  error instanceof GrammyError && /message is not modified/i.test(error.description);

/**
 * Carries a job from one state to the next. Every job has one message that shows where it
 * stands (its card): the receipt, which becomes the proposal, a question or a failure.
 *
 * What an editor's message or button starts is decided at once, by moving the job in the
 * database; the slow part then runs as tracked work, one piece at a time for each job.
 * Whoever finishes a piece of work shows its result first and moves the job second, so a
 * crash in between leaves the job where a restart takes it up again.
 */
export class JobEngine {
  #deps: EngineDeps;
  #chains = new Map<number, Promise<void>>();
  /** The admins were told that Claude's key is refused, and it has not worked since. */
  #authTold = false;

  constructor(deps: EngineDeps) {
    this.#deps = deps;
  }

  /** Runs `fn` alone for that job: two pieces of work on one job never interleave. */
  exclusive<T>(jobId: number, fn: () => Promise<T>): Promise<T> {
    const before = this.#chains.get(jobId) ?? Promise.resolve();
    const run = before.then(fn);
    const tail: Promise<void> = run
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.#chains.get(jobId) === tail) this.#chains.delete(jobId);
      });
    this.#chains.set(jobId, tail);
    return run;
  }

  /** A request has its media and its text: says so to the editor, and starts on it. */
  async accept(jobId: number): Promise<void> {
    await this.#announce(jobId);
    this.#deps.track(this.begin(jobId));
  }

  /** Download, inspect, understand, propose. */
  begin(jobId: number): Promise<void> {
    return this.exclusive(jobId, () => this.#understand(jobId));
  }

  /** The editor's answer to the one question. False when the job was not waiting for one. */
  async answer(jobId: number, text: string): Promise<boolean> {
    const { store, clock, api, log } = this.#deps;
    const job = store.getJob(jobId);
    if (job?.state !== "asking") return false;
    const { question, pinnedTemplateId } = notesOf(job);
    const moved = store.moveJob(
      jobId,
      "asking",
      "understanding",
      { actor: `user:${job.ownerId}`, now: clock.now(), data: { question: question ?? "", answer: text } },
      { pending: pinnedTemplateId === undefined ? null : { pinnedTemplateId } },
    );
    if (!moved) return false;
    store.setAwaiting(job.chatId, null);
    // The question keeps its words and loses its button; the work is acknowledged below the answer.
    if (job.receiptMessageId !== null) {
      await api
        .editMessageReplyMarkup(job.chatId, job.receiptMessageId)
        .catch((error: unknown) => log.warn("a question's button could not be removed", { jobId, error }));
    }
    await this.accept(jobId);
    return true;
  }

  /** Shows the templates to choose from, in place of the proposal. */
  async showTemplates(jobId: number): Promise<boolean> {
    if (this.#deps.store.getJob(jobId)?.state !== "proposed") return false;
    await this.#show(jobId, templateMenu(jobId, this.#manifests()));
    return true;
  }

  /** Shows the proposal again, as it stands. */
  async showProposal(jobId: number): Promise<boolean> {
    const job = this.#deps.store.getJob(jobId);
    if (job?.state !== "proposed") return false;
    const card = this.#proposal(job);
    if (card === undefined) return false;
    await this.#show(jobId, card);
    return true;
  }

  /** The editor chose the template: Claude fills that one. */
  async chooseTemplate(jobId: number, templateId: string, by: number): Promise<boolean> {
    const { store, clock } = this.#deps;
    if (!this.#manifests().some((manifest) => manifest.id === templateId)) return false;
    const moved = store.moveJob(
      jobId,
      "proposed",
      "understanding",
      { actor: `user:${by}`, now: clock.now(), note: "another template", data: { templateId } },
      { pending: { pinnedTemplateId: templateId } },
    );
    if (!moved) return false;
    await this.#show(jobId, { text: M.receiptWorking(jobId) });
    this.#deps.track(this.begin(jobId));
    return true;
  }

  /** False when the job was already finished. Work in hand notices and lets go. */
  async cancel(jobId: number, by: number): Promise<boolean> {
    const { store, clock } = this.#deps;
    const job = store.getJob(jobId);
    if (job === undefined) return false;
    if (!store.moveJob(jobId, CANCELLABLE, "cancelled", { actor: `user:${by}`, now: clock.now() }))
      return false;
    if (store.awaiting(job.chatId)?.jobId === jobId) store.setAwaiting(job.chatId, null);
    await this.#show(jobId, { text: M.cancelled(jobId) });
    return true;
  }

  /** Starts a failed job again at the piece of work that failed. */
  async retry(jobId: number, by: number): Promise<boolean> {
    const { store, clock } = this.#deps;
    const job = store.getJob(jobId);
    if (job?.state !== "failed" || job.failure === null) return false;
    const event = { actor: `user:${by}`, now: clock.now(), note: `retry: ${job.failure.stage}` };
    switch (job.failure.stage) {
      case "download":
      case "understanding":
        if (!store.moveJob(jobId, "failed", "understanding", event, { failure: null })) return false;
        await this.#show(jobId, { text: M.receiptWorking(jobId) });
        this.#deps.track(this.begin(jobId));
        return true;
      default:
        return false;
    }
  }

  // ----- understanding

  async #understand(jobId: number): Promise<void> {
    const job = this.#deps.store.getJob(jobId);
    if (job?.state !== "understanding") return;
    let stage: Stage = "download";
    let outcome: Outcome;
    try {
      const media = await this.#download(job);
      const briefs = await this.#inspect(job, media);
      stage = "understanding";
      outcome = await this.#draft(job, media.items, briefs);
    } catch (error) {
      outcome = this.#failed(job, stage, error);
    }
    await this.#conclude(jobId, outcome);
  }

  /** Brings the job's files into its input folder. What is already there is not fetched again. */
  async #download(job: JobRow): Promise<{ rows: JobMediaRow[]; items: MediaItem[] }> {
    const { store, files, config } = this.#deps;
    const dir = jobDir(config.dataDir, job.id);
    const rows = store.listMedia(job.id);
    const items = await Promise.all(
      rows.map(async (row): Promise<MediaItem> => {
        const file = row.file ?? inputName(row.mediaId, row.mime, row.fileName);
        const dest = path.join(dir, "input", file);
        if (row.file === null || !existsSync(dest)) {
          const { bytes } = await files.fetch(row.fileId, dest);
          store.setMediaFile(job.id, row.mediaId, { file, bytes });
        }
        return { id: row.mediaId, kind: row.kind, file };
      }),
    );
    return { rows, items };
  }

  /** Has the renderer read every file. Gives what Claude is told of each picture. */
  async #inspect(job: JobRow, media: { rows: JobMediaRow[]; items: MediaItem[] }): Promise<MediaBrief[]> {
    const { store, renderer, config } = this.#deps;
    const dir = jobDir(config.dataDir, job.id);
    const seen = await renderer.inspect(dir, media.items);
    const briefs: MediaBrief[] = [];
    for (const [index, item] of media.items.entries()) {
      const found = seen.find((inspection) => inspection.id === item.id);
      if (found === undefined) throw new Error(`the renderer said nothing about media "${item.id}"`);
      if (!found.ok) {
        const { code } = found;
        // Another file is needed for these; for the others another try may do.
        if (code === "corrupt" || code === "unsupported" || code === "too_large") {
          throw new Stop(code, found.message, M.mediaProblem(code, index + 1), false);
        }
        throw new Stop(code, found.message, M.failed.download(job.id), true);
      }
      store.setMediaFile(job.id, item.id, { file: item.file, width: found.width, height: found.height });
      const snapshot = await readFile(path.join(dir, found.snapshot));
      briefs.push({
        id: item.id,
        width: found.width,
        height: found.height,
        sentAsFile: media.rows[index]?.sentAsFile ?? false,
        snapshot: { mediaType: "image/jpeg", base64: snapshot.toString("base64") },
      });
    }
    return briefs;
  }

  /** Asks Claude for a draft, and once more with what was wrong when the templates refuse it. */
  async #draft(job: JobRow, items: MediaItem[], briefs: MediaBrief[]): Promise<Outcome> {
    const { claude, config } = this.#deps;
    const templates = this.#manifests();
    const catalog = new Map(templates.map((manifest) => [manifest.id, manifest]));
    const { pinnedTemplateId } = notesOf(job);
    const exchange = this.#exchange(job.id);
    const input: UnderstandInput = {
      editorText: job.editorText,
      media: briefs,
      templates,
      defaultSizes: config.defaultSizes,
      ...(pinnedTemplateId === undefined ? {} : { pinnedTemplateId }),
      ...(exchange === undefined ? {} : { exchange }),
    };

    let problems: string[] | undefined;
    let asksAgain = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const draft = await this.#ask(job.id, () =>
        claude.understand(problems === undefined ? input : { ...input, problems }),
      );
      asksAgain = draft.outcome === "question";
      // One question is allowed. A second one is refused like any other bad draft.
      if (draft.outcome === "question" && draft.question !== null && exchange === undefined) {
        return { kind: "question", question: draft.question };
      }
      const built = buildJobSpec(draft, items, catalog, { sizes: config.defaultSizes });
      const manifest = draft.templateId === null ? undefined : catalog.get(draft.templateId);
      if (built.ok && manifest !== undefined) return { kind: "proposal", draft, spec: built.spec, manifest };
      problems = built.ok ? [`there is no template "${draft.templateId}"`] : built.problems;
    }
    throw new Stop(
      asksAgain ? "second_question" : "bad_draft",
      (problems ?? []).join("; "),
      M.failed.understanding(job.id),
      true,
    );
  }

  /** One request to Claude. What it used is recorded whether it worked or not. */
  async #ask<T>(jobId: number, request: () => Promise<StepResult<T>>): Promise<T> {
    const { store, clock } = this.#deps;
    try {
      const { output, usage } = await request();
      for (const entry of usage) store.addUsage(jobId, entry, clock.now());
      this.#authTold = false;
      return output;
    } catch (error) {
      if (error instanceof ClaudeError) {
        for (const entry of error.usage) store.addUsage(jobId, entry, clock.now());
        if (error.code === "auth") this.#tellAdminsOfKey();
      }
      throw error;
    }
  }

  /** Once, however many jobs run into it; again only after the key has worked in between. */
  #tellAdminsOfKey(): void {
    if (this.#authTold) return;
    this.#authTold = true;
    const { api, config, log, track } = this.#deps;
    for (const adminId of config.adminIds) {
      track(
        api
          .sendMessage(adminId, M.adminClaudeAuth)
          .catch((error: unknown) =>
            log.warn("an admin could not be told of the refused key", { adminId, error }),
          ),
      );
    }
  }

  /** The question the job was asked and the answer it got, if it was asked one. */
  #exchange(jobId: number): { question: string; answer: string } | undefined {
    const answered = this.#deps.store
      .events(jobId)
      .filter((event) => event.from === "asking" && event.to === "understanding")
      .at(-1);
    const data = (answered?.data ?? {}) as Record<string, unknown>;
    return typeof data.question === "string" && typeof data.answer === "string"
      ? { question: data.question, answer: data.answer }
      : undefined;
  }

  // ----- endings

  /** Turns whatever was thrown into what the editor is told and what the job records. */
  #failed(job: JobRow, stage: Stage, error: unknown): Outcome {
    const detail = error instanceof Error ? error.message : String(error);
    const usual = stage === "download" ? M.failed.download(job.id) : M.failed.understanding(job.id);
    let code = "internal";
    let text = usual;
    let retry = true;
    if (error instanceof Stop) {
      ({ code, text, retry } = error);
      stage = error.stage ?? stage;
    } else if (error instanceof DownloadError) {
      code = error.code;
      if (error.code === "too_big") {
        text = M.tooBig(job.id);
        retry = false;
      }
    } else if (error instanceof ClaudeError) {
      code = error.code;
      if (error.code === "refused") {
        text = M.claudeRefused(job.id);
        retry = false;
      } else if (error.code !== "bad_output") {
        text = M.claudeUnavailable(job.id);
      }
    }
    this.#deps.log.error("a job failed", { jobId: job.id, stage, code, error });
    return { kind: "failed", failure: { stage, code, detail }, text, retry };
  }

  /**
   * Shows how the work ended, then moves the job. Showing comes first: if Telegram cannot be
   * told, the job stays where it was and a restart does the work again.
   */
  async #conclude(jobId: number, outcome: Outcome): Promise<void> {
    const { store, clock, config } = this.#deps;
    const job = store.getJob(jobId);
    // Cancelled while the work ran: its card already says so.
    if (job?.state !== "understanding") return;
    let moved: boolean;
    switch (outcome.kind) {
      case "proposal": {
        const specRev = job.specRev + 1;
        await writeJobSpec(jobDir(config.dataDir, jobId), outcome.spec);
        await this.#show(jobId, proposalCard(jobId, outcome.draft, outcome.spec, outcome.manifest), specRev);
        moved = store.moveJob(
          jobId,
          "understanding",
          "proposed",
          { actor: "bot", now: clock.now(), data: { templateId: outcome.manifest.id, specRev } },
          { draft: outcome.draft, specRev, pending: null, failure: null },
        );
        break;
      }
      case "question": {
        await this.#show(jobId, questionCard(jobId, outcome.question));
        moved = store.moveJob(
          jobId,
          "understanding",
          "asking",
          { actor: "bot", now: clock.now() },
          { pending: { ...notesOf(job), question: outcome.question } },
        );
        if (moved) store.setAwaiting(job.chatId, { kind: "answer", jobId });
        break;
      }
      case "failed": {
        await this.#show(jobId, failureCard(jobId, outcome.text, outcome.retry));
        moved = store.moveJob(
          jobId,
          "understanding",
          "failed",
          { actor: "bot", now: clock.now(), note: outcome.failure.code, data: outcome.failure },
          { failure: outcome.failure },
        );
        break;
      }
    }
    // The job went elsewhere while its card was being drawn: the card must say where it is.
    if (!moved) await this.#redraw(jobId);
  }

  async #redraw(jobId: number): Promise<void> {
    if (this.#deps.store.getJob(jobId)?.state === "cancelled")
      await this.#show(jobId, { text: M.cancelled(jobId) });
  }

  // ----- the card

  #manifests(): TemplateManifest[] {
    return this.#deps.renderer.templates().map((info) => info.manifest);
  }

  /** The proposal as the stored draft gives it. Nothing when the draft no longer fits the templates. */
  #proposal(job: JobRow): Card | undefined {
    const { store, config } = this.#deps;
    const draft = draftSchema.safeParse(job.draft);
    if (!draft.success) return undefined;
    const catalog = new Map(this.#manifests().map((manifest) => [manifest.id, manifest]));
    const manifest = draft.data.templateId === null ? undefined : catalog.get(draft.data.templateId);
    const items = store
      .listMedia(job.id)
      .map((row): MediaItem => ({ id: row.mediaId, kind: row.kind, file: row.file ?? "" }));
    const built = buildJobSpec(draft.data, items, catalog, { sizes: config.defaultSizes });
    if (!built.ok || manifest === undefined) return undefined;
    return proposalCard(job.id, draft.data, built.spec, manifest);
  }

  /** A fresh message that says the job is being worked on. It becomes the job's card. */
  async #announce(jobId: number): Promise<void> {
    const { store, clock, api, log } = this.#deps;
    const job = store.getJob(jobId);
    if (job === undefined) return;
    try {
      const sent = await api.sendMessage(job.chatId, M.receiptWorking(jobId));
      store.patchJob(jobId, { receiptMessageId: sent.message_id }, clock.now());
      store.linkMessage(job.chatId, sent.message_id, jobId, "receipt", job.specRev);
    } catch (error) {
      // The work goes on: its result arrives as a message of its own.
      log.warn("a receipt could not be sent", { jobId, error });
    }
  }

  /** Puts the card into the job's message; into a new message when that one is gone. */
  async #show(jobId: number, card: Card, rev?: number): Promise<void> {
    const { store, clock, api } = this.#deps;
    const job = store.getJob(jobId);
    if (job === undefined) return;
    const extra = card.buttons === undefined ? {} : { reply_markup: card.buttons };
    if (job.receiptMessageId !== null) {
      try {
        await api.editMessageText(job.chatId, job.receiptMessageId, card.text, extra);
        return;
      } catch (error) {
        if (unchanged(error)) return;
        if (!gone(error)) throw error;
      }
    }
    const sent = await api.sendMessage(job.chatId, card.text, extra);
    store.patchJob(jobId, { receiptMessageId: sent.message_id }, clock.now());
    store.linkMessage(job.chatId, sent.message_id, jobId, "receipt", rev ?? job.specRev);
  }
}
