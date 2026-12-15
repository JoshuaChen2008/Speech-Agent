'use strict'

// @ts-check

/* Single SQLite writer for subtitle facts, projections, session metadata,
   summaries, FTS5 search, glossary terms, and one-time legacy migration. */

const crypto = require('node:crypto')
const { assertCaptionEvent } = require('../../contracts')
const { migrateLegacyDatabase } = require('./legacy-db-migrator')
const {
  canonicalRecognitionJson,
  recognitionMetadata,
  recordRecognitionStatus
} = require('./recognition-session-store')
const { openSubtitleDatabase, rollbackQuietly, scalar } = require('./sqlite-store')
const {
  LEGACY_IMPORT_KEYS,
  StorageError,
  assertExactKeys,
  isPlainObject,
  makeCaptionEventId
} = require('./protocol')

const MODE_BY_SOURCE = Object.freeze({
  loopback: 'meeting',
  mic: 'dictation',
  dual: 'dual'
})
const CAPTION_SOURCE_IDS = Object.freeze(['loopback', 'mic'])
const SPEAKER_BY_SOURCE = Object.freeze({
  loopback: 'remote',
  mic: 'self'
})
const PERSISTED_CAPTION_KINDS = Object.freeze(['final', 'refined'])
const REFINEMENT_FAULT_CODES = Object.freeze([
  'REFINE_WORKER_START_FAILED',
  'REFINE_WORKER_EXITED',
  'REFINE_DECODE_FAILED',
  'REFINE_INVALID_RESPONSE',
  'REFINE_INTERNAL_FAILURE'
])
const REFINEMENT_FAULT_STAGE_BY_CODE = Object.freeze({
  REFINE_WORKER_START_FAILED: 'start',
  REFINE_WORKER_EXITED: 'worker',
  REFINE_DECODE_FAILED: 'decode',
  REFINE_INVALID_RESPONSE: 'response',
  REFINE_INTERNAL_FAILURE: 'internal'
})
const CAPTION_EVENT_KEYS = Object.freeze([
  'schemaVersion',
  'sessionId',
  'sourceId',
  'segmentId',
  'sequence',
  'revision',
  'kind',
  't0',
  't1',
  'text',
  'translation'
])
const LEGACY_SESSION_KEYS = Object.freeze(['sessionId', 'sourceId', 'startedAt', 'endedAt', 'state'])

function integerTimestamp (value, code = 'INVALID_SESSION') {
  if (!Number.isSafeInteger(value) || value < 0) throw new StorageError(code)
  return value
}

function sessionIdValue (value, code = 'INVALID_SESSION') {
  if (typeof value !== 'string' || value.length < 1 || value.length > 160) {
    throw new StorageError(code)
  }
  return value
}

function sourceValue (value, code = 'INVALID_SESSION') {
  if (!Object.hasOwn(MODE_BY_SOURCE, value)) throw new StorageError(code)
  return value
}

function captionSourceValue (value, code = 'INVALID_CAPTION') {
  if (!CAPTION_SOURCE_IDS.includes(value)) throw new StorageError(code)
  return value
}

function nonNegativeInteger (value, code = 'INVALID_LEGACY_IMPORT') {
  if (!Number.isSafeInteger(value) || value < 0) throw new StorageError(code)
  return value
}

function positiveInteger (value, code = 'INVALID_SESSION') {
  if (!Number.isSafeInteger(value) || value < 1) throw new StorageError(code)
  return value
}

function refinementEnabledValue (value, code = 'INVALID_SESSION') {
  if (typeof value !== 'boolean') throw new StorageError(code)
  return value
}

function optionalTitle (value, code = 'INVALID_SESSION') {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new StorageError(code)
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  if (trimmed.length > 200) throw new StorageError(code)
  return trimmed
}

function normalizedTags (value, code = 'INVALID_SESSION') {
  if (!Array.isArray(value) || value.length > 20) throw new StorageError(code)
  const unique = []
  const seen = new Set()
  for (const raw of value) {
    if (typeof raw !== 'string') throw new StorageError(code)
    const trimmed = raw.trim()
    if (trimmed.length < 1 || trimmed.length > 80) throw new StorageError(code)
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      unique.push(trimmed)
    }
  }
  return unique
}

function optionalQueryFilter (value, code = 'INVALID_SESSION') {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new StorageError(code)
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  if (trimmed.length > 200) throw new StorageError(code)
  return trimmed
}

function optionalTagFilter (value, code = 'INVALID_SESSION') {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new StorageError(code)
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  if (trimmed.length > 80) throw new StorageError(code)
  return trimmed
}

function optionalBooleanFilter (value, code = 'INVALID_SESSION') {
  if (value === undefined || value === null) return null
  if (typeof value !== 'boolean') throw new StorageError(code)
  return value
}

function escapeLikePattern (token) {
  return token.replace(/[\\%_]/g, '\\$&')
}

function tokenizeSearchQuery (query) {
  return query.trim().split(/\s+/).filter(Boolean)
}

function useFtsTrigram (tokens) {
  return tokens.length > 0 && tokens.every((token) => Array.from(token).length >= 3)
}

function buildFtsMatchQuery (tokens) {
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(' ')
}

function refinementFault (input) {
  assertExactKeys(input, ['sessionId', 'faultCode', 'faultAtMs'], 'INVALID_REFINEMENT_FAULT')
  const sessionId = sessionIdValue(input.sessionId)
  if (!REFINEMENT_FAULT_CODES.includes(input.faultCode)) {
    throw new StorageError('INVALID_REFINEMENT_FAULT')
  }
  return {
    sessionId,
    faultCode: input.faultCode,
    faultStage: REFINEMENT_FAULT_STAGE_BY_CODE[input.faultCode],
    faultAtMs: nonNegativeInteger(input.faultAtMs, 'INVALID_REFINEMENT_FAULT')
  }
}

function legacySourceName (value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 240 ||
      value === '.' || value === '..' || /[\\/\0]/.test(value)) {
    throw new StorageError('INVALID_LEGACY_IMPORT')
  }
  return value
}

function legacySession (value) {
  if (value === null) return null
  try {
    assertExactKeys(value, LEGACY_SESSION_KEYS, 'INVALID_LEGACY_IMPORT')
    const sessionId = sessionIdValue(value.sessionId)
    const sourceId = captionSourceValue(value.sourceId, 'INVALID_LEGACY_IMPORT')
    const startedAt = nonNegativeInteger(value.startedAt)
    const endedAt = nonNegativeInteger(value.endedAt)
    if (endedAt < startedAt || !['closed', 'interrupted'].includes(value.state)) {
      throw new StorageError('INVALID_LEGACY_IMPORT')
    }
    return { sessionId, sourceId, startedAt, endedAt, state: value.state }
  } catch (error) {
    if (error instanceof StorageError && error.code === 'INVALID_LEGACY_IMPORT') throw error
    throw new StorageError('INVALID_LEGACY_IMPORT')
  }
}

