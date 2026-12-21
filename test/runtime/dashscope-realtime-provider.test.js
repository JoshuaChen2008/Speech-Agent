'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { DashScopeRealtimeProvider, ENDPOINT } = require('../../src/runtime/recognition/dashscope-realtime-provider')
const { dashscopeParametersFor } = require('../../src/contracts/recognition')

function mockWs (behavior = {}) {
  const sockets = []
  class Socket extends EventEmitter {
    constructor (url, options) {
      super()
      this.url = url
      this.options = options
      this.sent = []
      this.pings = 0
      this.bufferedAmount = 0
      sockets.push(this)
      setImmediate(() => {
        if (behavior.unexpectedStatus) {
          this.emit('unexpected-response', { destroy () {} }, { statusCode: behavior.unexpectedStatus, resume () {} })
          return
        }
        this.emit('open')
      })
    }

    send (data, options, cb) {
      if (typeof options === 'function') cb = options
      this.sent.push(typeof data === 'string' ? JSON.parse(data) : Buffer.from(data))
      if (typeof data === 'string') {
        const msg = JSON.parse(data)
        this.taskId = msg.header.task_id
        if (msg.header.action === 'run-task' && behavior.autoStart !== false) {
          setImmediate(() => this.serverEvent('task-started'))
        } else if (msg.header.action === 'finish-task' && behavior.autoFinish !== false) {
          setImmediate(() => this.serverEvent('task-finished'))
        }
      }
      cb?.()
    }

    serverEvent (event, extraHeader = {}, payload = {}) {
      this.emit('message', Buffer.from(JSON.stringify({
        header: { task_id: this.taskId, event, ...extraHeader },
        payload
      })), false)
    }

    ping () {
      this.pings++
      if (behavior.pong !== false) setImmediate(() => this.emit('pong'))
    }

    close () { this.closed = true; this.emit('close') }
    terminate () { this.terminated = true; this.close() }
  }
  return { Socket, sockets }
}

test('DashScopeRealtimeProvider authenticates with Bearer header, wipes apiKey immediately, and streams run-task/result-generated/finish-task', async () => {
  const { Socket, sockets } = mockWs()
  const results = []
  const params = dashscopeParametersFor('paraformer-realtime-v2', 'vocab-zh-01')
  const provider = new DashScopeRealtimeProvider({
    apiKey: 'sk-synthetic-secret-key',
    model: 'paraformer-realtime-v2',
    parameters: params,
    WebSocket: Socket,
    onResult: r => results.push(r)
  })
  await provider.open()
  assert.equal(provider.apiKey, null, 'apiKey must be wiped immediately after opening socket')
  assert.equal(sockets[0].url, ENDPOINT)
  assert.equal(sockets[0].options.headers.Authorization, 'Bearer sk-synthetic-secret-key')
  assert.equal(sockets[0].options.followRedirects, false)
  assert.equal(sockets[0].options.perMessageDeflate, false)
  assert.equal(sockets[0].sent[0].header.action, 'run-task')
  assert.equal(sockets[0].sent[0].payload.model, 'paraformer-realtime-v2')
  assert.deepEqual(sockets[0].sent[0].payload.parameters, params)

  // Write 200ms of PCM (6400 bytes -> 2 frames of 3200 bytes)
  const pcm = new Uint8Array(3200)
  await provider.writeAudio(pcm)
  await provider.writeAudio(pcm)

  // Heartbeat frame must be silently ignored
  sockets[0].serverEvent('result-generated', {}, { output: { sentence: { heartbeat: true } } })
  // Empty placeholder without active sentence must be ignored
  sockets[0].serverEvent('result-generated', {}, { output: { sentence: { sentence_id: 0, text: '', begin_time: 0, end_time: null } } })
  assert.equal(results.length, 0)

  // 0-based sentence_id maps to 1-based index; partial with end_time: null stays null
  sockets[0].serverEvent('result-generated', {}, {
    output: { sentence: { sentence_id: 0, text: '你好', begin_time: 0, end_time: null, sentence_end: false } }
  })
  // Final sentence with explicit begin_time / end_time
  sockets[0].serverEvent('result-generated', {}, {
    output: { sentence: { sentence_id: 0, text: '你好世界。', begin_time: 0, end_time: 180, sentence_end: true } }
  })

  assert.deepEqual(results, [
    { kind: 'begin', index: 1, beginMs: 0, timeMs: 0, text: '' },
    { kind: 'partial', index: 1, beginMs: 0, timeMs: null, text: '你好' },
    { kind: 'final', index: 1, beginMs: 0, timeMs: 180, text: '你好世界。' }
  ])

  await provider.finishInput()
  assert.deepEqual(sockets[0].sent.at(-1), {
    header: { action: 'finish-task', task_id: provider.taskId, streaming: 'duplex' }, payload: { input: {} }
  })
  assert.equal(sockets[0].closed, true)
})

