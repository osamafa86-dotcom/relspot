/** Bumped whenever a table changes shape. */
export const SCHEMA_VERSION = 10;

/**
 * What version 4 added. The turns of the conversations with the bot: what a person said,
 * what the bot answered and did, and what the provider used for it. A chat's last turns
 * are what the bot remembers of it. `added`: the columns a later version gave the table.
 */
const chatTables = (added = ""): string => `
CREATE TABLE IF NOT EXISTS chat_turns (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  at      INTEGER NOT NULL,
  heard   TEXT NOT NULL CHECK (heard IN ('text', 'voice')),
  said    TEXT NOT NULL,
  reply   TEXT NOT NULL,
  acts    TEXT NOT NULL,
  usage   TEXT NOT NULL${added}
);
CREATE INDEX IF NOT EXISTS chat_turns_by_chat ON chat_turns (chat_id, id);
`;

/**
 * What version 3 added. The team's saved templates: the database is where they live, and
 * the folders the renderer reads are laid out from it. And the template written for one
 * job, kept beside the job and out of its row, which is read far more often than the files.
 */
const TEMPLATE_TABLES = `
CREATE TABLE IF NOT EXISTS templates (
  id       TEXT PRIMARY KEY,
  name     TEXT NOT NULL,
  files    TEXT NOT NULL,
  job_id   INTEGER,
  saved_by INTEGER NOT NULL,
  saved_at INTEGER NOT NULL
);

-- before: what the job had before this design, until the design has been previewed once.
CREATE TABLE IF NOT EXISTS job_templates (
  job_id INTEGER PRIMARY KEY REFERENCES jobs (id),
  files  TEXT NOT NULL,
  before TEXT
);
`;

/**
 * What version 5 added, for groups. The groups, or topics of them, that an admin linked, each
 * to the template its requests are made in (null: the bot chooses). The names of the people
 * who spoke to the bot in a group without being users of it. And what the bot waits for from
 * each person in each place: until then a chat had one person.
 */
const groupTables = (added = ""): string => `
CREATE TABLE IF NOT EXISTS groups (
  chat_id     INTEGER NOT NULL,
  thread_id   INTEGER NOT NULL,
  template_id TEXT,
  title       TEXT NOT NULL,
  topic       TEXT,
  linked_by   INTEGER NOT NULL,
  linked_at   INTEGER NOT NULL${added},
  PRIMARY KEY (chat_id, thread_id)
);

CREATE TABLE IF NOT EXISTS people (
  telegram_id INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  username    TEXT
);

CREATE TABLE IF NOT EXISTS chat_waits (
  chat_id   INTEGER NOT NULL,
  thread_id INTEGER NOT NULL,
  user_id   INTEGER NOT NULL,
  kind      TEXT NOT NULL,
  job_id    INTEGER NOT NULL,
  at        INTEGER NOT NULL,
  PRIMARY KEY (chat_id, thread_id, user_id)
);
`;

/**
 * What version 6 added, for videos cut from several files. What was measured, heard and seen
 * in a request's footage, and the stories offered from it: large, and read only while the
 * request is worked on, so it is kept out of the job's row.
 */
const MONTAGE_TABLES = `
CREATE TABLE IF NOT EXISTS job_footage (
  job_id     INTEGER PRIMARY KEY REFERENCES jobs (id),
  log        TEXT NOT NULL,
  stories    TEXT,
  updated_at INTEGER NOT NULL
);
`;

/**
 * What version 7 added: the pages the team publishes on, each with its own identity. Every
 * change to one is a new version of it, and a request keeps the one it began with. A file is
 * kept once, under the number of its bytes, whichever versions hold it. And what an admin is
 * gathering for a page that is not there yet, or for a change to one.
 */
