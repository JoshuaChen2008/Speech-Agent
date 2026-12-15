'use strict'

// @ts-check

/* Clean v1 SQLite schema for Speech-Agent.
   - STRICT on all regular tables, WAL mode, PRAGMA foreign_keys = ON;
   - No audio PCM/WAV/file-path persistence anywhere in the schema;
   - Append-only caption_events with triggers rejecting UPDATE/DELETE so
     original first-pass final transcripts are never lost on refinement;
   - FTS5 trigram index on segments synced on insert/update and cleared on
     session soft-delete;
   - Fail-closed schema_migrations checksum verification starting at v1. */

const crypto = require('node:crypto')

const INITIAL_SCHEMA_SQL = `
CREATE TABLE sessions (
  session_id TEXT PRIMARY KEY NOT NULL CHECK (length(session_id) BETWEEN 1 AND 160),
  mode TEXT NOT NULL CHECK (mode IN ('meeting', 'dictation', 'dual')),
  source_mode TEXT NOT NULL CHECK (source_mode IN ('loopback', 'mic', 'dual')),
  source_id TEXT NOT NULL CHECK (source_id IN ('loopback', 'mic', 'dual')),
  title TEXT,
  started_at INTEGER NOT NULL CHECK (started_at >= 0),
  ended_at INTEGER CHECK (ended_at IS NULL OR ended_at >= started_at),
  state TEXT NOT NULL CHECK (state IN ('active', 'closed', 'interrupted')),
  refinement_enabled INTEGER NOT NULL DEFAULT 0 CHECK (refinement_enabled IN (0, 1)),
  refinement_fault_code TEXT CHECK (refinement_fault_code IS NULL OR refinement_fault_code IN (
    'REFINE_WORKER_START_FAILED',
    'REFINE_WORKER_EXITED',
    'REFINE_DECODE_FAILED',
    'REFINE_INVALID_RESPONSE',
    'REFINE_INTERNAL_FAILURE'
  )),
  refinement_fault_stage TEXT CHECK (refinement_fault_stage IS NULL OR refinement_fault_stage IN (
    'start', 'worker', 'decode', 'response', 'internal'
  )),
  refinement_fault_at_ms INTEGER CHECK (refinement_fault_at_ms IS NULL OR refinement_fault_at_ms >= 0),
  recognition_json TEXT CHECK (recognition_json IS NULL OR json_valid(recognition_json)),
  has_summary INTEGER NOT NULL DEFAULT 0 CHECK (has_summary IN (0, 1)),
  summary_updated_at INTEGER CHECK (summary_updated_at IS NULL OR summary_updated_at >= 0),
  deleted_at INTEGER CHECK (deleted_at IS NULL OR deleted_at >= 0),
  CHECK (
    (mode = 'meeting' AND source_mode = 'loopback' AND source_id = 'loopback') OR
    (mode = 'dictation' AND source_mode = 'mic' AND source_id = 'mic') OR
    (mode = 'dual' AND source_mode = 'dual' AND source_id = 'dual')
  ),
  CHECK (
    (refinement_fault_code IS NULL AND refinement_fault_stage IS NULL AND refinement_fault_at_ms IS NULL) OR
    (refinement_fault_code IS NOT NULL AND refinement_fault_stage IS NOT NULL AND refinement_fault_at_ms IS NOT NULL)
  )
) STRICT;

CREATE TABLE caption_events (
  event_order INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE CHECK (length(event_id) BETWEEN 1 AND 320),
  session_id TEXT NOT NULL,
  source_id TEXT NOT NULL CHECK (source_id IN ('loopback', 'mic')),
  speaker TEXT NOT NULL CHECK (speaker IN ('remote', 'self')),
  segment_id TEXT NOT NULL CHECK (length(segment_id) BETWEEN 1 AND 240),
  sequence INTEGER NOT NULL CHECK (sequence >= 1),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('final', 'refined')),
  t0_ms INTEGER NOT NULL CHECK (t0_ms >= 0),
  t1_ms INTEGER NOT NULL CHECK (t1_ms >= t0_ms),
  text TEXT NOT NULL CHECK (length(text) > 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE RESTRICT,
  UNIQUE (session_id, source_id, sequence),
  UNIQUE (session_id, source_id, segment_id, revision),
  CHECK (
    (source_id = 'loopback' AND speaker = 'remote') OR
    (source_id = 'mic' AND speaker = 'self')
  )
) STRICT;

CREATE TABLE segments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  source_id TEXT NOT NULL CHECK (source_id IN ('loopback', 'mic')),
  speaker TEXT NOT NULL CHECK (speaker IN ('remote', 'self')),
  segment_id TEXT NOT NULL CHECK (length(segment_id) BETWEEN 1 AND 240),
  text TEXT NOT NULL CHECK (length(text) > 0),
  text_revision INTEGER NOT NULL CHECK (text_revision >= 1),
  t0_ms INTEGER NOT NULL CHECK (t0_ms >= 0),
  t1_ms INTEGER NOT NULL CHECK (t1_ms >= t0_ms),
  first_event_order INTEGER NOT NULL,
  updated_event_order INTEGER NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE RESTRICT,
  FOREIGN KEY (first_event_order) REFERENCES caption_events(event_order) ON DELETE RESTRICT,
  FOREIGN KEY (updated_event_order) REFERENCES caption_events(event_order) ON DELETE RESTRICT,
  UNIQUE (session_id, source_id, segment_id),
  CHECK (
    (source_id = 'loopback' AND speaker = 'remote') OR
    (source_id = 'mic' AND speaker = 'self')
  )
) STRICT;

CREATE TABLE session_tags (
  session_id TEXT NOT NULL,
  tag TEXT NOT NULL CHECK (length(trim(tag)) BETWEEN 1 AND 80),
  PRIMARY KEY (session_id, tag),
  FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE session_summaries (
  session_id TEXT PRIMARY KEY NOT NULL,
  summary_markdown TEXT NOT NULL CHECK (length(summary_markdown) > 0),
  key_points_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(key_points_json)),
  action_items_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(action_items_json)),
  model_label TEXT,
  covered_event_order INTEGER NOT NULL DEFAULT 0 CHECK (covered_event_order >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE glossary_terms (
  term_id TEXT PRIMARY KEY NOT NULL CHECK (length(term_id) BETWEEN 1 AND 160),
  source_term TEXT NOT NULL CHECK (length(trim(source_term)) BETWEEN 1 AND 200),
  target_term TEXT NOT NULL CHECK (length(trim(target_term)) BETWEEN 1 AND 200),
  note TEXT,
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at)
) STRICT;

CREATE VIRTUAL TABLE segments_fts USING fts5(
  session_id UNINDEXED,
  text,
  tokenize='trigram'
);

CREATE TABLE legacy_imports (
  source_sha256 TEXT PRIMARY KEY NOT NULL CHECK (length(source_sha256) = 64),
  source_path TEXT NOT NULL CHECK (length(source_path) > 0),
  imported_at INTEGER NOT NULL CHECK (imported_at >= 0),
  event_count INTEGER NOT NULL CHECK (event_count >= 0),
  segment_count INTEGER NOT NULL CHECK (segment_count >= 0),
  result TEXT NOT NULL CHECK (result IN ('imported', 'skipped'))
) STRICT;

CREATE TABLE legacy_db_migrations (
  source_sha256 TEXT PRIMARY KEY NOT NULL CHECK (length(source_sha256) = 64),
  migrated_at INTEGER NOT NULL CHECK (migrated_at >= 0),
  session_count INTEGER NOT NULL CHECK (session_count >= 0),
  event_count INTEGER NOT NULL CHECK (event_count >= 0),
  segment_count INTEGER NOT NULL CHECK (segment_count >= 0)
) STRICT;

CREATE INDEX sessions_list_timeline
  ON sessions(deleted_at, state, started_at DESC, session_id DESC);

CREATE INDEX caption_events_session_timeline
  ON caption_events(session_id, t0_ms, event_order);

CREATE INDEX segments_session_timeline
  ON segments(session_id, t0_ms, first_event_order);

CREATE INDEX session_tags_by_tag
  ON session_tags(tag, session_id);

CREATE INDEX glossary_terms_updated
  ON glossary_terms(updated_at DESC, term_id ASC);

CREATE TRIGGER sessions_reject_identity_update
BEFORE UPDATE OF session_id, mode, source_mode, source_id ON sessions
WHEN
  NEW.session_id IS NOT OLD.session_id OR
  NEW.mode IS NOT OLD.mode OR
  NEW.source_mode IS NOT OLD.source_mode OR
  NEW.source_id IS NOT OLD.source_id
BEGIN
  SELECT RAISE(ABORT, 'session identity and source are immutable');
END;

CREATE TRIGGER caption_events_reject_update
BEFORE UPDATE ON caption_events
BEGIN
  SELECT RAISE(ABORT, 'caption_events are immutable');
END;

CREATE TRIGGER caption_events_reject_delete
BEFORE DELETE ON caption_events
BEGIN
  SELECT RAISE(ABORT, 'caption_events are immutable');
END;

CREATE TRIGGER segments_fts_after_insert
AFTER INSERT ON segments
WHEN EXISTS (
  SELECT 1 FROM sessions s
  WHERE s.session_id = NEW.session_id AND s.deleted_at IS NULL
)
BEGIN
  INSERT INTO segments_fts(rowid, session_id, text)
  VALUES (NEW.id, NEW.session_id, NEW.text);
END;

CREATE TRIGGER segments_fts_after_update
AFTER UPDATE OF text ON segments
BEGIN
  DELETE FROM segments_fts WHERE rowid = OLD.id;
  INSERT INTO segments_fts(rowid, session_id, text)
  SELECT NEW.id, NEW.session_id, NEW.text
  FROM sessions s
  WHERE s.session_id = NEW.session_id AND s.deleted_at IS NULL;
END;
`

function checksum (sql) {
  return crypto.createHash('sha256').update(sql, 'utf8').digest('hex')
}

const MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    checksum: checksum(INITIAL_SCHEMA_SQL),
    sql: INITIAL_SCHEMA_SQL
  })
])

const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version

module.exports = {
  INITIAL_SCHEMA_SQL,
  MIGRATIONS,
  SCHEMA_VERSION,
  checksum
}