test('DashScopeRealtimeProvider supports omitted sentence_id with monotonic local counter and word-level timing fallback', async () => {
  const { Socket, sockets } = mockWs()
  const results = []
  const provider = new DashScopeRealtimeProvider({
    apiKey: 'sk-test',
    model: 'fun-asr-realtime',
    parameters: dashscopeParametersFor('fun-asr-realtime'),
    WebSocket: Socket,
    onResult: r => results.push(r)
  })
  await provider.open()
  await provider.writeAudio(new Uint8Array(3200))
  await provider.writeAudio(new Uint8Array(3200))

  sockets[0].serverEvent('result-generated', {}, {
    output: {
      sentence: {
        text: '第一句',
        sentence_end: true,
        words: [{ begin_time: 10, end_time: 50 }, { begin_time: 50, end_time: 90 }]
      }
    }
  })
  sockets[0].serverEvent('result-generated', {}, {
    output: {
      sentence: {
        text: '第二句',
        begin_time: 100,
        end_time: 190,
        sentence_end: true
      }
    }
  })

  assert.deepEqual(results, [
    { kind: 'begin', index: 1, beginMs: 10, timeMs: 10, text: '' },
    { kind: 'final', index: 1, beginMs: 10, timeMs: 90, text: '第一句' },
    { kind: 'begin', index: 2, beginMs: 100, timeMs: 100, text: '' },
    { kind: 'final', index: 2, beginMs: 100, timeMs: 190, text: '第二句' }
  ])
  await provider.finishInput()
})

test('DashScopeRealtimeProvider fails closed when final sentence lacks end_time (never fabricates from sentMs)', async () => {
  const { Socket, sockets } = mockWs()
  const faults = []
  const provider = new DashScopeRealtimeProvider({
    apiKey: 'sk-test',
    model: 'paraformer-realtime-v2',
    parameters: dashscopeParametersFor('paraformer-realtime-v2'),
    WebSocket: Socket,
    onFault: error => faults.push(error.code)
  })
  await provider.open()
  await provider.writeAudio(new Uint8Array(3200))

  sockets[0].serverEvent('result-generated', {}, {
    output: { sentence: { sentence_id: 0, text: '缺少结束时间', begin_time: 0, end_time: null, sentence_end: true } }
  })
  assert.deepEqual(faults, ['DASHSCOPE_INVALID_RESPONSE'])
})

test('DashScopeRealtimeProvider maps task-failed and HTTP unexpected-response status codes accurately', async () => {
  for (const [status, expected] of [
    [401, 'DASHSCOPE_AUTH_FAILED'],
    [403, 'DASHSCOPE_AUTH_FAILED'],
    [429, 'DASHSCOPE_QUOTA_EXCEEDED'],
    [502, 'DASHSCOPE_CONNECTION_FAILED']
  ]) {
    const { Socket } = mockWs({ unexpectedStatus: status })
    const provider = new DashScopeRealtimeProvider({
      apiKey: 'sk-test',
      model: 'paraformer-realtime-v2',
      parameters: dashscopeParametersFor('paraformer-realtime-v2'),
      WebSocket: Socket
    })
    await assert.rejects(provider.open(), { code: expected })
  }

  for (const [header, expected] of [
    [{ error_code: 'InvalidApiKey', error_message: 'Unauthorized' }, 'DASHSCOPE_AUTH_FAILED'],
    [{ error_code: 'ModelNotFound', error_message: 'Unsupported model' }, 'DASHSCOPE_MODEL_INVALID'],
    [{ error_code: 'Throttling.RateQuota', error_message: '429 rate limit' }, 'DASHSCOPE_QUOTA_EXCEEDED'],
    [{ error_code: 'InternalError', error_message: 'server hiccup' }, 'DASHSCOPE_SERVICE_FAILED']
  ]) {
    const { Socket, sockets } = mockWs({ autoStart: false })
    const provider = new DashScopeRealtimeProvider({
      apiKey: 'sk-test',
      model: 'paraformer-realtime-v2',
      parameters: dashscopeParametersFor('paraformer-realtime-v2'),
      WebSocket: Socket
    })
    const opening = provider.open()
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    sockets[0].serverEvent('task-failed', header)
    await assert.rejects(opening, { code: expected })
  }
})

