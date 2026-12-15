'use strict'

// @ts-check

/* One-time read-only migrator from a legacy 33-migration SQLite database
   into the clean v1 database.
   - Always opens the legacy SQLite file with { readOnly: true } and never mutates it.
   - Completely ignores all legacy Agent / Personal-Memory / Model-Access tables.
   - Tracks source SHA-256 in legacy_db_migrations for strict idempotency. */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { assertRecognitionMetadata } = require('../../contracts/recognition')
const { rollbackQuietly } = require('./sqlite-store')
const { StorageError, assertExactKeys } = require('./protocol')

const MODE_BY_SOURCE = Object.freeze({
  loopback: 'meeting',
  mic: 'dictation',
  dual: 'dual'
})
const SPEAKER_BY_SOURCE = Object.freeze({
  loopback: 'remote',
  mic: 'self'
})
const REFINEMENT_FAULT_STAGE_BY_CODE = Object.freeze({
  REFINE_WORKER_START_FAILED: 'start',
  REFINE_WORKER_EXITED: 'worker',
  REFINE_DECODE_FAILED: 'decode',
  REFINE_INVALID_RESPONSE: 'response',
  REFINE_INTERNAL_FAILURE: 'internal'
})

function hashFileInto (hash, filePath) {
  const fd = fs.openSync(filePath, 'r')
  try {
    const buffer = Buffer.allocUnsafe(65536)
    let bytesRead
    while ((bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead))
    }
  } finally {
    fs.closeSync(fd)
  }
}

