'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')

const { AudioDeviceService } = require('../../src/main/audio-device-service')
const { SessionCoordinator } = require('../../src/main/session/session-coordinator')
const { ConfigStore } = require('../../src/main/services/config-store')
const { DEV_MODEL_VALUE, resolveRuntimeOptions } = require('../../src/main/runtime-options')

const DEV_MODEL = resolveRuntimeOptions({ LIVE_SUBTITLE_DEV_MODEL: DEV_MODEL_VALUE })

function makeMockHost (devices) {
  const listeners = new Set()
  const calls = []
  return {
    calls,
    closing: false,
    onControl (fn) { listeners.add(fn); return () => listeners.delete(fn) },
    emitControl (msg) { for (const fn of listeners) fn(msg) },
    async request (type, args) {
      calls.push([type, args])
      if (type === 'list') return { devices, supportsProcessLoopback: false }
      if (type === 'probe' || type === 'stop') return null
      throw new Error(`unexpected request: ${type}`)
    },
    async dispose () { this.closing = true }
  }
}

test('AudioDeviceService enforces SEM-F02 active-session stop-before-switch, fail-closed missing device, and probe lifecycle', async () => {
  const devices = [
    { endpointId: 'lb-1', label: 'Speakers', kind: 'loopback', isDefault: true, isCommunicationsDefault: true },
    { endpointId: 'mic-1', label: 'USB Mic', kind: 'mic', isDefault: false, isCommunicationsDefault: false }
  ]
  const host = makeMockHost(devices)
  let config = { mic: false, loopback: true, loopbackDeviceId: null, micDeviceId: null }
  let snapshot = { sessionId: 'sess-active', capabilities: { canStop: true } }
  const commands = []
  const probeEvents = []
  let changedCount = 0

  const service = new AudioDeviceService({
    createHost: () => host,
    getConfig: () => config,
    saveConfig: (patch) => { config = { ...config, ...patch } },
    getSnapshot: () => snapshot,
    runCommand: async (name) => {
      commands.push(name)
      if (name === 'stop') snapshot = { sessionId: null, capabilities: { canStop: false } }
      return { ok: true }
    },
    onChanged: () => { changedCount += 1 },
    onProbe: (ev) => probeEvents.push(ev)
  })

  const listed = await service.list()
  assert.equal(listed.ok, true)
  assert.equal(listed.value.selectedKind, 'loopback')
  assert.equal(listed.value.supportsProcessLoopback, false)

  // Selecting while active without matching expectedSessionId fails closed
  const blocked = await service.select({ kind: 'mic', endpointId: 'mic-1' }, null)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'SESSION_ACTIVE')
  assert.deepEqual(commands, [])

  // Selecting a nonexistent endpoint fails closed WITHOUT stopping the active session
  const missing = await service.select({ kind: 'mic', endpointId: 'missing-mic' }, 'sess-active')
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'AUDIO_DEVICE_NOT_FOUND')
  assert.equal(missing.nextAction, 'open-settings')
  assert.deepEqual(commands, [])

  // Probe is blocked while session is active
  const blockedProbe = await service.startProbe({ kind: 'mic', endpointId: 'mic-1' })
  assert.equal(blockedProbe.ok, false)
  assert.equal(blockedProbe.code, 'SESSION_ACTIVE')

  // Selecting with matching expectedSessionId stops active session first, then saves config
  const switched = await service.select({ kind: 'mic', endpointId: 'mic-1' }, 'sess-active')
  assert.equal(switched.ok, true)
  assert.deepEqual(commands, ['stop'])
  assert.equal(config.mic, true)
  assert.equal(config.loopback, false)
  assert.equal(config.micDeviceId, 'mic-1')
  assert.equal(changedCount, 1)

  // Idle probe emits level and cleans up on command('start')
  const startedProbe = await service.startProbe({ kind: 'mic', endpointId: 'mic-1' })
  assert.equal(startedProbe.ok, true)
  host.emitControl({ type: 'level', sessionId: startedProbe.value.probeId, rms: 0.2, peak: 0.4 })
  assert.equal(probeEvents.at(-1).state, 'active')
  assert.equal(probeEvents.at(-1).rms, 0.2)

  await service.command('start')
  assert.equal(probeEvents.at(-1).state, 'stopped')
  assert.deepEqual(commands, ['stop', 'start'])

  // Dual mode: list() reports 'dual', select() preserves 'dual', selectMode() transitions cleanly
  const dualSelected = await service.selectMode('dual')
  assert.equal(dualSelected.ok, true)
  assert.equal(config.onboardingPreset, 'dual')
  assert.equal(config.mic, true)
  assert.equal(config.loopback, true)
  assert.equal((await service.list()).value.selectedKind, 'dual')

  const pickedLbInDual = await service.select({ kind: 'loopback', endpointId: 'lb-1' })
  assert.equal(pickedLbInDual.ok, true)
  assert.equal(config.onboardingPreset, 'dual')
  assert.equal(config.mic, true)
  assert.equal(config.loopback, true)
  assert.equal(config.loopbackDeviceId, 'lb-1')
  assert.equal(config.micDeviceId, 'mic-1')
  await service.dispose()
})

