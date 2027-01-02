import path from "node:path";
import { restoreDatabase } from "./backups.ts";

// `node packages/bot/src/restore-now.ts <file>` makes the backup <file> the database of
// RELSPOT_DATA_DIR, for a bot that is stopped. The database it replaces is kept beside it,
// and its name is printed. It ends with 0 when the backup is in place, and with 1 and the
// reason otherwise, the database left as it was.

try {
  const backup = process.argv[2];
  if (backup === undefined || backup.startsWith("-")) {
    throw new Error("usage: node packages/bot/src/restore-now.ts <file>");
  }
  const dataDir = process.env.RELSPOT_DATA_DIR?.trim();
  if (dataDir === undefined || dataDir === "") throw new Error("RELSPOT_DATA_DIR is not set");
  // 2026-12-30T22:00:00.000Z becomes 20261230T220000Z.
  const stamp = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "");
  const kept = await restoreDatabase(
    path.join(path.resolve(dataDir), "relspot.db"),
    path.resolve(backup),
    stamp,
  );
  process.stdout.write(
    kept === undefined
      ? `${path.basename(backup)} is the database now; there was none before it\n`
      : `${path.basename(backup)} is the database now; the one it replaced is kept as ${path.basename(kept)}\n`,
  );
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