test('DashScopeRealtimeProvider enforces buffer limit, timeouts, heartbeat and abort cleanup', { timeout: 5000 }, async () => {
  // Constructor validation
  assert.throws(() => new DashScopeRealtimeProvider({ apiKey: '', model: 'paraformer-realtime-v2', parameters: {} }), { code: 'DASHSCOPE_CONFIGURATION_REQUIRED' })
  assert.throws(() => new DashScopeRealtimeProvider({ apiKey: 'sk-a\nb', model: 'paraformer-realtime-v2', parameters: {} }), { code: 'DASHSCOPE_CONFIGURATION_REQUIRED' })
  assert.throws(() => new DashScopeRealtimeProvider({ apiKey: 'sk-a', model: 'unknown-model', parameters: {} }), { code: 'DASHSCOPE_MODEL_INVALID' })

  // Start timeout
  const { Socket: SlowStart } = mockWs({ autoStart: false })
  const slow = new DashScopeRealtimeProvider({
    apiKey: 'sk-test',
    model: 'paraformer-realtime-v2',
    parameters: dashscopeParametersFor('paraformer-realtime-v2'),
    WebSocket: SlowStart,
    timeoutMs: 30
  })
  await assert.rejects(slow.open(), { code: 'DASHSCOPE_START_TIMEOUT' })

  // Buffer ceiling
  const { Socket, sockets } = mockWs()
  const faults = []
  const provider = new DashScopeRealtimeProvider({
    apiKey: 'sk-test',
    model: 'paraformer-realtime-v2',
    parameters: dashscopeParametersFor('paraformer-realtime-v2'),
    WebSocket: Socket,
    onFault: error => faults.push(error.code)
  })
  await provider.open()
  sockets[0].bufferedAmount = 63000
  await assert.rejects(provider.writeAudio(new Uint8Array(3200)), { code: 'DASHSCOPE_BUFFER_EXCEEDED' })
  assert.deepEqual(faults, ['DASHSCOPE_BUFFER_EXCEEDED'])

  // Heartbeat timeout
  const { Socket: DeadPong } = mockWs({ pong: false })
  const hbFaults = []
  const { promise: missed, resolve: onMiss } = Promise.withResolvers()
  const hbProvider = new DashScopeRealtimeProvider({
    apiKey: 'sk-test',
    model: 'paraformer-realtime-v2',
    parameters: dashscopeParametersFor('paraformer-realtime-v2'),
    WebSocket: DeadPong,
    heartbeatMs: 15,
    onFault: error => { hbFaults.push(error.code); onMiss() }
  })
  await hbProvider.open()
  await missed
  assert.equal(hbProvider.heartbeat, null)
  assert.equal(hbProvider.misses, 2)
  assert.deepEqual(hbFaults, ['DASHSCOPE_HEARTBEAT_TIMEOUT'])
  hbProvider.abort()
})

