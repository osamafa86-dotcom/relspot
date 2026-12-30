import path from "node:path";
import { backupDatabase } from "./backups.ts";

// `node packages/bot/src/backup-now.ts <file>` copies the database of RELSPOT_DATA_DIR to
// <file> and checks the copy, beside a running bot or without one. It ends with 0 when the
// copy is there and whole, and with 1 and the reason otherwise.

try {
  const target = process.argv[2];
  if (target === undefined || target.startsWith("-")) {
    throw new Error("usage: node packages/bot/src/backup-now.ts <file>");
  }
  const dataDir = process.env.RELSPOT_DATA_DIR?.trim();
  if (dataDir === undefined || dataDir === "") throw new Error("RELSPOT_DATA_DIR is not set");
  await backupDatabase(path.join(path.resolve(dataDir), "relspot.db"), path.resolve(target));
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
