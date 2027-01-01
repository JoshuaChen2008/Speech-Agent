'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')

const { SqliteSubtitleStore } = require('../../src/runtime/storage-worker/subtitle-store')
const { MIGRATIONS, checksum } = require('../../src/runtime/storage-worker/schema')
const { NLS_PARAMETERS, assertRecognitionBinding, dashscopeParametersFor } = require('../../src/contracts/recognition')

test('recognition facts preserve a frozen strategy and first failure across retry and restart', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'recognition-session-'))
  const databasePath = path.join(directory, 'speech-agent-v2.sqlite')
  let store = new SqliteSubtitleStore({ databasePath })
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }) })

  const recognition = {
    strategy: 'local-only',
    provider: 'local',
    region: null,
    configRevision: 0,
    projectRef: null,
    modelLabel: '',
    parameters: null
  }
  const opened = { sessionId: 'local', sourceId: 'mic', startedAt: 1, recognition }
  assert.equal(store.openSession(opened).status, 'committed')
  assert.deepEqual(store.getSessionTranscript({ sessionId: 'local' }).recognition.binding, recognition)
  assert.equal(store.openSession(opened).status, 'already_processed')
  assert.throws(() => store.openSession({ ...opened, recognition: { ...recognition, configRevision: 1 } }))

  const status = {
    sessionId: 'local',
    actualProvider: 'local',
    fallbackCode: null,
    fallbackAtMs: null,
    faultCode: 'RECOGNITION_BUFFER_LIMIT',
    faultAtMs: 20
  }
  assert.equal(store.recordRecognitionStatus(status).status, 'committed')
  assert.equal(store.recordRecognitionStatus(status).status, 'already_processed')
  store.recordRecognitionStatus({ ...status, faultCode: null, faultAtMs: null })
  store.closeSession({ sessionId: 'local', sourceId: 'mic', endedAt: 50, state: 'closed' })
  store.close()

  store = new SqliteSubtitleStore({ databasePath })
  const page = store.getSessionPage({ sessionId: 'local', limit: 10, cursor: null })
  assert.equal(page.recognition.faultCode, 'RECOGNITION_BUFFER_LIMIT')
  assert.equal(page.recognition.faultAtMs, 20)

  store.openSession({ sessionId: 'legacy', sourceId: 'mic', startedAt: 60 })
  assert.equal(store.getSessionTranscript({ sessionId: 'legacy' }).recognition.resultStatus, 'not_recorded')
  assert.throws(() => store.recordRecognitionStatus({ ...status, sessionId: 'legacy' }))

  store.closeSession({ sessionId: 'legacy', sourceId: 'mic', endedAt: 70, state: 'closed' })
  store.deleteSession({ sessionId: 'local', deletedAt: 80 })
  assert.throws(() => store.getSessionTranscript({ sessionId: 'local' }), (error) => error.code === 'SESSION_NOT_FOUND')
})

test('failed v1 migration rolls back cleanly without creating partial tables', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'recognition-migration-'))
  const databasePath = path.join(directory, 'speech-agent-v2.sqlite')

  const badSql = MIGRATIONS[0].sql + '\nINVALID SQL;'
  assert.throws(() => new SqliteSubtitleStore({
    databasePath,
    migrations: [{ version: 1, sql: badSql, checksum: checksum(badSql) }]
  }))

  const clean = new SqliteSubtitleStore({ databasePath })
  t.after(() => {
    clean.close()
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 })
  })
  assert.equal(Number(clean.database.prepare('PRAGMA user_version').get().user_version), 1)
  assert.equal(clean.database.prepare('SELECT max(version) AS v FROM schema_migrations').get().v, 1)
})

