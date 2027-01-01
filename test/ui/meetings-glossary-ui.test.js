'use strict'

require('./dom-bootstrap')

const assert = require('node:assert/strict')
const path = require('node:path')
const test = require('node:test')
const React = require('react')
const { act } = React
const { createRoot } = require('react-dom/client')
const { JSDOM } = require('jsdom')
const { loadRendererModule } = require('./load-renderer-module')

const root = path.resolve(__dirname, '..', '..')

async function flush () {
  await act(async () => {
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
  })
}

function setupDom (t, url = 'http://settings.test/') {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url })
  const keys = ['window', 'document', 'HTMLElement', 'Event', 'MouseEvent']
  const previous = Object.fromEntries(keys.map((key) => [key, global[key]]))
  Object.assign(global, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent
  })
  global.IS_REACT_ACT_ENVIRONMENT = true
  return {
    dom,
    async dispose (reactRoot) {
      await act(async () => reactRoot.unmount())
      dom.window.close()
      for (const [key, value] of Object.entries(previous)) value === undefined ? delete global[key] : (global[key] = value)
      delete global.IS_REACT_ACT_ENVIRONMENT
    }
  }
}

function setInputValue (input, value) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  setter.call(input, value)
  input.dispatchEvent(new window.Event('input', { bubbles: true }))
}

