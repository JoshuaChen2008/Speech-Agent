'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { RecognitionSessionRouter } = require('../../src/runtime/recognition/recognition-session-router')
const { assertCaptionEvent } = require('../../src/contracts/caption-event')
const reducer = require('../../src/ui/shared/caption-reducer')

function fixture () {
  const events = []; const controls = []; const statuses = []; const state = reducer.createState()
  const router = new RecognitionSessionRouter({ sessionId: 'session', sourceId: 'mic', now: () => 1200,
    emit: event => { assertCaptionEvent(event); events.push(event); reducer.applyEvent(state, event); return true },
    control: value => controls.push(value), status: value => statuses.push(value) })
  router.openStream(0)
  for (let i = 0; i < 10; i++) router.audio(i * 1600, 1600)
  return { router, events, controls, statuses, state }
}

test('SEM-F04/J20 cloud final is unique and fallback removes only the abandoned partial', () => {
  const f = fixture(); const r = f.router
  r.result(1, { kind: 'begin', index: 1, timeMs: 0 })
  r.result(1, { kind: 'partial', index: 1, timeMs: 200, text: '临时' })
  r.result(1, { kind: 'final', index: 1, beginMs: 0, timeMs: 400, text: '原始' })
  assert.equal(r.result(1, { kind: 'final', index: 1, beginMs: 0, timeMs: 400, text: '原始' }), false)
  r.result(1, { kind: 'begin', index: 2, timeMs: 500 })
  r.result(1, { kind: 'partial', index: 2, timeMs: 800, text: '丢弃假设' })
  assert.equal(r.fallback('NLS_CONNECTION_CLOSED'), true)
  assert.equal(r.actualProvider, 'nls')
  assert.equal(f.statuses.length, 0)
  assert.equal(r.confirmTakeover(), true)
  assert.equal(r.fallback('NLS_SERVICE_FAILED'), false)
  assert.deepEqual(f.state.segments.map(segment => segment.text), ['原始'])
  assert.deepEqual(f.controls.at(-1), { type: 'takeover', sample: 6400 })
  assert.equal(r.result(1, { kind: 'final', index: 2, beginMs: 500, timeMs: 900, text: '迟到' }), false)
  assert.equal(f.events.filter(event => event.kind === 'final').length, 1)
  assert.equal(f.statuses[0].actualProvider, 'local')
})

test('SEM-F06/J20 resumed task rejects old generation and preserves session time and sequence', () => {
  const f = fixture(); const r = f.router
  r.result(1, { kind: 'final', index: 1, beginMs: 0, timeMs: 400, text: '先前' })
  r.openStream(7)
  r.audio(0, 1600)
  assert.equal(r.result(1, { kind: 'final', index: 2, beginMs: 0, timeMs: 100, text: '迟到' }), false)
  r.result(2, { kind: 'final', index: 1, beginMs: 0, timeMs: 100, text: '恢复' })
  assert.equal(f.events[1].t0, 7)
  assert.equal(f.events[1].t1, 7.1)
  assert.ok(f.events[1].sequence > f.events[0].sequence)
  assert.notEqual(f.events[1].segmentId, f.events[0].segmentId)
})

test('SEM-F04/J20 conflicting finals and results beyond sent samples fail closed', () => {
  const f = fixture(); const r = f.router
  r.result(1, { kind: 'final', index: 1, beginMs: 0, timeMs: 400, text: '原始' })
  assert.throws(() => r.result(1, { kind: 'final', index: 1, beginMs: 0, timeMs: 400, text: '覆盖' }), /NLS_INVALID_RESPONSE/)
  assert.throws(() => r.result(1, { kind: 'begin', index: 2, timeMs: 1001 }), /NLS_INVALID_RESPONSE/)
  assert.equal(f.events.length, 1)
})

test('SEM-F21/J20 failed worker takeover never publishes local provider and retains the first fault', () => {
  const f = fixture(); const r = f.router
  r.fallback('NLS_CONNECTION_CLOSED')
  r.fail('RECOGNITION_AUDIO_GAP')
  assert.equal(r.confirmTakeover(), false)
  assert.equal(r.actualProvider, 'nls')
  assert.equal(f.statuses[0].fallbackCode, null)
  r.fail('RECOGNITION_FALLBACK_FAILED')
  assert.equal(f.statuses.at(-1).faultCode, 'RECOGNITION_AUDIO_GAP')
})