function legacyImport (input) {
  assertExactKeys(input, LEGACY_IMPORT_KEYS, 'INVALID_LEGACY_IMPORT')
  if (typeof input.sourceSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(input.sourceSha256) ||
      !Number.isSafeInteger(input.importedAt) || input.importedAt < 0 ||
      !Number.isSafeInteger(input.sourceRecordCount) || input.sourceRecordCount < 0 ||
      !Number.isSafeInteger(input.captionEventCount) || input.captionEventCount < 0 ||
      !Number.isSafeInteger(input.translatedEventCount) || input.translatedEventCount < 0 ||
      !Number.isSafeInteger(input.corruptLineCount) || input.corruptLineCount < 0 ||
      typeof input.truncatedTail !== 'boolean' || !Array.isArray(input.captions)) {
    throw new StorageError('INVALID_LEGACY_IMPORT')
  }
  const sourceName = legacySourceName(input.sourceName)
  const session = legacySession(input.session)
  const captions = input.captions.map((event) => persistedEvent(event))
  if (input.translatedEventCount > input.sourceRecordCount ||
      input.captionEventCount !== captions.length || captions.length > input.sourceRecordCount) {
    throw new StorageError('INVALID_LEGACY_IMPORT')
  }
  if (!session && captions.length > 0) throw new StorageError('INVALID_LEGACY_IMPORT')
  if (session && captions.some((event) => event.sessionId !== session.sessionId || event.sourceId !== session.sourceId)) {
    throw new StorageError('INVALID_LEGACY_IMPORT')
  }
  return {
    sourceSha256: input.sourceSha256,
    sourceName,
    importedAt: input.importedAt,
    sourceRecordCount: input.sourceRecordCount,
    captionEventCount: input.captionEventCount,
    translatedEventCount: input.translatedEventCount,
    corruptLineCount: input.corruptLineCount,
    truncatedTail: input.truncatedTail,
    session,
    captions
  }
}

function persistedEvent (event) {
  assertExactKeys(event, CAPTION_EVENT_KEYS, 'INVALID_CAPTION')
  try { assertCaptionEvent(event) } catch { throw new StorageError('INVALID_CAPTION') }
  if (!PERSISTED_CAPTION_KINDS.includes(event.kind)) {
    throw new StorageError('UNSUPPORTED_CAPTION_KIND')
  }
  const sourceId = captionSourceValue(event.sourceId, 'INVALID_CAPTION')
  const t0Ms = Math.round(event.t0 * 1000)
  const t1Ms = Math.round(event.t1 * 1000)
  if (!Number.isSafeInteger(t0Ms) || !Number.isSafeInteger(t1Ms)) {
    throw new StorageError('INVALID_CAPTION')
  }
  return {
    eventId: makeCaptionEventId(event),
    sessionId: event.sessionId,
    sourceId,
    speaker: SPEAKER_BY_SOURCE[sourceId],
    segmentId: event.segmentId,
    sequence: event.sequence,
    revision: event.revision,
    kind: event.kind,
    t0Ms,
    t1Ms,
    text: event.text
  }
}

function sameEvent (row, event) {
  return row.event_id === event.eventId &&
    row.session_id === event.sessionId &&
    row.source_id === event.sourceId &&
    row.speaker === event.speaker &&
    row.segment_id === event.segmentId &&
    Number(row.sequence) === event.sequence &&
    Number(row.revision) === event.revision &&
    row.kind === event.kind &&
    Number(row.t0_ms) === event.t0Ms &&
    Number(row.t1_ms) === event.t1Ms &&
    row.text === event.text
}

function versionedSegment (row) {
  const originalRevision = Number(row.original_revision)
  return {
    segmentId: row.segment_id,
    sourceId: row.source_id,
    speaker: row.speaker,
    text: row.original_text,
    textRevision: originalRevision,
    refinedText: typeof row.refined_text === 'string' && row.refined_text.length > 0
      ? row.refined_text
      : null,
    t0Ms: Number(row.origin_t0_ms),
    t1Ms: Number(row.origin_t1_ms),
    firstEventOrder: Number(row.first_event_order),
    ...(row.updated_event_order === undefined ? {} : { updatedEventOrder: Number(row.updated_event_order) })
  }
}

function sessionTagsMap (database, sessionIds) {
  const map = new Map()
  if (sessionIds.length === 0) return map
  const placeholders = sessionIds.map(() => '?').join(', ')
  const rows = database.prepare(`
    SELECT session_id, tag
    FROM session_tags
    WHERE session_id IN (${placeholders})
    ORDER BY tag ASC
  `).all(...sessionIds)
  for (const row of rows) {
    let list = map.get(row.session_id)
    if (!list) {
      list = []
      map.set(row.session_id, list)
    }
    list.push(row.tag)
  }
  return map
}

function sessionTagsForOne (database, sessionId) {
  return database.prepare(
    'SELECT tag FROM session_tags WHERE session_id = ? ORDER BY tag ASC'
  ).all(sessionId).map((row) => row.tag)
}

function formatSummaryRow (row) {
  if (!row) return null
  return {
    sessionId: row.session_id,
    summaryMarkdown: row.summary_markdown,
    keyPoints: JSON.parse(row.key_points_json),
    actionItems: JSON.parse(row.action_items_json),
    modelLabel: row.model_label === null ? null : row.model_label,
    coveredEventOrder: Number(row.covered_event_order),
    updatedAt: Number(row.updated_at)
  }
}

function refinementMetadata (database, sessionRow, sessionId) {
  const counts = database.prepare(`
    SELECT COUNT(*) AS segment_count,
           COALESCE(SUM(CASE WHEN EXISTS (
             SELECT 1 FROM caption_events AS refined
             WHERE refined.session_id = segments.session_id
               AND refined.source_id = segments.source_id
               AND refined.segment_id = segments.segment_id
               AND refined.kind = 'refined'
           ) THEN 1 ELSE 0 END), 0) AS refined_segment_count
    FROM segments WHERE session_id = ?
  `).get(sessionId)
  return {
    segmentCount: Number(counts.segment_count),
    refinedSegmentCount: Number(counts.refined_segment_count),
    refinementResultStatus: 'known',
    refinementEnabled: Boolean(sessionRow.refinement_enabled),
    refinementFaultCode: sessionRow.refinement_fault_code === null ? null : sessionRow.refinement_fault_code
  }
}

function validateSummaryArray (value, allowObjects = false) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 100) throw new StorageError('INVALID_SUMMARY')
  const normalized = []
  for (const item of value) {
    if (typeof item === 'string') {
      const trimmed = item.trim()
      if (trimmed.length < 1 || trimmed.length > 1000) throw new StorageError('INVALID_SUMMARY')
      normalized.push(trimmed)
    } else if (allowObjects && isPlainObject(item) && typeof item.text === 'string' && item.text.trim().length > 0) {
      normalized.push(structuredClone(item))
    } else {
      throw new StorageError('INVALID_SUMMARY')
    }
  }
  return normalized
}

function formatSessionHeader (row, tags) {
  return {
    sessionId: row.session_id,
    mode: row.mode,
    sourceMode: row.source_mode,
    sourceId: row.source_id,
    title: row.title,
    tags,
    hasSummary: Boolean(row.has_summary),
    summaryUpdatedAt: row.summary_updated_at === null ? null : Number(row.summary_updated_at),
    startedAt: Number(row.started_at),
    endedAt: row.ended_at === null ? null : Number(row.ended_at),
    state: row.state
  }
}

function formatGlossaryRow (row) {
  return {
    termId: row.term_id,
    sourceTerm: row.source_term,
    targetTerm: row.target_term,
    note: row.note === null ? null : row.note,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  }
}

class SqliteSubtitleStore {
  constructor (options = {}) {
    this.database = openSubtitleDatabase(options.databasePath, options)
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.faultInjector = typeof options.faultInjector === 'function' ? options.faultInjector : () => {}
    this.closed = false
  }

