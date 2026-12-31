/** The render was cancelled through its signal. No result was written. */
export class JobCancelledError extends Error {
  constructor() {
    super("the render was cancelled");
    this.name = "JobCancelledError";
  }
}