test('dual-source RecognitionSessionRouter isolates segmentIds and LocalAudioSink tracks per-source credits', async () => {
  const { MessageChannel } = require('node:worker_threads')
  const { LocalAudioSink } = require('../../src/runtime/recognition/local-audio-sink')
  const state = reducer.createState()
  const events = []
  const lb = new RecognitionSessionRouter({
    sessionId: 'dual-s',
    sourceId: 'loopback',
    emit: (e) => { assertCaptionEvent(e); events.push(e); reducer.applyEvent(state, e); return true },
    control: () => {},
    status: () => {}
  })
  const mic = new RecognitionSessionRouter({
    sessionId: 'dual-s',
    sourceId: 'mic',
    emit: (e) => { assertCaptionEvent(e); events.push(e); reducer.applyEvent(state, e); return true },
    control: () => {},
    status: () => {}
  })
  lb.openStream(0); mic.openStream(0)
  lb.audio(0, 1600); mic.audio(0, 1600)
  lb.result(1, { kind: 'final', index: 1, beginMs: 0, timeMs: 100, text: '对方' })
  mic.result(1, { kind: 'final', index: 1, beginMs: 0, timeMs: 100, text: '我方' })
  assert.equal(state.segments.length, 2)
  assert.notEqual(state.segments[0].segmentId, state.segments[1].segmentId)

  const ch = new MessageChannel()
  const workerMsgs = []
  let readyCount = 0
  ch.port2.on('message', (msg) => {
    workerMsgs.push(msg)
    if (msg.type === 'ready') {
      for (const sourceId of msg.sourceIds) ch.port2.postMessage({ type: 'credits', sourceId, count: 1, consumed: 0 })
    } else if (msg.type === 'frame') {
      ch.port2.postMessage({ type: 'credits', sourceId: msg.sourceId, count: 1, consumed: 1 })
    } else if (msg.type === 'end') {
      ch.port2.postMessage({ type: 'end-received' })
    }
  })
  ch.port2.start()

  const sink = new LocalAudioSink({
    port: ch.port1,
    sessionId: 'dual-s',
    sourceIds: ['loopback', 'mic'],
    fault: (code) => assert.fail(`unexpected fault: ${code}`),
    ready: () => { readyCount += 1 }
  })
  await sink.forSource('loopback').ingestFrame({ sourceId: 'loopback', sequence: 0, timestampSeconds: 0, sampleCount: 1600, samples: new Float32Array(1600) })
  await sink.forSource('mic').ingestFrame({ sourceId: 'mic', sequence: 0, timestampSeconds: 0, sampleCount: 1600, samples: new Float32Array(1600) })
  assert.equal(readyCount, 1)
  await sink.flush()
  assert.equal(workerMsgs.filter((m) => m.type === 'frame').length, 2)
  sink.dispose()
  ch.port2.close()
})

test('DashScope router prefixes segmentId, accepts nullable partial timeMs without advancing committedSample, and validates final begin_time refinement', () => {
  const events = []
  const controls = []
  const statuses = []
  const state = reducer.createState()
  const router = new RecognitionSessionRouter({
    sessionId: 'ds-session',
    sourceId: 'loopback',
    cloudProvider: 'dashscope',
    now: () => 800,
    emit: event => { assertCaptionEvent(event); events.push(event); reducer.applyEvent(state, event); return true },
    control: value => controls.push(value),
    status: value => statuses.push(value)
  })
  assert.equal(router.actualProvider, 'dashscope')
  router.openStream(2)
  for (let i = 0; i < 10; i++) router.audio(i * 1600, 1600)

  router.result(1, { kind: 'begin', index: 1, timeMs: 100 })
  router.result(1, { kind: 'partial', index: 1, beginMs: 100, timeMs: null, text: '临时中英 mix' })
  assert.equal(router.committedSample, 0)
  assert.equal(events.length, 1)
  assert.match(events[0].segmentId, /^dashscope-loopback-1-1$/)
  assert.equal(events[0].t0, 2.1)
  assert.equal(events[0].t1, 2.1)

  // DashScope may refine begin_time on final within [committedSample, sample]
  router.result(1, { kind: 'final', index: 1, beginMs: 50, timeMs: 400, text: '最终中英 mix。' })
  assert.equal(router.committedSample, 6400)
  assert.equal(events[1].t0, 2.05)
  assert.equal(events[1].t1, 2.4)

  // Reject begin_time refined earlier than committedSample
  router.result(1, { kind: 'begin', index: 2, timeMs: 500 })
  assert.throws(
    () => router.result(1, { kind: 'final', index: 2, beginMs: 300, timeMs: 700, text: '非法回退' }),
    /DASHSCOPE_INVALID_RESPONSE/
  )
  assert.equal(router.safeCode('UNKNOWN'), 'DASHSCOPE_SERVICE_FAILED')
})

test('DashScope authoritative final replaces provisional time and commits the same cut without a begin bypass', () => {
  const events = []
  const controls = []
  const router = new RecognitionSessionRouter({
    sessionId: 'test', sourceId: 'mic', cloudProvider: 'dashscope',
    emit: e => events.push(e), control: c => controls.push(c)
  })
  router.openStream(0)
  router.audio(0, 1600)
  router.result(1, { kind: 'begin', index: 1, timeMs: 0 })
  router.result(1, { kind: 'partial', index: 1, timeMs: 100, text: 'a' })
  router.result(1, { kind: 'final', index: 1, beginMs: 0, timeMs: 90, text: 'b' })
  assert.equal(events.at(-1).t1, 0.09)
  assert.equal(controls.at(-1).sample, 90 * 16)
  assert.throws(() => router.result(1, { kind: 'final', index: 2, beginMs: 0, timeMs: 80, text: 'c' }), /DASHSCOPE_INVALID_RESPONSE/)
  assert.equal(controls.length, 2)
})
