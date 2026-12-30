import { type Browser, chromium } from "playwright";

const ARGS = [
  // Pages load through the resource router only. These close the paths around it:
  // no host name resolves, no proxy is used, and WebRTC cannot open its own sockets.
  "--host-resolver-rules=MAP * ~NOTFOUND",
  "--no-proxy-server",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  // The same pixels on every machine.
  "--force-color-profile=srgb",
  "--font-render-hinting=none",
  "--hide-scrollbars",
];

/** Starts the headless browser that draws templates. */
export function launchChromium(chromiumPath?: string): Promise<Browser> {
  return chromium.launch({
    args: ARGS,
    ...(chromiumPath ? { executablePath: chromiumPath } : {}),
  });
}

/**
 * One shared browser and a limit on how many jobs use it at once. A browser that
 * has died is replaced the next time a job starts.
 */
export class BrowserPool {
  readonly #chromiumPath: string | undefined;
  readonly #concurrency: number;
  #browser: Promise<Browser> | undefined;
  #active = 0;
  #closed = false;
  readonly #waiting: (() => void)[] = [];
  /** Jobs that go ahead of the others: previews, which an editor is watching for. */
  readonly #urgent: (() => void)[] = [];

  constructor(opts: { chromiumPath?: string; concurrency: number }) {
    if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1) {
      throw new RangeError("concurrency must be a whole number of 1 or more");
    }
    this.#chromiumPath = opts.chromiumPath;
    this.#concurrency = opts.concurrency;
  }

  /**
   * Runs `fn` with the browser once a place is free. An urgent job takes the next free
   * place ahead of every job that is not urgent; within each kind, first come first served.
   */
  async run<T>(fn: (browser: Browser) => Promise<T>, opts: { urgent?: boolean } = {}): Promise<T> {
    if (this.#closed) throw new Error("the browser pool is closed");
    if (this.#active >= this.#concurrency) {
      // The job that finishes hands its place straight to this one.
      const line = opts.urgent ? this.#urgent : this.#waiting;
      await new Promise<void>((resolve) => line.push(resolve));
    } else {
      this.#active++;
    }
    try {
      if (this.#closed) throw new Error("the browser pool is closed");
      return await fn(await this.#connected());
    } finally {
      const next = this.#urgent.shift() ?? this.#waiting.shift();
      if (next) next();
      else this.#active--;
    }
  }

  async #connected(): Promise<Browser> {
    const current = this.#browser;
    if (current) {
      const browser = await current.catch(() => undefined);
      if (browser?.isConnected()) return browser;
      // Only the first job to notice clears it; the others reuse the replacement.
      if (this.#browser === current) this.#browser = undefined;
    }
    this.#browser ??= launchChromium(this.#chromiumPath);
    return this.#browser;
  }

  /** Stops accepting jobs and closes the browser. */
  async close(): Promise<void> {
    this.#closed = true;
    const browser = await this.#browser?.catch(() => undefined);
    this.#browser = undefined;
    await browser?.close();
  }
}