const OUTLET_TABLES = `
CREATE TABLE IF NOT EXISTS outlets (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  builtin    INTEGER NOT NULL,
  version    INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);

CREATE TABLE IF NOT EXISTS outlet_versions (
  outlet_id INTEGER NOT NULL REFERENCES outlets (id),
  version   INTEGER NOT NULL,
  profile   TEXT NOT NULL,
  files     TEXT NOT NULL,
  by_user   INTEGER,
  at        INTEGER NOT NULL,
  PRIMARY KEY (outlet_id, version)
);

CREATE TABLE IF NOT EXISTS outlet_files (
  sha256 TEXT PRIMARY KEY,
  bytes  BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS outlet_sessions (
  user_id    INTEGER PRIMARY KEY,
  data       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS outlet_usage (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  at      INTEGER NOT NULL,
  usage   TEXT NOT NULL
);
`;

/**
 * What version 8 added, for narrations. The voices a text can be read in, and whether their
 * owner agreed to being published with them. How the names of places are said, which the team
 * writes. And the narration of each request, from the moment it is asked for.
 */
const NARRATION_TABLES = `
CREATE TABLE IF NOT EXISTS voices (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  name     TEXT NOT NULL,
  voice_id TEXT NOT NULL,
  agreed   INTEGER NOT NULL DEFAULT 0,
  added_by INTEGER NOT NULL,
  added_at INTEGER NOT NULL
);

-- plain: the name in one spelling, which it is found by. marked: with its vowel marks, as it was written.
CREATE TABLE IF NOT EXISTS pronunciations (
  plain   TEXT PRIMARY KEY,
  name    TEXT NOT NULL,
  marked  TEXT NOT NULL,
  ipa     TEXT NOT NULL,
  by_user INTEGER,
  at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS job_narrations (
  job_id     INTEGER PRIMARY KEY REFERENCES jobs (id),
  data       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

/** The names a dictionary begins with: heard in a reporter's voice, and approved one by one. */
const FIRST_NAMES: readonly (readonly [plain: string, name: string, marked: string, ipa: string])[] = [
  ["اليامون", "اليامون", "اليَامُون", "aljaːˈmuːn"],
  ["قباطيه", "قباطية", "قَبَاطْيَة", "qaˈbaːtˤja"],
  ["عرابه", "عرابة", "عَرَّابَة", "ʕarˈraːba"],
  ["برقين", "برقين", "بُرْقِين", "burˈqiːn"],
  ["يعبد", "يعبد", "يَعْبَد", "ˈjaʕbad"],
  ["سيله الحارثيه", "سيلة الحارثية", "سِيلَة الحَارِثِيَّة", "ˈsiːlat alħaːriˈθijja"],
  ["ميثلون", "ميثلون", "مَيْثَلُون", "majθaˈluːn"],
  ["الزبابده", "الزبابدة", "الزَّبَابْدَة", "azzaˈbaːbda"],
  ["فقوعه", "فقوعة", "فَقُّوعَة", "faqˈquːʕa"],
];

/** Written once, when the table comes into being: a name somebody deletes stays deleted. */
export const SEED = FIRST_NAMES.map(
  (row) =>
    `INSERT OR IGNORE INTO pronunciations (plain, name, marked, ipa, by_user, at) VALUES (${row
      .map((value) => `'${value}'`)
      .join(", ")}, NULL, 0);`,
).join("\n");

/**
 * What version 9 added, beside the wish of a request: the team's glossary. A word of the
 * material and the one word that stands for it in a language. `spelled` is the word in the
 * one spelling it is found by. What is proposed is used only once an admin has approved it.
 */
const TERM_TABLES = `
CREATE TABLE IF NOT EXISTS terms (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  source     TEXT NOT NULL,
  spelled    TEXT NOT NULL,
  language   TEXT NOT NULL,
  target     TEXT NOT NULL,
  status     TEXT NOT NULL CHECK (status IN ('proposed', 'approved')),
  by_user    INTEGER NOT NULL,
  job_id     INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS terms_by_word ON terms (language, spelled);
`;

/**
 * What version 10 added: a template's signature, the files the team keeps for it and that go
 * with everything made in it: its sound, and the ground it has where nothing was sent. They
 * are kept here and nowhere else, so that every backup of the database has them.
 */
const SIGNATURE_TABLE = `
CREATE TABLE IF NOT EXISTS signatures (
  template_id TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('sound', 'ground')),
  file        TEXT NOT NULL,
  seconds     REAL NOT NULL,
  bytes       BLOB NOT NULL,
  by_user     INTEGER NOT NULL,
  at          INTEGER NOT NULL,
  PRIMARY KEY (template_id, kind)
);
`;

/**
 * How a database of an older version becomes the next one: the statements under `n` take
 * it from version n to n + 1. A database is brought up through them, in order and in one
 * transaction, before the bot touches it.
 */
export const MIGRATIONS: Record<number, string> = {
  // The permanent archive: when a delivered job's files last went into it.
  1: "ALTER TABLE jobs ADD COLUMN archived_at INTEGER;",
  // Saved templates, and each job's own.
  2: TEMPLATE_TABLES,
  // The conversations' turns.
  3: chatTables(),
  // Groups: where a job and a turn belong, and whose words are waited for.
  4: `