test('rejects secret fields, malformed bindings and reverse fallback without partial writes', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'recognition-validation-'))
  const store = new SqliteSubtitleStore({ databasePath: path.join(directory, 'speech-agent-v2.sqlite') })
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }) })

  const recognition = {
    strategy: 'cloud-primary',
    provider: 'nls',
    region: 'cn-shanghai',
    configRevision: 1,
    projectRef: 'a'.repeat(64),
    modelLabel: '项目说明',
    parameters: NLS_PARAMETERS
  }
  const opened = { sessionId: 'cloud', sourceId: 'mic', startedAt: 1, recognition }
  for (const binding of [
    { ...recognition, appKey: 'forbidden' },
    { ...recognition, projectRef: 'unhashed-project' },
    { ...recognition, parameters: { ...NLS_PARAMETERS, model: 'forbidden' } },
    { ...recognition, parameters: { ...NLS_PARAMETERS, sample_rate: 8000 } }
  ]) {
    assert.throws(() => store.openSession({ ...opened, recognition: binding }))
    assert.equal(store.getStats().sessions, 0)
  }
  assert.throws(() => store.openSession({ ...opened, refinementEnabled: true }))
  store.openSession(opened)

  const status = {
    sessionId: 'cloud',
    actualProvider: 'local',
    fallbackCode: 'NLS_CONNECTION_CLOSED',
    fallbackAtMs: 5,
    faultCode: null,
    faultAtMs: null
  }
  assert.throws(() => store.recordRecognitionStatus({ ...status, samples: [] }))
  assert.throws(() => store.recordRecognitionStatus({ ...status, fallbackAtMs: null }))
  store.recordRecognitionStatus(status)
  assert.throws(() => store.recordRecognitionStatus({
    ...status, actualProvider: 'nls', fallbackCode: null, fallbackAtMs: null
  }))
  const persisted = store.getSessionTranscript({ sessionId: 'cloud' }).recognition
  assert.equal(persisted.actualProvider, 'local')
  assert.equal(persisted.fallbackAtMs, 5)
})