  assertOpen () {
    if (this.closed) throw new StorageError('SHUTTING_DOWN')
  }

  inject (point) {
    this.faultInjector(point)
  }

  openSession (input) {
    this.assertOpen()
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some((key) => !['sessionId', 'sourceId', 'startedAt', 'refinementEnabled', 'recognition', 'title'].includes(key))) {
      throw new StorageError('INVALID_SESSION')
    }
    const sessionId = sessionIdValue(input.sessionId)
    const sourceId = sourceValue(input.sourceId)
    const mode = MODE_BY_SOURCE[sourceId]
    const sourceMode = sourceId
    const startedAt = integerTimestamp(input.startedAt)
    const title = optionalTitle(input.title, 'INVALID_SESSION')
    const refinementEnabled = input.refinementEnabled === undefined
      ? false
      : refinementEnabledValue(input.refinementEnabled)
    if (input.recognition?.strategy === 'cloud-primary' && refinementEnabled) {
      throw new StorageError('INVALID_SESSION')
    }
    const recognitionJson = canonicalRecognitionJson(input.recognition)

    const database = this.database
    database.exec('BEGIN IMMEDIATE')
    try {
      const existing = database.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId)
      if (existing) {
        if (existing.deleted_at === null &&
            existing.source_id === sourceId &&
            existing.source_mode === sourceMode &&
            existing.mode === mode &&
            (existing.title ?? null) === title &&
            Number(existing.started_at) === startedAt &&
            existing.ended_at === null &&
            existing.state === 'active' &&
            Boolean(existing.refinement_enabled) === refinementEnabled &&
            (existing.recognition_json ?? null) === recognitionJson) {
          database.exec('COMMIT')
          return { status: 'already_processed', sessionId, sourceId }
        }
        throw new StorageError('SESSION_CONFLICT')
      }
      const active = database.prepare(
        "SELECT session_id FROM sessions WHERE state = 'active' AND deleted_at IS NULL LIMIT 1"
      ).get()
      if (active) throw new StorageError('ACTIVE_SESSION_EXISTS')
      database.prepare(`
        INSERT INTO sessions(
          session_id, mode, source_mode, source_id, title,
          started_at, ended_at, state, refinement_enabled, recognition_json
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, 'active', ?, ?)
      `).run(
        sessionId,
        mode,
        sourceMode,
        sourceId,
        title,
        startedAt,
        refinementEnabled ? 1 : 0,
        recognitionJson
      )
      database.exec('COMMIT')
      return { status: 'committed', sessionId, sourceId }
    } catch (error) {
      rollbackQuietly(database)
      throw error
    }
  }

  recordRecognitionStatus (input) {
    this.assertOpen()
    this.database.exec('BEGIN IMMEDIATE')
    try {
      const result = recordRecognitionStatus(this.database, input)
      this.database.exec('COMMIT')
      return result
    } catch (error) {
      rollbackQuietly(this.database)
      throw error
    }
  }

  appendCaption (input) {
    this.assertOpen()
    const event = persistedEvent(input)
    const database = this.database
    database.exec('BEGIN IMMEDIATE')
    let result
    try {
      const identityRows = database.prepare(`
        SELECT * FROM caption_events
        WHERE event_id = ?
           OR (session_id = ? AND source_id = ? AND sequence = ?)
           OR (session_id = ? AND source_id = ? AND segment_id = ? AND revision = ?)
      `).all(
        event.eventId,
        event.sessionId, event.sourceId, event.sequence,
        event.sessionId, event.sourceId, event.segmentId, event.revision
      )
      if (identityRows.length > 0) {
        if (identityRows.length === 1 && sameEvent(identityRows[0], event)) {
          database.exec('COMMIT')
          return {
            status: 'already_processed',
            eventOrder: Number(identityRows[0].event_order),
            projectionUpdated: false
          }
        }
        throw new StorageError('EVENT_IDENTITY_CONFLICT')
      }

      const session = database.prepare(`
        SELECT source_id, state, refinement_enabled, deleted_at
        FROM sessions WHERE session_id = ?
      `).get(event.sessionId)
      if (!session || session.deleted_at !== null) throw new StorageError('SESSION_NOT_FOUND')
      if (session.source_id !== 'dual' && session.source_id !== event.sourceId) {
        throw new StorageError('SESSION_CONFLICT')
      }
      if (session.state !== 'active') throw new StorageError('SESSION_NOT_ACTIVE')
      if (event.kind === 'refined' && !Boolean(session.refinement_enabled)) {
        throw new StorageError('REFINEMENT_DISABLED')
      }

      const current = database.prepare(`
        SELECT * FROM segments
        WHERE session_id = ? AND source_id = ? AND segment_id = ?
      `).get(event.sessionId, event.sourceId, event.segmentId)
      if (!current && event.kind === 'refined') throw new StorageError('MISSING_BASE_SEGMENT')

      const inserted = database.prepare(`
        INSERT INTO caption_events(
          event_id, session_id, source_id, speaker, segment_id, sequence, revision,
          kind, t0_ms, t1_ms, text, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        event.eventId, event.sessionId, event.sourceId, event.speaker, event.segmentId,
        event.sequence, event.revision, event.kind, event.t0Ms, event.t1Ms,
        event.text, integerTimestamp(this.now(), 'STORAGE_COMMAND_FAILED')
      )
      const eventOrder = Number(inserted.lastInsertRowid)
      this.inject('afterEventInsert')

      let projectionUpdated = false
      if (!current) {
        database.prepare(`
          INSERT INTO segments(
            session_id, source_id, speaker, segment_id, text, text_revision,
            t0_ms, t1_ms, first_event_order, updated_event_order
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          event.sessionId, event.sourceId, event.speaker, event.segmentId, event.text,
          event.revision, event.t0Ms, event.t1Ms, eventOrder, eventOrder
        )
        projectionUpdated = true
      } else if (event.revision > Number(current.text_revision)) {
        database.prepare(`
          UPDATE segments SET
            text = ?, text_revision = ?, t0_ms = ?, t1_ms = ?, updated_event_order = ?
          WHERE id = ?
        `).run(event.text, event.revision, event.t0Ms, event.t1Ms, eventOrder, current.id)
        projectionUpdated = true
      }
      this.inject('afterProjection')
      database.exec('COMMIT')
      result = { status: 'committed', eventOrder, projectionUpdated }
    } catch (error) {
      rollbackQuietly(database)
      throw error
    }
    this.inject('afterCommitBeforeReturn')
    return result
  }

  recordRefinementFault (input) {
    this.assertOpen()
    const fault = refinementFault(input)
    const database = this.database
    database.exec('BEGIN IMMEDIATE')
    try {
      const existing = database.prepare(`
        SELECT session_id, refinement_enabled, refinement_fault_code,
               refinement_fault_stage, refinement_fault_at_ms, deleted_at
        FROM sessions WHERE session_id = ?
      `).get(fault.sessionId)
      if (!existing || existing.deleted_at !== null) throw new StorageError('SESSION_NOT_FOUND')
      if (!Boolean(existing.refinement_enabled)) throw new StorageError('REFINEMENT_DISABLED')
      if (existing.refinement_fault_code !== null) {
        if (existing.refinement_fault_code === fault.faultCode &&
            existing.refinement_fault_stage === fault.faultStage &&
            Number(existing.refinement_fault_at_ms) === fault.faultAtMs) {
          database.exec('COMMIT')
          return { status: 'already_processed', sessionId: fault.sessionId, faultCode: fault.faultCode }
        }
        throw new StorageError('REFINEMENT_RESULT_CONFLICT')
      }
      database.prepare(`
        UPDATE sessions
        SET refinement_fault_code = ?, refinement_fault_stage = ?, refinement_fault_at_ms = ?
        WHERE session_id = ? AND refinement_fault_code IS NULL
      `).run(fault.faultCode, fault.faultStage, fault.faultAtMs, fault.sessionId)
      this.inject('afterRefinementFault')
      database.exec('COMMIT')
      return { status: 'committed', sessionId: fault.sessionId, faultCode: fault.faultCode }
    } catch (error) {
      rollbackQuietly(database)
      throw error
    }
  }

  closeSession (input) {
    this.assertOpen()
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some((key) => !['sessionId', 'sourceId', 'endedAt', 'state'].includes(key))) {
      throw new StorageError('INVALID_SESSION')
    }
    const sessionId = sessionIdValue(input.sessionId)
    const sourceId = sourceValue(input.sourceId)
    const endedAt = integerTimestamp(input.endedAt)
    const state = input.state === undefined ? 'closed' : input.state
    if (!['closed', 'interrupted'].includes(state)) throw new StorageError('INVALID_SESSION')
    const database = this.database
    database.exec('BEGIN IMMEDIATE')
    try {
      const existing = database.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId)
      if (!existing || existing.deleted_at !== null) throw new StorageError('SESSION_NOT_FOUND')
      if (existing.source_id !== sourceId) throw new StorageError('SESSION_CONFLICT')
      if (existing.state !== 'active') {
        if (existing.state === state && Number(existing.ended_at) === endedAt) {
          database.exec('COMMIT')
          return { status: 'already_processed', sessionId, sourceId, state }
        }
        throw new StorageError('SESSION_CONFLICT')
      }
      if (endedAt < Number(existing.started_at)) throw new StorageError('INVALID_SESSION')
      database.prepare(`
        UPDATE sessions SET ended_at = ?, state = ?
        WHERE session_id = ? AND source_id = ? AND state = 'active'
      `).run(endedAt, state, sessionId, sourceId)
      database.exec('COMMIT')
      return { status: 'committed', sessionId, sourceId, state }
    } catch (error) {
      rollbackQuietly(database)
      throw error
    }
  }

  recoverStaleSessions (input) {
    this.assertOpen()
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).length !== 1 || !Object.hasOwn(input, 'recoveredAt')) {
      throw new StorageError('INVALID_SESSION')
    }
    const recoveredAt = integerTimestamp(input.recoveredAt)
    const database = this.database
    database.exec('BEGIN IMMEDIATE')
    try {
      const active = database.prepare(`
        SELECT session_id, started_at
        FROM sessions
        WHERE state = 'active' AND deleted_at IS NULL
        ORDER BY started_at, session_id
      `).all()
      if (active.length > 0) {
        database.prepare(`
          UPDATE sessions
          SET ended_at = CASE WHEN started_at > ? THEN started_at ELSE ? END,
              state = 'interrupted'
          WHERE state = 'active' AND deleted_at IS NULL
        `).run(recoveredAt, recoveredAt)
      }
      this.inject('afterStaleRecovery')
      database.exec('COMMIT')
      return {
        status: active.length > 0 ? 'committed' : 'none',
        recoveredSessionCount: active.length
      }
    } catch (error) {
      rollbackQuietly(database)
      throw error
    }
  }

  importLegacyJsonl (input) {
    this.assertOpen()
    const legacy = legacyImport(input)
    const database = this.database
    database.exec('BEGIN IMMEDIATE')
    try {
      const prior = database.prepare(`
        SELECT source_path, event_count, segment_count, result
        FROM legacy_imports WHERE source_sha256 = ?
      `).get(legacy.sourceSha256)
      if (prior) {
        database.exec('COMMIT')
        return {
          status: 'already_processed',
          sourceName: prior.source_path,
          sourceSha256: legacy.sourceSha256,
          captionEventCount: Number(prior.event_count),
          segmentCount: Number(prior.segment_count),
          result: prior.result
        }
      }

      const active = database.prepare(
        "SELECT session_id FROM sessions WHERE state = 'active' AND deleted_at IS NULL LIMIT 1"
      ).get()
      if (active) throw new StorageError('ACTIVE_SESSION_EXISTS')

      if (!legacy.session) {
        database.prepare(`
          INSERT INTO legacy_imports(
            source_sha256, source_path, imported_at, event_count, segment_count, result
          ) VALUES (?, ?, ?, ?, 0, 'skipped')
        `).run(legacy.sourceSha256, legacy.sourceName, legacy.importedAt, legacy.captionEventCount)
        database.exec('COMMIT')
        return {
          status: 'skipped',
          sourceName: legacy.sourceName,
          sourceSha256: legacy.sourceSha256,
          captionEventCount: legacy.captionEventCount,
          segmentCount: 0,
          result: 'skipped'
        }
      }

      const session = legacy.session
      const existing = database.prepare('SELECT session_id FROM sessions WHERE session_id = ?').get(session.sessionId)
      if (existing) throw new StorageError('SESSION_CONFLICT')
      database.prepare(`
        INSERT INTO sessions(
          session_id, mode, source_mode, source_id, title,
          started_at, ended_at, state, refinement_enabled
        ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 0)
      `).run(
        session.sessionId, MODE_BY_SOURCE[session.sourceId], session.sourceId, session.sourceId,
        session.startedAt, session.endedAt, session.state
      )
      this.inject('legacyAfterSession')

      const seenEventIds = new Set()
      const seenSequences = new Set()
      const seenRevisions = new Set()
      for (const event of legacy.captions) {
        const sequenceKey = `${event.sessionId}\u0000${event.sourceId}\u0000${event.sequence}`
        const revisionKey = `${event.sessionId}\u0000${event.sourceId}\u0000${event.segmentId}\u0000${event.revision}`
        if (seenEventIds.has(event.eventId) || seenSequences.has(sequenceKey) || seenRevisions.has(revisionKey)) {
          throw new StorageError('EVENT_IDENTITY_CONFLICT')
        }
        seenEventIds.add(event.eventId)
        seenSequences.add(sequenceKey)
        seenRevisions.add(revisionKey)

        const current = database.prepare(`
          SELECT id, text_revision FROM segments
          WHERE session_id = ? AND source_id = ? AND segment_id = ?
        `).get(event.sessionId, event.sourceId, event.segmentId)
        if (!current && event.kind === 'refined') throw new StorageError('MISSING_BASE_SEGMENT')

        const inserted = database.prepare(`
          INSERT INTO caption_events(
            event_id, session_id, source_id, speaker, segment_id, sequence, revision,
            kind, t0_ms, t1_ms, text, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          event.eventId, event.sessionId, event.sourceId, event.speaker, event.segmentId,
          event.sequence, event.revision, event.kind, event.t0Ms, event.t1Ms,
          event.text, legacy.importedAt
        )
        const eventOrder = Number(inserted.lastInsertRowid)
        if (!current) {
          database.prepare(`
            INSERT INTO segments(
              session_id, source_id, speaker, segment_id, text, text_revision,
              t0_ms, t1_ms, first_event_order, updated_event_order
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            event.sessionId, event.sourceId, event.speaker, event.segmentId, event.text,
            event.revision, event.t0Ms, event.t1Ms, eventOrder, eventOrder
          )
        } else if (event.revision > Number(current.text_revision)) {
          database.prepare(`
            UPDATE segments SET
              text = ?, text_revision = ?, t0_ms = ?, t1_ms = ?, updated_event_order = ?
            WHERE id = ?
          `).run(event.text, event.revision, event.t0Ms, event.t1Ms, eventOrder, current.id)
        }
        this.inject('legacyAfterCaption')
      }

      const segmentCount = Number(database.prepare(
        'SELECT COUNT(*) AS count FROM segments WHERE session_id = ?'
      ).get(session.sessionId).count)
      this.inject('legacyBeforeAudit')
      database.prepare(`
        INSERT INTO legacy_imports(
          source_sha256, source_path, imported_at, event_count, segment_count, result
        ) VALUES (?, ?, ?, ?, ?, 'imported')
      `).run(
        legacy.sourceSha256, legacy.sourceName, legacy.importedAt,
        legacy.captionEventCount, segmentCount
      )
      database.exec('COMMIT')
      return {
        status: 'imported',
        sourceName: legacy.sourceName,
        sourceSha256: legacy.sourceSha256,
        captionEventCount: legacy.captionEventCount,
        translatedEventCount: legacy.translatedEventCount,
        segmentCount,
        state: session.state,
        result: 'imported'
      }
    } catch (error) {
      rollbackQuietly(database)
      throw error
    }
  }

  migrateLegacyDatabase (input) {
    this.assertOpen()
    return migrateLegacyDatabase(this.database, input, this.now)
  }

  getSessionTranscript (input) {
    this.assertOpen()
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some((key) => !['sessionId'].includes(key))) {
      throw new StorageError('INVALID_SESSION')
    }
    const sessionId = sessionIdValue(input.sessionId)
    const session = this.database.prepare(`
      SELECT session_id, mode, source_mode, source_id, title, started_at, ended_at, state,
             refinement_enabled, refinement_fault_code, has_summary, summary_updated_at
      FROM sessions WHERE session_id = ? AND deleted_at IS NULL
    `).get(sessionId)
    if (!session) throw new StorageError('SESSION_NOT_FOUND')
    const tags = sessionTagsForOne(this.database, sessionId)
    const summaryRow = this.database.prepare(
      'SELECT * FROM session_summaries WHERE session_id = ?'
    ).get(sessionId)
    const segments = this.database.prepare(`
      SELECT s.segment_id, s.source_id, s.speaker, s.text AS current_text, s.text_revision,
             s.t0_ms, s.t1_ms, s.first_event_order, s.updated_event_order,
             origin.text AS original_text, origin.revision AS original_revision,
             origin.t0_ms AS origin_t0_ms, origin.t1_ms AS origin_t1_ms,
             (
               SELECT refined.text FROM caption_events AS refined
               WHERE refined.session_id = s.session_id
                 AND refined.source_id = s.source_id
                 AND refined.segment_id = s.segment_id
                 AND refined.kind = 'refined'
               ORDER BY refined.revision DESC, refined.event_order DESC
               LIMIT 1
             ) AS refined_text
      FROM segments s
      JOIN caption_events origin ON origin.event_order = s.first_event_order
      WHERE s.session_id = ?
      ORDER BY origin.t0_ms, s.first_event_order, s.id
    `).all(sessionId).map(versionedSegment)
    return {
      session: formatSessionHeader(session, tags),
      refinement: refinementMetadata(this.database, session, sessionId),
      recognition: recognitionMetadata(this.database, sessionId),
      summary: formatSummaryRow(summaryRow),
      segments
    }
  }

  getSessionPage (input) {
    this.assertOpen()
    assertExactKeys(input, ['sessionId', 'limit', 'cursor'], 'INVALID_SESSION')
    const sessionId = sessionIdValue(input.sessionId)
    const limit = positiveInteger(input.limit)
    if (limit > 100) throw new StorageError('INVALID_SESSION')

    let cursor = null
    if (input.cursor !== null) {
      assertExactKeys(input.cursor, ['t0Ms', 'firstEventOrder'], 'INVALID_SESSION')
      cursor = {
        t0Ms: integerTimestamp(input.cursor.t0Ms),
        firstEventOrder: positiveInteger(input.cursor.firstEventOrder)
      }
    }

    const session = this.database.prepare(`
      SELECT session_id, mode, source_mode, source_id, title, started_at, ended_at, state,
             refinement_enabled, refinement_fault_code, has_summary, summary_updated_at
      FROM sessions WHERE session_id = ? AND deleted_at IS NULL
    `).get(sessionId)
    if (!session) throw new StorageError('SESSION_NOT_FOUND')
    if (!['closed', 'interrupted'].includes(session.state)) {
      throw new StorageError('SESSION_ACTIVE')
    }

    const tags = sessionTagsForOne(this.database, sessionId)
    const params = [sessionId]
    let afterCursor = ''
    if (cursor) {
      afterCursor = `
        AND (origin.t0_ms > ? OR (origin.t0_ms = ? AND s.first_event_order > ?))
      `
      params.push(cursor.t0Ms, cursor.t0Ms, cursor.firstEventOrder)
    }
    params.push(limit + 1)
    const rows = this.database.prepare(`
      SELECT s.segment_id, s.source_id, s.speaker, s.text AS current_text, s.text_revision,
             s.t0_ms, s.t1_ms, s.first_event_order,
             origin.text AS original_text, origin.revision AS original_revision,
             origin.t0_ms AS origin_t0_ms, origin.t1_ms AS origin_t1_ms,
             (
               SELECT refined.text FROM caption_events AS refined
               WHERE refined.session_id = s.session_id
                 AND refined.source_id = s.source_id
                 AND refined.segment_id = s.segment_id
                 AND refined.kind = 'refined'
               ORDER BY refined.revision DESC, refined.event_order DESC
               LIMIT 1
             ) AS refined_text
      FROM segments s
      JOIN caption_events origin ON origin.event_order = s.first_event_order
      WHERE s.session_id = ?
      ${afterCursor}
      ORDER BY origin.t0_ms, s.first_event_order
      LIMIT ?
    `).all(...params)
    const hasMore = rows.length > limit
    const pageRows = rows.slice(0, limit)
    const items = pageRows.map((row) => {
      const { firstEventOrder, updatedEventOrder, ...item } = versionedSegment(row)
      return item
    })
    const last = pageRows.at(-1)
    return {
      session: formatSessionHeader(session, tags),
      totalCount: Number(this.database.prepare(
        'SELECT COUNT(*) AS count FROM segments WHERE session_id = ?'
      ).get(sessionId).count),
      refinement: refinementMetadata(this.database, session, sessionId),
      recognition: recognitionMetadata(this.database, sessionId),
      items,
      nextCursor: hasMore
        ? { t0Ms: Number(last.origin_t0_ms), firstEventOrder: Number(last.first_event_order) }
        : null
    }
  }

  listSessions (input) {
    this.assertOpen()
    assertExactKeys(input, ['limit', 'cursor', 'includeActive', 'query', 'tag', 'hasSummary'], 'INVALID_SESSION')
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100) {
      throw new StorageError('INVALID_SESSION')
    }
    const includeActive = input.includeActive === undefined
      ? false
      : refinementEnabledValue(input.includeActive, 'INVALID_SESSION')
    const query = optionalQueryFilter(input.query, 'INVALID_SESSION')
    const tag = optionalTagFilter(input.tag, 'INVALID_SESSION')
    const hasSummary = optionalBooleanFilter(input.hasSummary, 'INVALID_SESSION')

    let cursor = null
    if (input.cursor !== null) {
      assertExactKeys(input.cursor, ['startedAt', 'sessionId'], 'INVALID_SESSION')
      cursor = {
        startedAt: integerTimestamp(input.cursor.startedAt),
        sessionId: sessionIdValue(input.cursor.sessionId)
      }
    }

    const where = ['s.deleted_at IS NULL']
    const params = []

    if (includeActive) {
      where.push("s.state IN ('active', 'closed', 'interrupted')")
    } else {
      where.push("s.state IN ('closed', 'interrupted')")
    }

    if (tag !== null) {
      where.push('EXISTS (SELECT 1 FROM session_tags AS st WHERE st.session_id = s.session_id AND st.tag = ?)')
      params.push(tag)
    }

    if (hasSummary !== null) {
      where.push('s.has_summary = ?')
      params.push(hasSummary ? 1 : 0)
    }

    if (query !== null) {
      const tokens = tokenizeSearchQuery(query)
      const titleClauses = tokens.map(() => "COALESCE(s.title, '') LIKE ? ESCAPE '\\'").join(' AND ')
      const titleParams = tokens.map((token) => `%${escapeLikePattern(token)}%`)
      if (useFtsTrigram(tokens)) {
        where.push(`((${titleClauses}) OR EXISTS (SELECT 1 FROM segments_fts WHERE segments_fts.session_id = s.session_id AND segments_fts MATCH ?))`)
        params.push(...titleParams, buildFtsMatchQuery(tokens))
      } else {
        const segClauses = tokens.map(() => "seg_q.text LIKE ? ESCAPE '\\'").join(' AND ')
        const segParams = tokens.map((token) => `%${escapeLikePattern(token)}%`)
        where.push(`((${titleClauses}) OR EXISTS (SELECT 1 FROM segments AS seg_q WHERE seg_q.session_id = s.session_id AND ${segClauses}))`)
        params.push(...titleParams, ...segParams)
      }
    }

    if (cursor) {
      where.push('(s.started_at < ? OR (s.started_at = ? AND s.session_id < ?))')
      params.push(cursor.startedAt, cursor.startedAt, cursor.sessionId)
    }

    params.push(input.limit + 1)
    const rows = this.database.prepare(`
      SELECT s.session_id, s.mode, s.source_mode, s.source_id, s.title,
             s.has_summary, s.summary_updated_at,
             s.started_at, s.ended_at, s.state,
             (SELECT COUNT(*) FROM segments AS seg WHERE seg.session_id = s.session_id) AS segment_count
      FROM sessions AS s
      WHERE ${where.join(' AND ')}
      ORDER BY s.started_at DESC, s.session_id DESC
      LIMIT ?
    `).all(...params)

    const hasMore = rows.length > input.limit
    const pageRows = rows.slice(0, input.limit)
    const tagsBySession = sessionTagsMap(this.database, pageRows.map((row) => row.session_id))
    const items = pageRows.map((row) => ({
      sessionId: row.session_id,
      mode: row.mode,
      sourceMode: row.source_mode,
      sourceId: row.source_id,
      title: row.title,
      tags: tagsBySession.get(row.session_id) || [],
      hasSummary: Boolean(row.has_summary),
      summaryUpdatedAt: row.summary_updated_at === null ? null : Number(row.summary_updated_at),
      startedAt: Number(row.started_at),
      endedAt: row.ended_at === null ? null : Number(row.ended_at),
      state: row.state,
      segmentCount: Number(row.segment_count)
    }))
    const last = items.at(-1)
    return {
      items,
      nextCursor: hasMore ? { startedAt: last.startedAt, sessionId: last.sessionId } : null
    }
  }

  searchSegments (input) {
    this.assertOpen()
    assertExactKeys(input, ['query', 'sessionId', 'limit', 'cursor'], 'INVALID_SEARCH')
    if (typeof input.query !== 'string') throw new StorageError('INVALID_SEARCH')
    const query = input.query.trim()
    if (query.length < 1 || query.length > 200) throw new StorageError('INVALID_SEARCH')
    const sessionId = input.sessionId === undefined || input.sessionId === null
      ? null
      : sessionIdValue(input.sessionId, 'INVALID_SEARCH')
    const limit = input.limit === undefined ? 50 : positiveInteger(input.limit, 'INVALID_SEARCH')
    if (limit > 100) throw new StorageError('INVALID_SEARCH')

    let cursor = null
    if (input.cursor !== undefined && input.cursor !== null) {
      assertExactKeys(input.cursor, ['sessionStartedAt', 'sessionId', 't0Ms', 'firstEventOrder'], 'INVALID_SEARCH')
      cursor = {
        sessionStartedAt: integerTimestamp(input.cursor.sessionStartedAt, 'INVALID_SEARCH'),
        sessionId: sessionIdValue(input.cursor.sessionId, 'INVALID_SEARCH'),
        t0Ms: integerTimestamp(input.cursor.t0Ms, 'INVALID_SEARCH'),
        firstEventOrder: positiveInteger(input.cursor.firstEventOrder, 'INVALID_SEARCH')
      }
    }

    const tokens = tokenizeSearchQuery(query)
    const fts = useFtsTrigram(tokens)
    const where = ['s.deleted_at IS NULL']
    const params = []

    if (fts) {
      where.push('segments_fts MATCH ?')
      params.push(buildFtsMatchQuery(tokens))
    } else {
      for (const token of tokens) {
        where.push("seg.text LIKE ? ESCAPE '\\'")
        params.push(`%${escapeLikePattern(token)}%`)
      }
    }

    if (sessionId !== null) {
      where.push('s.session_id = ?')
      params.push(sessionId)
    }

    if (cursor) {
      where.push(`(
        s.started_at < ? OR
        (s.started_at = ? AND s.session_id < ?) OR
        (s.started_at = ? AND s.session_id = ? AND origin.t0_ms > ?) OR
        (s.started_at = ? AND s.session_id = ? AND origin.t0_ms = ? AND seg.first_event_order > ?)
      )`)
      params.push(
        cursor.sessionStartedAt,
        cursor.sessionStartedAt, cursor.sessionId,
        cursor.sessionStartedAt, cursor.sessionId, cursor.t0Ms,
        cursor.sessionStartedAt, cursor.sessionId, cursor.t0Ms, cursor.firstEventOrder
      )
    }

    params.push(limit + 1)
    const joinFts = fts ? 'JOIN segments_fts ON segments_fts.rowid = seg.id' : ''
    const rows = this.database.prepare(`
      SELECT s.session_id, s.title AS session_title, s.started_at AS session_started_at,
             seg.segment_id, seg.source_id, seg.speaker, seg.text AS current_text,
             seg.first_event_order,
             origin.text AS original_text, origin.t0_ms AS origin_t0_ms, origin.t1_ms AS origin_t1_ms,
             (
               SELECT refined.text FROM caption_events AS refined
               WHERE refined.session_id = seg.session_id
                 AND refined.source_id = seg.source_id
                 AND refined.segment_id = seg.segment_id
                 AND refined.kind = 'refined'
               ORDER BY refined.revision DESC, refined.event_order DESC
               LIMIT 1
             ) AS refined_text
      FROM segments AS seg
      ${joinFts}
      JOIN sessions AS s ON s.session_id = seg.session_id
      JOIN caption_events AS origin ON origin.event_order = seg.first_event_order
      WHERE ${where.join(' AND ')}
      ORDER BY s.started_at DESC, s.session_id DESC, origin.t0_ms ASC, seg.first_event_order ASC
      LIMIT ?
    `).all(...params)

    const hasMore = rows.length > limit
    const pageRows = rows.slice(0, limit)
    const items = pageRows.map((row) => ({
      sessionId: row.session_id,
      sessionTitle: row.session_title,
      sessionStartedAt: Number(row.session_started_at),
      segmentId: row.segment_id,
      sourceId: row.source_id,
      speaker: row.speaker,
      text: row.original_text,
      refinedText: typeof row.refined_text === 'string' && row.refined_text.length > 0 ? row.refined_text : null,
      matchedText: row.current_text,
      t0Ms: Number(row.origin_t0_ms),
      t1Ms: Number(row.origin_t1_ms)
    }))
    const last = pageRows.at(-1)
    return {
      items,
      nextCursor: hasMore
        ? {
            sessionStartedAt: Number(last.session_started_at),
            sessionId: last.session_id,
            t0Ms: Number(last.origin_t0_ms),
            firstEventOrder: Number(last.first_event_order)
          }
        : null
    }
  }

  updateSessionMeta (input) {
    this.assertOpen()
    assertExactKeys(input, ['sessionId', 'title', 'tags'], 'INVALID_SESSION')
    const sessionId = sessionIdValue(input.sessionId)
    const hasTitle = Object.hasOwn(input, 'title')
    const hasTags = Object.hasOwn(input, 'tags')
    if (!hasTitle && !hasTags) throw new StorageError('INVALID_SESSION')
    const title = hasTitle ? optionalTitle(input.title, 'INVALID_SESSION') : undefined
    const tags = hasTags ? normalizedTags(input.tags, 'INVALID_SESSION') : undefined

    const database = this.database
    database.exec('BEGIN IMMEDIATE')
    try {
      const existing = database.prepare(
        'SELECT session_id, title, deleted_at FROM sessions WHERE session_id = ?'
      ).get(sessionId)
      if (!existing || existing.deleted_at !== null) throw new StorageError('SESSION_NOT_FOUND')

      if (hasTitle) {
        database.prepare('UPDATE sessions SET title = ? WHERE session_id = ?').run(title, sessionId)
      }
      if (hasTags) {
        database.prepare('DELETE FROM session_tags WHERE session_id = ?').run(sessionId)
        const insertTag = database.prepare('INSERT INTO session_tags(session_id, tag) VALUES (?, ?)')
        for (const tag of tags) insertTag.run(sessionId, tag)
      }
      const updated = database.prepare('SELECT title FROM sessions WHERE session_id = ?').get(sessionId)
      const currentTags = sessionTagsForOne(database, sessionId)
      database.exec('COMMIT')
      return {
        status: 'committed',
        sessionId,
        title: updated.title,
        tags: currentTags
      }
    } catch (error) {
      rollbackQuietly(database)
      throw error
    }
  }

  deleteSession (input) {
    this.assertOpen()
    assertExactKeys(input, ['sessionId', 'deletedAt'], 'INVALID_SESSION')
    const sessionId = sessionIdValue(input.sessionId)
    const deletedAt = input.deletedAt === undefined
      ? integerTimestamp(this.now(), 'STORAGE_COMMAND_FAILED')
      : integerTimestamp(input.deletedAt)

    const database = this.database
    database.exec('BEGIN IMMEDIATE')
    try {
      const existing = database.prepare(
        'SELECT session_id, state, deleted_at FROM sessions WHERE session_id = ?'
      ).get(sessionId)
      if (!existing) throw new StorageError('SESSION_NOT_FOUND')
      if (existing.deleted_at !== null) {
        database.exec('COMMIT')
        return {
          status: 'already_processed',
          sessionId,
          deletedAt: Number(existing.deleted_at)
        }
      }
      if (existing.state === 'active') throw new StorageError('SESSION_ACTIVE')

      database.prepare('UPDATE sessions SET deleted_at = ? WHERE session_id = ?').run(deletedAt, sessionId)
      database.prepare(
        'DELETE FROM segments_fts WHERE rowid IN (SELECT id FROM segments WHERE session_id = ?)'
      ).run(sessionId)
      database.exec('COMMIT')
      return { status: 'committed', sessionId, deletedAt }
    } catch (error) {
      rollbackQuietly(database)
      throw error
    }
  }

  saveSessionSummary (input) {
    this.assertOpen()
    assertExactKeys(input, [
      'sessionId',
      'summaryMarkdown',
      'keyPoints',
      'actionItems',
      'modelLabel',
      'coveredEventOrder',
      'updatedAt',
      'title',
      'tags'
    ], 'INVALID_SUMMARY')
    const sessionId = sessionIdValue(input.sessionId, 'INVALID_SUMMARY')
    if (typeof input.summaryMarkdown !== 'string') throw new StorageError('INVALID_SUMMARY')
    const summaryMarkdown = input.summaryMarkdown.trim()
    if (summaryMarkdown.length < 1 || summaryMarkdown.length > 200000) {
      throw new StorageError('INVALID_SUMMARY')
    }
    const keyPoints = validateSummaryArray(input.keyPoints, false)
    const actionItems = validateSummaryArray(input.actionItems, true)
    let modelLabel = null
    if (input.modelLabel !== undefined && input.modelLabel !== null) {
      if (typeof input.modelLabel !== 'string' || input.modelLabel.trim().length < 1 || input.modelLabel.length > 160) {
        throw new StorageError('INVALID_SUMMARY')
      }
      modelLabel = input.modelLabel.trim()
    }
    const coveredEventOrder = input.coveredEventOrder === undefined
      ? 0
      : nonNegativeInteger(input.coveredEventOrder, 'INVALID_SUMMARY')
    const updatedAt = input.updatedAt === undefined
      ? integerTimestamp(this.now(), 'STORAGE_COMMAND_FAILED')
      : integerTimestamp(input.updatedAt, 'INVALID_SUMMARY')
    const hasTitle = Object.hasOwn(input, 'title')
    const hasTags = Object.hasOwn(input, 'tags')
    const title = hasTitle ? optionalTitle(input.title, 'INVALID_SUMMARY') : undefined
    const tags = hasTags ? normalizedTags(input.tags, 'INVALID_SUMMARY') : undefined

    const database = this.database
    database.exec('BEGIN IMMEDIATE')
    try {
      const existing = database.prepare(
        'SELECT session_id, deleted_at FROM sessions WHERE session_id = ?'
      ).get(sessionId)
      if (!existing || existing.deleted_at !== null) throw new StorageError('SESSION_NOT_FOUND')

      database.prepare(`
        INSERT INTO session_summaries(
          session_id, summary_markdown, key_points_json, action_items_json,
          model_label, covered_event_order, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          summary_markdown = excluded.summary_markdown,
          key_points_json = excluded.key_points_json,
          action_items_json = excluded.action_items_json,
          model_label = excluded.model_label,
          covered_event_order = excluded.covered_event_order,
          updated_at = excluded.updated_at
      `).run(
        sessionId,
        summaryMarkdown,
        JSON.stringify(keyPoints),
        JSON.stringify(actionItems),
        modelLabel,
        coveredEventOrder,
        updatedAt
      )

      if (hasTitle) {
        database.prepare(
          'UPDATE sessions SET has_summary = 1, summary_updated_at = ?, title = ? WHERE session_id = ?'
        ).run(updatedAt, title, sessionId)
      } else {
        database.prepare(
          'UPDATE sessions SET has_summary = 1, summary_updated_at = ? WHERE session_id = ?'
        ).run(updatedAt, sessionId)
      }

      if (hasTags) {
        database.prepare('DELETE FROM session_tags WHERE session_id = ?').run(sessionId)
        const insertTag = database.prepare('INSERT INTO session_tags(session_id, tag) VALUES (?, ?)')
        for (const tag of tags) insertTag.run(sessionId, tag)
      }

      const saved = formatSummaryRow(
        database.prepare('SELECT * FROM session_summaries WHERE session_id = ?').get(sessionId)
      )
      database.exec('COMMIT')
      return { status: 'committed', summary: saved }
    } catch (error) {
      rollbackQuietly(database)
      throw error
    }
  }

  getSessionSummary (input) {
    this.assertOpen()
    assertExactKeys(input, ['sessionId'], 'INVALID_SESSION')
    const sessionId = sessionIdValue(input.sessionId)
    const session = this.database.prepare(
      'SELECT session_id, deleted_at FROM sessions WHERE session_id = ?'
    ).get(sessionId)
    if (!session || session.deleted_at !== null) throw new StorageError('SESSION_NOT_FOUND')
    const row = this.database.prepare('SELECT * FROM session_summaries WHERE session_id = ?').get(sessionId)
    return {
      sessionId,
      summary: formatSummaryRow(row)
    }
  }

  listGlossaryTerms (input = {}) {
    this.assertOpen()
    assertExactKeys(input, ['query'], 'INVALID_GLOSSARY_TERM')
    const query = optionalQueryFilter(input.query, 'INVALID_GLOSSARY_TERM')
    if (query === null) {
      const rows = this.database.prepare(
        'SELECT * FROM glossary_terms ORDER BY updated_at DESC, term_id ASC'
      ).all()
      return { items: rows.map(formatGlossaryRow) }
    }
    const pattern = `%${escapeLikePattern(query)}%`
    const rows = this.database.prepare(`
      SELECT * FROM glossary_terms
      WHERE source_term LIKE ? ESCAPE '\\'
         OR target_term LIKE ? ESCAPE '\\'
         OR COALESCE(note, '') LIKE ? ESCAPE '\\'
      ORDER BY updated_at DESC, term_id ASC
    `).all(pattern, pattern, pattern)
    return { items: rows.map(formatGlossaryRow) }
  }

  upsertGlossaryTerm (input) {
    this.assertOpen()
    assertExactKeys(input, ['termId', 'sourceTerm', 'targetTerm', 'note'], 'INVALID_GLOSSARY_TERM')
    let termId
    if (input.termId === undefined || input.termId === null) {
      termId = `term-${crypto.randomUUID()}`
    } else if (typeof input.termId === 'string' && input.termId.length >= 1 && input.termId.length <= 160) {
      termId = input.termId
    } else {
      throw new StorageError('INVALID_GLOSSARY_TERM')
    }
    if (typeof input.sourceTerm !== 'string' || typeof input.targetTerm !== 'string') {
      throw new StorageError('INVALID_GLOSSARY_TERM')
    }
    const sourceTerm = input.sourceTerm.trim()
    const targetTerm = input.targetTerm.trim()
    if (sourceTerm.length < 1 || sourceTerm.length > 200 ||
        targetTerm.length < 1 || targetTerm.length > 200) {
      throw new StorageError('INVALID_GLOSSARY_TERM')
    }
    let note = null
    if (input.note !== undefined && input.note !== null) {
      if (typeof input.note !== 'string' || input.note.length > 500) {
        throw new StorageError('INVALID_GLOSSARY_TERM')
      }
      const trimmed = input.note.trim()
      note = trimmed.length > 0 ? trimmed : null
    }

    const nowMs = integerTimestamp(this.now(), 'STORAGE_COMMAND_FAILED')
    const database = this.database
    database.exec('BEGIN IMMEDIATE')
    try {
      const existing = database.prepare(
        'SELECT term_id, created_at FROM glossary_terms WHERE term_id = ?'
      ).get(termId)
      if (existing) {
        const updatedAt = Math.max(Number(existing.created_at), nowMs)
        database.prepare(`
          UPDATE glossary_terms
          SET source_term = ?, target_term = ?, note = ?, updated_at = ?
          WHERE term_id = ?
        `).run(sourceTerm, targetTerm, note, updatedAt, termId)
      } else {
        database.prepare(`
          INSERT INTO glossary_terms(term_id, source_term, target_term, note, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(termId, sourceTerm, targetTerm, note, nowMs, nowMs)
      }
      const term = formatGlossaryRow(
        database.prepare('SELECT * FROM glossary_terms WHERE term_id = ?').get(termId)
      )
      database.exec('COMMIT')
      return { status: 'committed', term }
    } catch (error) {
      rollbackQuietly(database)
      throw error
    }
  }

  deleteGlossaryTerm (input) {
    this.assertOpen()
    assertExactKeys(input, ['termId'], 'INVALID_GLOSSARY_TERM')
    if (typeof input.termId !== 'string' || input.termId.length < 1 || input.termId.length > 160) {
      throw new StorageError('INVALID_GLOSSARY_TERM')
    }
    const database = this.database
    database.exec('BEGIN IMMEDIATE')
    try {
      const result = database.prepare('DELETE FROM glossary_terms WHERE term_id = ?').run(input.termId)
      if (Number(result.changes) === 0) throw new StorageError('GLOSSARY_TERM_NOT_FOUND')
      database.exec('COMMIT')
      return { status: 'committed', termId: input.termId }
    } catch (error) {
      rollbackQuietly(database)
      throw error
    }
  }

  getStats () {
    this.assertOpen()
    return {
      sessions: Number(scalar(this.database, 'SELECT COUNT(*) FROM sessions WHERE deleted_at IS NULL')),
      activeSessions: Number(scalar(this.database, "SELECT COUNT(*) FROM sessions WHERE state = 'active' AND deleted_at IS NULL")),
      captionEvents: Number(scalar(this.database, 'SELECT COUNT(*) FROM caption_events')),
      segments: Number(scalar(this.database, 'SELECT COUNT(*) FROM segments')),
      legacyImports: Number(scalar(this.database, 'SELECT COUNT(*) FROM legacy_imports')),
      journalMode: String(scalar(this.database, 'PRAGMA journal_mode')).toLowerCase(),
      integrity: String(scalar(this.database, 'PRAGMA integrity_check'))
    }
  }

  close () {
    if (this.closed) return
    this.closed = true
    try { this.database.prepare('PRAGMA wal_checkpoint(TRUNCATE)').all() } catch { /* best effort */ }
    this.database.close()
  }
}

module.exports = {
  CAPTION_EVENT_KEYS,
  CAPTION_SOURCE_IDS,
  LEGACY_SESSION_KEYS,
  MODE_BY_SOURCE,
  PERSISTED_CAPTION_KINDS,
  REFINEMENT_FAULT_CODES,
  SPEAKER_BY_SOURCE,
  SqliteSubtitleStore,
  legacyImport,
  persistedEvent,
  sameEvent
}
