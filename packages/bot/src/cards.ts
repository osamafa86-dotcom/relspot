import type { JobSpec, TemplateManifest } from "@relspot/core";
import { InlineKeyboard } from "grammy";
import type { Draft } from "./claude/schemas.ts";
import { shownFields } from "./draft.ts";
import { B, M } from "./messages.ts";

/** What a message of the bot shows: its text, and the buttons under it when it has any. */
export interface Card {
  text: string;
  buttons?: InlineKeyboard;
}

/** The proposal: what the design will say and look like, before anything is rendered. */
export function proposalCard(jobId: number, draft: Draft, spec: JobSpec, manifest: TemplateManifest): Card {
  return {
    text: M.proposal({
      jobId,
      template: manifest.name,
      sizes: spec.pieces[0]?.sizes ?? [],
      slides: spec.pieces.length,
      fields: shownFields(draft, manifest),
    }),
    buttons: new InlineKeyboard()
      .text(B.go, `j:${jobId}:go`)
      .text(B.otherTemplate, `j:${jobId}:tpl`)
      .text(B.cancel, `j:${jobId}:cancel`),
  };
}

/** One button for each template, two to a row, and a way back. */
export function templateMenu(jobId: number, templates: TemplateManifest[]): Card {
  const buttons = new InlineKeyboard();
  templates.forEach((manifest, index) => {
    buttons.text(manifest.name, `j:${jobId}:set:${manifest.id}`);
    if (index % 2 === 1) buttons.row();
  });
  buttons.row().text(B.back, `j:${jobId}:back`);
  return { text: M.chooseTemplate(jobId), buttons };
}

export function questionCard(jobId: number, question: string): Card {
  return {
    text: M.question(jobId, question),
    buttons: new InlineKeyboard().text(B.cancel, `j:${jobId}:cancel`),
  };
}

/** What went wrong, with the button that tries again when trying again can help. */
export function failureCard(jobId: number, text: string, retry: boolean): Card {
  return retry ? { text, buttons: new InlineKeyboard().text(B.retry, `j:${jobId}:retry`) } : { text };
}
