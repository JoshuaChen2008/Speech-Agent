'use strict'

// J20: production settings/provider/router/coordinator/worker/SQLite/reducer.
// Only network, Electron process/MessagePort and capture-device boundaries are
// controlled. The null local recognizer proves transport, never ASR quality.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const { EventEmitter } = require('node:events')
const { RecognitionSettings } = require('../../src/main/recognition/recognition-settings')
const { NlsRealtimeProvider } = require('../../src/runtime/recognition/nls-realtime-provider')
const { DashScopeRealtimeProvider } = require('../../src/runtime/recognition/dashscope-realtime-provider')
const { RecognitionRuntimeAdapter } = require('../../src/runtime/recognition/recognition-runtime-adapter')
const { SessionCoordinator } = require('../../src/main/session/session-coordinator')
const { resolveRuntimeOptions, DEV_MODEL_VALUE } = require('../../src/main/runtime-options')
const { StorageGateway } = require('../../src/main/services/storage-gateway')
const { SqliteSessionRecorder } = require('../../src/main/services/sqlite-session-recorder')
const { HistoryService } = require('../../src/main/services/history-service')
const { StorageWorkerService } = require('../../src/runtime/storage-worker/worker-service')
const { OPERATIONS } = require('../../src/runtime/storage-worker/protocol')
const { buildRuntimeView } = require('../../src/ui/shared/runtime-view')

const turn = () => new Promise(resolve => setImmediate(resolve))
async function until (predicate) {
  const deadline = Date.now() + 3000
  while (!predicate()) { if (Date.now() > deadline) assert.fail('boundary did not settle'); await new Promise(resolve => setTimeout(resolve, 5)) }
}

function createJitteredClock () {
  const state = { now: 0, timers: [] }
  return {
    now: () => state.now,
    setTimer (callback, delay) {
      const timer = { at: state.now + Math.max(0, delay) + 10, callback, cancelled: false }
      state.timers.push(timer)
      return timer
    },
    clearTimer (timer) { if (timer) timer.cancelled = true },
    async advanceTo (target) {
      for (;;) {
        await turn()
        const next = state.timers.filter(timer => !timer.cancelled)
          .sort((left, right) => left.at - right.at)[0]
        if (!next || next.at > target) break
        next.cancelled = true
        state.now = Math.max(state.now, next.at)
        next.callback()
      }
      state.now = Math.max(state.now, target)
      await turn()
    }
  }
}

function boundaries () {
  const sockets = []; const captures = []; const children = []
  let rejectOpen = false
  let storageUnavailable = false
  let holdLocalConfiguration = false
  let failLocalConfiguration = false
  class Socket extends EventEmitter {
    constructor () { super(); this.bufferedAmount = 0; this.bytes = 0; this.commands = []; sockets.push(this); setImmediate(() => this.emit('open')) }
    send (data, options, callback) {
      if (typeof options === 'function') callback = options
      if (typeof data === 'string') {
        const message = JSON.parse(data); this.taskId = message.header.task_id; this.commands.push(message.header.name)
        if (message.header.name === 'StartTranscription') {
          setImmediate(() => rejectOpen ? this.emit('error', new Error('network')) : this.result('TranscriptionStarted'))
        } else if (message.header.name === 'StopTranscription' && !this.withholdCompletion) {
          setImmediate(() => {
            if (this.bytes && !this.finalSent && !this.omitFinal) this.result('SentenceEnd', { index: 1, begin_time: 0, time: this.bytes / 32, result: '首次稳定转写' })
            this.result('TranscriptionCompleted')
          })
        }
      } else this.bytes += data.byteLength
      callback?.()
    }
    result (name, payload) {
      if (name === 'SentenceEnd') this.finalSent = true
      this.emit('message', Buffer.from(JSON.stringify({ header: { task_id: this.taskId, namespace: 'SpeechTranscriber', status: 20000000, name }, payload })), false)
    }
    ping () { this.emit('pong') }
    close () { this.closed = true; this.emit('close') }
    terminate () { this.close() }
  }
  function MessageChannelMain () {
    const a = new EventEmitter(); const b = new EventEmitter()
    for (const [port, peer] of [[a, b], [b, a]]) {
      port.postMessage = data => setImmediate(() => { if (!peer.closed) peer.emit('message', { data: structuredClone(data) }) })
      port.start = () => {}; port.close = () => {
        if (port.closed) return
        port.closed = true; port.removeAllListeners()
        setImmediate(() => { if (!peer.closed) peer.emit('close') })
      }
    }
    this.port1 = a; this.port2 = b
  }
  const electron = {
    MessageChannelMain,
    utilityProcess: { fork (workerPath) {
      const child = new EventEmitter(); children.push(child)
      child.once('exit', code => { child.exitCode = code })
      if (workerPath.includes('storage-worker')) {
        const service = new StorageWorkerService()
        child.storage = true
        child.postMessage = request => setImmediate(() => {
          if (storageUnavailable && request.operation === OPERATIONS.APPEND_CAPTION) {
            child.emit('exit', 1)
            service.store?.close()
            return
          }
          child.emit('message', service.handle(structuredClone(request)))
          if (request.operation === OPERATIONS.SHUTDOWN) setImmediate(() => child.emit('exit', 0))
        })
        child.kill = () => { service.store?.close(); setImmediate(() => child.emit('exit', 0)) }
      } else {
        const parentPort = new EventEmitter(); const timers = new Set()
        parentPort.postMessage = data => setImmediate(() => child.emit('message', structuredClone(data)))
        const processBoundary = { parentPort, exit: code => { for (const timer of timers) clearInterval(timer); setImmediate(() => child.emit('exit', code)) } }
        const deliver = (data, ports) => setImmediate(() => parentPort.emit('message', { data: structuredClone(data), ports }))
        child.frames = []
        child.postMessage = (data, ports = []) => {
          if (data.type === 'configure') {
            child.configuration = structuredClone(data)
            if (!data.cloudAudio && failLocalConfiguration) {
              failLocalConfiguration = false
              setImmediate(() => processBoundary.exit(1))
              return
            }
            if (!data.cloudAudio && holdLocalConfiguration) {
              holdLocalConfiguration = false
              const held = []
              child.releaseConfiguration = () => {
                child.releaseConfiguration = null
                deliver(data, ports)
                for (const [request, requestPorts] of held) deliver(request, requestPorts)
              }
              child.held = held
              return
            }
          }
          if (data.type === 'shutdown' && child.releaseConfiguration) { child.held.push([data, ports]); return }
          if (data.type === 'pcm-port') {
            child.pcmPort = ports[0]
            ports[0].on('message', ({ data: message }) => {
              if (message.type === 'frame') child.frames.push({ sequence: message.sequence,
                timestampSeconds: message.timestampSeconds, sampleCount: message.sampleCount })
            })
          }
          deliver(data, ports)
        }
        child.kill = () => processBoundary.exit(0)
        const execute = new Function('require', 'process', 'setInterval', fs.readFileSync(workerPath, 'utf8'))
        execute(createRequire(workerPath), processBoundary, (...args) => { const timer = setInterval(...args); timers.add(timer); return timer })
      }
      return child
    } },
    ipcMain: { handle () {}, on () {}, removeHandler () {}, removeListener () {} },
    session: { fromPartition: () => ({ setPermissionCheckHandler () {}, setPermissionRequestHandler () {}, setDisplayMediaRequestHandler () {} }) },
    desktopCapturer: { getSources: async () => [] }, screen: { getPrimaryDisplay: () => ({ id: 1 }) },
    BrowserWindow: function () {
      const capture = { sequence: 0, port: null, stopped: false }; captures.push(capture)
      const win = Object.assign(new EventEmitter(), {
        destroyed: false,
        webContents: { mainFrame: 'main', setWindowOpenHandler () {}, on () {},
          postMessage (channel, payload, ports) { if (ports?.length) capture.port = ports[0] },
          async executeJavaScript (script) {
            if (script.startsWith('globalThis.startAudioCapture(')) {
              const invocation = JSON.parse(script.slice('globalThis.startAudioCapture('.length, -1))
              capture.sourceId = invocation.sourceIds[0]
              capture.port.postMessage({ type: 'ready', sessionId: invocation.sessionId, sourceIds: invocation.sourceIds })
              return { started: true }
            }
            if (script === 'globalThis.stopAudioCapture()') { capture.stopped = true; capture.port?.postMessage({ type: 'end' }); return { stopped: true, metrics: capture.stopMetrics || {} } }
            throw new Error('unexpected capture invocation')
          } },
        async loadFile () {}, isVisible: () => false, isDestroyed: () => win.destroyed,
        destroy: () => { win.destroyed = true }
      })
      capture.sequences = new Map()
      capture.feed = (sourceIdOverride = capture.sourceId) => {
        let sequence
        if (sourceIdOverride === capture.sourceId) {
          sequence = capture.sequence++
        } else {
          sequence = capture.sequences.get(sourceIdOverride) || 0
          capture.sequences.set(sourceIdOverride, sequence + 1)
        }
        capture.port.postMessage({ type: 'frame', sourceId: sourceIdOverride, sequence,
          timestampSeconds: sequence / 10, sampleCount: 1600, samples: new Float32Array(1600) })
      }
      return win
    }
  }
  return { electron, Socket, sockets, captures, children, rejectOpen: () => { rejectOpen = true },
    holdLocalConfiguration: () => { holdLocalConfiguration = true },
    failLocalConfiguration: () => { failLocalConfiguration = true },
    setStorageUnavailable: value => { storageUnavailable = value } }
}

