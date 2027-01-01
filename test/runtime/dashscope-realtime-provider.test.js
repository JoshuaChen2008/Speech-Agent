'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { DashScopeRealtimeProvider, ENDPOINT, REALTIME_ENDPOINT } = require('../../src/runtime/recognition/dashscope-realtime-provider')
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
  for (const invalidModel of ['', 'bad model', '../bad', 'qwen?foo=1']) {
    assert.throws(() => new DashScopeRealtimeProvider({ apiKey: 'sk-a', model: invalidModel, parameters: {} }), { code: 'DASHSCOPE_MODEL_INVALID' })
  }
  assert.throws(() => new DashScopeRealtimeProvider({ apiKey: 'sk-a', model: 'paraformer-realtime-v2', parameters: { protocol: 'unknown' } }), { code: 'DASHSCOPE_CONFIGURATION_REQUIRED' })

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

function mockRealtimeWs (behavior = {}) {
  const sockets = []
  class RealtimeSocket extends EventEmitter {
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
        if (behavior.sendCreated !== false) {
          setImmediate(() => this.serverEvent({ type: 'session.created', session: { id: 'sess_1' } }))
        }
      })
    }

    send (data, options, cb) {
      if (typeof options === 'function') cb = options
      const msg = typeof data === 'string' ? JSON.parse(data) : Buffer.from(data)
      this.sent.push(msg)
      if (typeof data === 'string') {
        if (msg.type === 'session.update' && behavior.autoUpdate !== false) {
          setImmediate(() => this.serverEvent({ type: 'session.updated', session: msg.session }))
        } else if (msg.type === 'session.finish' && behavior.autoFinish !== false) {
          setImmediate(() => this.serverEvent({ type: 'session.finished' }))
        }
      }
      cb?.()
    }

    serverEvent (payload) {
      this.emit('message', Buffer.from(JSON.stringify(payload)), false)
    }

    ping () {
      this.pings++
      if (behavior.pong !== false) setImmediate(() => this.emit('pong'))
    }

    close () { this.closed = true; this.emit('close') }
    terminate () { this.terminated = true; this.close() }
  }
  return { Socket: RealtimeSocket, sockets }
}

test('DashScopeRealtimeProvider supports arbitrary Inference models (e.g. qwen-audio-3.1-asr-flash-streaming) and explicit inference override without leaking internal protocol key', async () => {
  const { Socket, sockets } = mockWs()
  const streamingParams = dashscopeParametersFor('qwen-audio-3.1-asr-flash-streaming', 'vocab-qwen31')
  const provider = new DashScopeRealtimeProvider({
    apiKey: 'sk-qwen31-key',
    model: 'qwen-audio-3.1-asr-flash-streaming',
    parameters: streamingParams,
    WebSocket: Socket
  })
  await provider.open()
  assert.equal(sockets[0].url, ENDPOINT)
  assert.equal(sockets[0].sent[0].payload.model, 'qwen-audio-3.1-asr-flash-streaming')
  assert.deepEqual(sockets[0].sent[0].payload.parameters, {
    format: 'pcm',
    sample_rate: 16000,
    heartbeat: true,
    vocabulary_id: 'vocab-qwen31'
  })
  await provider.finishInput()

  // Explicit inference override on a qwen*realtime* model strips internal `protocol` key from wire run-task
  const forcedParams = dashscopeParametersFor('qwen3-asr-flash-realtime', '', 'inference')
  assert.equal(forcedParams.protocol, 'inference')
  const forced = new DashScopeRealtimeProvider({
    apiKey: 'sk-forced',
    model: 'qwen3-asr-flash-realtime',
    parameters: forcedParams,
    WebSocket: Socket
  })
  await forced.open()
  assert.equal(sockets[1].url, ENDPOINT)
  assert.equal(Object.hasOwn(sockets[1].sent[0].payload.parameters, 'protocol'), false)
  assert.deepEqual(sockets[1].sent[0].payload.parameters, {
    format: 'pcm',
    sample_rate: 16000,
    heartbeat: true
  })
  await forced.finishInput()
})