test('DashScope binding persists cleanly without SQLite schema changes and rejects cross-cloud status', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'recognition-dashscope-'))
  const databasePath = path.join(directory, 'speech-agent-v2.sqlite')
  let store = new SqliteSubtitleStore({ databasePath })
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }) })

  const paraformerBinding = {
    strategy: 'cloud-primary',
    provider: 'dashscope',
    region: 'cn-beijing',
    configRevision: 3,
    projectRef: null,
    modelLabel: 'paraformer-realtime-v2',
    parameters: dashscopeParametersFor('paraformer-realtime-v2', 'hotword-table-1')
  }
  const funAsrBinding = {
    strategy: 'cloud-primary',
    provider: 'dashscope',
    region: 'cn-beijing',
    configRevision: 4,
    projectRef: null,
    modelLabel: 'fun-asr-realtime',
    parameters: dashscopeParametersFor('fun-asr-realtime')
  }
  assert.equal(store.openSession({ sessionId: 'ds-1', sourceId: 'dual', startedAt: 10, recognition: paraformerBinding }).status, 'committed')

  // Reject cross-cloud provider status (dashscope session cannot claim actualProvider: 'nls')
  assert.throws(() => store.recordRecognitionStatus({
    sessionId: 'ds-1',
    actualProvider: 'nls',
    fallbackCode: null,
    fallbackAtMs: null,
    faultCode: null,
    faultAtMs: null
  }))

  store.recordRecognitionStatus({
    sessionId: 'ds-1',
    actualProvider: 'local',
    fallbackCode: 'DASHSCOPE_CONNECTION_CLOSED',
    fallbackAtMs: 420,
    faultCode: null,
    faultAtMs: null
  })
  store.closeSession({ sessionId: 'ds-1', sourceId: 'dual', endedAt: 1000, state: 'closed' })

  assert.equal(store.openSession({ sessionId: 'ds-2', sourceId: 'mic', startedAt: 1020, recognition: funAsrBinding }).status, 'committed')
  store.closeSession({ sessionId: 'ds-2', sourceId: 'mic', endedAt: 2000, state: 'closed' })
  store.close()

  store = new SqliteSubtitleStore({ databasePath })
  const ds1 = store.getSessionTranscript({ sessionId: 'ds-1' }).recognition
  assert.equal(ds1.binding.provider, 'dashscope')
  assert.equal(ds1.binding.parameters.vocabulary_id, 'hotword-table-1')
  assert.equal(ds1.actualProvider, 'local')
  assert.equal(ds1.fallbackCode, 'DASHSCOPE_CONNECTION_CLOSED')

  const ds2 = store.getSessionTranscript({ sessionId: 'ds-2' }).recognition
  assert.equal(ds2.binding.modelLabel, 'fun-asr-realtime')
  assert.equal(Object.hasOwn(ds2.binding.parameters, 'language_hints'), false)
  assert.equal(ds2.actualProvider, 'dashscope')

  // Custom / Qwen models (both Inference and Realtime protocols) persist with zero schema changes
  const qwen31Binding = {
    strategy: 'cloud-primary',
    provider: 'dashscope',
    region: 'cn-beijing',
    configRevision: 5,
    projectRef: null,
    modelLabel: 'qwen-audio-3.1-asr-flash-streaming',
    parameters: dashscopeParametersFor('qwen-audio-3.1-asr-flash-streaming', 'vocab-q31')
  }
  const qwen3RtBinding = {
    strategy: 'cloud-primary',
    provider: 'dashscope',
    region: 'cn-beijing',
    configRevision: 6,
    projectRef: null,
    modelLabel: 'qwen3-asr-flash-realtime',
    parameters: dashscopeParametersFor('qwen3-asr-flash-realtime')
  }
  const forcedInfBinding = {
    strategy: 'cloud-primary',
    provider: 'dashscope',
    region: 'cn-beijing',
    configRevision: 7,
    projectRef: null,
    modelLabel: 'qwen3-asr-flash-realtime',
    parameters: dashscopeParametersFor('qwen3-asr-flash-realtime', '', 'inference')
  }
  assert.equal(store.openSession({ sessionId: 'ds-q31', sourceId: 'mic', startedAt: 2100, recognition: qwen31Binding }).status, 'committed')
  store.closeSession({ sessionId: 'ds-q31', sourceId: 'mic', endedAt: 2200, state: 'closed' })
  assert.equal(store.openSession({ sessionId: 'ds-q3rt', sourceId: 'dual', startedAt: 2300, recognition: qwen3RtBinding }).status, 'committed')
  store.closeSession({ sessionId: 'ds-q3rt', sourceId: 'dual', endedAt: 2400, state: 'closed' })
  assert.equal(store.openSession({ sessionId: 'ds-forced', sourceId: 'mic', startedAt: 2500, recognition: forcedInfBinding }).status, 'committed')
  store.closeSession({ sessionId: 'ds-forced', sourceId: 'mic', endedAt: 2600, state: 'closed' })
  store.close()

  store = new SqliteSubtitleStore({ databasePath })
  assert.equal(store.getSessionTranscript({ sessionId: 'ds-q31' }).recognition.binding.modelLabel, 'qwen-audio-3.1-asr-flash-streaming')
  const rtLoaded = store.getSessionTranscript({ sessionId: 'ds-q3rt' }).recognition
  assert.equal(rtLoaded.binding.modelLabel, 'qwen3-asr-flash-realtime')
  assert.equal(rtLoaded.binding.parameters.protocol, 'realtime')
  const forcedLoaded = store.getSessionTranscript({ sessionId: 'ds-forced' }).recognition
  assert.equal(forcedLoaded.binding.parameters.protocol, 'inference')

  // Historical read accepts an older inference record lacking the internal protocol discriminator,
  // while live write validation (historical=false) remains strict.
  const legacyNoProtocolBinding = {
    strategy: 'cloud-primary',
    provider: 'dashscope',
    region: 'cn-beijing',
    configRevision: 8,
    projectRef: null,
    modelLabel: 'qwen3-asr-flash-realtime',
    parameters: { format: 'pcm', sample_rate: 16000, heartbeat: true }
  }
  assert.throws(() => assertRecognitionBinding(legacyNoProtocolBinding, false))
  assert.doesNotThrow(() => assertRecognitionBinding(legacyNoProtocolBinding, true))
})