ALTER TABLE jobs ADD COLUMN thread_id INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN reply_to INTEGER;
ALTER TABLE chat_turns ADD COLUMN thread_id INTEGER NOT NULL DEFAULT 0;
${groupTables()}
INSERT INTO chat_waits (chat_id, thread_id, user_id, kind, job_id, at)
  SELECT chat_id, 0, chat_id, kind, job_id, 0 FROM chat_state;
DROP TABLE chat_state;
`,
  // Who answered a request and what it cost; videos cut from several files, and where a file came from.
  5: `
ALTER TABLE claude_usage ADD COLUMN provider TEXT;
ALTER TABLE claude_usage ADD COLUMN cost_usd REAL;
ALTER TABLE jobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'post';
ALTER TABLE job_media ADD COLUMN source TEXT;
${MONTAGE_TABLES}`,
  // The pages the team publishes on: which one a request and a group are of.
  6: `
ALTER TABLE jobs ADD COLUMN outlet_id INTEGER;
ALTER TABLE jobs ADD COLUMN outlet_version INTEGER;
ALTER TABLE groups ADD COLUMN outlet_id INTEGER;
${OUTLET_TABLES}`,
  // Narrations: the voices, how names are said, and which file of a request is one.
  7: `
ALTER TABLE job_media ADD COLUMN narration TEXT;
${NARRATION_TABLES}
${SEED}`,
  // Translation: what a request asks of language and subtitles, and the glossary.
  8: `