test('SessionCoordinator populates level, emits/clears silence audioNotice, freezes target, and classifies audio faults with open-settings', async (t) => {
  let fakeNowMs = 1000
  const startCalls = []
  let levelHandler = null
  let errorHandler = null
  let failStartWith = null

  const adapter = {
    onCaption () { return () => {} },
    onAudioLevel (fn) { levelHandler = fn; return () => { levelHandler = null } },
    onError (fn) { errorHandler = fn; return () => { errorHandler = null } },
    async start (ctx) {
      startCalls.push(ctx)
      if (failStartWith) throw failStartWith
    },
    async pause () {},
    async resume () {},
    async stop () {}
  }

  const coordinator = new SessionCoordinator({
    adapter,
    runtimeOptions: DEV_MODEL,
    now: () => fakeNowMs,
    silenceNoticeMs: 6000,
    configuration: {
      onboardingCompleted: true,
      onboardingPreset: 'meeting',
      mic: false,
      loopback: true,
      loopbackDeviceId: '{0.0.0}.{explicit-lb}',
      micDeviceId: null
    }
  })
  t.after(() => coordinator.dispose())

  // Active session refuses device change
  assert.equal((await coordinator.command('start')).ok, true)
  const sid = coordinator.getSnapshot().sessionId
  assert.deepEqual(startCalls[0].captureTarget, {
    mode: 'endpoint',
    kind: 'loopback',
    endpointId: '{0.0.0}.{explicit-lb}'
  })
  assert.throws(() => coordinator.updateConfiguration({
    onboardingCompleted: true,
    onboardingPreset: 'meeting',
    mic: false,
    loopback: true,
    loopbackDeviceId: null,
    micDeviceId: null
  }), /cannot change during an active session/)

  // Level updates populate active source level; labels remain canonical (SEM-F14)
  levelHandler({ sessionId: sid, sourceId: 'loopback', rms: 0.3456, peak: 0.6 })
  let snap = coordinator.getSnapshot()
  assert.equal(snap.sources.find(s => s.id === 'loopback').level, 0.346)
  assert.equal(snap.sources.find(s => s.id === 'loopback').label, '系统音频')
  assert.equal(snap.audioNotice, undefined)

  // Continuous silence >= 6000ms emits audioNotice; voice clears it
  fakeNowMs = 7000
  levelHandler({ sessionId: sid, sourceId: 'loopback', rms: 0, peak: 0 })
  snap = coordinator.getSnapshot()
  assert.equal(snap.sources.find(s => s.id === 'loopback').level, 0)
  assert.equal(snap.audioNotice.code, 'AUDIO_SILENT')
  assert.equal(snap.audioNotice.nextAction, 'open-settings')

  fakeNowMs = 7300
  levelHandler({ sessionId: sid, sourceId: 'loopback', rms: 0.05, peak: 0.1 })
  snap = coordinator.getSnapshot()
  assert.equal(snap.audioNotice, undefined)
  assert.equal(snap.sources.find(s => s.id === 'loopback').level, 0.05)

  // Pause zeroes level immediately
  assert.equal((await coordinator.command('pause')).ok, true)
  assert.equal(coordinator.getSnapshot().sources.find(s => s.id === 'loopback').level, 0)
  assert.equal(coordinator.getSnapshot().audioNotice, undefined)
  assert.equal((await coordinator.command('resume')).ok, true)

  // Runtime disconnect fault surfaces open-settings
  errorHandler({
    scope: 'audio',
    code: 'AUDIO_DEVICE_DISCONNECTED',
    message: '音频设备已断开或禁用，请重新连接或选择其他设备。',
    recoverable: true,
    nextAction: 'open-settings'
  })
  snap = coordinator.getSnapshot()
  assert.equal(snap.phase, 'error')
  assert.equal(snap.lastError.scope, 'audio')
  assert.equal(snap.lastError.code, 'AUDIO_DEVICE_DISCONNECTED')
  assert.equal(snap.lastError.nextAction, 'open-settings')

  // Retry preserves frozen captureTarget; start failure classifies audio error
  assert.equal((await coordinator.command('stop')).ok, true)
  for (const code of ['AUDIO_PERMISSION_DENIED', 'AUDIO_DEVICE_NOT_FOUND', 'AUDIO_DEVICE_BUSY', 'AUDIO_NATIVE_UNAVAILABLE']) {
    failStartWith = Object.assign(new Error(code), { code })
    const failed = await coordinator.command('start')
    assert.equal(failed.ok, false)
    assert.equal(failed.code, code)
    assert.equal(failed.nextAction, 'open-settings')
    assert.equal(coordinator.getSnapshot().lastError.scope, 'audio')
    assert.equal((await coordinator.command('stop')).ok, true)
  }
  assert.doesNotMatch(JSON.stringify(coordinator.getSnapshot()), /explicit-lb/)
})

