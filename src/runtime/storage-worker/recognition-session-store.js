'use strict'

// @ts-check

const {
  assertRecognitionBinding,
  assertRecognitionMetadata,
  assertRecognitionStatus,
  unknownRecognition
} = require('../../contracts/recognition')
const { StorageError } = require('./protocol')

function canonicalBinding (binding) {
  try { assertRecognitionBinding(binding) } catch { throw new StorageError('INVALID_RECOGNITION_STATUS') }
  const { strategy, provider, region, configRevision, projectRef, modelLabel, parameters } = binding
  return {
    strategy,
    provider,
    region,
    configRevision,
    projectRef,
    modelLabel,
    parameters: parameters === null
      ? null
      : Object.fromEntries(Object.keys(parameters).sort().map((key) => [key, parameters[key]]))
  }
}

function canonicalRecognitionJson (binding) {
  if (binding === undefined) return null
  const normalizedBinding = canonicalBinding(binding)
  const record = assertRecognitionMetadata({
    resultStatus: 'known',
    binding: normalizedBinding,
    actualProvider: normalizedBinding.provider,
    fallbackCode: null,
    fallbackAtMs: null,
    faultCode: null,
    faultAtMs: null
  })
  return JSON.stringify(record)
}

function recognitionMetadata (database, sessionId) {
  const row = database.prepare(
    'SELECT recognition_json FROM sessions WHERE session_id = ? AND deleted_at IS NULL'
  ).get(sessionId)
  if (!row || row.recognition_json === null) return unknownRecognition()
  return assertRecognitionMetadata(JSON.parse(row.recognition_json))
}

function recordRecognitionStatus (database, input) {
  try { assertRecognitionStatus(input) } catch { throw new StorageError('INVALID_RECOGNITION_STATUS') }
  const session = database.prepare(
    'SELECT state, recognition_json, deleted_at FROM sessions WHERE session_id = ?'
  ).get(input.sessionId)
  if (!session || session.deleted_at !== null) throw new StorageError('SESSION_NOT_FOUND')
  if (session.recognition_json === null) throw new StorageError('RECOGNITION_RESULT_UNAVAILABLE')
  const current = assertRecognitionMetadata(JSON.parse(session.recognition_json))
  const next = {
    ...current,
    actualProvider: input.actualProvider,
    fallbackCode: current.fallbackCode ?? input.fallbackCode,
    fallbackAtMs: current.fallbackAtMs ?? input.fallbackAtMs,
    faultCode: current.faultCode ?? input.faultCode,
    faultAtMs: current.faultAtMs ?? input.faultAtMs
  }
  try { assertRecognitionMetadata(next) } catch { throw new StorageError('INVALID_RECOGNITION_STATUS') }
  if (JSON.stringify(current) === JSON.stringify(next)) {
    return { status: 'already_processed', sessionId: input.sessionId }
  }
  if (session.state !== 'active') throw new StorageError('SESSION_NOT_ACTIVE')
  database.prepare('UPDATE sessions SET recognition_json = ? WHERE session_id = ?')
    .run(JSON.stringify(next), input.sessionId)
  return { status: 'committed', sessionId: input.sessionId }
}

module.exports = {
  canonicalBinding,
  canonicalRecognitionJson,
  recognitionMetadata,
  recordRecognitionStatus
}
