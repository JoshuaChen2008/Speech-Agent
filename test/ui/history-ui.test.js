'use strict'

require('./dom-bootstrap')

const assert = require('node:assert/strict')
const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')
const test = require('node:test')
const React = require('react')
const { act } = React
const { createRoot } = require('react-dom/client')
const { JSDOM } = require('jsdom')

const root = path.resolve(__dirname, '..', '..')

function source (relativePath) { return fs.readFileSync(path.join(root, relativePath), 'utf8') }

async function loadHistoryView () {
  const filename = path.join(root, 'src', 'history', 'history-view.tsx')
  const { transformWithOxc } = await import('vite')
  const transformed = await transformWithOxc(fs.readFileSync(filename, 'utf8'), filename, { lang: 'tsx' })
  const output = transformed.code
    .replace(/import \{([^}]+)\} from "react";/, (_, names) => `const {${names.replaceAll(' as ', ': ')}} = require("react");`)
    .replace(/import Icons from "\.\.\/ui\/shared\/fluent-icons";/,
      'const Icons = { iconMarkup: (name) => `<svg data-icon="${name}" aria-hidden="true"></svg>` };')
    .replace(/import \{([^}]+)\} from "\.\.\/ui\/shared\/caption-reducer\.js";/,
      (_, names) => `const {${names.replaceAll(' as ', ': ')}} = require(${JSON.stringify(path.join(root, 'src', 'ui', 'shared', 'caption-reducer.js'))});`)
    .replace(/import \{([^}]+)\} from "react\/jsx-runtime";/,
      (_, names) => `const {${names.replaceAll(' as ', ': ')}} = require("react/jsx-runtime");`)
    .replace('export function HistoryView', 'function HistoryView') + '\nmodule.exports = { HistoryView };\n'
  const loaded = new Module(filename, module)
  loaded.filename = filename
  loaded.paths = Module._nodeModulePaths(path.dirname(filename))
  loaded._compile(output, filename)
  return loaded.exports.HistoryView
}

function deferred () {
  let resolve
  let reject
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise })
  return { promise, reject, resolve }
}

async function flush (delay = 0) {
  await act(async () => {
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
  })
}

async function createHarness ({ liveState = null, toastDurationMs = 50, generateResult = null } = {}) {
  const HistoryView = await loadHistoryView()
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://history.test/' })
  const previous = Object.fromEntries(['window', 'document', 'HTMLElement', 'Event', 'MouseEvent'].map((key) => [key, global[key]]))
  global.window = dom.window
  global.document = dom.window.document
  global.HTMLElement = dom.window.HTMLElement
  global.Event = dom.window.Event
  global.MouseEvent = dom.window.MouseEvent
  global.IS_REACT_ACT_ENVIRONMENT = true

  const callbacks = {}
  const generateCalls = []
  const openSettingsCalls = []
  let dragBindings = 0
  let closeCount = 0

  dom.window.ManualWindowDrag = {
    bindManualWindowDrag ({ handle, canStart, onStart, onEnd }) {
      assert.equal(handle.id, 'titlebar')
      assert.equal(typeof canStart, 'function')
      assert.equal(typeof onStart, 'function')
      assert.equal(typeof onEnd, 'function')
      dragBindings += 1
      return { end () {} }
    },
    isInteractiveDragEvent: () => false
  }

  dom.window.historyApi = {
    close () { closeCount += 1 },
    dragStart () {},
    dragEnd () {},
    onConfig: (cb) => { callbacks.config = cb; return () => {} },
    getConfig: async () => ({ theme: 'dark', systemDark: true }),
    onCaption: (cb) => { callbacks.caption = cb; return () => {} },
    onCaptionState: (cb) => { callbacks.captionState = cb; return () => {} },
    onSnapshot: (cb) => { callbacks.snapshot = cb; return () => {} },
    onSummaryUpdated: (cb) => { callbacks.summaryUpdated = cb; return () => {} },
    getLiveMeetingState: async () => ({
      ok: true,
      value: liveState || { activeSession: null, captionState: null, summary: null }
    }),
    generateSessionSummary: async (req) => {
      generateCalls.push(structuredClone(req))
      if (typeof generateResult === 'function') return generateResult(req)
      if (generateResult) return generateResult
      return {
        ok: true,
        value: {
          sessionId: req.sessionId,
          summary: {
            title: '产品评审纪要',
            tags: ['对齐', 'Phase2'],
            summaryMarkdown: '双方确认了双路采集与实时字幕设计方案。',
            keyPoints: ['确认三模式切换', '确认瞬时总结通知卡片'],
            actionItems: ['周五前完成端到端验收']
          }
        }
      }
    },
    openMeetingsInSettings: async (sessionId) => {
      openSettingsCalls.push(sessionId)
      return { ok: true, value: { opened: true, sessionId } }
    }
  }

  const reactRoot = createRoot(dom.window.document.getElementById('root'))
  await act(async () => { reactRoot.render(React.createElement(HistoryView, { toastDurationMs })) })
  await flush()

  return {
    dom,
    callbacks,
    dragBindings,
    generateCalls,
    openSettingsCalls,
    getCloseCount: () => closeCount,
    async dispose () {
      await act(async () => reactRoot.unmount())
      dom.window.close()
      for (const [key, value] of Object.entries(previous)) value === undefined ? delete global[key] : (global[key] = value)
      delete global.IS_REACT_ACT_ENVIRONMENT
    }
  }
}

