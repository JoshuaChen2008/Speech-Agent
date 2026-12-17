'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { MessageChannel } = require('node:worker_threads')
const test = require('node:test')

const { CaptureStream } = require('../../src/runtime/wasapi-audio/capture-stream')
const { WasapiUtilityHost } = require('../../src/runtime/wasapi-audio/utility-host')
const { serve } = require('../../src/runtime/wasapi-audio/utility')
const { RealtimeRuntimeAdapter } = require('../../src/runtime/realtime-runtime-adapter')

function makeNativeStub ({ endpointId = '{0.0.0}.{stub-device}', chunks = [], failOnRead = null, failOnStart = null } = {}) {
  let stopped = false
  let changed = false
  let index = 0
  return {
    supportsProcessLoopback: false,
    triggerChange () { changed = true },
    enumerateDevices () {
      return [
        { endpointId: 'lb-1', label: 'Headphones (Stub)', kind: 'loopback', isDefault: true, isCommunicationsDefault: true },
        { endpointId: 'mic-1', label: 'USB Mic (Stub)', kind: 'mic', isDefault: true, isCommunicationsDefault: false }
      ]
    },
    takeDeviceChange () {
      const value = changed
      changed = false
      return value
    },
    startCapture (target) {
      if (failOnStart) throw failOnStart
      if (target.mode === 'process-loopback') throw Object.assign(new Error('AUDIO_TARGET_UNSUPPORTED'), { code: 'AUDIO_TARGET_UNSUPPORTED' })
      stopped = false
      return endpointId
    },
    readCapture () {
      if (failOnRead && index >= failOnRead.after) throw failOnRead.error
      const next = chunks[index] || new Float32Array(0)
      index += 1
      return next
    },
    stopCapture () {
      stopped = true
      return true
    },
    isStopped () { return stopped }
  }
}