test('DashScopeRealtimeProvider supports Qwen Realtime protocol (/api-ws/v1/realtime) with text+stash partials, VAD timing, router integration, and session.finish', async () => {
  const { RecognitionSessionRouter } = require('../../src/runtime/recognition/recognition-session-router')
  const { CloudAudioBuffer } = require('../../src/runtime/recognition/cloud-audio-buffer')
  const { Socket, sockets } = mockRealtimeWs()

  const events = []
  const faults = []
  let buffer
  const router = new RecognitionSessionRouter({
    sessionId: 'qwen-realtime-session',
    sourceId: 'mic',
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
  const params = dashscopeParametersFor('qwen3-asr-flash-realtime')
  assert.equal(params.protocol, 'realtime')
  const provider = new DashScopeRealtimeProvider({
    apiKey: 'sk-qwen3-secret',
    model: 'qwen3-asr-flash-realtime',
    parameters: params,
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
  assert.equal(provider.apiKey, null, 'apiKey must be wiped immediately after opening realtime socket')
  assert.equal(sockets[0].url, `${REALTIME_ENDPOINT}?model=qwen3-asr-flash-realtime`)
  assert.equal(sockets[0].options.headers.Authorization, 'Bearer sk-qwen3-secret')
  assert.equal(sockets[0].options.headers['OpenAI-Beta'], 'realtime=v1')
  assert.equal(sockets[0].sent[0].type, 'session.update')
  assert.equal(sockets[0].sent[0].session.input_audio_format, 'pcm')
  assert.equal(sockets[0].sent[0].session.sample_rate, 16000)

  // Feed 500ms (5 frames of 100ms)
  for (let seq = 0; seq < 5; seq++) {
    clockMs = seq * 100
    buffer.ingestFrame({
      sourceId: 'mic',
      sequence: seq,
      timestampSeconds: seq / 10,
      sampleCount: 1600,
      samples: new Float32Array(1600)
    })
    await pendingWrite
  }
  const appendFrames = sockets[0].sent.filter(msg => msg.type === 'input_audio_buffer.append')
  assert.equal(appendFrames.length, 5)
  assert.equal(Buffer.from(appendFrames[0].audio, 'base64').byteLength, 3200)

  // Item 1: speech_started -> benign item.created -> partial (text + stash) -> speech_stopped -> overlapping Item 2 speech_started -> Item 1 completed
  sockets[0].serverEvent({ type: 'input_audio_buffer.speech_started', item_id: 'item_1', audio_start_ms: 40 })
  sockets[0].serverEvent({ type: 'conversation.item.created', item: { id: 'item_1' } })
  sockets[0].serverEvent({ type: 'conversation.item.input_audio_transcription.text', item_id: 'item_1', text: '测试', stash: '中英混杂' })
  sockets[0].serverEvent({ type: 'input_audio_buffer.speech_stopped', item_id: 'item_1', audio_end_ms: 280 })
  sockets[0].serverEvent({ type: 'input_audio_buffer.committed', item_id: 'item_1' })
  sockets[0].serverEvent({ type: 'input_audio_buffer.speech_started', item_id: 'item_2', audio_start_ms: 260 })
  sockets[0].serverEvent({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_1', transcript: '测试中英混杂。' })
  // Duplicate identical completion must be idempotent
  sockets[0].serverEvent({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_1', transcript: '测试中英混杂。' })
  // Item 2 completes directly at 450ms (overlapping 260ms gets clamped to 280ms cleanly)
  sockets[0].serverEvent({ type: 'input_audio_buffer.speech_stopped', item_id: 'item_2', audio_end_ms: 450 })
  sockets[0].serverEvent({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_2', transcript: 'Qwen3 Realtime 正常。' })

  assert.deepEqual(faults, [])
  assert.deepEqual(events.map(e => [e.kind, e.t0, e.t1, e.text]), [
    ['partial', 0.04, 0.04, '测试中英混杂'],
    ['final', 0.04, 0.28, '测试中英混杂。'],
    ['final', 0.28, 0.45, 'Qwen3 Realtime 正常。']
  ])
  assert.equal(router.committedSample, 450 * 16)

  await provider.finishInput()
  assert.equal(sockets[0].sent.at(-1).type, 'session.finish')
  assert.equal(sockets[0].closed, true)
  buffer.dispose()
})

test('DashScopeRealtimeProvider maps Realtime protocol errors, HTTP 404, and malformed responses fail-closed', async () => {
  const { Socket: NotFound } = mockRealtimeWs({ unexpectedStatus: 404 })
  const missing = new DashScopeRealtimeProvider({
    apiKey: 'sk-test',
    model: 'qwen3.1-asr-nonexistent-realtime',
    parameters: dashscopeParametersFor('qwen3.1-asr-nonexistent-realtime'),
    WebSocket: NotFound
  })
  await assert.rejects(missing.open(), { code: 'DASHSCOPE_MODEL_INVALID' })

  for (const [errorPayload, expected] of [
    [{ code: 'invalid_api_key', message: 'Unauthorized' }, 'DASHSCOPE_AUTH_FAILED'],
    [{ code: 'invalid_value', param: 'session.model', message: 'Model not found' }, 'DASHSCOPE_MODEL_INVALID'],
    [{ code: 'rate_limit_exceeded', message: '429 quota' }, 'DASHSCOPE_QUOTA_EXCEEDED'],
    [{ code: 'server_error', message: 'internal' }, 'DASHSCOPE_SERVICE_FAILED']
  ]) {
    const { Socket, sockets } = mockRealtimeWs({ autoUpdate: false })
    const provider = new DashScopeRealtimeProvider({
      apiKey: 'sk-test',
      model: 'qwen3-asr-flash-realtime',
      parameters: dashscopeParametersFor('qwen3-asr-flash-realtime'),
      WebSocket: Socket
    })
    const opening = provider.open()
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    sockets[0].serverEvent({ type: 'error', error: errorPayload })
    await assert.rejects(opening, { code: expected })
  }

  // Unrecognized non-protocol event type fails closed
  const { Socket, sockets } = mockRealtimeWs()
  const faults = []
  const provider = new DashScopeRealtimeProvider({
    apiKey: 'sk-test',
    model: 'qwen3-asr-flash-realtime',
    parameters: dashscopeParametersFor('qwen3-asr-flash-realtime'),
    WebSocket: Socket,
    onFault: err => faults.push(err.code)
  })
  await provider.open()
  sockets[0].serverEvent({ type: 'totally.unknown.event' })
  assert.deepEqual(faults, ['DASHSCOPE_INVALID_RESPONSE'])
})

test('DashScopeRealtimeProvider queues overlapping next-item partial, prevents VAD timing clobbering, deduplicates older completed items, and fails closed on out-of-order completed', async () => {
  const { Socket, sockets } = mockRealtimeWs()
  const results = []
  const faults = []
  const provider = new DashScopeRealtimeProvider({
    apiKey: 'sk-test',
    model: 'qwen3-asr-flash-realtime',
    parameters: dashscopeParametersFor('qwen3-asr-flash-realtime'),
    WebSocket: Socket,
    onResult: r => results.push(r),
    onFault: err => faults.push(err.code)
  })
  await provider.open()
  for (let i = 0; i < 6; i++) await provider.writeAudio(new Uint8Array(3200))

  // Item 1 starts and emits partial; item 2 starts, stops, and emits partial BEFORE item 1 completes!
  // Item 1 never got speech_stopped, so its endMs must bound to item 2's startMs (290), not item 2's endMs (450) or sentMs (600).
  sockets[0].serverEvent({ type: 'input_audio_buffer.speech_started', item_id: 'item_1', audio_start_ms: 40 })
  sockets[0].serverEvent({ type: 'conversation.item.input_audio_transcription.text', item_id: 'item_1', text: '第一', stash: '句' })
  sockets[0].serverEvent({ type: 'input_audio_buffer.speech_started', item_id: 'item_2', audio_start_ms: 290 })
  sockets[0].serverEvent({ type: 'input_audio_buffer.speech_stopped', item_id: 'item_2', audio_end_ms: 450 })
  sockets[0].serverEvent({ type: 'conversation.item.input_audio_transcription.text', item_id: 'item_2', text: '第二', stash: '句预览' })
  sockets[0].serverEvent({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_1', transcript: '第一句。' })
  sockets[0].serverEvent({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_2', transcript: '第二句。' })

  // Stale retransmission of item_1 AFTER item_2 completed must be ignored for matching digest
  sockets[0].serverEvent({ type: 'conversation.item.input_audio_transcription.text', item_id: 'item_1', text: '陈旧临时' })
  sockets[0].serverEvent({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_1', transcript: '第一句。' })

  assert.deepEqual(faults, [])
  assert.deepEqual(results, [
    { kind: 'begin', index: 1, beginMs: 40, timeMs: 40, text: '' },
    { kind: 'partial', index: 1, beginMs: 40, timeMs: null, text: '第一句' },
    { kind: 'final', index: 1, beginMs: 40, timeMs: 290, text: '第一句。' },
    { kind: 'begin', index: 2, beginMs: 290, timeMs: 290, text: '' },
    { kind: 'partial', index: 2, beginMs: 290, timeMs: null, text: '第二句预览' },
    { kind: 'final', index: 2, beginMs: 290, timeMs: 450, text: '第二句。' }
  ])

  // Conflicting digest for an older completed item fails closed
  sockets[0].serverEvent({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_1', transcript: '篡改文本' })
  assert.deepEqual(faults, ['DASHSCOPE_INVALID_RESPONSE'])

  // Out-of-order completed for item_b while item_a is still open must fail closed
  const { Socket: Socket2, sockets: sockets2 } = mockRealtimeWs()
  const faults2 = []
  const provider2 = new DashScopeRealtimeProvider({
    apiKey: 'sk-test',
    model: 'qwen3-asr-flash-realtime',
    parameters: dashscopeParametersFor('qwen3-asr-flash-realtime'),
    WebSocket: Socket2,
    onFault: err => faults2.push(err.code)
  })
  await provider2.open()
  await provider2.writeAudio(new Uint8Array(3200))
  sockets2[0].serverEvent({ type: 'conversation.item.input_audio_transcription.text', item_id: 'item_a', text: '正在说' })
  sockets2[0].serverEvent({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_b', transcript: '乱序完成' })
  assert.deepEqual(faults2, ['DASHSCOPE_INVALID_RESPONSE'])
})

test('DashScopeRealtimeProvider accounts for base64 JSON expansion in realtime buffer cap, classifies HTTP 400 and model errors, and accepts start_time fallback in inference', async () => {
  // Base64 expansion: 3200B PCM -> ~4396B JSON frame; bufferedAmount 60500 exceeds 64000 in realtime but fits in inference
  const { Socket: RtSocket, sockets: rtSockets } = mockRealtimeWs()
  const rtFaults = []
  const rtProvider = new DashScopeRealtimeProvider({
    apiKey: 'sk-test',
    model: 'qwen3-asr-flash-realtime',
    parameters: dashscopeParametersFor('qwen3-asr-flash-realtime'),
    WebSocket: RtSocket,
    onFault: err => rtFaults.push(err.code)
  })
  await rtProvider.open()
  rtSockets[0].bufferedAmount = 60500
  await assert.rejects(rtProvider.writeAudio(new Uint8Array(3200)), { code: 'DASHSCOPE_BUFFER_EXCEEDED' })
  assert.deepEqual(rtFaults, ['DASHSCOPE_BUFFER_EXCEEDED'])

  // HTTP 400 on realtime handshake -> DASHSCOPE_MODEL_INVALID; on inference -> DASHSCOPE_SERVICE_FAILED
  const { Socket: Rt400 } = mockRealtimeWs({ unexpectedStatus: 400 })
  const rtBad = new DashScopeRealtimeProvider({
    apiKey: 'sk-test',
    model: 'qwen3-asr-bad-realtime',
    parameters: dashscopeParametersFor('qwen3-asr-bad-realtime'),
    WebSocket: Rt400
  })
  await assert.rejects(rtBad.open(), { code: 'DASHSCOPE_MODEL_INVALID' })

  const { Socket: Inf400 } = mockWs({ unexpectedStatus: 400 })
  const infBad = new DashScopeRealtimeProvider({
    apiKey: 'sk-test',
    model: 'fun-asr-realtime',
    parameters: dashscopeParametersFor('fun-asr-realtime'),
    WebSocket: Inf400
  })
  await assert.rejects(infBad.open(), { code: 'DASHSCOPE_SERVICE_FAILED' })

  // Model-specific access denied and "no such model" classify as DASHSCOPE_MODEL_INVALID
  for (const errPayload of [
    { code: 'AccessDenied.Unpurchased', message: 'Access to model qwen3-asr-flash-realtime is denied' },
    { code: 'invalid_request_error', message: 'No such model: custom-unknown' }
  ]) {
    const { Socket, sockets } = mockRealtimeWs({ autoUpdate: false })
    const p = new DashScopeRealtimeProvider({
      apiKey: 'sk-test',
      model: 'qwen3-asr-flash-realtime',
      parameters: dashscopeParametersFor('qwen3-asr-flash-realtime'),
      WebSocket: Socket
    })
    const opening = p.open()
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    sockets[0].serverEvent({ type: 'error', error: errPayload })
    await assert.rejects(opening, { code: 'DASHSCOPE_MODEL_INVALID' })
  }

  // Inference start_time fallback when begin_time is omitted
  const { Socket: InfStartTime, sockets: infSockets } = mockWs()
  const infResults = []
  const infProvider = new DashScopeRealtimeProvider({
    apiKey: 'sk-test',
    model: 'qwen-audio-3.1-asr-flash-streaming',
    parameters: dashscopeParametersFor('qwen-audio-3.1-asr-flash-streaming'),
    WebSocket: InfStartTime,
    onResult: r => infResults.push(r)
  })
  await infProvider.open()
  await infProvider.writeAudio(new Uint8Array(3200))
  infSockets[0].serverEvent('result-generated', {}, {
    output: { sentence: { sentence_id: 1, text: '兼容开始时间', start_time: 10, end_time: 90, sentence_end: true } }
  })
  assert.deepEqual(infResults, [
    { kind: 'begin', index: 1, beginMs: 10, timeMs: 10, text: '' },
    { kind: 'final', index: 1, beginMs: 10, timeMs: 90, text: '兼容开始时间' }
  ])
  await infProvider.finishInput()
})