test('Phase 2 live caption window renders clean empty state and routes to Settings -> 会议记录', async (t) => {
  const h = await createHarness()
  t.after(() => h.dispose())

  assert.equal(h.dragBindings, 1)
  assert.equal(document.getElementById('liveEmptyTitle').textContent, '当前没有正在进行的字幕')
  assert.equal(document.getElementById('summarizeBtn').disabled, true)
  assert.equal(document.getElementById('toggleSummaryBtn').disabled, false)
  assert.equal(document.getElementById('openDetailsBtn').disabled, false)

  await act(async () => document.getElementById('viewHistoryMeetingsBtn').click())
  await flush()
  await act(async () => document.getElementById('openDetailsBtn').click())
  await flush()
  assert.deepEqual(h.openSettingsCalls, [null, null])

  const preload = source('src/preload/history.js')
  assert.doesNotMatch(preload, /openSummary|agentContext|HISTORY_LIST|HISTORY_PAGE|HISTORY_EXPORT/)
})

test('Phase 2 live caption window streams dual-source captions, tracks unread scroll-up pill, and opens session in Settings', async (t) => {
  const h = await createHarness({
    liveState: {
      activeSession: { sessionId: 'live-dual-1', sourceId: 'dual', startedAt: 1000 },
      captionState: {
        schemaVersion: 1,
        revision: 1,
        sessionId: 'live-dual-1',
        segments: [
          { segmentId: 'seg-1', sourceId: 'loopback', speaker: 'remote', sequence: 1, kind: 'final', text: '远端第一句话', textRevision: 1, translation: null, translationRevision: 0, t0: 1, t1: 2 }
        ]
      },
      summary: null
    }
  })
  t.after(() => h.dispose())

  assert.equal(document.getElementById('liveEmptyTitle'), null)
  assert.equal(document.getElementById('liveSessionBadge').textContent, '会议双路')
  assert.equal(document.getElementById('summarizeBtn').disabled, false)
  assert.equal(document.querySelectorAll('.live-caption-item').length, 1)
  assert.equal(document.querySelector('.live-speaker').textContent, '对方')

  const scrollEl = document.getElementById('liveCaptionScroll')
  Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, value: 800 })
  Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, value: 300 })
  scrollEl.scrollTop = 100
  await act(async () => scrollEl.dispatchEvent(new h.dom.window.Event('scroll')))
  await flush()

  assert.ok(document.getElementById('scrollToBottomBtn'))

  await act(async () => {
    h.callbacks.caption({
      schemaVersion: 1,
      sessionId: 'live-dual-1',
      sourceId: 'mic',
      segmentId: 'seg-2',
      sequence: 2,
      revision: 1,
      kind: 'final',
      t0: 3,
      t1: 4,
      text: '本地回答内容',
      translation: null
    })
  })
  await flush()

  assert.equal(document.querySelectorAll('.live-caption-item').length, 2)
  assert.equal(document.querySelectorAll('.live-speaker')[1].textContent, '我')
  assert.match(document.getElementById('scrollToBottomBtn').textContent, /回到底部 · 有 1 条新字幕/)

  await act(async () => document.getElementById('scrollToBottomBtn').click())
  await flush()
  assert.equal(document.getElementById('scrollToBottomBtn'), null)

  await act(async () => document.getElementById('openDetailsBtn').click())
  await flush()
  assert.deepEqual(h.openSettingsCalls, ['live-dual-1'])
})