function computeLegacySourceSha256 (legacyDatabasePath) {
  const hash = crypto.createHash('sha256')
  hashFileInto(hash, legacyDatabasePath)
  const walPath = `${legacyDatabasePath}-wal`
  try {
    const walStat = fs.statSync(walPath)
    if (walStat.isFile() && walStat.size > 0) {
      hash.update(':wal:')
      hashFileInto(hash, walPath)
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  return hash.digest('hex')
}

function hasTable (database, tableName) {
  return Boolean(database.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?"
  ).get(tableName))
}

function tableColumns (database, tableName) {
  return new Set(
    database.prepare(`PRAGMA table_info("${tableName.replaceAll('"', '""')}")`).all()
      .map((column) => String(column.name))
  )
}

function normalizedTitle (value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed.slice(0, 200) : null
}

function normalizeRecognitionRow (row, columns) {
  try {
    if (columns.has('recognition_json')) {
      if (row.recognition_json === null || row.recognition_json === undefined) return null
      const parsed = typeof row.recognition_json === 'string'
        ? JSON.parse(row.recognition_json)
        : row.recognition_json
      return JSON.stringify(assertRecognitionMetadata(parsed))
    }
    if (columns.has('binding_json') && columns.has('actual_provider')) {
      const binding = JSON.parse(row.binding_json)
      const metadata = assertRecognitionMetadata({
        resultStatus: 'known',
        binding,
        actualProvider: row.actual_provider,
        fallbackCode: row.fallback_code ?? null,
        fallbackAtMs: row.fallback_at_ms === null || row.fallback_at_ms === undefined ? null : Number(row.fallback_at_ms),
        faultCode: row.fault_code ?? null,
        faultAtMs: row.fault_at_ms === null || row.fault_at_ms === undefined ? null : Number(row.fault_at_ms)
      })
      return JSON.stringify(metadata)
    }
  } catch {
    return null
  }
  return null
}

function buildRefinementLookup (legacyDb) {
  const map = new Map()
  if (hasTable(legacyDb, 'refinement_session_results')) {
    for (const row of legacyDb.prepare('SELECT * FROM refinement_session_results').all()) {
      const faultCode = Object.hasOwn(REFINEMENT_FAULT_STAGE_BY_CODE, row.fault_code) ? row.fault_code : null
      const faultStage = faultCode ? (row.fault_stage || REFINEMENT_FAULT_STAGE_BY_CODE[faultCode]) : null
      const faultAtMs = faultCode ? Number(row.fault_at_ms ?? 0) : null
      map.set(row.session_id, {
        refinementEnabled: row.result_status === 'known' && Boolean(row.refinement_enabled) ? 1 : 0,
        faultCode,
        faultStage,
        faultAtMs
      })
    }
  }
  if (hasTable(legacyDb, 'session_refinement_faults')) {
    const cols = tableColumns(legacyDb, 'session_refinement_faults')
    for (const row of legacyDb.prepare('SELECT * FROM session_refinement_faults').all()) {
      const prior = map.get(row.session_id)
      const faultCode = Object.hasOwn(REFINEMENT_FAULT_STAGE_BY_CODE, row.fault_code) ? row.fault_code : null
      const faultStage = faultCode ? (row.fault_stage || REFINEMENT_FAULT_STAGE_BY_CODE[faultCode]) : null
      const faultAtMs = faultCode ? Number(row.fault_at_ms ?? 0) : null
      const enabled = cols.has('refinement_enabled')
        ? (Boolean(row.refinement_enabled) ? 1 : 0)
        : (prior ? prior.refinementEnabled : (faultCode ? 1 : 0))
      map.set(row.session_id, {
        refinementEnabled: enabled,
        faultCode: faultCode ?? prior?.faultCode ?? null,
        faultStage: faultStage ?? prior?.faultStage ?? null,
        faultAtMs: faultAtMs ?? prior?.faultAtMs ?? null
      })
    }
  }
  return map
}

function buildRecognitionLookup (legacyDb) {
  const map = new Map()
  for (const tableName of ['subtitle_recognition_sessions', 'recognition_sessions']) {
    if (!hasTable(legacyDb, tableName)) continue
    const columns = tableColumns(legacyDb, tableName)
    for (const row of legacyDb.prepare(`SELECT * FROM ${tableName}`).all()) {
      const json = normalizeRecognitionRow(row, columns)
      if (json !== null) map.set(row.session_id, json)
    }
  }
  return map
}

function migrateLegacyDatabase (database, input, now = () => Date.now()) {
  assertExactKeys(input, ['legacyDatabasePath'], 'INVALID_LEGACY_DATABASE')
  const legacyDatabasePath = input.legacyDatabasePath
  if (typeof legacyDatabasePath !== 'string' || !path.isAbsolute(legacyDatabasePath)) {
    throw new StorageError('INVALID_LEGACY_DATABASE')
  }

  let stat
  try {
    stat = fs.statSync(legacyDatabasePath)
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'not_found' }
    throw new StorageError('INVALID_LEGACY_DATABASE')
  }
  if (!stat.isFile()) throw new StorageError('INVALID_LEGACY_DATABASE')

  const sourceSha256 = computeLegacySourceSha256(legacyDatabasePath)
  const prior = database.prepare(`
    SELECT source_sha256, migrated_at, session_count, event_count, segment_count
    FROM legacy_db_migrations WHERE source_sha256 = ?
  `).get(sourceSha256)
  if (prior) {
    return {
      status: 'already_migrated',
      sourceSha256: prior.source_sha256,
      migratedAt: Number(prior.migrated_at),
      sessionCount: Number(prior.session_count),
      eventCount: Number(prior.event_count),
      segmentCount: Number(prior.segment_count)
    }
  }

  let legacyDb = null
  let snapshot
  try {
    legacyDb = new DatabaseSync(legacyDatabasePath, { readOnly: true })
    if (!hasTable(legacyDb, 'sessions') || !hasTable(legacyDb, 'caption_events') || !hasTable(legacyDb, 'segments')) {
      throw new StorageError('LEGACY_DATABASE_MIGRATION_FAILED')
    }
    const sessionColumns = tableColumns(legacyDb, 'sessions')
    const refinementBySession = buildRefinementLookup(legacyDb)
    const recognitionBySession = buildRecognitionLookup(legacyDb)
    const sessions = legacyDb.prepare('SELECT * FROM sessions ORDER BY started_at ASC, session_id ASC').all()
    const events = legacyDb.prepare('SELECT * FROM caption_events ORDER BY event_order ASC').all()
    const segments = legacyDb.prepare('SELECT * FROM segments ORDER BY id ASC').all()
    const legacyImports = hasTable(legacyDb, 'legacy_imports')
      ? legacyDb.prepare('SELECT * FROM legacy_imports').all()
      : []
    snapshot = { sessionColumns, refinementBySession, recognitionBySession, sessions, events, segments, legacyImports }
  } catch (error) {
    if (error instanceof StorageError) throw error
    throw new StorageError('LEGACY_DATABASE_MIGRATION_FAILED')
  } finally {
    if (legacyDb) {
      try { legacyDb.close() } catch { /* read-only cleanup */ }
    }
  }

  const migratedAt = Number(now())
  if (!Number.isSafeInteger(migratedAt) || migratedAt < 0) {
    throw new StorageError('LEGACY_DATABASE_MIGRATION_FAILED')
  }

  database.exec('BEGIN IMMEDIATE')
  try {
    const concurrentPrior = database.prepare(`
      SELECT source_sha256, migrated_at, session_count, event_count, segment_count
      FROM legacy_db_migrations WHERE source_sha256 = ?
    `).get(sourceSha256)
    if (concurrentPrior) {
      database.exec('COMMIT')
      return {
        status: 'already_migrated',
        sourceSha256: concurrentPrior.source_sha256,
        migratedAt: Number(concurrentPrior.migrated_at),
        sessionCount: Number(concurrentPrior.session_count),
        eventCount: Number(concurrentPrior.event_count),
        segmentCount: Number(concurrentPrior.segment_count)
      }
    }

    const insertSession = database.prepare(`
      INSERT INTO sessions(
        session_id, mode, source_mode, source_id, title,
        started_at, ended_at, state,
        refinement_enabled, refinement_fault_code, refinement_fault_stage, refinement_fault_at_ms,
        recognition_json, has_summary, summary_updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL)
    `)
    const checkSession = database.prepare('SELECT 1 FROM sessions WHERE session_id = ?')
    const migratedSessions = new Set()
    let sessionCount = 0

    for (const row of snapshot.sessions) {
      if (typeof row.session_id !== 'string' || !Object.hasOwn(MODE_BY_SOURCE, row.source_id)) {
        throw new StorageError('LEGACY_DATABASE_MIGRATION_FAILED')
      }
      if (checkSession.get(row.session_id)) continue
      const sourceId = row.source_id
      const mode = MODE_BY_SOURCE[sourceId]
      const sourceMode = snapshot.sessionColumns.has('source_mode') && Object.hasOwn(MODE_BY_SOURCE, row.source_mode)
        ? row.source_mode
        : sourceId
      const title = snapshot.sessionColumns.has('title') ? normalizedTitle(row.title) : null
      const startedAt = Number(row.started_at)
      const rawState = row.state
      const state = rawState === 'active' ? 'interrupted' : rawState
      if (!['closed', 'interrupted'].includes(state)) {
        throw new StorageError('LEGACY_DATABASE_MIGRATION_FAILED')
      }
      const rawEndedAt = row.ended_at === null || row.ended_at === undefined ? startedAt : Number(row.ended_at)
      const endedAt = Math.max(startedAt, rawEndedAt)

      const ref = snapshot.refinementBySession.get(row.session_id)
      const refinementEnabled = ref
        ? ref.refinementEnabled
        : (snapshot.sessionColumns.has('refinement_enabled') && Boolean(row.refinement_enabled) ? 1 : 0)
      let faultCode = ref?.faultCode ?? null
      let faultStage = ref?.faultStage ?? null
      let faultAtMs = ref?.faultAtMs ?? null
      if (!faultCode && snapshot.sessionColumns.has('refinement_fault_code') &&
          Object.hasOwn(REFINEMENT_FAULT_STAGE_BY_CODE, row.refinement_fault_code)) {
        faultCode = row.refinement_fault_code
        faultStage = row.refinement_fault_stage || REFINEMENT_FAULT_STAGE_BY_CODE[faultCode]
        faultAtMs = Number(row.refinement_fault_at_ms ?? 0)
      }
      let recognitionJson = snapshot.recognitionBySession.get(row.session_id) ?? null
      if (recognitionJson === null && snapshot.sessionColumns.has('recognition_json') && row.recognition_json) {
        recognitionJson = normalizeRecognitionRow(row, snapshot.sessionColumns)
      }

      insertSession.run(
        row.session_id,
        mode,
        sourceMode,
        sourceId,
        title,
        startedAt,
        endedAt,
        state,
        refinementEnabled,
        faultCode,
        faultStage,
        faultAtMs,
        recognitionJson
      )
      migratedSessions.add(row.session_id)
      sessionCount += 1
    }

    const insertEvent = database.prepare(`
      INSERT INTO caption_events(
        event_id, session_id, source_id, speaker, segment_id, sequence, revision,
        kind, t0_ms, t1_ms, text, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const eventOrderMap = new Map()
    let eventCount = 0

    for (const event of snapshot.events) {
      if (!migratedSessions.has(event.session_id)) continue
      const speaker = SPEAKER_BY_SOURCE[event.source_id]
      if (!speaker) throw new StorageError('LEGACY_DATABASE_MIGRATION_FAILED')
      const inserted = insertEvent.run(
        event.event_id,
        event.session_id,
        event.source_id,
        speaker,
        event.segment_id,
        Number(event.sequence),
        Number(event.revision),
        event.kind,
        Number(event.t0_ms),
        Number(event.t1_ms),
        event.text,
        Number(event.created_at)
      )
      eventOrderMap.set(Number(event.event_order), Number(inserted.lastInsertRowid))
      eventCount += 1
    }

    const insertSegment = database.prepare(`
      INSERT INTO segments(
        session_id, source_id, speaker, segment_id, text, text_revision,
        t0_ms, t1_ms, first_event_order, updated_event_order
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    let segmentCount = 0

    for (const seg of snapshot.segments) {
      if (!migratedSessions.has(seg.session_id)) continue
      const speaker = SPEAKER_BY_SOURCE[seg.source_id]
      const firstEventOrder = eventOrderMap.get(Number(seg.first_event_order))
      const updatedEventOrder = eventOrderMap.get(Number(seg.updated_event_order))
      if (!speaker || !firstEventOrder || !updatedEventOrder) {
        throw new StorageError('LEGACY_DATABASE_MIGRATION_FAILED')
      }
      insertSegment.run(
        seg.session_id,
        seg.source_id,
        speaker,
        seg.segment_id,
        seg.text,
        Number(seg.text_revision),
        Number(seg.t0_ms),
        Number(seg.t1_ms),
        firstEventOrder,
        updatedEventOrder
      )
      segmentCount += 1
    }

    if (snapshot.legacyImports.length > 0) {
      const insertLegacyImport = database.prepare(`
        INSERT OR IGNORE INTO legacy_imports(
          source_sha256, source_path, imported_at, event_count, segment_count, result
        ) VALUES (?, ?, ?, ?, ?, ?)
      `)
      for (const imp of snapshot.legacyImports) {
        insertLegacyImport.run(
          imp.source_sha256,
          imp.source_path,
          Number(imp.imported_at),
          Number(imp.event_count),
          Number(imp.segment_count),
          imp.result
        )
      }
    }

    database.prepare(`
      INSERT INTO legacy_db_migrations(
        source_sha256, migrated_at, session_count, event_count, segment_count
      ) VALUES (?, ?, ?, ?, ?)
    `).run(sourceSha256, migratedAt, sessionCount, eventCount, segmentCount)

    database.exec('COMMIT')
    return {
      status: 'migrated',
      sourceSha256,
      migratedAt,
      sessionCount,
      eventCount,
      segmentCount
    }
  } catch (error) {
    rollbackQuietly(database)
    if (error instanceof StorageError) throw error
    throw new StorageError('LEGACY_DATABASE_MIGRATION_FAILED')
  }
}

module.exports = {
  computeLegacySourceSha256,
  migrateLegacyDatabase
}