test('ConfigStore persists loopbackDeviceId and micDeviceId across reload', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-audio-cfg-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'config.json')
  const store = new ConfigStore(file)
  store.load()
  assert.equal(store.get().loopbackDeviceId, null)
  assert.equal(store.get().micDeviceId, null)
  store.update({ loopbackDeviceId: '{0.0.0}.{lb-9}', micDeviceId: '{0.0.1}.{mic-2}' })
  const reloaded = new ConfigStore(file).load()
  assert.equal(reloaded.loopbackDeviceId, '{0.0.0}.{lb-9}')
  assert.equal(reloaded.micDeviceId, '{0.0.1}.{mic-2}')
  assert.throws(() => store.update({ loopbackDeviceId: '' }), /invalid value/)
})


test('SEM-F01/F14 P1-5: SessionCoordinator emits incremental onAudioLevel without broadcasting RuntimeSnapshot unless audioNotice flips', async (t) => {
  let fakeNowMs = 1000
  let levelHandler = null
  const adapter = {
    onCaption () { return () => {} },
    onAudioLevel (fn) { levelHandler = fn; return () => { levelHandler = null } },
    onError () { return () => {} },
    async start () {},
    async pause () {},
    async resume () {},
    async stop () {},
    async dispose () {}
  }
  const snapshots = []
  const audioLevels = []
  const coordinator = new SessionCoordinator({
    adapterFactory: () => adapter,
    runtimeOptions: { modelOverride: { id: 'fast', profile: 'fast', developmentOnly: false } },
    configuration: {
      onboardingCompleted: true,
      onboardingPreset: 'meeting',
      mic: false,
      loopback: true,
      loopbackDeviceId: '{0.0.0}.{private-device-id}',
      micDeviceId: null
    },
    now: () => fakeNowMs,
    silenceNoticeMs: 6000
  })
  t.after(() => coordinator.dispose())

  assert.equal((await coordinator.command('start')).ok, true)
  const sid = coordinator.getSnapshot().sessionId
  const revBefore = coordinator.getSnapshot().revision
  coordinator.onSnapshot((snap) => snapshots.push(snap))
  coordinator.onAudioLevel((ev) => audioLevels.push(ev))

  for (let i = 1; i <= 10; i += 1) {
    fakeNowMs += 100
    levelHandler({ sessionId: sid, sourceId: 'loopback', rms: i * 0.05, peak: i * 0.08 })
  }
  assert.equal(snapshots.length, 0, 'normal level updates must emit 0 full RuntimeSnapshots')
  assert.equal(coordinator.getSnapshot().revision, revBefore)
  assert.equal(audioLevels.length, 10)
  assert.deepEqual(audioLevels.at(-1), {
    schemaVersion: 1,
    sessionId: sid,
    sourceId: 'loopback',
    level: 0.5,
    peak: 0.8
  })
  assert.equal(coordinator.getSnapshot().sources.find(s => s.id === 'loopback').level, 0.5)
  assert.doesNotMatch(JSON.stringify(audioLevels), /private-device-id/)

  // Silence notice flips after 6s: exactly 1 full RuntimeSnapshot with audioNotice
  fakeNowMs += 500
  levelHandler({ sessionId: sid, sourceId: 'loopback', rms: 0, peak: 0 })
  fakeNowMs += 6000
  levelHandler({ sessionId: sid, sourceId: 'loopback', rms: 0, peak: 0 })
  assert.equal(snapshots.length, 1)
  assert.equal(snapshots[0].audioNotice.code, 'AUDIO_SILENT')
  assert.equal(coordinator.getSnapshot().sources.find(s => s.id === 'loopback').level, 0)
})

