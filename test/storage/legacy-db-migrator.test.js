'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { DatabaseSync } = require('node:sqlite')

const { SqliteSubtitleStore } = require('../../src/runtime/storage-worker/subtitle-store')
const { StorageWorkerService } = require('../../src/runtime/storage-worker/worker-service')
const { OPERATIONS, PROTOCOL_VERSION } = require('../../src/runtime/storage-worker/protocol')
const { NLS_PARAMETERS } = require('../../src/contracts/recognition')

function createLegacyFixture (legacyPath) {
  fs.mkdirSync(path.dirname(legacyPath), { recursive: true })
  const legacy = new DatabaseSync(legacyPath)
  try {
    legacy.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY NOT NULL,
        checksum TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY NOT NULL,
        mode TEXT NOT NULL,
        source_id TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        state TEXT NOT NULL
      ) STRICT;
      CREATE TABLE caption_events (
        event_order INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        segment_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        kind TEXT NOT NULL,
        t0_ms INTEGER NOT NULL,
        t1_ms INTEGER NOT NULL,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE segments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        segment_id TEXT NOT NULL,
        text TEXT NOT NULL,
        text_revision INTEGER NOT NULL,
        t0_ms INTEGER NOT NULL,
        t1_ms INTEGER NOT NULL,
        first_event_order INTEGER NOT NULL,
        updated_event_order INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE refinement_session_results (
        session_id TEXT PRIMARY KEY NOT NULL,
        result_status TEXT NOT NULL,
        refinement_enabled INTEGER,
        fault_code TEXT,
        fault_stage TEXT,
        fault_at_ms INTEGER
      ) STRICT;
      CREATE TABLE subtitle_recognition_sessions (
        session_id TEXT PRIMARY KEY NOT NULL,
        binding_json TEXT NOT NULL,
        actual_provider TEXT NOT NULL,
        fallback_code TEXT,
        fallback_at_ms INTEGER,
        fault_code TEXT,
        fault_at_ms INTEGER
      ) STRICT;
      CREATE TABLE legacy_imports (
        source_sha256 TEXT PRIMARY KEY NOT NULL,
        source_path TEXT NOT NULL,
        imported_at INTEGER NOT NULL,
        event_count INTEGER NOT NULL,
        segment_count INTEGER NOT NULL,
        result TEXT NOT NULL
      ) STRICT;
      -- Legacy Agent / Personal Memory / Model Access tables that MUST be ignored
      CREATE TABLE formal_agent_runs (run_id TEXT PRIMARY KEY) STRICT;
      CREATE TABLE personal_context_items (memory_id TEXT PRIMARY KEY) STRICT;
      CREATE TABLE agent_model_profiles (profile_id TEXT PRIMARY KEY) STRICT;
      PRAGMA user_version = 33;
    `)

    legacy.prepare('INSERT INTO formal_agent_runs(run_id) VALUES (?)').run('ignored-run-1')
    legacy.prepare('INSERT INTO personal_context_items(memory_id) VALUES (?)').run('ignored-mem-1')
    legacy.prepare('INSERT INTO agent_model_profiles(profile_id) VALUES (?)').run('ignored-profile-1')

    // Session 1: loopback closed with original + refined + fault + NLS fallback recognition
    legacy.prepare(`
      INSERT INTO sessions(session_id, mode, source_id, started_at, ended_at, state)
      VALUES ('legacy-meeting', 'meeting', 'loopback', 1000, 5000, 'closed')
    `).run()
    legacy.prepare(`
      INSERT INTO refinement_session_results(session_id, result_status, refinement_enabled, fault_code, fault_stage, fault_at_ms)
      VALUES ('legacy-meeting', 'known', 1, 'REFINE_DECODE_FAILED', 'decode', 250)
    `).run()
    const cloudBinding = {
      strategy: 'cloud-primary',
      provider: 'nls',
      region: 'cn-shanghai',
      configRevision: 2,
      projectRef: 'b'.repeat(64),
      modelLabel: '金融术语',
      parameters: NLS_PARAMETERS
    }
    legacy.prepare(`
      INSERT INTO subtitle_recognition_sessions(session_id, binding_json, actual_provider, fallback_code, fallback_at_ms, fault_code, fault_at_ms)
      VALUES ('legacy-meeting', ?, 'local', 'NLS_CONNECTION_CLOSED', 120, NULL, NULL)
    `).run(JSON.stringify(cloudBinding))

    const ev1 = legacy.prepare(`
      INSERT INTO caption_events(event_id, session_id, source_id, segment_id, sequence, revision, kind, t0_ms, t1_ms, text, created_at)
      VALUES ('ev-1', 'legacy-meeting', 'loopback', 'seg-1', 1, 1, 'final', 100, 900, '讨论提旧梯架构。', 1100)
    `).run()
    const ev2 = legacy.prepare(`
      INSERT INTO caption_events(event_id, session_id, source_id, segment_id, sequence, revision, kind, t0_ms, t1_ms, text, created_at)
      VALUES ('ev-2', 'legacy-meeting', 'loopback', 'seg-1', 2, 2, 'refined', 100, 950, '讨论 TJUT 架构。', 1200)
    `).run()
    legacy.prepare(`
      INSERT INTO segments(session_id, source_id, segment_id, text, text_revision, t0_ms, t1_ms, first_event_order, updated_event_order)
      VALUES ('legacy-meeting', 'loopback', 'seg-1', '讨论 TJUT 架构。', 2, 100, 950, ?, ?)
    `).run(Number(ev1.lastInsertRowid), Number(ev2.lastInsertRowid))

    // Session 2: mic session left active on crash (should normalize to interrupted)
    legacy.prepare(`
      INSERT INTO sessions(session_id, mode, source_id, started_at, ended_at, state)
      VALUES ('legacy-mic-crash', 'dictation', 'mic', 6000, NULL, 'active')
    `).run()
    const ev3 = legacy.prepare(`
      INSERT INTO caption_events(event_id, session_id, source_id, segment_id, sequence, revision, kind, t0_ms, t1_ms, text, created_at)
      VALUES ('ev-3', 'legacy-mic-crash', 'mic', 'seg-mic-1', 1, 1, 'final', 0, 500, '本人记录预算事项。', 6100)
    `).run()
    legacy.prepare(`
      INSERT INTO segments(session_id, source_id, segment_id, text, text_revision, t0_ms, t1_ms, first_event_order, updated_event_order)
      VALUES ('legacy-mic-crash', 'mic', 'seg-mic-1', '本人记录预算事项。', 1, 0, 500, ?, ?)
    `).run(Number(ev3.lastInsertRowid), Number(ev3.lastInsertRowid))

    legacy.prepare(`
      INSERT INTO legacy_imports(source_sha256, source_path, imported_at, event_count, segment_count, result)
      VALUES (?, 'old.jsonl', 500, 1, 1, 'imported')
    `).run('c'.repeat(64))
  } finally {
    legacy.close()
  }
}

test('migrateLegacyDatabase returns not_found when legacy database does not exist', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-migrator-missing-'))
  const store = new SqliteSubtitleStore({ databasePath: path.join(dir, 'speech-agent-v2.sqlite') })
  t.after(() => {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 })
  })

  assert.deepEqual(
    store.migrateLegacyDatabase({ legacyDatabasePath: path.join(dir, 'subtitles.sqlite') }),
    { status: 'not_found' }
  )
})

test('migrateLegacyDatabase copies legacy subtitles read-only, maps speaker, populates FTS5, and stays idempotent', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-migrator-'))
  const legacyPath = path.join(dir, 'subtitles.sqlite')
  const newPath = path.join(dir, 'speech-agent-v2.sqlite')
  createLegacyFixture(legacyPath)

  const beforeBytes = fs.readFileSync(legacyPath)
  const service = new StorageWorkerService()
  assert.equal(service.handle({
    version: PROTOCOL_VERSION,
    type: 'storage:request',
    requestId: 'init-1',
    operation: OPERATIONS.INITIALIZE,
    payload: { databasePath: newPath }
  }).ok, true)
  t.after(() => {
    service.handle({
      version: PROTOCOL_VERSION,
      type: 'storage:request',
      requestId: 'shutdown-1',
      operation: OPERATIONS.SHUTDOWN,
      payload: {}
    })
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 })
  })

  // Seed a live session first so new event_order differs from legacy event_order
  service.store.openSession({ sessionId: 'pre-existing-live', sourceId: 'mic', startedAt: 500 })
  service.store.appendCaption({
    schemaVersion: 1,
    sessionId: 'pre-existing-live',
    sourceId: 'mic',
    segmentId: 'pre-seg-1',
    sequence: 1,
    revision: 1,
    kind: 'final',
    t0: 0,
    t1: 1,
    text: '先于迁移存在的会话。',
    translation: null
  })
  service.store.closeSession({ sessionId: 'pre-existing-live', sourceId: 'mic', endedAt: 900, state: 'closed' })
  const firstMigration = service.handle({
    version: PROTOCOL_VERSION,
    type: 'storage:request',
    requestId: 'migrate-1',
    operation: OPERATIONS.MIGRATE_LEGACY_DATABASE,
    payload: { legacyDatabasePath: legacyPath }
  })
  assert.equal(firstMigration.ok, true)
  assert.equal(firstMigration.result.status, 'migrated')
  assert.equal(firstMigration.result.sessionCount, 2)
  assert.equal(firstMigration.result.eventCount, 3)
  assert.equal(firstMigration.result.segmentCount, 2)

  // Verify legacy file is byte-for-byte untouched
  const afterBytes = fs.readFileSync(legacyPath)
  assert.equal(Buffer.compare(beforeBytes, afterBytes), 0)

  // Verify idempotent second run
  const secondMigration = service.handle({
    version: PROTOCOL_VERSION,
    type: 'storage:request',
    requestId: 'migrate-2',
    operation: OPERATIONS.MIGRATE_LEGACY_DATABASE,
    payload: { legacyDatabasePath: legacyPath }
  })
  assert.equal(secondMigration.ok, true)
  assert.equal(secondMigration.result.status, 'already_migrated')
  assert.equal(secondMigration.result.sourceSha256, firstMigration.result.sourceSha256)

  // Verify migrated data, speaker mapping, original-vs-refined, recognition, refinement fault, and FTS5
  const meeting = service.store.getSessionTranscript({ sessionId: 'legacy-meeting' })
  assert.equal(meeting.session.mode, 'meeting')
  assert.equal(meeting.session.sourceMode, 'loopback')
  assert.equal(meeting.segments[0].speaker, 'remote')
  assert.equal(meeting.segments[0].text, '讨论提旧梯架构。')
  assert.equal(meeting.segments[0].refinedText, '讨论 TJUT 架构。')
  assert.deepEqual(meeting.refinement, {
    segmentCount: 1,
    refinedSegmentCount: 1,
    refinementResultStatus: 'known',
    refinementEnabled: true,
    refinementFaultCode: 'REFINE_DECODE_FAILED'
  })
  assert.equal(meeting.recognition.resultStatus, 'known')
  assert.equal(meeting.recognition.actualProvider, 'local')
  assert.equal(meeting.recognition.fallbackCode, 'NLS_CONNECTION_CLOSED')

  const micCrash = service.store.getSessionTranscript({ sessionId: 'legacy-mic-crash' })
  assert.equal(micCrash.session.state, 'interrupted')
  assert.equal(micCrash.session.endedAt, 6000)
  assert.equal(micCrash.segments[0].speaker, 'self')

  // Verify FTS5 & 2-char CJK search work immediately on migrated data
  assert.equal(service.store.searchSegments({ query: 'TJUT' }).items.length, 1)
  assert.equal(service.store.searchSegments({ query: '预算' }).items.length, 1)

  // Verify Agent / Memory tables were ignored and do not exist in new DB
  const tables = service.store.database.prepare(
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE '%agent%' OR name LIKE '%personal_context%'"
  ).all()
  assert.deepEqual(tables, [])

  // Legacy file remains untouched after all queries
  assert.equal(Buffer.compare(beforeBytes, fs.readFileSync(legacyPath)), 0)
})

test('migrateLegacyDatabase also accepts alternate recognition_sessions and session_refinement_faults tables', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-migrator-alt-'))
  const legacyPath = path.join(dir, 'alt-legacy.sqlite')
  const newPath = path.join(dir, 'speech-agent-v2.sqlite')

  const legacy = new DatabaseSync(legacyPath)
  try {
    legacy.exec(`
      CREATE TABLE sessions (session_id TEXT PRIMARY KEY, mode TEXT, source_id TEXT, started_at INTEGER, ended_at INTEGER, state TEXT) STRICT;
      CREATE TABLE caption_events (event_order INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE, session_id TEXT, source_id TEXT, segment_id TEXT, sequence INTEGER, revision INTEGER, kind TEXT, t0_ms INTEGER, t1_ms INTEGER, text TEXT, created_at INTEGER) STRICT;
      CREATE TABLE segments (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, source_id TEXT, segment_id TEXT, text TEXT, text_revision INTEGER, t0_ms INTEGER, t1_ms INTEGER, first_event_order INTEGER, updated_event_order INTEGER) STRICT;
      CREATE TABLE recognition_sessions (session_id TEXT PRIMARY KEY, binding_json TEXT, actual_provider TEXT, fallback_code TEXT, fallback_at_ms INTEGER, fault_code TEXT, fault_at_ms INTEGER) STRICT;
      CREATE TABLE session_refinement_faults (session_id TEXT PRIMARY KEY, fault_code TEXT, fault_stage TEXT, fault_at_ms INTEGER) STRICT;
    `)
    legacy.prepare("INSERT INTO sessions VALUES ('s-alt', 'dictation', 'mic', 10, 20, 'closed')").run()
    legacy.prepare("INSERT INTO caption_events(event_id, session_id, source_id, segment_id, sequence, revision, kind, t0_ms, t1_ms, text, created_at) VALUES ('e1', 's-alt', 'mic', 'seg1', 1, 1, 'final', 0, 5, '备用表测试', 15)").run()
    legacy.prepare("INSERT INTO segments(session_id, source_id, segment_id, text, text_revision, t0_ms, t1_ms, first_event_order, updated_event_order) VALUES ('s-alt', 'mic', 'seg1', '备用表测试', 1, 0, 5, 1, 1)").run()
    legacy.prepare("INSERT INTO recognition_sessions VALUES ('s-alt', ?, 'local', NULL, NULL, 'RECOGNITION_BUFFER_LIMIT', 12)").run(JSON.stringify({
      strategy: 'local-only', provider: 'local', region: null, configRevision: 0, projectRef: null, modelLabel: '', parameters: null
    }))
    legacy.prepare("INSERT INTO session_refinement_faults VALUES ('s-alt', 'REFINE_INTERNAL_FAILURE', 'internal', 18)").run()
  } finally {
    legacy.close()
  }

  const before = fs.readFileSync(legacyPath)
  const store = new SqliteSubtitleStore({ databasePath: newPath })
  t.after(() => {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 })
  })

  const res = store.migrateLegacyDatabase({ legacyDatabasePath: legacyPath })
  assert.equal(res.status, 'migrated')
  assert.equal(Buffer.compare(before, fs.readFileSync(legacyPath)), 0)

  const transcript = store.getSessionTranscript({ sessionId: 's-alt' })
  assert.equal(transcript.recognition.faultCode, 'RECOGNITION_BUFFER_LIMIT')
  assert.equal(transcript.refinement.refinementFaultCode, 'REFINE_INTERNAL_FAILURE')
  assert.equal(transcript.segments[0].speaker, 'self')
})
