'use strict'

// @ts-check

const { runDatabaseQualification } = require('./qualification')
const { MIGRATIONS } = require('./schema')
const { SqliteSubtitleStore } = require('./subtitle-store')
const {
  OPERATIONS,
  LEGACY_IMPORT_KEYS,
  PROTOCOL_VERSION,
  StorageError,
  assertExactKeys,
  assertIdempotencyKey,
  assertRequestEnvelope,
  makeCaptionEventId,
  makeCloseSessionKey,
  makeLegacyImportKey,
  makeOpenSessionKey,
  makeRefinementFaultKey,
  makeRecognitionStatusKey,
  publicError
} = require('./protocol')

class StorageWorkerService {
  constructor (options = {}) {
    this.storeFactory = options.storeFactory || ((storeOptions) => {
      return new SqliteSubtitleStore({ ...storeOptions, migrations: MIGRATIONS })
    })
    this.store = null
    this.shuttingDown = false
  }

  requireStore () {
    if (!this.store) throw new StorageError('NOT_INITIALIZED')
    return this.store
  }

  execute (request) {
    const { operation, payload, idempotencyKey } = request
    if (this.shuttingDown) throw new StorageError('SHUTTING_DOWN')
    if (operation === OPERATIONS.DB0_QUALIFY) {
      assertExactKeys(payload, ['databasePath'])
      if (this.store) throw new StorageError('ALREADY_INITIALIZED')
      return runDatabaseQualification(payload.databasePath)
    }
    if (operation === OPERATIONS.INITIALIZE) {
      assertExactKeys(payload, ['databasePath'])
      if (this.store) throw new StorageError('ALREADY_INITIALIZED')
      this.store = this.storeFactory({ databasePath: payload.databasePath })
      return { initialized: true }
    }
    if (operation === OPERATIONS.OPEN_SESSION) {
      assertExactKeys(payload, ['sessionId', 'sourceId', 'startedAt', 'refinementEnabled', 'recognition', 'title'])
      assertIdempotencyKey(idempotencyKey, makeOpenSessionKey(payload.sessionId))
      return this.requireStore().openSession(payload)
    }
    if (operation === OPERATIONS.RECORD_RECOGNITION_STATUS) {
      assertExactKeys(payload, ['sessionId', 'actualProvider', 'fallbackCode', 'fallbackAtMs', 'faultCode', 'faultAtMs'])
      assertIdempotencyKey(idempotencyKey, makeRecognitionStatusKey(payload))
      return this.requireStore().recordRecognitionStatus(payload)
    }
    if (operation === OPERATIONS.RECORD_REFINEMENT_FAULT) {
      assertExactKeys(payload, ['sessionId', 'faultCode', 'faultAtMs'])
      assertIdempotencyKey(idempotencyKey, makeRefinementFaultKey(payload.sessionId, payload.faultCode))
      return this.requireStore().recordRefinementFault(payload)
    }
    if (operation === OPERATIONS.APPEND_CAPTION) {
      assertExactKeys(payload, ['event'])
      assertIdempotencyKey(idempotencyKey, makeCaptionEventId(payload.event || {}))
      return this.requireStore().appendCaption(payload.event)
    }
    if (operation === OPERATIONS.CLOSE_SESSION) {
      assertExactKeys(payload, ['sessionId', 'sourceId', 'endedAt', 'state'])
      assertIdempotencyKey(idempotencyKey, makeCloseSessionKey(payload.sessionId))
      return this.requireStore().closeSession(payload)
    }
    if (operation === OPERATIONS.RECOVER_STALE_SESSIONS) {
      assertExactKeys(payload, ['recoveredAt'])
      return this.requireStore().recoverStaleSessions(payload)
    }
    if (operation === OPERATIONS.IMPORT_LEGACY_JSONL) {
      assertExactKeys(payload, LEGACY_IMPORT_KEYS)
      assertIdempotencyKey(idempotencyKey, makeLegacyImportKey(payload.sourceSha256))
      return this.requireStore().importLegacyJsonl(payload)
    }
    if (operation === OPERATIONS.MIGRATE_LEGACY_DATABASE) {
      assertExactKeys(payload, ['legacyDatabasePath'])
      return this.requireStore().migrateLegacyDatabase(payload)
    }
    if (operation === OPERATIONS.GET_SESSION) {
      assertExactKeys(payload, ['sessionId'])
      return this.requireStore().getSessionTranscript(payload)
    }
    if (operation === OPERATIONS.GET_SESSION_PAGE) {
      assertExactKeys(payload, ['sessionId', 'limit', 'cursor'])
      return this.requireStore().getSessionPage(payload)
    }
    if (operation === OPERATIONS.LIST_SESSIONS) {
      assertExactKeys(payload, ['limit', 'cursor', 'includeActive', 'query', 'tag', 'hasSummary'])
      return this.requireStore().listSessions(payload)
    }
    if (operation === OPERATIONS.SEARCH_SEGMENTS) {
      assertExactKeys(payload, ['query', 'sessionId', 'limit', 'cursor'])
      return this.requireStore().searchSegments(payload)
    }
    if (operation === OPERATIONS.UPDATE_SESSION_META) {
      assertExactKeys(payload, ['sessionId', 'title', 'tags'])
      return this.requireStore().updateSessionMeta(payload)
    }
    if (operation === OPERATIONS.DELETE_SESSION) {
      assertExactKeys(payload, ['sessionId', 'deletedAt'])
      return this.requireStore().deleteSession(payload)
    }
    if (operation === OPERATIONS.SAVE_SESSION_SUMMARY) {
      assertExactKeys(payload, [
        'sessionId', 'summaryMarkdown', 'keyPoints', 'actionItems',
        'modelLabel', 'coveredEventOrder', 'updatedAt', 'title', 'tags'
      ])
      return this.requireStore().saveSessionSummary(payload)
    }
    if (operation === OPERATIONS.GET_SESSION_SUMMARY) {
      assertExactKeys(payload, ['sessionId'])
      return this.requireStore().getSessionSummary(payload)
    }
    if (operation === OPERATIONS.LIST_GLOSSARY_TERMS) {
      assertExactKeys(payload, ['query'])
      return this.requireStore().listGlossaryTerms(payload)
    }
    if (operation === OPERATIONS.UPSERT_GLOSSARY_TERM) {
      assertExactKeys(payload, ['termId', 'sourceTerm', 'targetTerm', 'note'])
      return this.requireStore().upsertGlossaryTerm(payload)
    }
    if (operation === OPERATIONS.DELETE_GLOSSARY_TERM) {
      assertExactKeys(payload, ['termId'])
      return this.requireStore().deleteGlossaryTerm(payload)
    }
    if (operation === OPERATIONS.GET_STATS) {
      assertExactKeys(payload, [])
      return this.requireStore().getStats()
    }
    if (operation === OPERATIONS.SHUTDOWN) {
      assertExactKeys(payload, [])
      if (this.store) {
        this.store.close()
        this.store = null
      }
      this.shuttingDown = true
      return { stopped: true }
    }
    throw new StorageError('UNSUPPORTED_OPERATION')
  }

  handle (message) {
    let requestId = typeof message?.requestId === 'string' && message.requestId.length <= 128
      ? message.requestId
      : ''
    try {
      const request = assertRequestEnvelope(message)
      requestId = request.requestId
      const result = this.execute(request)
      const success = (value) => ({
        version: PROTOCOL_VERSION,
        type: 'storage:response',
        requestId,
        ok: true,
        result: value
      })
      if (result && typeof result.then === 'function') {
        return Promise.resolve(result).then(success, (error) => ({
          version: PROTOCOL_VERSION,
          type: 'storage:response',
          requestId,
          ok: false,
          error: publicError(error)
        }))
      }
      return success(result)
    } catch (error) {
      return {
        version: PROTOCOL_VERSION,
        type: 'storage:response',
        requestId,
        ok: false,
        error: publicError(error)
      }
    }
  }
}

module.exports = { StorageWorkerService }