async function fixture (t, sourceId = 'mic', providerOptions = {}, adapterOptions = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nls-runtime-'))
  const b = boundaries()
  let coordinator
  const settings = new RecognitionSettings({ directory: path.join(directory, 'settings'), isActive: () => !!coordinator?.getSnapshot().sessionId,
    tokenRequest: async () => ({ Token: { Id: 'external-token-fixture', ExpireTime: Math.floor(Date.now() / 1000) + 3600 } }) })
  settings.update({ expectedRevision: 0, strategy: 'cloud-primary', cloudProvider: 'nls', appKey: 'fixture-project', modelLabel: '用户说明', cloudDisclosureAccepted: true,
    credential: { accessKeyId: 'fixture-id', accessKeySecret: 'fixture-secret' } })
  const gateway = new StorageGateway({ databasePath: path.join(directory, 'subtitle.sqlite3'), electron: b.electron, maxRestarts: 1 })
  // Gateway owns a real worker host; its only injected boundary is Electron.
  const { StorageWorkerHost } = require('../../src/runtime/storage-worker/worker-host')
  gateway.hostFactory = options => new StorageWorkerHost({ ...options, electron: b.electron })
  const recorder = new SqliteSessionRecorder({ gateway })
  const adapter = new RecognitionRuntimeAdapter({ electron: b.electron, recognitionSettings: settings,
    providerFactory: options => new NlsRealtimeProvider({ ...options, WebSocket: b.Socket, timeoutMs: 300, ...providerOptions }), ...adapterOptions })
  coordinator = new SessionCoordinator({ adapter, recognitionSettings: settings, persistenceSink: recorder,
    runtimeOptions: resolveRuntimeOptions({ LIVE_SUBTITLE_DEV_MODEL: DEV_MODEL_VALUE }),
    configuration: sourceId === 'dual'
      ? { onboardingCompleted: true, onboardingPreset: 'dual', mic: true, loopback: true }
      : { onboardingCompleted: true, onboardingPreset: sourceId === 'mic' ? 'dictation' : 'meeting', mic: sourceId === 'mic', loopback: sourceId === 'loopback' } })
  t.after(async () => { await coordinator.dispose(); await gateway.shutdown(); settings.close(); fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  return { ...b, coordinator, adapter, settings, gateway, history: new HistoryService({ gateway, showSaveDialog: async () => ({ canceled: true }) }) }
}

test('SEM-F17/F21/J20 cloud start excludes local model and VAD configuration until explicit failure', async t => {
  const f = await fixture(t, 'mic', {}, {
    profileMap: { balanced: 'must-not-load' }, recognizer: { modelDir: 'unavailable' },
    vad: { modelPath: 'unavailable' }
  })
  assert.equal((await f.coordinator.command('start')).ok, true)
  const worker = f.children.find(child => !child.storage)
  assert.equal(worker.configuration.cloudAudio, true)
  assert.equal(worker.configuration.recognizer, undefined)
  assert.equal(worker.configuration.vad, undefined)
  assert.equal(f.children.filter(child => !child.storage).length, 1)
  assert.equal(f.adapter.session.fallbackWorker, undefined)
  f.captures[0].feed()
  await until(() => f.sockets[0].bytes === 3200)
  assert.equal((await f.coordinator.command('stop')).ok, true)
  assert.equal(worker.exitCode, 0)
})

for (const sourceId of ['mic', 'loopback']) test(`SEM-F06/F12/F21/J20 ${sourceId} cold loading retains ordered audio after the committed cut and releases both workers`, async t => {
  const f = await fixture(t, sourceId)
  const progress = []
  f.coordinator.onSnapshot(snapshot => {
    if (snapshot.recognitionProgress) progress.push(snapshot.recognitionProgress.phase)
  })
  assert.equal((await f.coordinator.command('start')).ok, true)
  const sessionId = f.coordinator.getSnapshot().sessionId
  f.captures[0].feed(); f.captures[0].feed()
  await until(() => f.sockets[0].bytes === 6400)
  f.sockets[0].result('SentenceEnd', { index: 1, begin_time: 0, time: 150, result: '保留原文' })
  f.holdLocalConfiguration()
  f.sockets[0].close()
  await until(() => f.children.some(child => child.releaseConfiguration))
  const local = f.children.find(child => child.releaseConfiguration)
  const snapshot = f.coordinator.getSnapshot() // Reload can retrieve the same state.
  assert.equal(snapshot.sessionId, sessionId)
  assert.equal(snapshot.recognition.actualProvider, 'nls')
  assert.equal(snapshot.recognitionProgress.phase, 'loading')
  assert.match(buildRuntimeView(snapshot).status.message, /正在加载本地模型/)
  for (let index = 0; index < 30; index++) { f.captures[0].feed(); await turn() }
  assert.equal(f.captures.length, 1)
  assert.equal(f.captures[0].stopped, false)
  assert.equal(local.frames.length, 0)
  f.sockets[0].result('SentenceEnd', { index: 2, begin_time: 150, time: 200, result: '迟到云端结果' })
  local.releaseConfiguration()
  await until(() => f.coordinator.getSnapshot().recognitionProgress?.phase === 'local')
  assert.equal(f.coordinator.getSnapshot().recognition.actualProvider, 'local')
  assert.equal(local.frames.length, 31)
  assert.deepEqual(local.frames[0], { sequence: 1, timestampSeconds: 0.15, sampleCount: 800 })
  assert.deepEqual(local.frames.map(frame => frame.sequence), Array.from({ length: 31 }, (_, index) => index + 1))
  assert.deepEqual([...new Set(progress)], ['loading', 'replaying', 'local'])
  f.captures[0].feed()
  await until(() => local.frames.length === 32)
  assert.equal((await f.coordinator.command('stop')).ok, true)
  assert.ok(f.children.filter(child => !child.storage).every(child => child.exitCode === 0))
  const page = await f.history.getSessionPage({ sessionId, limit: 20, cursor: null })
  assert.equal(page.items.length, 1)
  assert.equal(page.items[0].text, '保留原文')
  assert.equal(page.recognition.actualProvider, 'local')
  assert.equal(page.recognitionProgress, undefined)
  assert.equal((await f.coordinator.command('start')).ok, true)
  assert.equal(f.adapter.session.fallbackWorker, undefined)
  assert.equal(f.coordinator.getSnapshot().recognitionProgress, undefined)
  assert.equal(f.coordinator.getSnapshot().recognition.actualProvider, 'nls')
  assert.equal((await f.coordinator.command('stop')).ok, true)
})

for (const operation of ['stop', 'quit']) test(`SEM-F06/F12/J20 ${operation} cancels cold loading and waits for exact child exit despite late configuration`, async t => {
  const f = await fixture(t)
  assert.equal((await f.coordinator.command('start')).ok, true)
  const sessionId = f.coordinator.getSnapshot().sessionId
  f.captures[0].feed()
  await until(() => f.sockets[0].bytes === 3200)
  f.sockets[0].result('SentenceEnd', { index: 1, begin_time: 0, time: 100, result: '保留原文' })
  f.holdLocalConfiguration(); f.sockets[0].close()
  await until(() => f.children.some(child => child.releaseConfiguration))
  const local = f.children.find(child => child.releaseConfiguration)
  let retired = false
  const retiring = (operation === 'stop' ? f.coordinator.command('stop') : f.coordinator.shutdownForAppQuit()).then(value => { retired = true; return value })
  await until(() => local.held.length > 0)
  assert.equal(f.captures[0].stopped, true)
  assert.equal(retired, false)
  local.releaseConfiguration()
  await retiring
  assert.equal(local.exitCode, 0)
  assert.equal(local.frames.length, 0)
  assert.equal(f.captures.length, 1)
  assert.equal(f.adapter.router.actualProvider, 'nls')
  if (operation === 'stop') assert.equal((await f.coordinator.command('stop')).ok, true)
  await f.coordinator.persistenceSink.flush()
  const page = await f.history.getSessionPage({ sessionId, limit: 20, cursor: null })
  assert.equal(page.items[0].text, '保留原文')
  assert.equal(page.recognition.actualProvider, 'nls')
  assert.equal(page.recognition.faultCode, 'RECOGNITION_FALLBACK_FAILED')
})

test('SEM-F12/F14/J20 cold loading cannot silently roll past sixty seconds of unconsumed audio', async t => {
  const f = await fixture(t)
  assert.equal((await f.coordinator.command('start')).ok, true)
  f.holdLocalConfiguration(); f.sockets[0].close()
  await until(() => f.children.some(child => child.releaseConfiguration))
  const local = f.children.find(child => child.releaseConfiguration)
  for (let index = 0; index < 601; index++) { f.captures[0].feed(); await turn() }
  await until(() => f.coordinator.getSnapshot().phase === 'error' && f.captures[0].stopped)
  assert.equal(f.coordinator.getSnapshot().lastError.code, 'RECOGNITION_BUFFER_LIMIT')
  assert.equal(f.coordinator.getSnapshot().recognition.actualProvider, 'nls')
  local.releaseConfiguration()
  assert.equal((await f.coordinator.command('stop')).ok, true)
  assert.equal(local.frames.length, 0)
  assert.equal(local.exitCode, 0)
})

test('SEM-F12/J20 cold loading timeout releases capture without claiming local takeover', async t => {
  const f = await fixture(t, 'mic', {}, { takeoverTimeoutMs: 80 })
  assert.equal((await f.coordinator.command('start')).ok, true)
  f.holdLocalConfiguration(); f.sockets[0].close()
  await until(() => f.children.some(child => child.releaseConfiguration))
  const local = f.children.find(child => child.releaseConfiguration)
  await until(() => f.coordinator.getSnapshot().phase === 'error' && f.captures[0].stopped)
  assert.equal(f.coordinator.getSnapshot().lastError.code, 'RECOGNITION_FALLBACK_FAILED')
  assert.equal(f.coordinator.getSnapshot().recognition.actualProvider, 'nls')
  local.releaseConfiguration()
  assert.equal((await f.coordinator.command('stop')).ok, true)
  assert.equal(local.exitCode, 0)
})

test('SEM-F12/J20 native startup exit rejects cold loading and preserves cloud provider facts', async t => {
  const f = await fixture(t)
  assert.equal((await f.coordinator.command('start')).ok, true)
  f.failLocalConfiguration(); f.sockets[0].close()
  await until(() => f.coordinator.getSnapshot().phase === 'error' && f.captures[0].stopped)
  assert.equal(f.coordinator.getSnapshot().lastError.code, 'RECOGNITION_FALLBACK_FAILED')
  assert.equal(f.coordinator.getSnapshot().recognition.actualProvider, 'nls')
  assert.equal((await f.coordinator.command('stop')).ok, true)
  assert.ok(f.children.some(child => child.exitCode === 1))
})

test('SEM-F12/J20 local port closure after cold takeover stops capture with an explicit fault', async t => {
  const f = await fixture(t)
  assert.equal((await f.coordinator.command('start')).ok, true)
  f.sockets[0].close()
  await until(() => f.coordinator.getSnapshot().recognition.actualProvider === 'local')
  const local = f.children.find(child => child.configuration && !child.configuration.cloudAudio)
  local.pcmPort.close()
  await until(() => f.coordinator.getSnapshot().phase === 'error' && f.captures[0].stopped)
  assert.equal(f.coordinator.getSnapshot().lastError.code, 'RECOGNITION_FALLBACK_FAILED')
  assert.equal((await f.coordinator.command('stop')).ok, true)
})

test('SEM-F06/F12/J20 stop at the first loading snapshot prevents even a late local fork', async t => {
  const f = await fixture(t)
  assert.equal((await f.coordinator.command('start')).ok, true)
  let retiring
  f.coordinator.onSnapshot(snapshot => {
    if (snapshot.recognitionProgress?.phase === 'loading' && !retiring) retiring = f.coordinator.command('stop')
  })
  f.sockets[0].close()
  await until(() => !!retiring)
  assert.equal((await retiring).ok, false)
  assert.equal(f.children.filter(child => !child.storage).length, 1)
  assert.equal(f.captures[0].stopped, true)
  assert.equal(f.adapter.router.actualProvider, 'nls')
  assert.equal((await f.coordinator.command('stop')).ok, true)
})

test('SEM-F12/F14/J20 100ms loopback PCM stays within the pending bound under repeated timer jitter', async t => {
  const clock = createJitteredClock()
  const f = await fixture(t, 'loopback', { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer })
  assert.equal((await f.coordinator.command('start')).ok, true)
  const sessionId = f.coordinator.getSnapshot().sessionId

  for (let sequence = 0; sequence < 450; sequence++) {
    f.captures[0].feed()
    await clock.advanceTo(sequence === 0 ? 0 : sequence * 100 - 10)
    if (f.coordinator.getSnapshot().phase === 'error') break
  }

  if (f.coordinator.getSnapshot().phase === 'error') {
    assert.equal(f.coordinator.getSnapshot().lastError.code, 'RECOGNITION_BUFFER_LIMIT')
  }
  assert.equal(f.coordinator.getSnapshot().phase, 'listening')
  await clock.advanceTo(46000)
  await until(() => f.sockets[0].bytes === 450 * 3200)
  assert.equal(f.coordinator.getSnapshot().recognition.actualProvider, 'nls')
  assert.equal((await f.coordinator.command('stop')).ok, true)
  const page = await f.history.getSessionPage({ sessionId, limit: 20, cursor: null })
  assert.equal(page.recognition.faultCode, null)
  assert.equal(page.items.length, 1)
  assert.equal(page.items[0].text, '首次稳定转写')
})

test('SEM-F12/J20 closed handoff port stops capture with a durable failure', async t => {
  const f = await fixture(t)
  assert.equal((await f.coordinator.command('start')).ok, true)
  const sessionId = f.coordinator.getSnapshot().sessionId
  f.adapter.cloudPort.postMessage = () => { throw new Error('closed external port') }
  assert.doesNotThrow(() => f.sockets[0].emit('error', new Error('network')))
  await until(() => f.coordinator.getSnapshot().phase === 'error' && f.captures[0].stopped)
  assert.equal((await f.coordinator.command('stop')).ok, true)
  await f.coordinator.persistenceSink.flush()
  const result = await f.history.getSessionPage({ sessionId, limit: 20, cursor: null })
  assert.equal(result.recognition.actualProvider, 'nls')
  assert.equal(result.recognition.faultCode, 'RECOGNITION_FALLBACK_FAILED')
  assert.equal(f.adapter.router.pendingFallback, null)
})

test('SEM-F21/DB1/J20 missing recognition status persistence rejects cloud start', async t => {
  const f = await fixture(t)
  f.coordinator.persistenceSink.recordRecognitionStatus = undefined
  const result = await f.coordinator.command('start')
  assert.equal(result.ok, false)
  assert.equal(f.sockets.length, 0)
  assert.equal(f.captures.length, 0)
  assert.equal(f.coordinator.getSnapshot().sessionId, null)
})

for (const source of ['mic', 'loopback']) test(`SEM-F06/F21/J20 ${source} cloud pause/resume waits for stable text and persists one session`, async t => {
  const f = await fixture(t, source)
  assert.equal((await f.coordinator.command('start')).ok, true)
  const sessionId = f.coordinator.getSnapshot().sessionId
  f.captures.at(-1).feed(); f.captures.at(-1).feed()
  await until(() => f.sockets[0].bytes === 6400)
  f.sockets[0].result('SentenceBegin', { index: 1, time: 0 })
  f.sockets[0].result('TranscriptionResultChanged', { index: 1, time: 100, result: '临时字幕' })
  await turn()
  assert.equal((await f.coordinator.command('pause')).ok, true)
  assert.equal(f.coordinator.getSnapshot().phase, 'paused')
  assert.equal(f.sockets[0].commands.filter(x => x === 'StopTranscription').length, 1)
  assert.equal((await f.gateway.getStats()).captionEvents, 1)
  assert.throws(() => f.settings.update({ expectedRevision: 1, strategy: 'local-only',
    appKey: '', modelLabel: '', cloudDisclosureAccepted: false }), /NLS_SESSION_ACTIVE/)
  assert.equal((await f.coordinator.command('resume')).ok, true)
  assert.equal(f.coordinator.getSnapshot().sessionId, sessionId)
  f.captures.at(-1).feed()
  await until(() => f.sockets[1].bytes === 3200)
  assert.equal((await f.coordinator.command('stop')).ok, true)
  const page = await f.history.getSessionPage({ sessionId, limit: 20, cursor: null })
  assert.equal(page.items.length, 2)
  assert.equal(page.recognition.actualProvider, 'nls')
  assert.equal(page.refinement.refinementEnabled, false)
  assert.ok(page.items[1].t0Ms > page.items[0].t0Ms)
  assert.notEqual(f.sockets[0].taskId, f.sockets[1].taskId)
  assert.equal(Number.isFinite(f.adapter.getLastRunDiagnostics().recognition.eventLoopP99Ms), true)
})

test('SEM-F12/F21/J20 network loss closes cloud generation and retry/resume never reconnect in that session', async t => {
  const f = await fixture(t)
  assert.equal((await f.coordinator.command('start')).ok, true)
  const sessionId = f.coordinator.getSnapshot().sessionId
  f.captures.at(-1).feed()
  await until(() => f.sockets[0].bytes === 3200)
  f.sockets[0].result('SentenceEnd', { index: 1, begin_time: 0, time: 100, result: '保留原文' })
  f.sockets[0].close()
  await until(() => f.coordinator.getSnapshot().recognition.actualProvider === 'local')
  f.captures.at(-1).feed()
  assert.equal((await f.coordinator.command('pause')).ok, true)
  assert.equal((await f.coordinator.command('resume')).ok, true)
  f.captures.at(-1).feed()
  assert.equal((await f.coordinator.command('stop')).ok, true)
  assert.equal(f.sockets.length, 1)
  const page = await f.history.getSessionPage({ sessionId, limit: 20, cursor: null })
  assert.equal(page.items.length, 1)
  assert.equal(page.recognition.fallbackCode, 'NLS_CONNECTION_CLOSED')
  assert.equal(page.recognition.actualProvider, 'local')
})

test('SEM-F12/J20 startup network failure does not open capture or silently switch to local', async t => {
  const f = await fixture(t); f.rejectOpen()
  const result = await f.coordinator.command('start')
  assert.equal(result.ok, false)
  assert.equal(f.captures.length, 0)
  assert.equal(f.coordinator.getSnapshot().phase, 'error')
  assert.equal(f.coordinator.getSnapshot().recognition.actualProvider, 'nls')
})

test('SEM-F12/J20 audio gap releases capture, persists fault, and explicit retry stays local', async t => {
  const f = await fixture(t)
  assert.equal((await f.coordinator.command('start')).ok, true)
  const sessionId = f.coordinator.getSnapshot().sessionId
  f.captures.at(-1).sequence = 1
  f.captures.at(-1).feed()
  await until(() => f.coordinator.getSnapshot().phase === 'error')
  assert.equal(f.captures[0].stopped, true)
  assert.equal(f.coordinator.getSnapshot().lastError.code, 'RECOGNITION_AUDIO_GAP')
  assert.equal((await f.coordinator.command('retry')).ok, true)
  assert.equal(f.sockets.length, 1)
  f.captures.at(-1).feed()
  assert.equal((await f.coordinator.command('stop')).ok, true)
  const page = await f.history.getSessionPage({ sessionId, limit: 20, cursor: null })
  assert.equal(page.recognition.faultCode, 'RECOGNITION_AUDIO_GAP')
  assert.equal(page.recognition.actualProvider, 'local')
  assert.equal(page.items.length, 0)
})

test('SEM-F06/J20 stop timeout preserves accepted final and never promotes partial', async t => {
  const f = await fixture(t)
  assert.equal((await f.coordinator.command('start')).ok, true)
  const sessionId = f.coordinator.getSnapshot().sessionId
  f.captures.at(-1).feed(); f.captures.at(-1).feed()
  await until(() => f.sockets[0].bytes === 6400)
  const socket = f.sockets[0]
  socket.result('SentenceEnd', { index: 1, begin_time: 0, time: 100, result: '保留原文' })
  socket.result('SentenceBegin', { index: 2, time: 100 })
  socket.result('TranscriptionResultChanged', { index: 2, time: 200, result: '仅临时字幕' })
  socket.withholdCompletion = true
  const result = await f.coordinator.command('stop')
  assert.equal(result.ok, false)
  assert.equal(f.coordinator.getSnapshot().lastError.code, 'NLS_STOP_TIMEOUT')
  assert.equal((await f.coordinator.command('stop')).ok, true)
  const page = await f.history.getSessionPage({ sessionId, limit: 20, cursor: null })
  assert.equal(page.items.length, 1)
  assert.equal(page.items[0].text, '保留原文')
  assert.equal(page.recognition.faultCode, 'NLS_STOP_TIMEOUT')
  assert.equal(socket.commands.filter(x => x === 'StopTranscription').length, 1)
})

test('SEM-F12/J20 tail discarded by capture cannot be reported as successful cloud stop', async t => {
  const f = await fixture(t)
  assert.equal((await f.coordinator.command('start')).ok, true)
  f.captures[0].stopMetrics = { mic: { discardedAtStop: 1 } }
  const result = await f.coordinator.command('stop')
  assert.equal(result.ok, false)
  assert.equal(f.coordinator.getSnapshot().recognition.faultCode, 'RECOGNITION_AUDIO_GAP')
  assert.equal(f.captures[0].stopped, true)
})

test('SEM-F07/J20 storage loss during cloud pause is reported as storage failure', async t => {
  const f = await fixture(t)
  assert.equal((await f.coordinator.command('start')).ok, true)
  f.captures[0].feed()
  await until(() => f.sockets[0].bytes === 3200)
  f.setStorageUnavailable(true)
  const result = await f.coordinator.command('pause')
  assert.equal(result.ok, false)
  assert.equal(f.coordinator.getSnapshot().lastError.scope, 'storage')
  assert.equal(f.captures[0].stopped, true)
  f.setStorageUnavailable(false)
  const retry = await f.coordinator.command('retry')
  assert.equal(retry.ok, true, retry.code)
  assert.equal((await f.coordinator.command('stop')).ok, true)
})

test('SEM-F04/J20 completion without SentenceEnd rejects stop and removes the abandoned partial', async t => {
  const f = await fixture(t)
  assert.equal((await f.coordinator.command('start')).ok, true)
  f.captures[0].feed()
  await until(() => f.sockets[0].bytes === 3200)
  const socket = f.sockets[0]
  socket.result('SentenceBegin', { index: 1, time: 0 })
  socket.result('TranscriptionResultChanged', { index: 1, time: 100, result: '尚未稳定' })
  socket.omitFinal = true
  const result = await f.coordinator.command('stop')
  assert.equal(result.ok, false)
  assert.equal(f.coordinator.getSnapshot().recognition.faultCode, 'NLS_INVALID_RESPONSE')
  assert.equal((await f.gateway.getStats()).captionEvents, 0)
})

test('SEM-F12/F14/J20 repeated slow sends remain continuous for three minutes', async t => {
  const clock = createJitteredClock()
  const f = await fixture(t, 'loopback', { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer })
  assert.equal((await f.coordinator.command('start')).ok, true)
  const socket = f.sockets[0]
  const send = socket.send.bind(socket)
  socket.send = (data, options, callback) => {
    if (typeof data !== 'string' && (socket.bytes + data.byteLength) % 320000 === 0) {
      send(data, options, () => clock.setTimer(callback, 150))
    } else send(data, options, callback)
  }
  for (let i = 0; i < 1800; i++) {
    f.captures[0].feed()
    await clock.advanceTo(i * 100)
    assert.equal(f.coordinator.getSnapshot().phase, 'listening')
  }
  await clock.advanceTo(183000)
  await until(() => socket.bytes === 1800 * 3200)
  assert.equal(f.coordinator.getSnapshot().recognition.actualProvider, 'nls')
  assert.equal((await f.coordinator.command('stop')).ok, true)
})

test('SEM-F12/F21/J20 healthy three-minute cloud segment remains cloud and commits once', async t => {
  const clock = createJitteredClock()
  const f = await fixture(t, 'loopback', { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer })
  assert.equal((await f.coordinator.command('start')).ok, true)
  const sessionId = f.coordinator.getSnapshot().sessionId
  f.captures[0].feed(); await clock.advanceTo(100)
  await until(() => f.sockets[0].bytes === 3200)
  f.sockets[0].result('SentenceBegin', { index: 1, time: 0 })
  f.sockets[0].result('TranscriptionResultChanged', { index: 1, time: 100, result: '临时字幕' })
  for (let i = 1; i < 1800; i++) {
    f.captures[0].feed(); await clock.advanceTo((i + 1) * 100)
  }
  await clock.advanceTo(183000)
  await until(() => f.sockets[0].bytes === 1800 * 3200)
  assert.equal(f.coordinator.getSnapshot().recognition.actualProvider, 'nls')
  assert.equal(f.coordinator.getSnapshot().phase, 'listening')
  assert.equal(f.coordinator.getSnapshot().sessionId, sessionId)
  assert.equal(f.coordinator.getSnapshot().recognition.fallbackCode, null)
  assert.equal((await f.coordinator.command('stop')).ok, true)
  const page = await f.history.getSessionPage({ sessionId, limit: 20, cursor: null })
  assert.equal(page.items.length, 1)
  assert.equal(page.recognition.actualProvider, 'nls')
  assert.equal(page.recognition.fallbackCode, null)
  assert.equal(page.recognition.faultCode, null)
})

test('dual-source cloud NLS transcribes loopback (remote) and mic (self) concurrently and supports fallback cleanly', async t => {
  const f = await fixture(t, 'dual')
  assert.equal((await f.coordinator.command('start')).ok, true)
  const sessionId = f.coordinator.getSnapshot().sessionId
  assert.equal(f.sockets.length, 2)

  f.captures[0].feed('loopback')
  f.captures[0].feed('mic')
  await until(() => f.sockets.every(s => s.bytes >= 3200))

  f.sockets[0].result('SentenceBegin', { index: 1, time: 0 })
  f.sockets[0].result('SentenceEnd', { index: 1, begin_time: 0, time: 100, result: '对方云端发言' })
  f.sockets[1].result('SentenceBegin', { index: 1, time: 0 })
  f.sockets[1].result('SentenceEnd', { index: 1, begin_time: 0, time: 100, result: '我方云端发言' })
  await until(() => f.coordinator.getCaptionState().segments.length === 2)

  // Drop one cloud WebSocket -> triggers cold local fallback while staying alive until stop
  f.sockets[0].close()
  await until(() => f.coordinator.getSnapshot().recognition?.actualProvider === 'local')
  f.captures[0].feed('loopback')
  f.captures[0].feed('mic')

  assert.equal((await f.coordinator.command('stop')).ok, true)
  const transcript = await f.gateway.getSessionTranscript(sessionId)
  assert.equal(transcript.session.mode, 'dual')
  assert.equal(transcript.session.sourceId, 'dual')
  assert.deepEqual(
    transcript.segments.map((s) => [s.sourceId, s.speaker, s.text]),
    [
      ['loopback', 'remote', '对方云端发言'],
      ['mic', 'self', '我方云端发言']
    ]
  )
})

async function dashscopeFixture (t, sourceId = 'mic', providerOptions = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dashscope-runtime-'))
  const b = boundaries()
  const dsSockets = []
  class DashScopeSocket extends EventEmitter {
    constructor (url, options) {
      super()
      this.url = url
      this.options = options
      this.bufferedAmount = 0
      this.bytes = 0
      this.actions = []
      dsSockets.push(this)
      setImmediate(() => this.emit('open'))
    }

    send (data, options, callback) {
      if (typeof options === 'function') callback = options
      if (typeof data === 'string') {
        const message = JSON.parse(data)
        this.taskId = message.header.task_id
        this.actions.push(message.header.action)
        if (message.header.action === 'run-task') {
          setImmediate(() => this.serverEvent('task-started'))
        } else if (message.header.action === 'finish-task') {
          setImmediate(() => this.serverEvent('task-finished'))
        }
      } else {
        this.bytes += data.byteLength
      }
      callback?.()
    }

    serverEvent (event, payload = {}) {
      this.emit('message', Buffer.from(JSON.stringify({
        header: { task_id: this.taskId, event },
        payload
      })), false)
    }

    ping () { this.emit('pong') }
    close () { this.closed = true; this.emit('close') }
    terminate () { this.terminated = true; this.close() }
  }

  let coordinator
  const settings = new RecognitionSettings({
    directory: path.join(directory, 'settings'),
    isActive: () => !!coordinator?.getSnapshot().sessionId
  })
  settings.update({
    expectedRevision: 0,
    strategy: 'cloud-primary',
    cloudProvider: 'dashscope',
    appKey: '',
    modelLabel: '',
    dashscopeModel: 'paraformer-realtime-v2',
    dashscopeVocabularyId: 'vocab-demo',
    cloudDisclosureAccepted: true,
    dashscopeCredential: { apiKey: 'sk-dashscope-journey-key' }
  })
  const gateway = new StorageGateway({ databasePath: path.join(directory, 'subtitle.sqlite3'), electron: b.electron, maxRestarts: 1 })
  const { StorageWorkerHost } = require('../../src/runtime/storage-worker/worker-host')
  gateway.hostFactory = options => new StorageWorkerHost({ ...options, electron: b.electron })
  const recorder = new SqliteSessionRecorder({ gateway })
  const adapter = new RecognitionRuntimeAdapter({
    electron: b.electron,
    recognitionSettings: settings,
    providerFactory: options => new DashScopeRealtimeProvider({ ...options, WebSocket: DashScopeSocket, timeoutMs: 300, ...providerOptions })
  })
  coordinator = new SessionCoordinator({
    adapter,
    recognitionSettings: settings,
    persistenceSink: recorder,
    runtimeOptions: resolveRuntimeOptions({ LIVE_SUBTITLE_DEV_MODEL: DEV_MODEL_VALUE }),
    configuration: sourceId === 'dual'
      ? { onboardingCompleted: true, onboardingPreset: 'dual', mic: true, loopback: true }
      : { onboardingCompleted: true, onboardingPreset: sourceId === 'mic' ? 'dictation' : 'meeting', mic: sourceId === 'mic', loopback: sourceId === 'loopback' }
  })
  t.after(async () => {
    await coordinator.dispose()
    await gateway.shutdown()
    settings.close()
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  return { ...b, dsSockets, coordinator, adapter, settings, gateway, history: new HistoryService({ gateway, showSaveDialog: async () => ({ canceled: true }) }) }
}

test('DashScope end-to-end streaming handles heartbeat, nullable partial timing, persistence, and clean cold local fallback', async t => {
  const f = await dashscopeFixture(t, 'mic')
  assert.equal((await f.coordinator.command('start')).ok, true)
  const sessionId = f.coordinator.getSnapshot().sessionId
  assert.equal(f.coordinator.getSnapshot().recognition.actualProvider, 'dashscope')
  assert.equal(buildRuntimeView(f.coordinator.getSnapshot()).status.message, '云端识别')
  assert.equal(f.dsSockets.length, 1)
  assert.equal(f.dsSockets[0].options.headers.Authorization, 'Bearer sk-dashscope-journey-key')

  f.captures[0].feed()
  f.captures[0].feed()
  await until(() => f.dsSockets[0].bytes === 6400)

  f.dsSockets[0].serverEvent('result-generated', { output: { sentence: { heartbeat: true } } })
  f.dsSockets[0].serverEvent('result-generated', {
    output: { sentence: { sentence_id: 0, text: '临时 DashScope', begin_time: 0, end_time: null, sentence_end: false } }
  })
  f.dsSockets[0].serverEvent('result-generated', {
    output: { sentence: { sentence_id: 0, text: '百炼首句完成。', begin_time: 0, end_time: 150, sentence_end: true } }
  })
  await until(() => f.coordinator.getCaptionState().segments.some(s => s.kind === 'final'))

  f.dsSockets[0].close()
  await until(() => f.coordinator.getSnapshot().recognition?.actualProvider === 'local')
  await until(() => f.coordinator.getSnapshot().recognitionProgress?.phase === 'local')
  assert.equal((await f.coordinator.command('stop')).ok, true)

  const page = await f.history.getSessionPage({ sessionId, limit: 20, cursor: null })
  assert.equal(page.items.length, 1)
  assert.equal(page.items[0].text, '百炼首句完成。')
  assert.equal(page.recognition.binding.provider, 'dashscope')
  assert.equal(page.recognition.binding.modelLabel, 'paraformer-realtime-v2')
  assert.equal(page.recognition.actualProvider, 'local')
  assert.equal(page.recognition.fallbackCode, 'DASHSCOPE_CONNECTION_CLOSED')
})

test('Dual-source DashScope secondary-only (mic) fault triggers atomic session-wide takeover with zero mixed cloud/local state', async t => {
  const f = await dashscopeFixture(t, 'dual')
  const observedSnapshots = []
  f.coordinator.onSnapshot(snapshot => observedSnapshots.push(snapshot))

  assert.equal((await f.coordinator.command('start')).ok, true)
  const sessionId = f.coordinator.getSnapshot().sessionId
  assert.equal(f.dsSockets.length, 2)
  assert.equal(f.coordinator.getSnapshot().recognition.actualProvider, 'dashscope')

  f.captures[0].feed('loopback')
  f.captures[0].feed('mic')
  await until(() => f.dsSockets.every(s => s.bytes >= 3200))

  f.dsSockets[0].serverEvent('result-generated', {
    output: { sentence: { sentence_id: 0, text: '对方百炼字幕。', begin_time: 0, end_time: 100, sentence_end: true } }
  })
  f.dsSockets[1].serverEvent('result-generated', {
    output: { sentence: { sentence_id: 0, text: '我方百炼字幕。', begin_time: 0, end_time: 100, sentence_end: true } }
  })
  await until(() => f.coordinator.getCaptionState().segments.length === 2)

  // Fault ONLY the secondary source (sockets[1] = mic); primary (sockets[0] = loopback) is healthy
  const primaryBytesBeforeFault = f.dsSockets[0].bytes
  f.dsSockets[1].close()

  // Both cloud sockets must be aborted immediately and session must transition atomically to local
  await until(() => f.coordinator.getSnapshot().recognition?.actualProvider === 'local')
  await until(() => f.coordinator.getSnapshot().recognitionProgress?.phase === 'local')
  assert.equal(f.dsSockets[0].closed, true, 'healthy primary cloud socket must be aborted on secondary fault')
  assert.equal(f.dsSockets[1].closed, true)

  // Feed new frames for BOTH sources after takeover -> must go to fallback worker, NEVER to primary cloud socket
  f.captures[0].feed('loopback')
  f.captures[0].feed('mic')
  const fallbackWorker = f.children.find(child => child.configuration && !child.configuration.cloudAudio)
  assert.ok(fallbackWorker, 'local fallback worker must be started')
  await until(() => fallbackWorker.frames.length >= 2)
  assert.equal(f.dsSockets[0].bytes, primaryBytesBeforeFault, 'no cloud audio may continue after session-wide takeover')

  // Verify every emitted snapshot had a clean atomic provider state (never mixed or half-local)
  const providers = observedSnapshots
    .filter(s => s.sessionId === sessionId && s.recognition?.resultStatus === 'known')
    .map(s => s.recognition.actualProvider)
  const firstLocal = providers.indexOf('local')
  assert.ok(firstLocal > 0)
  assert.equal(providers.slice(0, firstLocal).every(p => p === 'dashscope'), true)
  assert.equal(providers.slice(firstLocal).every(p => p === 'local'), true)

  assert.equal((await f.coordinator.command('stop')).ok, true)
  const transcript = await f.gateway.getSessionTranscript(sessionId)
  assert.equal(transcript.recognition.binding.provider, 'dashscope')
  assert.equal(transcript.recognition.actualProvider, 'local')
  assert.equal(transcript.recognition.fallbackCode, 'DASHSCOPE_CONNECTION_CLOSED')
  assert.deepEqual(
    transcript.segments.map(s => [s.sourceId, s.speaker, s.text]),
    [
      ['loopback', 'remote', '对方百炼字幕。'],
      ['mic', 'self', '我方百炼字幕。']
    ]
  )
})

function assertReleased (f) {
  assert.equal(f.adapter.session, null)
  assert.equal(f.adapter.cloudPort, null)
  assert.equal(f.adapter.providers.size, 0)
  assert.ok(!f.adapter.takeoverTimer)
  assert.ok(f.dsSockets.every(s => s.closed))
  assert.ok(f.children.filter(c => !c.storage).every(c => c.exitCode === 0))
  assert.ok(f.captures.every(c => c.stopped))
}

test('dual DashScope waits for both replay queues and keeps caption cursors across local pause/resume', async t => {
  let clock = 0
  const f = await dashscopeFixture(t, 'dual', { now: () => clock })
  const events = []
  f.coordinator.onCaption(event => events.push(event))
  const progress = []
  f.coordinator.onSnapshot(snapshot => {
    const phase = snapshot.recognitionProgress?.phase
    if (phase && progress.at(-1) !== phase) progress.push(phase)
  })
  assert.equal((await f.coordinator.command('start')).ok, true)
  const { sessionId } = f.coordinator.getSnapshot()
  const ids = f.adapter.session.sourceIds
  for (const id of ids) f.captures[0].feed(id)
  await until(() => f.dsSockets.every(s => s.bytes === 3200))
  for (const socket of f.dsSockets) socket.serverEvent('result-generated', {
    output: { sentence: { sentence_id: 1, text: '云端', begin_time: 0, end_time: 100, sentence_end: true } }
  })
  for (let i = 0; i < 6; i++) {
    clock += 100
    f.captures[0].feed('mic')
    await until(() => f.dsSockets[ids.indexOf('mic')].bytes === (i + 2) * 3200)
  }
  f.dsSockets[ids.indexOf('loopback')].close()
  await until(() => progress.includes('local'))
  assert.deepEqual(progress, ['loading', 'replaying', 'local'])
  const localWorker = f.children.find(c => c.configuration && !c.configuration.cloudAudio)
  assert.equal(localWorker.frames.length, 6)

  // The null recognizer emits no text. Inject contract-valid finals at the
  // worker host boundary with the same worker-local IDs in each generation.
  function emitFinals (child) {
    for (const sourceId of ids) child.emit('message', { type: 'caption', event: {
      sessionId, schemaVersion: 1, sourceId, sequence: 1, revision: 1,
      segmentId: 'seg-' + sourceId + '-1', kind: 'final', text: '本地', t0: 0.1, t1: 0.2, translation: null
    } })
  }
  emitFinals(localWorker)
  assert.equal((await f.coordinator.command('pause')).ok, true)
  assertReleased(f)
  assert.equal((await f.coordinator.command('resume')).ok, true)
  const resumed = f.children.at(-1)
  assert.ok(!resumed.configuration.cloudAudio)
  assert.equal(f.adapter.cloudPort, null)
  assert.equal(f.dsSockets.length, 2)
  assert.equal(f.coordinator.getSnapshot().recognition.actualProvider, 'local')
  for (const id of ids) f.captures.at(-1).feed(id)
  await until(() => resumed.frames.length === 2)
  emitFinals(resumed)
  assert.equal((await f.coordinator.command('stop')).ok, true)
  for (const id of ids) assert.deepEqual(events.filter(e => e.sourceId === id).map(e => e.sequence), [1, 2, 3])
  assert.equal(new Set(events.map(e => e.segmentId)).size, 6)
  assert.equal((await f.gateway.getSessionTranscript(sessionId)).segments.length, 6)
  assertReleased(f)
})

for (const code of ['RECOGNITION_AUDIO_GAP', 'DASHSCOPE_BUFFER_EXCEEDED']) {
  test('dual DashScope releases both sources and retries locally after ' + code, async t => {
    let clock = 0
    const f = await dashscopeFixture(t, 'dual', { now: () => clock })
    assert.equal((await f.coordinator.command('start')).ok, true)
    const { sessionId } = f.coordinator.getSnapshot()
    const ids = f.adapter.session.sourceIds
    const mic = f.dsSockets[ids.indexOf('mic')]
    if (code === 'RECOGNITION_AUDIO_GAP') {
      // Cloud ACKs keep up while the mic replay cut rolls out of retention.
      for (let i = 0; i < 601; i++) {
        clock += 100
        f.captures[0].feed('mic')
        await turn()
        await turn()
      }
      await until(() => mic.bytes === 601 * 3200)
      f.dsSockets[ids.indexOf('loopback')].close()
    } else {
      mic.bufferedAmount = 64000
      f.captures[0].feed('mic')
    }
    await until(() => f.coordinator.getSnapshot().phase === 'error' && !f.adapter.session)
    assert.equal(f.coordinator.getSnapshot().lastError.code, code)
    assert.equal(f.children.filter(c => !c.storage).length, 1)
    assertReleased(f)
    for (const router of f.adapter.routers.values()) {
      assert.equal(router.actualProvider, 'dashscope')
      assert.equal(router.pendingFallback, null)
      assert.equal(router.faultCode, code)
    }
    assert.equal((await f.coordinator.command('retry')).ok, true)
    assert.equal(f.dsSockets.length, 2)
    for (const router of f.adapter.routers.values()) assert.equal(router.actualProvider, 'local')
    for (const id of ids) f.captures.at(-1).feed(id)
    assert.equal((await f.coordinator.command('stop')).ok, true)
    const { recognition } = await f.gateway.getSessionTranscript(sessionId)
    assert.equal(recognition.faultCode, code)
    assert.equal(recognition.fallbackCode, code)
    assert.equal(recognition.actualProvider, 'local')
    assertReleased(f)
  })
}

for (const phase of ['loading', 'replaying']) {
  test('dual DashScope stop during ' + phase + ' closes both workers and ports', async t => {
    const f = await dashscopeFixture(t, 'dual')
    assert.equal((await f.coordinator.command('start')).ok, true)
    let retiring
    f.coordinator.onSnapshot(snapshot => {
      if (!retiring && snapshot.recognitionProgress?.phase === phase) retiring = f.coordinator.command('stop')
    })
    for (const id of f.adapter.session.sourceIds) f.captures[0].feed(id)
    await until(() => f.dsSockets.every(s => s.bytes === 3200))
    f.dsSockets[1].close()
    await until(() => !!retiring)
    const result = await retiring
    if (phase === 'loading') {
      assert.equal(result.code, 'RECOGNITION_FALLBACK_FAILED')
      assert.equal((await f.coordinator.command('stop')).ok, true)
    } else {
      assert.equal(result.ok, true)
      assert.equal(f.children.find(c => c.configuration && !c.configuration.cloudAudio).frames.length, 2)
    }
    assertReleased(f)
  })
}

test('dual DashScope stop drains the last PCM frames before finish-task on both sockets', async t => {
  const f = await dashscopeFixture(t, 'dual')
  assert.equal((await f.coordinator.command('start')).ok, true)
  for (const id of f.adapter.session.sourceIds) {
    f.captures[0].feed(id)
    f.captures[0].feed(id)
  }
  assert.equal((await f.coordinator.command('stop')).ok, true)
  for (const socket of f.dsSockets) {
    assert.equal(socket.bytes, 6400)
    assert.deepEqual(socket.actions, ['run-task', 'finish-task'])
  }
  assertReleased(f)
})

test('dual DashScope abort during replay interrupts drain and closes all resources', async t => {
  const f = await dashscopeFixture(t, 'dual')
  assert.equal((await f.coordinator.command('start')).ok, true)
  for (const id of f.adapter.session.sourceIds) f.captures[0].feed(id)
  await until(() => f.dsSockets.every(s => s.bytes === 3200))
  let stopping
  f.coordinator.onSnapshot(snapshot => {
    if (snapshot.recognitionProgress?.phase !== 'replaying' || stopping) return
    const controller = new AbortController()
    stopping = assert.rejects(f.adapter.stop({ signal: controller.signal }), { code: 'DASHSCOPE_CANCELLED' })
    controller.abort()
  })
  f.dsSockets[0].close()
  await until(() => !!stopping)
  await stopping
  assertReleased(f)
  assert.equal((await f.coordinator.command('stop')).ok, true)
})

test('dual DashScope cancellation while the native child configures waits for its exact exit', async t => {
  const f = await dashscopeFixture(t, 'dual')
  assert.equal((await f.coordinator.command('start')).ok, true)
  f.holdLocalConfiguration()
  f.dsSockets[0].close()
  await until(() => f.children.some(child => child.releaseConfiguration))
  const local = f.children.find(child => child.releaseConfiguration)
  const stopping = assert.rejects(f.adapter.stop({ signal: AbortSignal.abort() }), { code: 'DASHSCOPE_CANCELLED' })
  await until(() => local.held.length > 0)
  local.releaseConfiguration()
  await stopping
  assert.equal(local.frames.length, 0)
  assertReleased(f)
  assert.equal((await f.coordinator.command('stop')).ok, true)
})
