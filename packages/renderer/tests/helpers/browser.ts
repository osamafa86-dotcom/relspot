import type { Browser } from "playwright";
import { afterAll } from "vitest";
import { launchChromium } from "../../src/browser.ts";

let shared: Promise<Browser> | undefined;

afterAll(async () => {
  const browser = await shared;
  shared = undefined;
  await browser?.close();
});

/** One browser per test file, closed when the file finishes. */
export function testBrowser(): Promise<Browser> {
  shared ??= launchChromium(process.env.RELSPOT_CHROMIUM_PATH);
  return shared;
}
