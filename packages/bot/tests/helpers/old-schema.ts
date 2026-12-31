import type Database from "better-sqlite3";

/** Undoes what version 5 changed, so that a file written by this version is one of version 4. */
export function backToVersion4(db: Database.Database): void {
  db.exec(`
    CREATE TABLE chat_state (chat_id INTEGER PRIMARY KEY, kind TEXT NOT NULL, job_id INTEGER NOT NULL);
    INSERT INTO chat_state (chat_id, kind, job_id) SELECT chat_id, kind, job_id FROM chat_waits;
    DROP TABLE chat_waits;
    DROP TABLE groups;
    DROP TABLE people;
    ALTER TABLE jobs DROP COLUMN thread_id;
    ALTER TABLE jobs DROP COLUMN reply_to;
    ALTER TABLE chat_turns DROP COLUMN thread_id;
  `);
  db.prepare("UPDATE meta SET value = '4' WHERE key = 'schema_version'").run();
}
