'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')

const {
  AUDIO_ERRORS,
  AUDIO_SILENCE_NOTICE,
  DEVICE_KINDS,
  assertAudioDeviceSelectRequest,
  assertCaptureTarget,
  assertCaptureTargets,
  assertDeviceSelection,
  audioError,
  audioFault,
  captureTarget,
  captureTargetsForSources,
  endpointPreference,
  isEndpointId
} = require('../../src/contracts/audio-devices')
const { assertRuntimeSnapshot } = require('../../src/contracts/runtime-snapshot')
const fixtures = require('../../src/contracts/fixtures')

test('SEM-F01/F02/F14 audio device contracts validate endpoints and reject process-loopback as unsupported', () => {
  assert.deepEqual(DEVICE_KINDS, ['loopback', 'mic'])
  assert.equal(isEndpointId('endpoint-1'), true)
  assert.equal(isEndpointId(''), false)
  assert.equal(isEndpointId('bad\nid'), false)
  assert.equal(endpointPreference(null), null)
  assert.equal(endpointPreference('endpoint-1'), 'endpoint-1')
  assert.throws(() => endpointPreference(123), /AUDIO_TARGET_INVALID/)

  assert.deepEqual(assertDeviceSelection({ kind: 'loopback', endpointId: null }), { kind: 'loopback', endpointId: null })
  assert.deepEqual(assertDeviceSelection({ kind: 'mic', endpointId: 'mic-1' }), { kind: 'mic', endpointId: 'mic-1' })
  assert.throws(() => assertDeviceSelection({ kind: 'speaker', endpointId: null }), /AUDIO_TARGET_INVALID/)
  assert.throws(() => assertDeviceSelection({ kind: 'mic', endpointId: null, extra: 1 }), /AUDIO_TARGET_INVALID/)

  assert.deepEqual(assertAudioDeviceSelectRequest({ kind: 'mic', endpointId: 'mic-1' }), {
    kind: 'mic',
    endpointId: 'mic-1',
    expectedSessionId: null
  })
  assert.deepEqual(assertAudioDeviceSelectRequest({ kind: 'loopback', endpointId: null, expectedSessionId: 's-1' }), {
    kind: 'loopback',
    endpointId: null,
    expectedSessionId: 's-1'
  })
  assert.throws(() => assertAudioDeviceSelectRequest({ kind: 'mic', endpointId: null, expectedSessionId: '' }), /AUDIO_TARGET_INVALID/)

  assert.deepEqual(captureTarget('loopback', null), { mode: 'default-endpoint', kind: 'loopback' })
  assert.deepEqual(captureTarget('mic', 'mic-1'), { mode: 'endpoint', kind: 'mic', endpointId: 'mic-1' })
  assert.deepEqual(assertCaptureTarget({ mode: 'default-endpoint', kind: 'mic' }), { mode: 'default-endpoint', kind: 'mic' })
  assert.deepEqual(assertCaptureTarget({ mode: 'endpoint', kind: 'loopback', endpointId: 'lb-1' }), {
    mode: 'endpoint',
    kind: 'loopback',
    endpointId: 'lb-1'
  })
  assert.throws(() => assertCaptureTarget({
    mode: 'process-loopback',
    kind: 'loopback',
    targetPid: 1234,
    includeProcessTree: true
  }), /AUDIO_TARGET_UNSUPPORTED/)
  assert.throws(() => assertCaptureTarget({ mode: 'default-endpoint', kind: 'mic', endpointId: 'x' }), /AUDIO_TARGET_INVALID/)

  assert.deepEqual(captureTargetsForSources(['loopback', 'mic'], {
    loopbackDeviceId: 'lb-1',
    micDeviceId: null
  }), [
    { mode: 'endpoint', kind: 'loopback', endpointId: 'lb-1' },
    { mode: 'default-endpoint', kind: 'mic' }
  ])
  assert.deepEqual(assertCaptureTargets([
    { mode: 'default-endpoint', kind: 'loopback' },
    { mode: 'endpoint', kind: 'mic', endpointId: 'mic-1' }
  ]), [
    { mode: 'default-endpoint', kind: 'loopback' },
    { mode: 'endpoint', kind: 'mic', endpointId: 'mic-1' }
  ])
  assert.throws(() => assertCaptureTargets([
    { mode: 'default-endpoint', kind: 'mic' },
    { mode: 'endpoint', kind: 'mic', endpointId: 'mic-1' }
  ]), /AUDIO_TARGET_INVALID/)

  for (const code of Object.keys(AUDIO_ERRORS)) {
    const fault = audioFault(code)
    assert.equal(fault.scope, 'audio')
    assert.equal(fault.code, code)
    assert.equal(fault.recoverable, true)
    assert.equal(fault.nextAction, 'open-settings')
  }
  assert.equal(audioFault('UNKNOWN_CODE'), null)
  assert.equal(audioError('UNKNOWN_CODE').code, 'AUDIO_CAPTURE_FAILED')
})

test('RuntimeSnapshot enforces active-only level and listening-only audioNotice', () => {
  const listening = structuredClone(fixtures.runtime.listening)
  const activeSource = listening.sources.find(s => s.state === 'active')
  assert.ok(activeSource)
  activeSource.level = 0.42
  listening.audioNotice = { ...AUDIO_SILENCE_NOTICE }
  assert.equal(assertRuntimeSnapshot(listening), listening)

  const paused = structuredClone(fixtures.runtime.paused)
  paused.audioNotice = { ...AUDIO_SILENCE_NOTICE }
  assert.throws(() => assertRuntimeSnapshot(paused), /audioNotice/)

  const pausedLevel = structuredClone(fixtures.runtime.paused)
  pausedLevel.sources[0].level = 0.1
  assert.throws(() => assertRuntimeSnapshot(pausedLevel), /level/)
})