test('CaptureStream emits zero-padded 100ms heartbeat frames during silence and throttled normalized levels', (t) => {
  const { port1, port2 } = new MessageChannel()
  t.after(() => { try { port1.close() } catch {}; try { port2.close() } catch {} })
  const receivedFrames = []
  let resolveEnded
  const ended = new Promise((resolve) => { resolveEnded = resolve })
  port2.on('message', (msg) => {
    if (msg.type === 'ready') port2.postMessage({ type: 'credits', sourceId: 'loopback', count: 10, consumed: 0 })
    else if (msg.type === 'frame') receivedFrames.push(msg)
    else if (msg.type === 'end') resolveEnded()
  })
  port2.start()

  let nowMs = 0
  const levels = []
  const loud = new Float32Array(1600).fill(0.25)
  const native = makeNativeStub({
    endpointId: '{0.0.0}.{secret-hardware-id}',
    chunks: [new Float32Array(0), new Float32Array(0), new Float32Array(0), loud]
  })
  const stream = new CaptureStream({
    native,
    target: { mode: 'default-endpoint', kind: 'loopback' },
    sessionId: 'sess-1',
    maxQueueMs: 2000,
    port: port1,
    notify: (event) => levels.push(event),
    now: () => nowMs
  })

  return (async () => {
    // 3 silent 100ms ticks -> 3 zero frames + 1 level event (0, 0)
    for (const tMs of [100, 200, 300]) {
      nowMs = tMs
      stream.tick()
    }
    // 3 ticks with 1 frame of 0.25 amplitude + 2 silent -> 2nd level event (> 0)
    for (const tMs of [400, 500, 600]) {
      nowMs = tMs
      stream.tick()
    }
    const deadline = Date.now() + 2000
    while (stream.flow.metrics().sentFrames < 6 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    const metrics = stream.stop({ flush: true })
    await ended
    assert.equal(receivedFrames.length, 6)
    assert.deepEqual(receivedFrames.map(f => f.sequence), [0, 1, 2, 3, 4, 5])
    assert.equal(receivedFrames[0].samples.every(s => s === 0), true)
    assert.equal(receivedFrames[3].samples[0], 0.25)
    assert.equal(levels.length, 2)
    assert.deepEqual(levels[0], { type: 'level', sessionId: 'sess-1', sourceId: 'loopback', rms: 0, peak: 0 })
    assert.ok(levels[1].rms > 0.1 && levels[1].rms <= 1)
    assert.equal(levels[1].peak, 0.25)
    assert.match(metrics.loopback.endpointIdSha256, /^[a-f0-9]{64}$/)
    assert.doesNotMatch(JSON.stringify(metrics), /secret-hardware-id/)
  })()
})

test('utility serve handles list, hotplug change, probe, and readCapture disconnect fault', async (t) => {
  const parent = new EventEmitter()
  const posted = []
  parent.postMessage = (msg) => posted.push(msg)
  const native = makeNativeStub({
    failOnRead: { after: 0, error: Object.assign(new Error('AUDIO_DEVICE_DISCONNECTED'), { code: 'AUDIO_DEVICE_DISCONNECTED' }) }
  })
  const cleanup = serve(parent, () => native)
  t.after(() => {
    // stop any timers without exiting test process
    cleanup()
  })

  parent.emit('message', { data: { id: 1, type: 'list' }, ports: [] })
  const listMsg = posted.find(m => m.id === 1)
  assert.equal(listMsg.value.supportsProcessLoopback, false)
  assert.equal(listMsg.value.devices.length, 2)

  // Missing port for start fails closed
  parent.emit('message', { data: { id: 2, type: 'start', args: { sessionId: 's-1', target: { mode: 'default-endpoint', kind: 'mic' }, maxQueueMs: 2000 } }, ports: [] })
  assert.equal(posted.find(m => m.id === 2).code, 'AUDIO_CAPTURE_FAILED')

  // Probe starts and disconnects on first read tick -> emits fault
  parent.emit('message', { data: { id: 3, type: 'probe', args: { sessionId: 'probe-1', target: { mode: 'endpoint', kind: 'mic', endpointId: 'mic-1' } } }, ports: [] })
  assert.equal(posted.find(m => m.id === 3).value, null)
  await new Promise(resolve => setTimeout(resolve, 40))
  const fault = posted.find(m => m.type === 'fault')
  assert.equal(fault.sessionId, 'probe-1')
  assert.equal(fault.code, 'AUDIO_DEVICE_DISCONNECTED')
})

test('WasapiUtilityHost manages requests, unexpected child exit and dispose', async () => {
  const children = []
  const fakeElectron = {
    utilityProcess: {
      fork () {
        const child = new EventEmitter()
        child.messages = []
        child.killed = false
        child.postMessage = (msg) => {
          child.messages.push(msg)
          if (msg.type === 'list') {
            queueMicrotask(() => child.emit('message', { id: msg.id, value: { devices: [], supportsProcessLoopback: false } }))
          } else if (msg.type === 'close') {
            queueMicrotask(() => child.emit('exit', 0))
          }
        }
        child.kill = () => { child.killed = true; child.emit('exit', 1) }
        children.push(child)
        return child
      }
    }
  }
  let fatalCount = 0
  const host = new WasapiUtilityHost({ electron: fakeElectron, env: {}, onFatalError: () => { fatalCount += 1 } })
  const events = []
  host.onControl(e => events.push(e))

  const listResult = await host.request('list')
  assert.equal(listResult.supportsProcessLoopback, false)

  // Unexpected non-zero exit triggers fault + onFatalError
  children[0].emit('exit', 1)
  assert.equal(fatalCount, 1)
  assert.deepEqual(events, [{ type: 'fault', code: 'AUDIO_NATIVE_UNAVAILABLE' }])

  // Next request re-forks cleanly and dispose shuts it down
  await host.request('list')
  assert.equal(children.length, 2)
  await host.dispose()
  assert.equal(children[1].killed, false)
})

test('RealtimeRuntimeAdapter routes Wasapi host level and fault while preserving AudioHostController compatibility', async () => {
  const { port1, port2 } = new MessageChannel()
  port1.close(); port2.close()
  const hostEvents = []
  const fakeWasapiHost = {
    controlListeners: new Set(),
    calls: [],
    onControl (fn) { this.controlListeners.add(fn); return () => this.controlListeners.delete(fn) },
    emitControl (msg) { for (const fn of this.controlListeners) fn(msg) },
    async startCapture (opts) { this.calls.push(opts); return { loopback: { endpointIdSha256: 'a'.repeat(64) } } },
    async stopCapture () { return { metrics: {} } },
    async dispose () {}
  }
  const fakeWorker = {
    lastStats: null, droppedCaptionCount: 0, exited: null,
    onCaption () { return () => {} }, onStats () { return () => {} },
    onControl () { return () => {} }, onExit () { return () => {} },
    async start () {}, attachPort () {}, async waitForEnd () { return true },
    async shutdown () { return { graceful: true } }
  }
  const adapter = new RealtimeRuntimeAdapter({
    electron: { MessageChannelMain: class { constructor () { return new MessageChannel() } } },
    hostFactory: () => fakeWasapiHost,
    workerFactory: () => fakeWorker
  })
  const levels = []
  const errors = []
  adapter.onAudioLevel(e => levels.push(e))
  adapter.onError(e => errors.push(e))

  await adapter.start({
    sessionId: 'sess-wasapi',
    sourceIds: ['loopback'],
    captureTarget: { mode: 'endpoint', kind: 'loopback', endpointId: 'lb-1' },
    profile: 'fast'
  })
  assert.deepEqual(fakeWasapiHost.calls[0].target, { mode: 'endpoint', kind: 'loopback', endpointId: 'lb-1' })

  fakeWasapiHost.emitControl({ type: 'level', sessionId: 'sess-wasapi', sourceId: 'loopback', rms: 0.3, peak: 0.5 })
  assert.equal(levels.length, 1)
  assert.equal(levels[0].rms, 0.3)

  fakeWasapiHost.emitControl({ type: 'fault', code: 'AUDIO_DEVICE_DISCONNECTED' })
  assert.equal(errors.length, 1)
  assert.equal(errors[0].code, 'AUDIO_DEVICE_DISCONNECTED')
  assert.equal(errors[0].nextAction, 'open-settings')
  await adapter.dispose()
  void hostEvents
})

if (process.platform === 'win32') {
  test('real wasapi_audio_native.node enumerates devices, reserves process-loopback and rejects missing endpointId', () => {
    const native = require('../../src/native/wasapi-audio/wasapi_audio_native.node')
    assert.equal(native.supportsProcessLoopback, false)
    const devices = native.enumerateDevices()
    assert.equal(Array.isArray(devices), true)
    for (const dev of devices) {
      assert.equal(typeof dev.endpointId, 'string')
      assert.ok(dev.endpointId.length > 0)
      assert.equal(typeof dev.label, 'string')
      assert.ok(['loopback', 'mic'].includes(dev.kind))
      assert.equal(typeof dev.isDefault, 'boolean')
      assert.equal(typeof dev.isCommunicationsDefault, 'boolean')
    }
    assert.throws(
      () => native.startCapture({ mode: 'process-loopback', kind: 'loopback', targetPid: 1 }),
      (err) => err?.code === 'AUDIO_TARGET_UNSUPPORTED'
    )
    assert.throws(
      () => native.startCapture({ mode: 'endpoint', kind: 'loopback', endpointId: 'nonexistent-endpoint-0000' }),
      (err) => err?.code === 'AUDIO_DEVICE_NOT_FOUND'
    )
    assert.throws(() => native.readCapture('invalid'), (err) => err?.code === 'AUDIO_TARGET_INVALID')
    assert.throws(() => native.stopCapture('invalid'), (err) => err?.code === 'AUDIO_TARGET_INVALID')
    assert.equal(native.stopCapture('loopback'), true)
    assert.equal(native.stopCapture('mic'), true)
  })
}

test('utility serve runs concurrent dual-source capture and rolls back partial start failure', async (t) => {
  const startedKinds = []
  const stoppedKinds = []
  const fakeParentMessages = []
  const parent = new EventEmitter()
  parent.postMessage = (msg) => fakeParentMessages.push(msg)

  // 1) Rollback when second target fails to start
  let failSecond = true
  const native = {
    enumerateDevices: () => [],
    takeDeviceChange: () => false,
    startCapture (target) {
      if (failSecond && target.kind === 'mic') {
        const err = new Error('AUDIO_PERMISSION_DENIED')
        err.code = 'AUDIO_PERMISSION_DENIED'
        throw err
      }
      startedKinds.push(target.kind)
      return `endpoint-${target.kind}`
    },
    readCapture () { return new Float32Array(1600).fill(0.1) },
    stopCapture (kind) { stoppedKinds.push(kind) }
  }
  const cleanup = serve(parent, () => native)
  t.after(() => cleanup())

  const chFail = new MessageChannel()
  parent.emit('message', {
    data: {
      id: 1,
      type: 'start',
      args: {
        sessionId: 'dual-fail',
        maxQueueMs: 1000,
        targets: [
          { mode: 'default-endpoint', kind: 'loopback' },
          { mode: 'default-endpoint', kind: 'mic' }
        ]
      }
    },
    ports: [chFail.port1]
  })
  assert.deepEqual(startedKinds, ['loopback'])
  assert.deepEqual(stoppedKinds, ['loopback'])
  assert.equal(fakeParentMessages.at(-1).code, 'AUDIO_PERMISSION_DENIED')
  chFail.port2.close()

  // 2) Full dual-source start -> per-source frames/levels/credits -> merged end
  failSecond = false
  startedKinds.length = 0
  stoppedKinds.length = 0
  fakeParentMessages.length = 0
  const chOk = new MessageChannel()
  const workerMsgs = []
  let endedResolve
  const ended = new Promise((resolve) => { endedResolve = resolve })
  chOk.port2.on('message', (msg) => {
    workerMsgs.push(msg)
    if (msg.type === 'ready') {
      for (const sourceId of msg.sourceIds) {
        chOk.port2.postMessage({ type: 'credits', sourceId, count: 10, consumed: 0 })
      }
    } else if (msg.type === 'end') {
      endedResolve(msg)
    }
  })
  chOk.port2.start()

  parent.emit('message', {
    data: {
      id: 2,
      type: 'start',
      args: {
        sessionId: 'dual-ok',
        maxQueueMs: 1000,
        targets: [
          { mode: 'default-endpoint', kind: 'loopback' },
          { mode: 'default-endpoint', kind: 'mic' }
        ]
      }
    },
    ports: [chOk.port1]
  })
  const startReply = fakeParentMessages.find((m) => m.id === 2)
  assert.ok(startReply.value.loopback?.endpointIdSha256)
  assert.ok(startReply.value.mic?.endpointIdSha256)

  const deadline = Date.now() + 2500
  while (
    (!workerMsgs.some((m) => m.type === 'frame' && m.sourceId === 'loopback') ||
     !workerMsgs.some((m) => m.type === 'frame' && m.sourceId === 'mic')) &&
    Date.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.ok(workerMsgs.some((m) => m.type === 'ready' && m.sourceIds.join(',') === 'loopback,mic'))
  assert.ok(workerMsgs.some((m) => m.type === 'frame' && m.sourceId === 'loopback'))
  assert.ok(workerMsgs.some((m) => m.type === 'frame' && m.sourceId === 'mic'))

  parent.emit('message', { data: { id: 3, type: 'stop', args: { flush: true } } })
  const endMsg = await ended
  assert.ok(endMsg.metrics.loopback)
  assert.ok(endMsg.metrics.mic)
  assert.deepEqual(stoppedKinds, ['loopback', 'mic'])
  chOk.port2.close()
})
