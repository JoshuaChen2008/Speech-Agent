'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const { transpileRenderer } = require('./transpile-renderer')

const reducer = require('../../src/ui/shared/caption-reducer')

const root = path.resolve(__dirname, '..', '..')

class FakeClassList {
  constructor () { this.values = new Set(); this.toggleCount = 0 }
  add (...values) { values.forEach((value) => this.values.add(value)) }
  remove (...values) { values.forEach((value) => this.values.delete(value)) }
  toggle (value, force) {
    this.toggleCount += 1
    if (force) this.values.add(value)
    else this.values.delete(value)
  }
}

class FakeElement {
  constructor () {
    this.children = []
    this.classList = new FakeClassList()
    this.dataset = {}
    this.listeners = new Map()
    this.style = { setProperty () {} }
    this.clientHeight = 120
    this._textContent = ''
    this.textSetCount = 0
    this._rect = null
    this._rectResolver = null
  }
  set className (value) { this.classList.values = new Set(String(value).split(/\s+/).filter(Boolean)) }
  set textContent (value) {
    this.textSetCount += 1
    this._textContent = String(value)
    if (value === '') this.children = []
  }
  get textContent () { return this._textContent }
  get lastChild () { return this.children.at(-1) || null }
  appendChild (child) { this.children.push(child); child.parent = this; return child }
  removeChild (child) { this.children.splice(this.children.indexOf(child), 1) }
  addEventListener (name, callback) {
    if (!this.listeners.has(name)) this.listeners.set(name, [])
    this.listeners.get(name).push(callback)
  }
  closest () { return null }
  getBoundingClientRect () {
    if (this._rectResolver) return this._rectResolver(this._textContent)
    return this._rect || { left: 0, top: 0, right: 900, bottom: 180 }
  }
  setPointerCapture () {}
}

function deferred () {
  let resolve
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise })
  return { promise, resolve }
}