test('Phase 2 GlossaryPane supports add, filter, edit, and delete confirmation cleanly', async (t) => {
  const { GlossaryPane } = await loadRendererModule(path.join(root, 'src', 'settings', 'glossary-pane.tsx'))
  const env = setupDom(t)
  const terms = [
    { termId: 't-1', sourceTerm: 'speach agent', targetTerm: 'Speech-Agent', note: '产品名' }
  ]
  const calls = []
  const shell = {
    listGlossaryTerms: async () => ({ ok: true, value: { items: structuredClone(terms) } }),
    upsertGlossaryTerm: async (input) => {
      calls.push(['upsert', structuredClone(input)])
      if (input.termId) {
        const idx = terms.findIndex((item) => item.termId === input.termId)
        terms[idx] = { ...terms[idx], ...input }
        return { ok: true, value: { term: terms[idx] } }
      }
      const created = { termId: `t-${terms.length + 1}`, ...input, note: input.note ?? null }
      terms.push(created)
      return { ok: true, value: { term: created } }
    },
    deleteGlossaryTerm: async (termId) => {
      calls.push(['delete', termId])
      const idx = terms.findIndex((item) => item.termId === termId)
      if (idx >= 0) terms.splice(idx, 1)
      return { ok: true, value: { termId } }
    }
  }

  const reactRoot = createRoot(document.getElementById('root'))
  t.after(() => env.dispose(reactRoot))
  await act(async () => reactRoot.render(React.createElement(GlossaryPane, { shell })))
  await flush()

  assert.equal(document.querySelectorAll('.glossary-row').length, 1)

  await act(async () => {
    setInputValue(document.getElementById('glossarySourceInput'), '千问')
    setInputValue(document.getElementById('glossaryTargetInput'), '通义千问')
    setInputValue(document.getElementById('glossaryNoteInput'), '大模型')
    document.querySelector('form.glossary-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  })
  await flush()

  assert.equal(document.querySelectorAll('.glossary-row').length, 2)
  assert.deepEqual(calls[0], ['upsert', { sourceTerm: '千问', targetTerm: '通义千问', note: '大模型' }])

  await act(async () => setInputValue(document.getElementById('glossarySearchInput'), '通义'))
  await flush()
  assert.equal(document.querySelectorAll('.glossary-row').length, 1)

  await act(async () => setInputValue(document.getElementById('glossarySearchInput'), ''))
  await flush()
  await act(async () => document.querySelector('[data-glossary-delete="t-1"]').click())
  await act(async () => document.querySelector('[data-glossary-confirm-delete="t-1"]').click())
  await flush()

  assert.deepEqual(calls.at(-1), ['delete', 't-1'])
  assert.equal(document.querySelectorAll('.glossary-row').length, 1)
})

test('Phase 2 MeetingsPane renders 3-column workbench with pinned live session, search, rename, delete, and collapsible AI summary', async (t) => {
  const { MeetingsPane } = await loadRendererModule(path.join(root, 'src', 'settings', 'meetings-pane.tsx'))
  const env = setupDom(t)
  const sessions = [
    {
      sessionId: 'sess-hist-1',
      mode: 'dual',
      sourceMode: 'dual',
      sourceId: 'dual',
      title: '架构对齐会',
      tags: ['架构'],
      hasSummary: true,
      summaryUpdatedAt: 1775001050000,
      startedAt: 1775001000000,
      endedAt: 1775001040000,
      state: 'closed',
      segmentCount: 2
    }
  ]
  const metaCalls = []
  const deleteCalls = []
  const searchCalls = []
  const summaryCalls = []

  const shell = {
    getLlmState: async () => ({
      ok: true,
      value: { activeProfileId: 'p1', profiles: [{ id: 'p1', hasApiKey: true }], preferences: { autoRefreshMinutes: 3 } }
    }),
    getLiveMeetingState: async () => ({
      ok: true,
      value: {
        activeSession: { sessionId: 'sess-live-1', sourceId: 'dual', title: '正在进行的设计评审', startedAt: 1775002000000 },
        captionState: {
          schemaVersion: 1,
          revision: 1,
          sessionId: 'sess-live-1',
          segments: [
            { segmentId: 'live-seg-1', sourceId: 'mic', speaker: 'self', sequence: 1, kind: 'final', text: '我这边正在测试实时字幕。', textRevision: 1, translation: null, translationRevision: 0, t0: 1, t1: 2 }
          ]
        },
        summary: null
      }
    }),
    listSessions: async (limit, cursor, opts) => ({
      ok: true,
      value: { items: structuredClone(sessions), nextCursor: null }
    }),
    searchMeetingSegments: async (req) => {
      searchCalls.push(req)
      return { ok: true, value: { items: [{ sessionId: 'sess-hist-1', segmentId: 'seg-1', text: '架构对齐关键讨论' }] } }
    },
    getSessionPage: async (sessionId) => ({
      ok: true,
      value: {
        session: sessions[0],
        totalCount: 2,
        refinement: { segmentCount: 2, refinedSegmentCount: 1, refinementResultStatus: 'known', refinementEnabled: true, refinementFaultCode: null },
        recognition: { resultStatus: 'known', binding: { strategy: 'local-only', provider: 'local', region: null, configRevision: 0, projectRef: null, modelLabel: '', parameters: null }, actualProvider: 'local', fallbackCode: null, fallbackAtMs: null, faultCode: null, faultAtMs: null },
        items: [
          { segmentId: 'seg-1', sourceId: 'loopback', speaker: 'remote', text: '第一句原文', refinedText: '第一句精修', textRevision: 1, t0Ms: 1000, t1Ms: 2000 },
          { segmentId: 'seg-2', sourceId: 'mic', speaker: 'self', text: '第二句原文', refinedText: null, textRevision: 1, t0Ms: 3000, t1Ms: 4000 }
        ],
        nextCursor: null
      }
    }),
    getSessionSummary: async (sessionId) => ({
      ok: true,
      value: {
        sessionId,
        title: sessionId === 'sess-hist-1' ? '架构对齐会' : null,
        tags: sessionId === 'sess-hist-1' ? ['架构'] : [],
        summary: sessionId === 'sess-hist-1'
          ? { summaryMarkdown: '已就三栏设计达成共识。', keyPoints: ['左侧搜索列表', '右侧可折叠纪要'], actionItems: ['完成测试'], modelLabel: 'DeepSeek' }
          : null
      }
    }),
    generateSessionSummary: async (req) => {
      summaryCalls.push(req)
      return {
        ok: true,
        value: {
          sessionId: req.sessionId,
          title: '新生成纪要',
          tags: ['评审'],
          summary: { summaryMarkdown: '刚生成的实时摘要。', keyPoints: ['实时更新'], actionItems: [] }
        }
      }
    },
    updateSessionMeta: async (req) => {
      metaCalls.push(req)
      sessions[0].title = req.title
      return { ok: true, value: { status: 'committed', sessionId: req.sessionId, title: req.title, tags: [] } }
    },
    deleteSession: async (sessionId) => {
      deleteCalls.push(sessionId)
      sessions.length = 0
      return { ok: true, value: { status: 'committed', sessionId } }
    },
    exportSession: async () => ({ ok: true, value: { status: 'saved', format: 'txt', version: 'original' } }),
    onCaption: () => () => {},
    onCaptionState: () => () => {},
    onSummaryUpdated: () => () => {}
  }

  const reactRoot = createRoot(document.getElementById('root'))
  t.after(() => env.dispose(reactRoot))
  await act(async () => reactRoot.render(React.createElement(MeetingsPane, {
    shell,
    activePane: true,
    runtime: { sessionId: 'sess-live-1', revision: 1 }
  })))
  await flush()

  // Live session pinned and selected initially
  assert.ok(document.querySelector('.meeting-card.is-live'))
  assert.match(document.getElementById('timeline').textContent, /我这边正在测试实时字幕/)

  // Generate summary on live session triggers incremental mode and merges top-level tags
  await act(async () => document.getElementById('generateSummaryBtn').click())
  await flush()
  assert.deepEqual(summaryCalls, [{ sessionId: 'sess-live-1', mode: 'incremental' }])
  assert.match(document.getElementById('meetingsSummaryBody').textContent, /刚生成的实时摘要/)
  assert.match(document.getElementById('meetingsSummaryBody').textContent, /评审/)

  // Search triggers segment FTS query
  await act(async () => {
    setInputValue(document.getElementById('meetingSearchInput'), '架构')
    document.querySelector('form.meetings-search-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  })
  await flush()
  assert.equal(searchCalls.length, 1)
  assert.equal(searchCalls[0].query, '架构')

  // Select historical session and test rename + refined toggle + collapse summary + delete
  await act(async () => document.querySelector('[data-session-id="sess-hist-1"]').click())
  await flush()
  assert.match(document.getElementById('timeline').textContent, /第一句原文/)
  await act(async () => document.querySelector('[data-version="refined"]').click())
  assert.match(document.getElementById('timeline').textContent, /第一句精修/)

  await act(async () => document.querySelector('[data-rename-session="sess-hist-1"]').click())
  await act(async () => setInputValue(document.getElementById('renameInput-sess-hist-1'), '新会议名称'))
  await act(async () => document.querySelector('.meeting-rename-box .secondary-btn').click())
  await flush()
  assert.deepEqual(metaCalls, [{ sessionId: 'sess-hist-1', title: '新会议名称' }])

  await act(async () => document.getElementById('meetingsToggleSummaryPanel').click())
  assert.equal(document.getElementById('meetingsSummaryBody'), null)
  assert.equal(document.querySelector('.meetings-workbench').classList.contains('summary-collapsed'), true)

  await act(async () => document.querySelector('[data-delete-session="sess-hist-1"]').click())
  await act(async () => document.querySelector('[data-confirm-delete-session="sess-hist-1"]').click())
  await flush()
  assert.deepEqual(deleteCalls, ['sess-hist-1'])
})

test('Phase 2 MeetingsPane cold deep-link to live session avoids SESSION_ACTIVE and refreshes liveState when capture starts', async (t) => {
  const { MeetingsPane } = await loadRendererModule(path.join(root, 'src', 'settings', 'meetings-pane.tsx'))
  const env = setupDom(t)
  const pageCalls = []
  let currentLiveState = {
    activeSession: { sessionId: 'live-cold-1', sourceId: 'dual', title: null, tags: [], startedAt: 1000 },
    captionState: {
      schemaVersion: 1,
      revision: 1,
      sessionId: 'live-cold-1',
      segments: [
        { segmentId: 'seg-live', sourceId: 'loopback', speaker: 'remote', sequence: 1, kind: 'final', text: '冷启动直达实时字幕', textRevision: 1, translation: null, translationRevision: 0, t0: 1, t1: 2 }
      ]
    },
    summary: null,
    title: null,
    tags: []
  }

  let liveFetchCount = 0
  const shell = {
    listSessions: async () => ({ ok: true, value: { items: [], nextCursor: null } }),
    getLiveMeetingState: async () => {
      liveFetchCount += 1
      await new Promise((resolve) => setTimeout(resolve, 15))
      return { ok: true, value: structuredClone(currentLiveState) }
    },
    getSessionPage: async (sessionId) => {
      pageCalls.push(sessionId)
      return { ok: false, error: { code: 'SESSION_ACTIVE', message: '会话还未结束' } }
    },
    getSessionSummary: async (sessionId) => ({ ok: true, value: { sessionId, summary: null, title: null, tags: [] } }),
    onCaption: () => () => {},
    onCaptionState: () => () => {},
    onSummaryUpdated: () => () => {}
  }

  let clearedCount = 0
  const reactRoot = createRoot(document.getElementById('root'))
  t.after(() => env.dispose(reactRoot))
  await act(async () => reactRoot.render(React.createElement(MeetingsPane, {
    shell,
    activePane: true,
    initialSessionId: 'live-cold-1',
    onClearInitialSession: () => { clearedCount += 1 },
    runtime: null
  })))
  // Before async live fetch resolves, getSessionPage MUST NOT be called prematurely
  assert.deepEqual(pageCalls, [])
  await act(async () => new Promise((resolve) => setTimeout(resolve, 35)))
  await flush()

  assert.equal(clearedCount, 1)
  assert.deepEqual(pageCalls, [], 'cold deep-link into live session must route to live timeline without getSessionPage')
  assert.match(document.getElementById('timeline').textContent, /冷启动直达实时字幕/)
  assert.match(document.querySelector('.meetings-detail-title .eyebrow').textContent, /会议双路/)

  // Simulate session ending and a new mic session starting while MeetingsPane remains open
  await act(async () => reactRoot.render(React.createElement(MeetingsPane, {
    shell,
    activePane: true,
    runtime: { sessionId: null, revision: 2, sources: [] }
  })))
  await flush()

  currentLiveState = {
    activeSession: { sessionId: 'live-mic-2', sourceId: 'mic', title: null, tags: [], startedAt: 5000 },
    captionState: {
      schemaVersion: 1,
      revision: 1,
      sessionId: 'live-mic-2',
      segments: [
        { segmentId: 'seg-mic-2', sourceId: 'mic', speaker: 'self', sequence: 1, kind: 'final', text: '新开启麦克风会话', textRevision: 1, translation: null, translationRevision: 0, t0: 0, t1: 1 }
      ]
    },
    summary: null,
    title: null,
    tags: []
  }
  const fetchesBefore = liveFetchCount
  await act(async () => reactRoot.render(React.createElement(MeetingsPane, {
    shell,
    activePane: true,
    runtime: {
      sessionId: 'live-mic-2',
      revision: 3,
      sources: [{ id: 'mic', state: 'active', level: 0 }, { id: 'loopback', state: 'unavailable', level: 0 }]
    }
  })))
  await act(async () => new Promise((resolve) => setTimeout(resolve, 35)))
  await flush()

  assert.ok(liveFetchCount > fetchesBefore, 'new capture must refresh liveState via getLiveMeetingState')
  assert.match(document.getElementById('timeline').textContent, /新开启麦克风会话/)
  assert.match(document.querySelector('.meetings-detail-title .eyebrow').textContent, /麦克风/)
})

test('M3 MeetingsPane supports collapsible session drawer, segmented reading views, speaker filter, and showSpeakerLabels', async (t) => {
  const { MeetingsPane } = await loadRendererModule(path.join(root, 'src', 'settings', 'meetings-pane.tsx'))
  const env = setupDom(t)
  const navTargets = []
  const session = {
    sessionId: 'sess-m3-1',
    sourceId: 'dual',
    title: 'M3 设计评审',
    tags: [],
    hasSummary: false,
    startedAt: 1775001000000,
    endedAt: 1775001060000,
    state: 'closed',
    segmentCount: 2
  }
  const shell = {
    getLlmState: async () => ({ ok: true, value: { activeProfileId: null, profiles: [], preferences: { autoRefreshMinutes: 0 } } }),
    getLiveMeetingState: async () => ({ ok: true, value: { activeSession: null, captionState: null, summary: null } }),
    listSessions: async () => ({ ok: true, value: { items: [session], nextCursor: null } }),
    getSessionPage: async () => ({
      ok: true,
      value: {
        session,
        totalCount: 2,
        refinement: { segmentCount: 2, refinedSegmentCount: 0, refinementResultStatus: 'known' },
        recognition: { resultStatus: 'known', binding: { strategy: 'local-only', provider: 'local', region: null, configRevision: 0, projectRef: null, modelLabel: '', parameters: null }, actualProvider: 'local' },
        items: [
          { segmentId: 's1', sourceId: 'loopback', speaker: 'remote', text: '对方先确认排期', t0Ms: 1000, t1Ms: 2000 },
          { segmentId: 's2', sourceId: 'mic', speaker: 'self', text: '我这边同步进展', t0Ms: 3000, t1Ms: 4000 }
        ],
        nextCursor: null
      }
    }),
    getSessionSummary: async () => ({ ok: true, value: { sessionId: session.sessionId, summary: null, title: session.title, tags: [] } }),
    onCaption: () => () => {},
    onCaptionState: () => () => {},
    onSummaryUpdated: () => () => {}
  }

  const reactRoot = createRoot(document.getElementById('root'))
  t.after(() => env.dispose(reactRoot))
  await act(async () => reactRoot.render(React.createElement(MeetingsPane, {
    shell,
    activePane: true,
    runtime: null,
    showSpeakerLabels: true,
    onNavigatePane: (target) => navTargets.push(target)
  })))
  await flush()

  await act(async () => document.querySelector('[data-session-id="sess-m3-1"]').click())
  await flush()

  // Drawer collapse toggle
  await act(async () => document.getElementById('meetingsToggleDrawerBtn').click())
  assert.equal(document.querySelector('.meetings-workbench').classList.contains('drawer-collapsed'), true)

  // Speaker filter shows only selected speaker
  assert.equal(document.querySelectorAll('#timeline .timeline-item').length, 2)
  await act(async () => document.querySelector('[data-speaker-filter="self"]').click())
  assert.equal(document.querySelectorAll('#timeline .timeline-item').length, 1)
  assert.match(document.getElementById('timeline').textContent, /我这边同步进展/)
  await act(async () => document.querySelector('[data-speaker-filter="all"]').click())

  // Reading view switcher hides summary vs transcript cleanly
  await act(async () => document.querySelector('[data-reading-view="transcript"]').click())
  assert.equal(document.querySelector('.meetings-summary-card'), null)
  assert.ok(document.getElementById('timeline'))

  await act(async () => document.querySelector('[data-reading-view="summary"]').click())
  assert.equal(document.getElementById('timeline'), null)
  assert.ok(document.querySelector('.meetings-summary-card'))

  // Unconfigured LLM shortcut jumps to { pane: 'ai-mcp', tab: 'llm' }
  const goConfigBtn = [...document.querySelectorAll('.meetings-summary-empty button')].find((b) => b.textContent.includes('前往配置'))
  assert.ok(goConfigBtn)
  await act(async () => goConfigBtn.click())
  assert.deepEqual(navTargets, [{ pane: 'ai-mcp', tab: 'llm' }])

  // showSpeakerLabels=false hides speaker pills cleanly
  await act(async () => reactRoot.render(React.createElement(MeetingsPane, {
    shell,
    activePane: true,
    runtime: null,
    showSpeakerLabels: false,
    onNavigatePane: (target) => navTargets.push(target)
  })))
  await act(async () => document.querySelector('[data-reading-view="both"]').click())
  await flush()
  assert.equal(document.querySelectorAll('#timeline .speaker-pill').length, 0)
})

test('MeetingsPane uses 3 fixed summary filter chips, circular hover-only summarized checkmark badge, and renders Markdown summaries safely', async (t) => {
  const { MeetingsPane } = await loadRendererModule(path.join(root, 'src', 'settings', 'meetings-pane.tsx'))
  const env = setupDom(t)
  const listCalls = []
  let summaryUpdatedCb = null
  const allSessions = [
    {
      sessionId: 'sess-sum-1',
      sourceId: 'loopback',
      title: '苹果Mini LED与OLED路线选择解析',
      tags: ['HDR显示', 'MacBook Pro', 'Mini LED', 'OLED'],
      hasSummary: true,
      summaryUpdatedAt: 1775001100000,
      startedAt: 1775001000000,
      endedAt: 1775001332000,
      state: 'closed',
      segmentCount: 3
    },
    {
      sessionId: 'sess-raw-2',
      sourceId: 'mic',
      title: '麦克风听写记录',
      tags: [],
      hasSummary: false,
      summaryUpdatedAt: null,
      startedAt: 1775000000000,
      endedAt: 1775000037000,
      state: 'closed',
      segmentCount: 1
    }
  ]

  const richMarkdown = [
    '## 核心结论',
    '苹果在 **Mini LED** 与 *OLED* 之间权衡 `HDR` 与 `snake_case_flag` 表现，~~旧方案~~已淘汰。',
    '',
    '- [x] 完成背光方案对比',
    '- [ ] 跟进成本评估',
    '  - 核对面板良率',
    '',
    '> 结论来自 [技术报告](https://example.com/report_(v2)) 与 [危险链接](javascript:alert(1)) 以及 ![配图](https://evil.example/pixel.png)',
    '',
    '*注：详见 **设置** 说明',
    '*重点关注 **Mini LED** 良率*',
    '**方案 *A***',
    '',
    '| 指标 | Mini LED | OLED |',
    '| :--- | :---: | ---: |',
    '| 峰值亮度 | 高 | 中 |',
    '',
    '```ts',
    'const ratio = brightness * transmittance',
    '```'
  ].join('\n')

  const shell = {
    getLlmState: async () => ({
      ok: true,
      value: { activeProfileId: 'p1', profiles: [{ id: 'p1', hasApiKey: true }], preferences: { autoRefreshMinutes: 0 } }
    }),
    getLiveMeetingState: async () => ({ ok: true, value: { activeSession: null, captionState: null, summary: null } }),
    listSessions: async (limit, cursor, opts = {}) => {
      listCalls.push({ limit, cursor, opts: structuredClone(opts) })
      let items = allSessions
      if (opts.hasSummary === true) items = allSessions.filter((s) => s.hasSummary)
      else if (opts.hasSummary === false) items = allSessions.filter((s) => !s.hasSummary)
      return { ok: true, value: { items: structuredClone(items), nextCursor: null } }
    },
    getSessionPage: async (sessionId) => {
      const session = allSessions.find((s) => s.sessionId === sessionId)
      return {
        ok: true,
        value: {
          session: structuredClone(session),
          totalCount: 1,
          refinement: { segmentCount: 1, refinedSegmentCount: 0, refinementResultStatus: 'known' },
          recognition: { resultStatus: 'known', binding: { strategy: 'local-only', provider: 'local', region: null, configRevision: 0, projectRef: null, modelLabel: '', parameters: null }, actualProvider: 'local' },
          items: [{ segmentId: 'seg-1', sourceId: session.sourceId, speaker: 'remote', text: '测试字幕正文', t0Ms: 0, t1Ms: 1000 }],
          nextCursor: null
        }
      }
    },
    getSessionSummary: async (sessionId) => ({
      ok: true,
      value: {
        sessionId,
        title: sessionId === 'sess-sum-1' ? '苹果Mini LED与OLED路线选择解析' : null,
        tags: sessionId === 'sess-sum-1' ? ['HDR显示', 'Mini LED'] : [],
        summary: sessionId === 'sess-sum-1'
          ? {
              summaryMarkdown: richMarkdown,
              keyPoints: ['确认 **HDR** 对比度优势', { text: '保留 `120Hz` 刷新率' }],
              actionItems: ['下周二前提交 *成本清单*'],
              modelLabel: 'Qwen'
            }
          : null
      }
    }),
    onCaption: () => () => {},
    onCaptionState: () => () => {},
    onSummaryUpdated: (cb) => { summaryUpdatedCb = cb; return () => {} }
  }

  const reactRoot = createRoot(document.getElementById('root'))
  t.after(() => env.dispose(reactRoot))
  await act(async () => reactRoot.render(React.createElement(MeetingsPane, {
    shell,
    activePane: true,
    runtime: null
  })))
  await flush()

  // 1) Top filter bar ONLY has 全部 / 已总结 / 未总结 (zero AI tags spilled into top bar)
  const chips = [...document.querySelectorAll('.meetings-filter-chips .chip')]
  assert.deepEqual(chips.map((c) => c.textContent.trim()), ['全部', '已总结', '未总结'])
  assert.equal(chips[0].getAttribute('aria-checked'), 'true')

  // 2) Card summarized indicator is a circular checkmark icon with hover title="已总结" and no visible text
  const sumCard = document.querySelector('[data-session-id="sess-sum-1"]')
  const badge = sumCard.querySelector('.meeting-summary-badge')
  assert.ok(badge, 'summarized session should render circular checkmark badge')
  assert.equal(badge.getAttribute('role'), 'img')
  assert.equal(badge.getAttribute('title'), '已总结')
  assert.equal(badge.getAttribute('aria-label'), '已总结')
  assert.equal(badge.textContent.trim(), '')
  assert.ok(badge.querySelector('svg'))
  assert.equal(document.querySelector('[data-session-id="sess-raw-2"] .meeting-summary-badge'), null)

  // 3) Switching to 未总结 passes hasSummary: false; summarizing removes card from 未总结 list without losing detail title
  await act(async () => document.querySelector('[data-summary-filter="unsummarized"]').click())
  await flush()
  assert.deepEqual(listCalls.at(-1).opts, { hasSummary: false })
  assert.equal(document.querySelectorAll('[data-session-id]').length, 1)
  assert.ok(document.querySelector('[data-session-id="sess-raw-2"]'))

  await act(async () => document.querySelector('[data-session-id="sess-raw-2"]').click())
  await flush()
  allSessions[1].hasSummary = true
  await act(async () => {
    summaryUpdatedCb({
      sessionId: 'sess-raw-2',
      title: '自动生成的纪要标题',
      tags: ['跟进'],
      summary: { summaryMarkdown: '### 自动摘要', keyPoints: [], actionItems: [], updatedAt: 1775002000000 }
    })
  })
  await flush()
  assert.equal(document.querySelector('[data-session-id="sess-raw-2"]'), null, 'newly summarized session leaves unsummarized filter list')
  assert.match(document.querySelector('.meetings-detail-title h2').textContent, /自动生成的纪要标题/)
  assert.equal(document.querySelector('.meetings-warm-empty'), null, 'empty filtered list must not show cold-start empty workspace')
  assert.match(document.getElementById('meetingsEmptyList').textContent, /暂无未总结的会议记录/)

  // 4) Switching to 已总结 passes hasSummary: true and renders rich Markdown safely with zero inline styles or active links/images
  await act(async () => document.querySelector('[data-summary-filter="summarized"]').click())
  await flush()
  assert.deepEqual(listCalls.at(-1).opts, { hasSummary: true })

  await act(async () => document.querySelector('[data-session-id="sess-sum-1"]').click())
  await flush()
  const mdBody = document.querySelector('#meetingsSummaryBody .md-view')
  assert.ok(mdBody, 'summaryMarkdown should render inside MarkdownView')
  assert.equal(mdBody.querySelector('h4.md-h2')?.textContent, '核心结论')
  assert.equal(mdBody.querySelector('strong')?.textContent, 'Mini LED')
  assert.equal(mdBody.querySelector('em')?.textContent, 'OLED')
  assert.equal(mdBody.querySelector('del')?.textContent, '旧方案')
  assert.deepEqual([...mdBody.querySelectorAll('code.md-code')].map((n) => n.textContent), ['HDR', 'snake_case_flag'])
  assert.equal(mdBody.querySelectorAll('.md-task-item').length, 2)
  assert.equal(mdBody.querySelectorAll('.md-task-box.is-checked').length, 1)
  assert.ok(mdBody.querySelector('blockquote.md-blockquote'))
  assert.ok(mdBody.querySelector('pre.md-pre code.md-code-block'))
  assert.equal(mdBody.querySelector('table.md-table th[data-align="center"]')?.textContent, 'Mini LED')
  assert.equal(mdBody.querySelector('table.md-table th[data-align="right"]')?.textContent, 'OLED')
  assert.equal(mdBody.querySelectorAll('[style]').length, 0, 'MarkdownView must not emit inline style attributes')
  assert.equal(mdBody.querySelectorAll('a, img').length, 0, 'MarkdownView must not render active links or remote images')
  const links = [...mdBody.querySelectorAll('.md-link-text')]
  assert.equal(links[0].getAttribute('title'), 'https://example.com/report_(v2)')
  assert.equal(links[1].getAttribute('title'), null, 'javascript: URLs must never appear in title')
  assert.match(mdBody.textContent, /配图/)
  assert.doesNotMatch(mdBody.textContent, /\)\s*与/)

  // Nested bold/italic delimiters and unclosed leading '*' before '**bold**' parse cleanly
  const paragraphs = [...mdBody.querySelectorAll('p.md-p')]
  const nestedPara = paragraphs.find((p) => p.textContent.includes('注：详见'))
  assert.ok(nestedPara)
  assert.equal([...nestedPara.querySelectorAll('strong')].map((n) => n.textContent).includes('设置'), true)
  assert.equal([...nestedPara.querySelectorAll('em strong')].map((n) => n.textContent).includes('Mini LED'), true)
  assert.equal([...nestedPara.querySelectorAll('strong em')].map((n) => n.textContent).includes('A'), true)

  // keyPoints and actionItems render inline Markdown and normalize object items
  const sectionCodes = [...document.querySelectorAll('#meetingsSummaryBody .summary-section code.md-code')]
  assert.deepEqual(sectionCodes.map((n) => n.textContent), ['120Hz'])
  assert.ok(document.querySelector('#meetingsSummaryBody .summary-section strong')?.textContent === 'HDR')
  assert.ok(document.querySelector('#meetingsSummaryBody .summary-section em')?.textContent === '成本清单')
})

test('MeetingsPane handleGenerateSummary does not overwrite active filter or newly selected session while LLM call is in flight', async (t) => {
  const { MeetingsPane } = await loadRendererModule(path.join(root, 'src', 'settings', 'meetings-pane.tsx'))
  const env = setupDom(t)
  const listCalls = []
  let resolveGenerate
  const sessions = [
    {
      sessionId: 'sess-a',
      sourceId: 'loopback',
      title: '会话 A',
      tags: [],
      hasSummary: false,
      startedAt: 1775001000000,
      endedAt: 1775001060000,
      state: 'closed',
      segmentCount: 1
    },
    {
      sessionId: 'sess-b',
      sourceId: 'mic',
      title: '会话 B',
      tags: [],
      hasSummary: true,
      startedAt: 1775002000000,
      endedAt: 1775002060000,
      state: 'closed',
      segmentCount: 1
    }
  ]

  const shell = {
    getLlmState: async () => ({
      ok: true,
      value: { activeProfileId: 'p1', profiles: [{ id: 'p1', hasApiKey: true }], preferences: { autoRefreshMinutes: 0 } }
    }),
    getLiveMeetingState: async () => ({ ok: true, value: { activeSession: null, captionState: null, summary: null } }),
    listSessions: async (_limit, _cursor, opts = {}) => {
      listCalls.push(structuredClone(opts))
      let items = sessions
      if (opts.hasSummary === true) items = sessions.filter((s) => s.hasSummary)
      else if (opts.hasSummary === false) items = sessions.filter((s) => !s.hasSummary)
      return { ok: true, value: { items: structuredClone(items), nextCursor: null } }
    },
    getSessionPage: async (sessionId) => {
      const session = sessions.find((s) => s.sessionId === sessionId)
      return {
        ok: true,
        value: {
          session: structuredClone(session),
          totalCount: 1,
          refinement: { segmentCount: 1, refinedSegmentCount: 0, refinementResultStatus: 'known' },
          recognition: { resultStatus: 'known', binding: { strategy: 'local-only', provider: 'local', region: null, configRevision: 0, projectRef: null, modelLabel: '', parameters: null }, actualProvider: 'local' },
          items: [{ segmentId: `seg-${sessionId}`, sourceId: session.sourceId, speaker: 'remote', text: `字幕 ${sessionId}`, t0Ms: 0, t1Ms: 1000 }],
          nextCursor: null
        }
      }
    },
    getSessionSummary: async (sessionId) => ({
      ok: true,
      value: {
        sessionId,
        title: sessionId === 'sess-b' ? '会话 B' : '会话 A',
        tags: [],
        summary: sessionId === 'sess-b'
          ? { summaryMarkdown: '这是 **会话 B** 的既有纪要。', keyPoints: [], actionItems: [] }
          : null
      }
    }),
    generateSessionSummary: () => new Promise((resolve) => { resolveGenerate = resolve }),
    onCaption: () => () => {},
    onCaptionState: () => () => {},
    onSummaryUpdated: () => () => {}
  }

  const reactRoot = createRoot(document.getElementById('root'))
  t.after(() => env.dispose(reactRoot))
  await act(async () => reactRoot.render(React.createElement(MeetingsPane, {
    shell,
    activePane: true,
    runtime: null
  })))
  await flush()

  // Switch to unsummarized, select A, start generating summary
  await act(async () => document.querySelector('[data-summary-filter="unsummarized"]').click())
  await flush()
  await act(async () => document.querySelector('[data-session-id="sess-a"]').click())
  await flush()
  await act(async () => document.getElementById('generateSummaryBtn').click())
  await flush()

  // While A's summary is in flight, switch filter to summarized and open B
  await act(async () => document.querySelector('[data-summary-filter="summarized"]').click())
  await flush()
  await act(async () => document.querySelector('[data-session-id="sess-b"]').click())
  await flush()
  assert.match(document.getElementById('meetingsSummaryBody').textContent, /会话 B/)

  // Now A's LLM summary resolves -> must refresh using latest filter (hasSummary: true) and must NOT overwrite B's summary panel
  sessions[0].hasSummary = true
  await act(async () => {
    resolveGenerate({
      ok: true,
      value: {
        sessionId: 'sess-a',
        title: '会话 A 新标题',
        tags: ['新标签'],
        summary: { summaryMarkdown: '这是会话 A 的新纪要。', keyPoints: [], actionItems: [] }
      }
    })
  })
  await flush()

  assert.deepEqual(listCalls.at(-1), { hasSummary: true }, 'post-generate refresh must use latest active filter')
  assert.match(document.getElementById('meetingsSummaryBody').textContent, /会话 B/, 'resolving session A summary must not overwrite session B panel')
  assert.doesNotMatch(document.getElementById('meetingsSummaryBody').textContent, /会话 A 的新纪要/)
})