test('AudioDeviceService caches WASAPI list results for 5000ms, coalesces concurrent reads, and invalidates on forceRefresh or devices-changed', async () => {
  let fakeNowMs = 1000
  let currentDevices = [
    { endpointId: 'lb-1', label: 'Speakers', kind: 'loopback', isDefault: true, isCommunicationsDefault: true }
  ]
  const host = {
    calls: [],
    listeners: new Set(),
    closing: false,
    onControl (fn) { this.listeners.add(fn); return () => this.listeners.delete(fn) },
    emitControl (msg) { for (const fn of this.listeners) fn(msg) },
    async request (type, args) {
      this.calls.push([type, args])
      if (type === 'list') {
        await new Promise((resolve) => setTimeout(resolve, 10))
        return { devices: currentDevices, supportsProcessLoopback: false }
      }
      return null
    },
    async dispose () { this.closing = true }
  }
  let config = { mic: false, loopback: true, loopbackDeviceId: null, micDeviceId: null }
  let changedCount = 0

  const service = new AudioDeviceService({
    createHost: () => host,
    getConfig: () => config,
    saveConfig: (patch) => { config = { ...config, ...patch } },
    getSnapshot: () => ({ sessionId: null, capabilities: { canStop: false } }),
    runCommand: async () => ({ ok: true }),
    onChanged: () => { changedCount += 1 },
    onProbe: () => {},
    now: () => fakeNowMs,
    cacheTtlMs: 5000
  })

  // Concurrent initial calls coalesce to a single WASAPI request
  const [first, second] = await Promise.all([service.list(), service.list()])
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(host.calls.length, 1)

  // Cached hit still reflects updated config selection
  fakeNowMs = 3500
  config = { mic: true, loopback: true, loopbackDeviceId: 'lb-1', micDeviceId: null }
  const cachedRead = await service.list()
  assert.equal(cachedRead.value.selectedKind, 'dual')
  assert.equal(cachedRead.value.selected.loopback, 'lb-1')
  assert.equal(host.calls.length, 1)

  // forceRefresh bypasses cache immediately
  currentDevices = [
    ...currentDevices,
    { endpointId: 'mic-2', label: 'Desk Mic', kind: 'mic', isDefault: true, isCommunicationsDefault: false }
  ]
  const forced = await service.list({ forceRefresh: true })
  assert.equal(host.calls.length, 2)
  assert.equal(forced.value.devices.length, 2)

  // devices-changed invalidates cache immediately
  host.emitControl({ type: 'devices-changed' })
  assert.equal(changedCount, 1)
  const afterChange = await service.list()
  assert.equal(afterChange.ok, true)
  assert.equal(host.calls.length, 3)

  // Cache expires cleanly after 5000ms
  fakeNowMs += 5000
  await service.list()
  assert.equal(host.calls.length, 4)

  await service.dispose()
})

