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
  outlet_version     INTEGER
);

CREATE INDEX IF NOT EXISTS jobs_by_state ON jobs (state, queued_at);

CREATE INDEX IF NOT EXISTS jobs_by_owner ON jobs (owner_id, id);

CREATE INDEX IF NOT EXISTS jobs_by_chat ON jobs (chat_id, id);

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

CREATE TABLE IF NOT EXISTS groups (
  chat_id     INTEGER NOT NULL,
  thread_id   INTEGER NOT NULL,
  template_id TEXT,
  title       TEXT NOT NULL,
  topic       TEXT,
  linked_by   INTEGER NOT NULL,
  linked_at   INTEGER NOT NULL,
  outlet_id   INTEGER,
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

CREATE TABLE IF NOT EXISTS templates (
  id       TEXT PRIMARY KEY,
  name     TEXT NOT NULL,
  files    TEXT NOT NULL,
  job_id   INTEGER,
  saved_by INTEGER NOT NULL,
  saved_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS job_templates (
  job_id INTEGER PRIMARY KEY REFERENCES jobs (id),
  files  TEXT NOT NULL,
  before TEXT
);

CREATE TABLE IF NOT EXISTS job_footage (
  job_id     INTEGER PRIMARY KEY REFERENCES jobs (id),
  log        TEXT NOT NULL,
  stories    TEXT,
  updated_at INTEGER NOT NULL
);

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

CREATE TABLE IF NOT EXISTS chat_turns (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  at      INTEGER NOT NULL,
  heard   TEXT NOT NULL CHECK (heard IN ('text', 'voice')),
  said    TEXT NOT NULL,
  reply   TEXT NOT NULL,
  acts    TEXT NOT NULL,
  usage   TEXT NOT NULL,
  thread_id INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS chat_turns_by_chat ON chat_turns (chat_id, id);
