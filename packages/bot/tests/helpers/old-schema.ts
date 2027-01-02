import Database from "better-sqlite3";

/** Undoes what version 10 changed, so that a file written by this version is one of version 9. */
export function backToVersion9(db: Database.Database): void {
  db.exec("DROP TABLE signatures;");
  db.prepare("UPDATE meta SET value = '9' WHERE key = 'schema_version'").run();
}

/** Undoes what version 9 changed, so that a file written by this version is one of version 8. */
export function backToVersion8(db: Database.Database): void {
  backToVersion9(db);
  db.exec(`
    DROP TABLE terms;
    ALTER TABLE jobs DROP COLUMN wish;
  `);
  db.prepare("UPDATE meta SET value = '8' WHERE key = 'schema_version'").run();
}

/** Undoes what versions 8 and 9 changed, so that a file written by this version is one of version 7. */
export function backToVersion7(db: Database.Database): void {
  backToVersion8(db);
  db.exec(`
    DROP TABLE job_narrations;
    DROP TABLE pronunciations;
    DROP TABLE voices;
    ALTER TABLE job_media DROP COLUMN narration;
  `);
  db.prepare("UPDATE meta SET value = '7' WHERE key = 'schema_version'").run();
}

/** Undoes what versions 7 to 9 changed, so that a file written by this version is one of version 6. */
export function backToVersion6(db: Database.Database): void {
  backToVersion7(db);
  db.exec(`
    DROP TABLE outlet_usage;
    DROP TABLE outlet_sessions;
    DROP TABLE outlet_files;
    DROP TABLE outlet_versions;
    DROP TABLE outlets;
    ALTER TABLE jobs DROP COLUMN outlet_id;
    ALTER TABLE jobs DROP COLUMN outlet_version;
    ALTER TABLE groups DROP COLUMN outlet_id;
  `);
  db.prepare("UPDATE meta SET value = '6' WHERE key = 'schema_version'").run();
}

/** Undoes what versions 6 to 9 changed, so that a file written by this version is one of version 5. */
export function backToVersion5(db: Database.Database): void {
  backToVersion6(db);
  db.exec(`
    DROP TABLE job_footage;
    ALTER TABLE claude_usage DROP COLUMN provider;
    ALTER TABLE claude_usage DROP COLUMN cost_usd;
    ALTER TABLE jobs DROP COLUMN kind;
    ALTER TABLE job_media DROP COLUMN source;
  `);
  db.prepare("UPDATE meta SET value = '5' WHERE key = 'schema_version'").run();
}

/** Undoes what versions 5 to 8 changed, so that a file written by this version is one of version 4. */
export function backToVersion4(db: Database.Database): void {
  backToVersion5(db);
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

/** Every table with its columns, and every index. */
export function shapeOf(file: string): Record<string, unknown> {
  const db = new Database(file, { readonly: true });
  const names = db
    .prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
    .all() as { type: string; name: string }[];
  const shape = Object.fromEntries(
    names.map(({ type, name }) => [
      `${type} ${name}`,
      type === "table"
        ? (db.pragma(`table_info(${name})`) as Record<string, unknown>[]).map((column) => [
            column.name,
            column.type,
            column.notnull,
            column.dflt_value,
            column.pk,
          ])
        : (db.pragma(`index_info(${name})`) as Record<string, unknown>[]).map((column) => column.name),
    ]),
  );
  db.close();
  return shape;
}
