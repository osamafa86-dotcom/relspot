import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, describe, expect, it } from "vitest";
import { BrowserPool } from "../src/browser.ts";

const pool = new BrowserPool({
  concurrency: 2,
  ...(process.env.RELSPOT_CHROMIUM_PATH ? { chromiumPath: process.env.RELSPOT_CHROMIUM_PATH } : {}),
});
afterAll(() => pool.close());

describe("BrowserPool", () => {
  it("runs no more jobs at once than its limit", async () => {
    let live = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 8 }, () =>
        pool.run(async () => {
          peak = Math.max(peak, ++live);
          await sleep(50);
          live--;
        }),
      ),
    );
    expect(peak).toBe(2);
  });

  it("gives every job the same browser", async () => {
    const first = await pool.run(async (browser) => browser);
    const second = await pool.run(async (browser) => browser);
    expect(second).toBe(first);
  });

  it("frees its place when a job fails", async () => {
    for (let i = 0; i < 3; i++) {
      await expect(
        pool.run(async () => {
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
    }
    expect(await pool.run(async () => "still running")).toBe("still running");
  });

  it("replaces a browser that died", async () => {
    await pool.run(async (browser) => {
      await browser.close();
    });
    expect(await pool.run(async (browser) => browser.isConnected())).toBe(true);
  });

  it("lets an urgent job go ahead of jobs that were already waiting", async () => {
    const single = new BrowserPool({
      concurrency: 1,
      ...(process.env.RELSPOT_CHROMIUM_PATH ? { chromiumPath: process.env.RELSPOT_CHROMIUM_PATH } : {}),
    });
    try {
      const order: string[] = [];
      let open: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const first = single.run(async () => {
        await gate;
      });
      const waiting = [
        single.run(async () => void order.push("normal 1")),
        single.run(async () => void order.push("normal 2")),
        single.run(async () => void order.push("urgent 1"), { urgent: true }),
        single.run(async () => void order.push("urgent 2"), { urgent: true }),
      ];
      open();
      await Promise.all([first, ...waiting]);
      expect(order).toEqual(["urgent 1", "urgent 2", "normal 1", "normal 2"]);
    } finally {
      await single.close();
    }
  });

  it("refuses work after it is closed", async () => {
    const closing = new BrowserPool({ concurrency: 1 });
    await closing.run(async () => {});
    await closing.close();
    await expect(closing.run(async () => {})).rejects.toThrow(/closed/);
  });
});
