'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { DatabaseSync } = require('node:sqlite')

const {
  INITIAL_SCHEMA_SQL,
  MIGRATIONS,
  SCHEMA_VERSION,
  checksum
} = require('../../src/runtime/storage-worker/schema')
const { runDatabaseQualification } = require('../../src/runtime/storage-worker/qualification')
const { openSubtitleDatabase } = require('../../src/runtime/storage-worker/sqlite-store')

function tempDatabase (t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-agent-sqlite-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }))
  return path.join(directory, 'data', 'speech-agent-v2.sqlite')
}

test('DB0 uses a real file, WAL, clean v1 schema, isolation, rollback and reopen', (t) => {
  const databasePath = tempDatabase(t)
  const result = runDatabaseQualification(databasePath)

  assert.equal(result.status, 'pass')
  assert.deepEqual(result.failedChecks, [])
  assert.ok(Object.values(result.checks).every((value) => value === true))
  assert.equal(result.schema.version, 1)
  assert.equal(SCHEMA_VERSION, 1)
  assert.equal(MIGRATIONS.length, 1)
  assert.equal(MIGRATIONS[0].checksum, checksum(INITIAL_SCHEMA_SQL))
  assert.deepEqual(result.schema.tables, [
    'caption_events',
    'glossary_terms',
    'legacy_db_migrations',
    'legacy_imports',
    'schema_migrations',
    'segments',
    'segments_fts',
    'session_summaries',
    'session_tags',
    'sessions'
  ])
  assert.equal(result.schema.privacy.containsAudioPersistenceSchema, false)
  assert.equal(result.schema.privacy.blobColumnCount, 0)
  assert.ok(fs.statSync(databasePath).size > 0)
})

test('migration checksum drift fails closed without applying another schema', (t) => {
  const databasePath = tempDatabase(t)
  const database = openSubtitleDatabase(databasePath, { now: () => 1770000000000 })
  database.prepare('UPDATE schema_migrations SET checksum = ? WHERE version = ?')
    .run('0'.repeat(64), MIGRATIONS[0].version)
  database.close()

  assert.throws(
    () => openSubtitleDatabase(databasePath),
    (error) => error?.code === 'SCHEMA_IDENTITY_INVALID'
  )
  const inspect = new DatabaseSync(databasePath)
  try {
    assert.equal(inspect.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get().count, MIGRATIONS.length)
    assert.equal(Number(inspect.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION)
  } finally {
    inspect.close()
  }
})

test('legacy multi-version database is rejected fail-closed by clean v1 opener', (t) => {
  const databasePath = tempDatabase(t)
  fs.mkdirSync(path.dirname(databasePath), { recursive: true })
  const legacy = new DatabaseSync(databasePath)
  try {
    legacy.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY NOT NULL CHECK (version >= 1),
        checksum TEXT NOT NULL CHECK (length(checksum) = 64),
        applied_at INTEGER NOT NULL CHECK (applied_at >= 0)
      ) STRICT;
      CREATE TABLE sessions (session_id TEXT PRIMARY KEY) STRICT;
      PRAGMA user_version = 2;
    `)
    legacy.prepare('INSERT INTO schema_migrations(version, checksum, applied_at) VALUES (1, ?, 1)').run('a'.repeat(64))
    legacy.prepare('INSERT INTO schema_migrations(version, checksum, applied_at) VALUES (2, ?, 2)').run('b'.repeat(64))
  } finally {
    legacy.close()
  }

  assert.throws(
    () => openSubtitleDatabase(databasePath),
    (error) => error?.code === 'SCHEMA_IDENTITY_INVALID'
  )
})

test('schema enforces mode/source/speaker invariants, STRICT types, and FK constraints', (t) => {
  const database = openSubtitleDatabase(tempDatabase(t), { now: () => 1770000000000 })
  try {
    assert.throws(() => database.prepare(`
      INSERT INTO sessions(session_id, mode, source_mode, source_id, started_at, state)
      VALUES ('mixed', 'meeting', 'mic', 'mic', 1, 'active')
    `).run(), /constraint/i)

    database.prepare(`
      INSERT INTO sessions(session_id, mode, source_mode, source_id, started_at, state)
      VALUES ('s-dual', 'dual', 'dual', 'dual', 1, 'active')
    `).run()

    assert.throws(() => database.prepare(`
      UPDATE sessions SET mode = 'meeting', source_mode = 'loopback', source_id = 'loopback'
      WHERE session_id = 's-dual'
    `).run(), /immutable/i)

    assert.throws(() => database.prepare(`
      INSERT INTO caption_events(
        event_id, session_id, source_id, speaker, segment_id, sequence, revision,
        kind, t0_ms, t1_ms, text, created_at
      ) VALUES ('missing:loopback:1', 'missing-session', 'loopback', 'remote', 'seg', 1, 1, 'final', 0, 1, 'x', 1)
    `).run(), /foreign key/i)

    assert.throws(() => database.prepare(`
      INSERT INTO caption_events(
        event_id, session_id, source_id, speaker, segment_id, sequence, revision,
        kind, t0_ms, t1_ms, text, created_at
      ) VALUES ('s-dual:bad-speaker:1', 's-dual', 'loopback', 'self', 'seg', 1, 1, 'final', 0, 1, 'x', 1)
    `).run(), /constraint/i)

    assert.throws(() => database.prepare(`
      INSERT INTO caption_events(
        event_id, session_id, source_id, speaker, segment_id, sequence, revision,
        kind, t0_ms, t1_ms, text, created_at
      ) VALUES ('s-dual:mic:1', 's-dual', 'mic', 'self', 'seg', 1, 1, 'translated', 0, 1, 'x', 1)
    `).run(), /constraint/i)

    assert.throws(() => database.prepare(`
      INSERT INTO glossary_terms(term_id, source_term, target_term, created_at, updated_at)
      VALUES ('t1', 'src', 'dst', 'not-an-integer', 1)
    `).run(), /cannot store TEXT value in INTEGER column/i)
  } finally {
    database.close()
  }
})