async function flush () {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

function segment (kind, text, revision, segmentId) {
  return {
    segmentId,
    sourceId: 'mic',
    sequence: revision,
    kind,
    text,
    textRevision: revision,
    translation: null,
    translationRevision: 0,
    t0: revision,
    t1: revision + 0.5
  }
}

test('SEM-F23/J18: caption renderer applies bootstrap replacement and patches only the changing partial node', async () => {
  const initial = deferred()
  const callbacks = {}
  const elements = new Map([
    ['wrap', new FakeElement()],
    ['captionCard', new FakeElement()],
    ['captions', new FakeElement()],
    ['captionFlow', new FakeElement()],
    ['liveRegion', new FakeElement()]
  ])
  const shell = {
    mouseThrough () {}, dragStart () {}, dragEnd () {}, resizeStart () {}, resizeEnd () {},
    onLock () {}, onConfig () {},
    onCaption: (callback) => { callbacks.caption = callback },
    onCaptionState: (callback) => { callbacks.state = callback },
    getLock: async () => false,
    getConfig: async () => ({}),
    getCaptionState: () => initial.promise
  }
  const document = {
    documentElement: new FakeElement(),
    getElementById: (id) => elements.get(id),
    createElement: () => new FakeElement(),
    addEventListener () {},
    elementFromPoint: () => null
  }
  const window = {
    CaptionReducer: reducer,
    Appearance: { applyAppearance () {} },
    shell,
    addEventListener () {}
  }
  vm.runInNewContext(transpileRenderer(path.join(root, 'src', 'caption', 'caption.ts')), {
    ResizeObserver: class { observe () {} },
    console,
    document,
    getComputedStyle: () => ({
      getPropertyValue: (name) => name === '--fs' ? '24' : '1.25'
    }),
    requestAnimationFrame: (callback) => callback(),
    window
  })

  callbacks.state({
    schemaVersion: 1,
    revision: 4,
    sessionId: 'session-1',
    segments: [
      segment('final', '不可变原始字幕', 3, 'final-1'),
      segment('partial', '当前仍在识别', 1, 'partial-1')
    ]
  })
  initial.resolve({
    schemaVersion: 1,
    revision: 2,
    sessionId: 'session-1',
    segments: [segment('refined', '即将被回退的精修稿', 2, 'final-1')]
  })
  await flush()

  assert.deepEqual(
    elements.get('captionFlow').children.map((node) => node.textContent),
    ['不可变原始字幕', '当前仍在识别']
  )
  assert.equal(elements.get('captionFlow').children.at(-1).classList.values.has('partial'), true)

  const [stableNode, partialNode] = elements.get('captionFlow').children
  const stableTextSets = stableNode.textSetCount
  const stableClassToggles = stableNode.classList.toggleCount
  const partialTextSets = partialNode.textSetCount
  callbacks.caption({
    schemaVersion: 1,
    sessionId: 'session-1',
    sourceId: 'mic',
    segmentId: 'partial-1',
    sequence: 5,
    revision: 2,
    kind: 'partial',
    t0: 1,
    t1: null,
    text: '当前识别假设继续增长',
    translation: null
  })

  assert.equal(elements.get('captionFlow').children[0], stableNode)
  assert.equal(stableNode.textSetCount, stableTextSets)
  assert.equal(stableNode.classList.toggleCount, stableClassToggles)
  assert.equal(partialNode.textSetCount, partialTextSets + 1)
  assert.equal(partialNode.textContent, '当前识别假设继续增长')
})

test('caption renderer reports and tombstones a fully clipped prefix without leaking text or reviving it', async () => {
  const initial = deferred()
  const callbacks = {}
  const reports = []
  const elements = new Map([
    ['wrap', new FakeElement()],
    ['captionCard', new FakeElement()],
    ['captions', new FakeElement()],
    ['captionFlow', new FakeElement()],
    ['liveRegion', new FakeElement()]
  ])
  elements.get('captionFlow')._rect = { left: 0, top: 100, right: 900, bottom: 180 }
  const rects = new Map([
    ['完全离场', { left: 0, top: 60, right: 900, bottom: 99 }],
    ['仍有可见行', { left: 0, top: 90, right: 900, bottom: 130 }],
    ['当前正在识别', { left: 0, top: 130, right: 900, bottom: 170 }],
    ['试图复活', { left: 0, top: 95, right: 900, bottom: 135 }]
  ])
  const shell = {
    mouseThrough () {}, dragStart () {}, dragEnd () {}, resizeStart () {}, resizeEnd () {},
    onLock () {}, onConfig () {},
    onCaption: (callback) => { callbacks.caption = callback },
    onCaptionState: (callback) => { callbacks.state = callback },
    getLock: async () => false,
    getConfig: async () => ({}),
    getCaptionState: () => initial.promise,
    reportCaptionViewportEviction: async (report) => { reports.push(structuredClone(report)); return true }
  }
  const document = {
    documentElement: new FakeElement(),
    getElementById: (id) => elements.get(id),
    createElement: () => {
      const node = new FakeElement()
      node._rectResolver = (text) => rects.get(text) || { left: 0, top: 130, right: 900, bottom: 170 }
      return node
    },
    addEventListener () {},
    elementFromPoint: () => null
  }
  const window = {
    CaptionReducer: reducer,
    Appearance: { applyAppearance () {} },
    shell,
    addEventListener () {}
  }
  vm.runInNewContext(transpileRenderer(path.join(root, 'src', 'caption', 'caption.ts')), {
    ResizeObserver: class { observe () {} },
    console,
    document,
    getComputedStyle: () => ({
      getPropertyValue: (name) => name === '--fs' ? '24' : '1.25'
    }),
    requestAnimationFrame: (callback) => callback(),
    window
  })

  initial.resolve({
    schemaVersion: 1,
    revision: 3,
    sessionId: 'session-1',
    segments: [
      segment('final', '完全离场', 1, 'seg-1'),
      segment('final', '仍有可见行', 2, 'seg-2'),
      segment('partial', '当前正在识别', 3, 'seg-3')
    ]
  })
  await flush()

  assert.deepEqual(reports, [{
    schemaVersion: 1,
    sessionId: 'session-1',
    throughSegmentId: 'seg-1'
  }])
  assert.deepEqual(
    elements.get('captionFlow').children.map((node) => node.textContent),
    ['仍有可见行', '当前正在识别']
  )

  callbacks.caption({
    schemaVersion: 1,
    sessionId: 'session-1',
    sourceId: 'mic',
    segmentId: 'seg-1',
    sequence: 9,
    revision: 9,
    kind: 'refined',
    t0: 0,
    t1: 1,
    text: '试图复活',
    translation: null
  })
  callbacks.state({
    schemaVersion: 1,
    revision: 10,
    sessionId: 'session-1',
    segments: [
      segment('refined', '试图复活', 9, 'seg-1'),
      segment('final', '仍有可见行', 2, 'seg-2'),
      segment('partial', '当前正在识别', 3, 'seg-3')
    ]
  })
  await flush()

  assert.deepEqual(
    elements.get('captionFlow').children.map((node) => node.textContent),
    ['仍有可见行', '当前正在识别'],
    'same-session canonical replacement must preserve the viewport tombstone'
  )
})

test('SEM-F20/J18: caption ingest coalesces viewport eviction to rAF without sync reflow and enforces the 50-node bound', async () => {
  const initial = deferred()
  const callbacks = {}
  const frames = []
  let layoutReads = 0
  const elements = new Map([
    ['wrap', new FakeElement()],
    ['captionCard', new FakeElement()],
    ['captions', new FakeElement()],
    ['captionFlow', new FakeElement()],
    ['liveRegion', new FakeElement()]
  ])
  const flow = elements.get('captionFlow')
  flow.getBoundingClientRect = () => {
    layoutReads += 1
    return { left: 0, top: 100, right: 900, bottom: 196 }
  }
  const reports = []
  const shell = {
    mouseThrough () {}, dragStart () {}, dragEnd () {}, resizeStart () {}, resizeEnd () {},
    onLock () {}, onConfig () {},
    onCaption: (callback) => { callbacks.caption = callback },
    onCaptionState: (callback) => { callbacks.state = callback },
    reportCaptionViewportEviction: async (payload) => { reports.push(payload); return true },
    getLock: async () => false,
    getConfig: async () => ({}),
    getCaptionState: () => initial.promise
  }
  const document = {
    documentElement: new FakeElement(),
    getElementById: (id) => elements.get(id),
    createElement: () => {
      const node = new FakeElement()
      node._rectResolver = (text) => text === '将离场段'
        ? { left: 0, top: 20, right: 900, bottom: 92 }
        : { left: 0, top: 110, right: 900, bottom: 196 }
      return node
    },
    addEventListener () {},
    elementFromPoint: () => null
  }
  const window = {
    CaptionReducer: reducer,
    Appearance: { applyAppearance () {} },
    shell,
    addEventListener () {}
  }
  vm.runInNewContext(transpileRenderer(path.join(root, 'src', 'caption', 'caption.ts')), {
    ResizeObserver: class { observe () {} },
    console,
    document,
    getComputedStyle: () => ({ getPropertyValue: (name) => name === '--fs' ? '24' : '1.25' }),
    cancelAnimationFrame () {},
    requestAnimationFrame: (callback) => {
      frames.push(callback)
      return frames.length
    },
    window
  })

  initial.resolve({ schemaVersion: 1, revision: 1, sessionId: 'session-burst', segments: [] })
  await flush()
  while (frames.length > 0) frames.shift()()
  layoutReads = 0

  for (let i = 1; i <= 5; i += 1) {
    callbacks.caption({
      schemaVersion: 1,
      sessionId: 'session-burst',
      sourceId: 'mic',
      segmentId: 'seg-live',
      sequence: i,
      revision: i,
      kind: 'partial',
      t0: 0,
      t1: i,
      text: `高频临时字幕 ${i}`,
      translation: null
    })
  }
  assert.equal(layoutReads, 0, 'consecutive partial ingests must not trigger synchronous read-after-write reflow')
  assert.equal(frames.length, 1, 'multiple ingests in one frame share a single queued eviction rAF')
  frames.shift()()
  assert.equal(layoutReads, 0, 'single-segment flow short-circuits before reading layout geometry')

  for (let i = 1; i <= 55; i += 1) {
    callbacks.caption({
      schemaVersion: 1,
      sessionId: 'session-burst',
      sourceId: 'mic',
      segmentId: `seg-burst-${i}`,
      sequence: 10 + i,
      revision: 1,
      kind: 'final',
      t0: i,
      t1: i + 0.5,
      text: i === 1 ? '将离场段' : `定稿 ${i}`,
      translation: null
    })
  }
  assert.equal(layoutReads, 0, 'burst final ingests must stay decoupled from synchronous layout reads')
  assert.ok(flow.children.length <= 50, `DOM segment count must stay <= 50, got ${flow.children.length}`)

  // A late short refinement for a segment already clipped off-screen before rAF still settles its tombstone.
  while (frames.length > 0) frames.shift()()
  layoutReads = 0
  callbacks.caption({
    schemaVersion: 1,
    sessionId: 'session-refine',
    sourceId: 'mic',
    segmentId: 'seg-old',
    sequence: 100,
    revision: 1,
    kind: 'final',
    t0: 0,
    t1: 1,
    text: '将离场段',
    translation: null
  })
  callbacks.caption({
    schemaVersion: 1,
    sessionId: 'session-refine',
    sourceId: 'mic',
    segmentId: 'seg-new',
    sequence: 101,
    revision: 1,
    kind: 'partial',
    t0: 1,
    t1: 2,
    text: '当前段',
    translation: null
  })
  assert.equal(layoutReads, 0)
  callbacks.caption({
    schemaVersion: 1,
    sessionId: 'session-refine',
    sourceId: 'mic',
    segmentId: 'seg-old',
    sequence: 102,
    revision: 2,
    kind: 'refined',
    t0: 0,
    t1: 1,
    text: '短精修',
    translation: null
  })
  assert.deepEqual(
    flow.children.map((node) => node.textContent),
    ['当前段'],
    'a refined amendment arriving before rAF must not revive an already fully clipped segment'
  )
  assert.ok(reports.some((item) => item.sessionId === 'session-refine' && item.throughSegmentId === 'seg-old'))
})

test('Phase 2 dual-source caption sets data-dual and segment speaker attributes without altering seg.textContent', async () => {
  const initial = deferred()
  const callbacks = {}
  const elements = new Map([
    ['wrap', new FakeElement()],
    ['captionCard', new FakeElement()],
    ['captions', new FakeElement()],
    ['captionFlow', new FakeElement()],
    ['liveRegion', new FakeElement()]
  ])
  const shell = {
    mouseThrough () {}, dragStart () {}, dragEnd () {}, resizeStart () {}, resizeEnd () {},
    onLock () {}, onConfig (cb) { callbacks.config = cb },
    onCaption (cb) { callbacks.caption = cb }, onCaptionState (cb) { callbacks.state = cb },
    reportCaptionViewportEviction: async () => true,
    getLock: async () => false,
    getConfig: async () => ({ loopback: true, mic: true }),
    getCaptionState: () => initial.promise
  }
  const document = {
    documentElement: new FakeElement(),
    getElementById: (id) => elements.get(id),
    createElement: () => new FakeElement(),
    addEventListener () {},
    elementFromPoint: () => null
  }
  const window = {
    CaptionReducer: reducer,
    Appearance: { applyAppearance () {} },
    shell,
    addEventListener () {}
  }
  vm.runInNewContext(transpileRenderer(path.join(root, 'src', 'caption', 'caption.ts')), {
    ResizeObserver: class { observe () {} },
    console,
    document,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    cancelAnimationFrame () {},
    requestAnimationFrame: () => 0,
    window
  })

  initial.resolve({
    schemaVersion: 1,
    revision: 1,
    sessionId: 'dual-session',
    segments: [
      { ...segment('final', '对方先说明了议程。', 1, 'seg-remote'), sourceId: 'loopback', speaker: 'remote' },
      { ...segment('partial', '我来补充排期', 2, 'seg-self'), sourceId: 'mic', speaker: 'self' }
    ]
  })
  await flush()

  const flow = elements.get('captionFlow')
  assert.equal(flow.dataset.dual, 'on')
  assert.equal(flow.children.length, 2)
  assert.equal(flow.children[0].dataset.speaker, 'remote')
  assert.equal(flow.children[0].textContent, '对方先说明了议程。')
  assert.equal(flow.children[1].dataset.speaker, 'self')
  assert.equal(flow.children[1].textContent, '我来补充排期')

  callbacks.caption({
    schemaVersion: 1,
    sessionId: 'dual-session',
    sourceId: 'loopback',
    segmentId: 'seg-remote-2',
    sequence: 3,
    revision: 1,
    kind: 'final',
    t0: 2,
    t1: 3,
    text: '请大家确认会议纪要。',
    translation: null
  })
  assert.equal(elements.get('liveRegion').textContent, '对方：请大家确认会议纪要。')
})

test('showSpeakerLabels config toggles speaker pill display and reflows visible lines without mutating segment data', async () => {
  const initial = deferred()
  const callbacks = {}
  let fontQueryCount = 0
  const elements = new Map([
    ['wrap', new FakeElement()],
    ['captionCard', new FakeElement()],
    ['captions', new FakeElement()],
    ['captionFlow', new FakeElement()],
    ['liveRegion', new FakeElement()]
  ])
  const shell = {
    mouseThrough () {}, dragStart () {}, dragEnd () {}, resizeStart () {}, resizeEnd () {},
    onLock () {}, onConfig (cb) { callbacks.config = cb },
    onSnapshot (cb) { callbacks.snapshot = cb },
    onCaption (cb) { callbacks.caption = cb }, onCaptionState (cb) { callbacks.state = cb },
    reportCaptionViewportEviction: async () => true,
    getLock: async () => false,
    getSnapshot: async () => ({ revision: 1, phase: 'idle' }),
    getConfig: async () => ({ loopback: true, mic: true, showSpeakerLabels: true }),
    getCaptionState: () => initial.promise
  }
  const document = {
    documentElement: new FakeElement(),
    getElementById: (id) => elements.get(id),
    createElement: () => new FakeElement(),
    addEventListener () {},
    elementFromPoint: () => null
  }
  const window = {
    CaptionReducer: reducer,
    Appearance: { applyAppearance () {} },
    shell,
    addEventListener () {}
  }
  vm.runInNewContext(transpileRenderer(path.join(root, 'src', 'caption', 'caption.ts')), {
    ResizeObserver: class { observe () {} },
    console,
    document,
    getComputedStyle: () => ({
      getPropertyValue: (name) => {
        if (name === '--fs') { fontQueryCount += 1; return '30' }
        return '1.35'
      }
    }),
    cancelAnimationFrame () {},
    requestAnimationFrame: () => 0,
    window
  })

  initial.resolve({
    schemaVersion: 1,
    revision: 1,
    sessionId: 'dual-toggle-session',
    segments: [
      { ...segment('final', '会议正式开始。', 1, 'seg-1'), sourceId: 'loopback', speaker: 'remote' },
      { ...segment('final', '收到，已开始记录。', 2, 'seg-2'), sourceId: 'mic', speaker: 'self' }
    ]
  })
  await flush()

  const flow = elements.get('captionFlow')
  assert.equal(flow.dataset.showSpeakers, 'on')
  assert.equal(flow.children[0].dataset.speaker, 'remote')
  const readsBeforeToggle = fontQueryCount

  callbacks.config({ loopback: true, mic: true, showSpeakerLabels: false })
  assert.equal(flow.dataset.showSpeakers, 'off')
  assert.equal(flow.children[0].dataset.speaker, 'remote', 'stored speaker metadata remains untouched')
  assert.equal(flow.children[0].textContent, '会议正式开始。')
  assert.ok(fontQueryCount > readsBeforeToggle, 'toggling showSpeakerLabels must re-evaluate countVisibleLines()')

  callbacks.caption({
    schemaVersion: 1,
    sessionId: 'dual-toggle-session',
    sourceId: 'loopback',
    segmentId: 'seg-3',
    sequence: 3,
    revision: 1,
    kind: 'final',
    t0: 3,
    t1: 4,
    text: '关闭标签后不播报说话人前缀',
    translation: null
  })
  assert.equal(elements.get('liveRegion').textContent, '关闭标签后不播报说话人前缀')

  callbacks.config({ loopback: true, mic: true, showSpeakerLabels: true })
  assert.equal(flow.dataset.showSpeakers, 'on')

  assert.equal(elements.get('wrap').dataset.running, 'off')
  callbacks.snapshot({ revision: 2, phase: 'listening' })
  assert.equal(elements.get('wrap').dataset.running, 'on')
  callbacks.snapshot({ revision: 3, phase: 'paused' })
  assert.equal(elements.get('wrap').dataset.running, 'off')
})
