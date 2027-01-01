/** The things the bot asks a model for. Each has its own model, and Claude's an effort too. */
export const CLAUDE_STEPS = [
  "understand",
  "edit",
  "texts",
  "design",
  "chat",
  "footage",
  "story",
  "recut",
  "translate",
  "review",
] as const;
export type ClaudeStep = (typeof CLAUDE_STEPS)[number];

/** All the steps: `listen`, which writes out what is said in a clip, needs a model that hears. */
export const AI_STEPS = [...CLAUDE_STEPS, "listen"] as const;
export type AiStep = (typeof AI_STEPS)[number];

/**
 * The steps that read or write long: minutes of footage or of speech. They have the time of a
 * montage's requests, and Claude streams their answers.
 */
const LONG_STEPS: readonly AiStep[] = ["footage", "story", "recut", "listen", "translate", "review"];
export const isLong = (step: AiStep): boolean => LONG_STEPS.includes(step);

/** The time a long step may take when nothing else is set. */
export const MONTAGE_MS = 600_000;

/**
 * Who can do them. The instructions were written for the first; "openai" is any service
 * that takes OpenAI's form of a request: OpenRouter, OpenAI, DeepSeek, xAI, Qwen and others.
 */
export const AI_PROVIDERS = ["claude", "gemini", "openai"] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];