test('DashScopeRealtimeProvider clamps harmless inter-sentence begin_time overlap without triggering RECOGNITION_AUDIO_GAP or DASHSCOPE_INVALID_RESPONSE', async () => {
  const { RecognitionSessionRouter } = require('../../src/runtime/recognition/recognition-session-router')
  const { CloudAudioBuffer } = require('../../src/runtime/recognition/cloud-audio-buffer')
  const { Socket, sockets } = mockWs()

  const events = []
  const faults = []
  let buffer
  const router = new RecognitionSessionRouter({
    sessionId: 'overlap-session',
    sourceId: 'loopback',
    cloudProvider: 'dashscope',
    emit: event => { events.push(event); return true },
    control: msg => {
      if (msg.type === 'begin') buffer.begin(msg.sample)
      else if (msg.type === 'commit') buffer.commit(msg.sample)
    },
    status: () => {}
  })
  let clockMs = 0
  let pendingWrite = Promise.resolve()
  const provider = new DashScopeRealtimeProvider({
    apiKey: 'sk-overlap-test',
    model: 'paraformer-realtime-v2',
    parameters: dashscopeParametersFor('paraformer-realtime-v2'),
    WebSocket: Socket,
    now: () => clockMs,
    onResult: result => router.result(1, result),
    onFault: error => faults.push(error.code)
  })
  buffer = new CloudAudioBuffer({
    send: msg => {
      router.audio(msg.startSample, msg.sampleCount)
      pendingWrite = provider.writeAudio(msg.pcm).then(() => buffer.acknowledge(msg.id))
    },
    emit: () => {},
    fault: code => faults.push(code)
  })

  await provider.open()
  router.openStream(0)

  // Feed 2.3s (23 frames of 100ms = 1600 samples each)
  for (let seq = 0; seq < 23; seq++) {
    clockMs = seq * 100
    buffer.ingestFrame({
      sourceId: 'loopback',
      sequence: seq,
      timestampSeconds: seq / 10,
      sampleCount: 1600,
      samples: new Float32Array(1600)
    })
    await pendingWrite
  }

  // Sentence 1 ends at 2000ms -> commits up to sample 32000
  sockets[0].serverEvent('result-generated', {}, {
    output: { sentence: { sentence_id: 0, text: '第一句结束。', begin_time: 0, end_time: 2000, sentence_end: true } }
  })
  assert.equal(router.committedSample, 32000)

  // Sentence 2 arrives with begin_time 1960ms (40ms overlap before 2000ms) for both partial and final
  sockets[0].serverEvent('result-generated', {}, {
    output: { sentence: { sentence_id: 1, text: '第二句临时', begin_time: 1960, end_time: null, sentence_end: false } }
  })
  sockets[0].serverEvent('result-generated', {}, {
    output: { sentence: { sentence_id: 1, text: '第二句定稿。', begin_time: 1960, end_time: 2150, sentence_end: true } }
  })

  // Sentence 3 arrives directly as final (no partial) with 30ms overlap before 2150ms
  sockets[0].serverEvent('result-generated', {}, {
    output: { sentence: { sentence_id: 2, text: '第三句直出。', begin_time: 2120, end_time: 2250, sentence_end: true } }
  })

  assert.deepEqual(faults, [], 'clamped acoustic overlap must never fault buffer or router')
  assert.deepEqual(events.map(e => [e.kind, e.t0, e.t1, e.text]), [
    ['final', 0, 2, '第一句结束。'],
    ['partial', 2, 2, '第二句临时'],
    ['final', 2, 2.15, '第二句定稿。'],
    ['final', 2.15, 2.25, '第三句直出。']
  ])

  await provider.finishInput()
  buffer.dispose()
})

function harness (options = {}, behavior = {}) {
  const { Socket, sockets } = mockWs(behavior)
  const faults = []
  const results = []
  const provider = new DashScopeRealtimeProvider({
    apiKey: 'test-only', model: 'fun-asr-realtime',
    parameters: dashscopeParametersFor('fun-asr-realtime'),
    WebSocket: Socket,
    onFault: e => faults.push(e.code),
    onResult: event => results.push(event),
    ...options
  })
  const sentence = value => sockets[0].serverEvent('result-generated', {}, { output: { sentence: value } })
  return { provider, faults, results, sockets, sentence }
}

test('DashScope clears credentials on failed construction and pre-aborted open, and rejects foreign task IDs', async () => {
  const broken = harness({ WebSocket: class { constructor () { throw new Error('transport details') } } })
  await assert.rejects(broken.provider.open(), { code: 'DASHSCOPE_CONNECTION_FAILED' })
  assert.equal(broken.provider.apiKey, null)
  const cancelled = harness()
  await assert.rejects(cancelled.provider.open({ signal: AbortSignal.abort() }), { code: 'DASHSCOPE_CANCELLED' })
  assert.equal(cancelled.provider.apiKey, null)
  assert.equal(cancelled.sockets.length, 0)
  const f = harness()
  await f.provider.open()
  await assert.rejects(f.provider.writeAudio(new Uint8Array(3)), { code: 'DASHSCOPE_INVALID_AUDIO' })
  assert.ok(require('../../src/contracts/recognition').RECOGNITION_ERROR_CODES.includes('DASHSCOPE_INVALID_AUDIO'))
  f.sockets[0].serverEvent('result-generated', { task_id: 'other' })
  assert.deepEqual(f.faults, ['DASHSCOPE_INVALID_RESPONSE'])
  assert.ok(f.sockets[0].terminated)
})

