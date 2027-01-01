import type { Stage } from "./job-states.ts";

/** A failure the work foresaw: it knows what to tell the editor and whether trying again can help. */
export class Stop extends Error {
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