ALTER TABLE jobs ADD COLUMN wish TEXT;
${TERM_TABLES}`,
  // What goes with everything made in a template: its sound, and its ground.
  9: SIGNATURE_TABLE,
};

/** Every table the bot keeps, in the shape of SCHEMA_VERSION. A new database is created from it. */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  telegram_id INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  username    TEXT,
  role        TEXT NOT NULL CHECK (role IN ('admin', 'editor')),
  status      TEXT NOT NULL CHECK (status IN ('pending', 'allowed', 'denied', 'removed')),
  created_at  INTEGER,
  decided_by  INTEGER,
  decided_at  INTEGER
);

-- The id is the request number an editor sees, so it is never reused.
CREATE TABLE IF NOT EXISTS jobs (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id           INTEGER NOT NULL,
  chat_id            INTEGER NOT NULL,
  state              TEXT NOT NULL,
  editor_text        TEXT NOT NULL DEFAULT '',
  draft              TEXT,
  spec_rev           INTEGER NOT NULL DEFAULT 0,
  round              INTEGER NOT NULL DEFAULT 1,
  media_group_id     TEXT,
  pending            TEXT,
  failure            TEXT,
  receipt_message_id INTEGER,
  status_message_id  INTEGER,
  queued_at          INTEGER,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  finished_at        INTEGER,
  media_deleted_at   INTEGER,
  bytes              INTEGER NOT NULL DEFAULT 0,
  archived_at        INTEGER,
  -- In a group: the topic, and the message the request began with.
  thread_id          INTEGER NOT NULL DEFAULT 0,
  reply_to           INTEGER,
  -- 'post', or 'montage': one video cut from all its files.
  kind               TEXT NOT NULL DEFAULT 'post',
  -- The page it is made for, and the version of its identity it began with.
  outlet_id          INTEGER,
  outlet_version     INTEGER,
  -- What it asks of language and subtitles. Null until somebody has looked.
  wish               TEXT
);
CREATE INDEX IF NOT EXISTS jobs_by_state ON jobs (state, queued_at);
CREATE INDEX IF NOT EXISTS jobs_by_owner ON jobs (owner_id, id);
CREATE INDEX IF NOT EXISTS jobs_by_chat ON jobs (chat_id, id);

-- One Telegram message is one media: the key is what makes a redelivered update harmless.
-- A file that came from elsewhere names its source, and has a number below zero.
CREATE TABLE IF NOT EXISTS job_media (
  chat_id      INTEGER NOT NULL,
  message_id   INTEGER NOT NULL,
  job_id       INTEGER NOT NULL REFERENCES jobs (id),
  kind         TEXT NOT NULL,
  file_id      TEXT NOT NULL,
  file         TEXT,
  file_name    TEXT,
  mime         TEXT,
  sent_as_file INTEGER NOT NULL,
  width        INTEGER,
  height       INTEGER,
  bytes        INTEGER,
  source       TEXT,
  narration    TEXT,
  PRIMARY KEY (chat_id, message_id)
);
CREATE INDEX IF NOT EXISTS job_media_by_job ON job_media (job_id, message_id);

CREATE TABLE IF NOT EXISTS job_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id     INTEGER NOT NULL REFERENCES jobs (id),
  at         INTEGER NOT NULL,
  from_state TEXT,
  to_state   TEXT NOT NULL,
  actor      TEXT NOT NULL,
  note       TEXT,
  data       TEXT
);
CREATE INDEX IF NOT EXISTS job_events_by_job ON job_events (job_id, id);

CREATE TABLE IF NOT EXISTS job_messages (
  chat_id    INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  job_id     INTEGER NOT NULL REFERENCES jobs (id),
  role       TEXT NOT NULL,
  rev        INTEGER NOT NULL,
  PRIMARY KEY (chat_id, message_id)
);
CREATE INDEX IF NOT EXISTS job_messages_by_job ON job_messages (job_id, role, message_id);

CREATE TABLE IF NOT EXISTS claude_usage (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id             INTEGER NOT NULL REFERENCES jobs (id),
  at                 INTEGER NOT NULL,
  step               TEXT NOT NULL,
  model              TEXT NOT NULL,
  served_model       TEXT NOT NULL,
  input_tokens       INTEGER NOT NULL,
  output_tokens      INTEGER NOT NULL,
  cache_read_tokens  INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  stop_reason        TEXT NOT NULL,
  provider           TEXT,
  cost_usd           REAL
);
CREATE INDEX IF NOT EXISTS claude_usage_by_job ON claude_usage (job_id, id);

CREATE TABLE IF NOT EXISTS deliveries (
  job_id     INTEGER NOT NULL REFERENCES jobs (id),
  round      INTEGER NOT NULL,
  key        TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  at         INTEGER NOT NULL,
  PRIMARY KEY (job_id, round, key)
);

${groupTables(",\n  outlet_id   INTEGER")}${TEMPLATE_TABLES}${MONTAGE_TABLES}${OUTLET_TABLES}${NARRATION_TABLES}${TERM_TABLES}${SIGNATURE_TABLE}${chatTables(",\n  thread_id INTEGER NOT NULL DEFAULT 0")}`;