test('DashScope ignores stale retransmissions, keeps mixed sentence IDs and bounds partial drift', async t => {
  const f = harness()
  t.after(() => f.provider.abort())
  await f.provider.open()
  await f.provider.writeAudio(new Uint8Array(3200))
  const first = { sentence_id: 1, text: 'first', begin_time: 0, end_time: 30, sentence_end: true }
  f.sentence(first)
  f.sentence({ text: 'second', begin_time: 28, end_time: 80 })
  f.sentence({ ...first, end_time: 25 })
  f.sentence({ ...first, sentence_id: undefined })
  f.sentence({ sentence_id: 2, text: 'second', end_time: 61 })
  f.sentence({ sentence_id: 2, text: '', end_time: null })
  f.sentence({ text: 'second', end_time: 102 })
  f.sentence({ text: 'second', end_time: 90, sentence_end: true })
  assert.deepEqual(f.results.map(e => [e.index, e.kind, e.timeMs]), [
    [1, 'begin', 0], [1, 'final', 30], [2, 'begin', 30], [2, 'partial', 80],
    [2, 'partial', 80], [2, 'partial', 100], [2, 'final', 90]
  ])
  assert.equal(f.provider.lastCommittedMs, 90)
  f.sentence({ sentence_id: 3, text: 'regression', begin_time: 15, end_time: 80, sentence_end: true })
  assert.deepEqual(f.faults, ['DASHSCOPE_INVALID_RESPONSE'])
  assert.equal(f.results.length, 7)
})

test('DashScope validates results against sent frames, including synchronous replies and queued audio', async t => {
  for (const [end_time, sentence_end] of [[101, true], [201, false], [-1, true], [1.5, true]]) {
    const f = harness()
    t.after(() => f.provider.abort())
    await f.provider.open()
    const socket = f.sockets[0]
    socket.send = (bytes, options, cb) => {
      f.sentence({ text: 'first', begin_time: 0, end_time: 100, sentence_end: true })
      cb()
    }
    await f.provider.writeAudio(new Uint8Array(3200))
    assert.equal(f.results.at(-1).kind, 'final')
    const queued = f.provider.writeAudio(new Uint8Array(3200))
    f.sentence({ text: 'invalid', begin_time: 100, end_time, sentence_end })
    await assert.rejects(queued, { code: 'DASHSCOPE_INVALID_RESPONSE' })
    assert.deepEqual(f.faults, ['DASHSCOPE_INVALID_RESPONSE'])
    assert.equal(f.results.length, 2)
  }
})

test('DashScope finish rejects pending writes on mid-drain failure, close or abort and releases PCM', async () => {
  for (const code of ['DASHSCOPE_CONNECTION_FAILED', 'DASHSCOPE_CONNECTION_CLOSED', 'DASHSCOPE_CANCELLED']) {
    const f = harness({}, { autoFinish: false })
    await f.provider.open()
    const socket = f.sockets[0]
    let complete
    socket.send = (data, options, cb) => { complete = cb }
    const controller = new AbortController()
    const first = f.provider.writeAudio(new Uint8Array(3200).fill(1))
    const queued = f.provider.writeAudio(new Uint8Array(3200).fill(2))
    const copies = Array.from(f.provider.writes, item => item.copy)
    const finished = f.provider.finishInput({ signal: controller.signal })
    assert.equal(finished, f.provider.finishInput())
    await new Promise(resolve => setImmediate(resolve))
    if (code === 'DASHSCOPE_CONNECTION_FAILED') complete(new Error('network'))
    else if (code === 'DASHSCOPE_CONNECTION_CLOSED') socket.close()
    else controller.abort()
    await Promise.all([first, queued, finished].map(p => assert.rejects(p, { code })))
    await f.provider.tail
    assert.ok(copies.every(copy => copy.every(byte => byte === 0)))
    assert.equal(f.provider.outstanding, 0)
    assert.equal(f.provider.writes.size, 0)
    assert.equal(f.provider.stopSent, false)
    assert.deepEqual(f.faults, [])
  }
})

test('DashScope socket close before task-finished rejects completion and stops heartbeat', async () => {
  const f = harness({ heartbeatMs: 5 }, { autoFinish: false })
  await f.provider.open()
  const socket = f.sockets[0]
  const finished = f.provider.finishInput()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.provider.stopSent, true)
  socket.close()
  await assert.rejects(finished, { code: 'DASHSCOPE_CONNECTION_CLOSED' })
  const pings = socket.pings
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(socket.pings, pings)
  assert.deepEqual(f.faults, [])
})
