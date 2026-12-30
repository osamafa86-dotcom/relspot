import { readFileSync } from "node:fs";
import { buildVersion } from "@relspot/core";

/**
 * The version this bot reports: to the admins when it starts, and to a renderer service,
 * which must run the same one.
 */
export const VERSION = buildVersion(
  (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string })
    .version,
  process.env,
);
