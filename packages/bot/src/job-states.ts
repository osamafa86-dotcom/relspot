/** Every stage a job can be in. A job is in exactly one, and the database holds it. */
export const JOB_STATES = [
  "collecting",
  "understanding",
  "asking",
  "proposed",
  "preview_queued",
  "previewing",
  "preview_ready",
  "editing",
  "final_queued",
  "rendering_final",
  "delivering",
  "delivered",
  "failed",
  "cancelled",
  "expired",
] as const;
export type JobState = (typeof JOB_STATES)[number];

/** States in which nothing more happens to a job unless someone starts it again. */
export const FINISHED: readonly JobState[] = ["delivered", "failed", "cancelled", "expired"];

/** States in which a job waits for a place in the render queue. */
export const QUEUED: readonly JobState[] = ["preview_queued", "final_queued"];

/** The moves a job may make. Anything else is a programming error. */
export const MOVES: Record<JobState, readonly JobState[]> = {
  collecting: ["understanding", "cancelled", "expired"],
  understanding: ["asking", "proposed", "failed", "cancelled"],
  asking: ["understanding", "cancelled"],
  proposed: ["preview_queued", "understanding", "editing", "cancelled"],
  preview_queued: ["previewing", "editing", "cancelled"],
  previewing: ["preview_ready", "preview_queued", "proposed", "editing", "failed", "cancelled"],
  preview_ready: ["final_queued", "preview_queued", "editing", "understanding", "cancelled"],
  editing: ["proposed", "preview_queued", "preview_ready", "failed", "cancelled"],
  final_queued: ["rendering_final", "cancelled"],
  rendering_final: ["delivering", "final_queued", "failed", "cancelled"],
  delivering: ["delivered", "failed"],
  delivered: ["preview_queued"],
  failed: ["understanding", "proposed", "preview_queued", "final_queued", "delivering", "cancelled"],
  cancelled: ["preview_queued"],
  expired: [],
};

/** The piece of work that failed, so that a retry knows where to start again. */
export type Stage = "download" | "understanding" | "edit" | "preview" | "final" | "delivery";