test('SessionCoordinator handles low-volume loopback, preserves mic floor, and clears AUDIO_SILENT on live partial/final captions', async (t) => {
  let fakeNowMs = 1000
  let levelHandler = null
  let captionHandler = null
  const makeAdapter = () => ({
    onCaption (fn) { captionHandler = fn; return () => { captionHandler = null } },
    onAudioLevel (fn) { levelHandler = fn; return () => { levelHandler = null } },
    onError () { return () => {} },
    async start () {},
    async pause () {},
    async resume () {},
    async stop () {},
    async dispose () {}
  })

  // 1) Low-volume Windows loopback (e.g. 5% master volume: rms ~0.001, peak ~0.003) counts as audio activity
  const loopbackLevels = []
  const loopbackCoordinator = new SessionCoordinator({
    adapterFactory: makeAdapter,
    runtimeOptions: {
      modelOverride: { id: 'fast', profile: 'fast', developmentOnly: false },
      refinementAvailable: true
    },
    configuration: {
      onboardingCompleted: true,
      onboardingPreset: 'meeting',
      mic: false,
      loopback: true,
      loopbackDeviceId: null,
      micDeviceId: null,
      refinementEnabled: true
    },
    now: () => fakeNowMs,
    silenceNoticeMs: 6000
  })
  t.after(() => loopbackCoordinator.dispose())
  loopbackCoordinator.onAudioLevel((ev) => loopbackLevels.push(ev))

  assert.equal((await loopbackCoordinator.command('start')).ok, true)
  const lbSid = loopbackCoordinator.getSnapshot().sessionId

  // Pure 1-LSB loopback dither stays silent and raises AUDIO_SILENT after 6s
  fakeNowMs += 6500
  levelHandler({ sessionId: lbSid, sourceId: 'loopback', rms: 0.000016, peak: 0.000031 })
  assert.equal(loopbackCoordinator.getSnapshot().audioNotice?.code, 'AUDIO_SILENT')

  // Low-volume loopback speech (0.0004 RMS / 0.0012 peak) clears AUDIO_SILENT and retains sub-0.001 precision
  fakeNowMs += 300
  levelHandler({ sessionId: lbSid, sourceId: 'loopback', rms: 0.0004, peak: 0.0012 })
  assert.equal(loopbackCoordinator.getSnapshot().audioNotice, undefined)
  assert.equal(loopbackLevels.at(-1).level, 0.0004)
  assert.equal(loopbackLevels.at(-1).peak, 0.0012)

  // Continuous low-volume loopback over >6s does not re-trigger AUDIO_SILENT
  fakeNowMs += 7000
  levelHandler({ sessionId: lbSid, sourceId: 'loopback', rms: 0.0012, peak: 0.0038 })
  assert.equal(loopbackCoordinator.getSnapshot().audioNotice, undefined)

  // Trigger AUDIO_SILENT again via pure silence, then verify live captions clear it while refined does not
  fakeNowMs += 6500
  levelHandler({ sessionId: lbSid, sourceId: 'loopback', rms: 0, peak: 0 })
  assert.equal(loopbackCoordinator.getSnapshot().audioNotice?.code, 'AUDIO_SILENT')

  // First accept a final caption to seed a segment, which clears AUDIO_SILENT immediately
  fakeNowMs += 200
  const snapshots = []
  loopbackCoordinator.onSnapshot((snap) => snapshots.push(snap))
  assert.equal(captionHandler({
    schemaVersion: 1,
    sessionId: lbSid,
    sourceId: 'loopback',
    segmentId: 'seg-low-1',
    sequence: 1,
    revision: 1,
    kind: 'final',
    t0: 1,
    t1: 2,
    text: '虽然光一定会透过来',
    translation: null
  }), true)
  assert.equal(loopbackCoordinator.getSnapshot().audioNotice, undefined)
  assert.equal(snapshots.length, 1)
  assert.equal(snapshots[0].audioNotice, undefined)

  // Subsequent silent tick within 6s of the caption stays clear
  fakeNowMs += 3000
  levelHandler({ sessionId: lbSid, sourceId: 'loopback', rms: 0, peak: 0 })
  assert.equal(loopbackCoordinator.getSnapshot().audioNotice, undefined)

  // After 6s of true silence, AUDIO_SILENT fires; async refined revision must NOT clear it
  fakeNowMs += 6500
  levelHandler({ sessionId: lbSid, sourceId: 'loopback', rms: 0, peak: 0 })
  assert.equal(loopbackCoordinator.getSnapshot().audioNotice?.code, 'AUDIO_SILENT')

  fakeNowMs += 100
  assert.equal(captionHandler({
    schemaVersion: 1,
    sessionId: lbSid,
    sourceId: 'loopback',
    segmentId: 'seg-low-1',
    sequence: 2,
    revision: 2,
    kind: 'refined',
    t0: 1,
    t1: 2,
    text: '虽然光一定会透过来。',
    translation: null
  }), true)
  assert.equal(loopbackCoordinator.getSnapshot().audioNotice?.code, 'AUDIO_SILENT')

  // A new live partial caption clears AUDIO_SILENT immediately
  fakeNowMs += 100
  assert.equal(captionHandler({
    schemaVersion: 1,
    sessionId: lbSid,
    sourceId: 'loopback',
    segmentId: 'seg-low-2',
    sequence: 3,
    revision: 1,
    kind: 'partial',
    t0: 10,
    t1: 11,
    text: '继续播放中',
    translation: null
  }), true)
  assert.equal(loopbackCoordinator.getSnapshot().audioNotice, undefined)

  // 2) Mic keeps higher floor so idle fan/room noise (0.0008 RMS / 0.002 peak) still triggers AUDIO_SILENT
  fakeNowMs = 1000
  const micCoordinator = new SessionCoordinator({
    adapterFactory: makeAdapter,
    runtimeOptions: { modelOverride: { id: 'fast', profile: 'fast', developmentOnly: false } },
    configuration: {
      onboardingCompleted: true,
      onboardingPreset: 'dictation',
      mic: true,
      loopback: false,
      loopbackDeviceId: null,
      micDeviceId: null
    },
    now: () => fakeNowMs,
    silenceNoticeMs: 6000
  })
  t.after(() => micCoordinator.dispose())
  assert.equal((await micCoordinator.command('start')).ok, true)
  const micSid = micCoordinator.getSnapshot().sessionId
  fakeNowMs += 6500
  levelHandler({ sessionId: micSid, sourceId: 'mic', rms: 0.0008, peak: 0.002 })
  assert.equal(micCoordinator.getSnapshot().audioNotice?.code, 'AUDIO_SILENT')
})