test('Phase 2 live caption window shows transient auto-retracting toast on summarize, pauses on hover, and supports companion panel toggle', async (t) => {
  const pendingSummary = deferred()
  const h = await createHarness({
    toastDurationMs: 40,
    liveState: {
      activeSession: { sessionId: 'live-1', sourceId: 'mic', startedAt: 1000 },
      captionState: {
        schemaVersion: 1,
        revision: 1,
        sessionId: 'live-1',
        segments: [
          { segmentId: 'seg-1', sourceId: 'mic', speaker: 'self', sequence: 1, kind: 'final', text: '今天主要讨论阶段二进度。', textRevision: 1, translation: null, translationRevision: 0, t0: 1, t1: 2 }
        ]
      },
      summary: null
    },
    generateResult: () => pendingSummary.promise
  })
  t.after(() => h.dispose())

  await act(async () => document.getElementById('summarizeBtn').click())
  assert.equal(document.getElementById('summarizeBtn').disabled, true)
  assert.deepEqual(h.generateCalls, [{ sessionId: 'live-1', mode: 'incremental' }])

  await act(async () => pendingSummary.resolve({
    ok: true,
    value: {
      sessionId: 'live-1',
      summary: {
        title: '阶段二进度同步',
        tags: ['进度'],
        summaryMarkdown: '已完成核心开发并准备进入联调。',
        keyPoints: ['完成核心开发'],
        actionItems: []
      }
    }
  }))
  await flush()

  const toast = document.getElementById('summaryToastCard')
  assert.ok(toast, 'summary completion pops out transient toast card')
  assert.match(toast.textContent, /阶段二进度同步/)
  assert.match(toast.textContent, /已完成核心开发/)

  // Hovering over the toast pauses auto-retraction beyond toastDurationMs
  await act(async () => toast.dispatchEvent(new h.dom.window.MouseEvent('mouseover', {
    bubbles: true,
    relatedTarget: document.body
  })))
  await flush(60)
  assert.ok(document.getElementById('summaryToastCard'), 'hover keeps toast visible without retracting')

  // Leaving lets the auto-retract timer finish
  await act(async () => toast.dispatchEvent(new h.dom.window.MouseEvent('mouseout', {
    bubbles: true,
    relatedTarget: document.body
  })))
  await flush(65)
  assert.equal(document.getElementById('summaryToastCard'), null, 'toast auto-retracts after timer expires')

  // Manual toggle opens persistent companion panel and can hide it
  await act(async () => document.getElementById('toggleSummaryBtn').click())
  await flush()
  const panel = document.getElementById('companionSummaryPanel')
  assert.ok(panel)
  assert.match(panel.textContent, /阶段二进度同步/)
  assert.equal(document.getElementById('toggleSummaryBtn').getAttribute('aria-pressed'), 'true')

  await act(async () => document.getElementById('toggleSummaryBtn').click())
  await flush()
  assert.equal(document.getElementById('companionSummaryPanel'), null)

  // Session stop clears live view back to clean empty state
  await act(async () => h.callbacks.snapshot({ sessionId: null, phase: 'idle', sources: [] }))
  await flush()
  assert.equal(document.getElementById('liveEmptyTitle').textContent, '当前没有正在进行的字幕')
})
