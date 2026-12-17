'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')

const { LLM_ERROR_CODES } = require('../../src/contracts/llm-config')
const { GlossaryService } = require('../../src/main/services/glossary-service')
const { MeetingSummaryError, MeetingSummaryService } = require('../../src/main/services/meeting-summary-service')
const { MEETING_IPC_CHANNELS, registerMeetingIpc } = require('../../src/main/ipc/meeting-ipc')

function createInMemoryHarness ({
  hasConfigured = true,
  preferences = { autoSummarizeOnStop: true, autoRefreshMinutes: 0, useGlossary: true },
  initialTitle = null,
  initialTags = [],
  segments = [],
  existingSummary = null,
  glossaryTerms = []
} = {}) {
  const state = {
    session: {
      sessionId: 'sess-1',
      mode: 'dual',
      sourceMode: 'dual',
      sourceId: 'dual',
      title: initialTitle,
      tags: [...initialTags],
      hasSummary: Boolean(existingSummary),
      summaryUpdatedAt: existingSummary?.updatedAt ?? null,
      startedAt: 1000,
      endedAt: null,
      state: 'active'
    },
    segments: [...segments],
    summary: existingSummary ? { ...existingSummary } : null,
    glossary: [...glossaryTerms]
  }

  const chatCalls = []
  let chatHandler = async () => ({
    content: JSON.stringify({
      title: '双路会议架构评审',
      tags: ['架构评审', '双路会议'],
      summaryMarkdown: '## 核心结论\n- 确认双路字幕方案。',
      keyPoints: ['确认双路字幕方案'],
      actionItems: ['下周二完成联调']
    }),
    model: 'deepseek-chat',
    usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
    finishReason: 'stop'
  })

  const llmService = {
    hasConfiguredActiveProfile: () => hasConfigured,
    getPublicState: () => ({
      schemaVersion: 1,
      activeProfileId: hasConfigured ? 'p1' : null,
      profiles: [],
      preferences: { ...preferences }
    }),
    chatCompletion: async (req) => {
      chatCalls.push(req)
      return chatHandler(req)
    }
  }

  const storageGateway = {
    getSessionTranscript: async ({ sessionId }) => {
      assert.equal(sessionId, state.session.sessionId)
      return {
        session: { ...state.session, tags: [...state.session.tags] },
        segments: state.segments.map((s) => ({ ...s })),
        summary: state.summary ? { ...state.summary } : null
      }
    },
    getSessionSummary: async ({ sessionId }) => {
      assert.equal(sessionId, state.session.sessionId)
      return { sessionId, summary: state.summary ? { ...state.summary } : null }
    },
    saveSessionSummary: async (input) => {
      state.summary = {
        sessionId: input.sessionId,
        summaryMarkdown: input.summaryMarkdown,
        keyPoints: [...(input.keyPoints || [])],
        actionItems: [...(input.actionItems || [])],
        modelLabel: input.modelLabel ?? null,
        coveredEventOrder: input.coveredEventOrder,
        updatedAt: input.updatedAt
      }
      state.session.hasSummary = true
      state.session.summaryUpdatedAt = input.updatedAt
      if (Object.hasOwn(input, 'title')) state.session.title = input.title
      if (Object.hasOwn(input, 'tags')) state.session.tags = [...input.tags]
      return { status: 'committed', summary: { ...state.summary } }
    },
    searchSegments: async (input) => ({
      items: state.segments.filter((s) => s.text.includes(input.query)),
      nextCursor: null
    }),
    updateSessionMeta: async (input) => {
      if (Object.hasOwn(input, 'title')) state.session.title = input.title
      if (Object.hasOwn(input, 'tags')) state.session.tags = [...input.tags]
      return { status: 'committed', sessionId: input.sessionId, title: state.session.title, tags: state.session.tags }
    },
    deleteSession: async ({ sessionId }) => ({ status: 'committed', sessionId, deletedAt: 9999 }),
    listGlossaryTerms: async () => ({ items: state.glossary.map((t) => ({ ...t })) }),
    upsertGlossaryTerm: async (input) => {
      const term = {
        termId: input.termId || `term-${state.glossary.length + 1}`,
        sourceTerm: input.sourceTerm,
        targetTerm: input.targetTerm,
        note: input.note ?? null,
        createdAt: 1,
        updatedAt: 2
      }
      state.glossary.unshift(term)
      return { status: 'committed', term }
    },
    deleteGlossaryTerm: async ({ termId }) => {
      state.glossary = state.glossary.filter((t) => t.termId !== termId)
      return { status: 'committed', termId }
    }
  }

  return {
    state,
    chatCalls,
    setChatHandler (fn) { chatHandler = fn },
    llmService,
    storageGateway
  }
}

test('MeetingSummaryService generates full summary with glossary prompt, preserves manual title unless forced, and emits events', async () => {
  const h = createInMemoryHarness({
    segments: [
      { segmentId: 'seg-1', sourceId: 'loopback', speaker: 'remote', text: '我们看看微萨比双路采集', t0Ms: 2000, firstEventOrder: 1, updatedEventOrder: 1 },
      { segmentId: 'seg-2', sourceId: 'mic', speaker: 'self', text: '好的，在提旧梯完成测试', t0Ms: 12000, firstEventOrder: 2, updatedEventOrder: 2 }
    ],
    glossaryTerms: [
      { termId: 'g1', sourceTerm: '微萨比', targetTerm: 'WASAPI', note: null }
    ]
  })

  const glossaryService = new GlossaryService({ storageGateway: h.storageGateway })
  const updatedEvents = []
  let tick = 5000
  const summaryService = new MeetingSummaryService({
    llmService: h.llmService,
    storageGateway: h.storageGateway,
    glossaryService,
    onSummaryUpdated: (evt) => updatedEvents.push(evt),
    now: () => ++tick
  })

  const res = await summaryService.generateSummary({ sessionId: 'sess-1', mode: 'full' })
  assert.equal(res.status, 'generated')
  assert.equal(res.title, '双路会议架构评审')
  assert.deepEqual(res.tags, ['架构评审', '双路会议'])
  assert.equal(res.summary.coveredEventOrder, 2)
  assert.equal(updatedEvents.length, 1)

  // Prompt included speaker tags and glossary
  const systemPrompt = h.chatCalls[0].messages[0].content
  const userPrompt = h.chatCalls[0].messages[1].content
  assert.match(systemPrompt, /微萨比 -> WASAPI/)
  assert.match(userPrompt, /\[00:02\] \[对方\] 我们看看微萨比双路采集/)
  assert.match(userPrompt, /\[00:12\] \[我\] 好的，在提旧梯完成测试/)

  // If session has a manual title, full non-forced summary preserves manual title
  h.state.session.title = '手动会议标题'
  h.setChatHandler(async () => ({
    content: JSON.stringify({
      title: '模型建议新标题',
      tags: ['新标签'],
      summaryMarkdown: '## 更新结论',
      keyPoints: ['更新'],
      actionItems: []
    }),
    model: 'deepseek-chat'
  }))
  const resManual = await summaryService.generateSummary({ sessionId: 'sess-1', mode: 'full', force: false })
  assert.equal(resManual.title, '手动会议标题')

  // Forced full regeneration updates title as well
  const resForced = await summaryService.generateSummary({ sessionId: 'sess-1', mode: 'full', force: true })
  assert.equal(resForced.title, '模型建议新标题')
})

test('MeetingSummaryService supports incremental updates, JSON fallback, response_format fallback, and safe stop/timer behavior', async () => {
  const h = createInMemoryHarness({
    initialTitle: '周会',
    segments: [
      { segmentId: 'seg-1', sourceId: 'loopback', speaker: 'remote', text: '旧消息', t0Ms: 1000, firstEventOrder: 1, updatedEventOrder: 1 },
      { segmentId: 'seg-2', sourceId: 'mic', speaker: 'self', text: '新增消息', t0Ms: 8000, firstEventOrder: 2, updatedEventOrder: 2 }
    ],
    existingSummary: {
      sessionId: 'sess-1',
      summaryMarkdown: '## 已有结论\n- 旧内容',
      keyPoints: ['旧内容'],
      actionItems: [],
      modelLabel: 'deepseek-chat',
      coveredEventOrder: 1,
      updatedAt: 100
    }
  })

  // Test fallback when provider rejects response_format (LLM_BAD_REQUEST) and returns plain markdown
  h.setChatHandler(async (req) => {
    if (req.responseFormat) {
      const err = new Error('unsupported response_format')
      err.code = LLM_ERROR_CODES.BAD_REQUEST
      throw err
    }
    return {
      content: '## 增量纪要\n- 已补充新增消息要点。',
      model: 'custom-proxy'
    }
  })

  const scheduled = []
  const cleared = []
  const summaryService = new MeetingSummaryService({
    llmService: h.llmService,
    storageGateway: h.storageGateway,
    setInterval: (fn, ms) => {
      const handle = { fn, ms }
      scheduled.push(handle)
      return handle
    },
    clearInterval: (handle) => cleared.push(handle)
  })

  const inc = await summaryService.generateSummary({ sessionId: 'sess-1', mode: 'incremental' })
  assert.equal(inc.status, 'generated')
  assert.equal(inc.summary.coveredEventOrder, 2)
  assert.match(inc.summary.summaryMarkdown, /增量纪要/)
  assert.equal(inc.title, '周会') // manual title preserved during incremental update
  // Verify incremental prompt only included delta segment after coveredEventOrder=1
  assert.equal(h.chatCalls[0].messages[1].content.includes('旧消息'), false)
  assert.equal(h.chatCalls[0].messages[1].content.includes('新增消息'), true)

  // Second incremental call with no new segments returns up_to_date without calling LLM
  const callsBefore = h.chatCalls.length
  const upToDate = await summaryService.generateSummary({ sessionId: 'sess-1', mode: 'incremental' })
  assert.equal(upToDate.status, 'up_to_date')
  assert.equal(upToDate.updated, false)
  assert.equal(h.chatCalls.length, callsBefore)

  // Auto-refresh timer stays OFF when autoRefreshMinutes === 0
  assert.equal(summaryService.startLiveAutoRefresh('sess-1'), false)
  assert.equal(scheduled.length, 0)

  // When autoRefreshMinutes === 5, schedules 5-min interval and refreshes only when new lines arrive
  h.llmService.getPublicState = () => ({ preferences: { autoSummarizeOnStop: true, autoRefreshMinutes: 5, useGlossary: true } })
  assert.equal(summaryService.startLiveAutoRefresh('sess-1'), true)
  assert.equal(scheduled.length, 1)
  assert.equal(scheduled[0].ms, 300_000)

  // Tick with no new lines skips LLM
  await scheduled[0].fn()
  assert.equal(h.chatCalls.length, callsBefore)

  // Add new segment and fire timer tick
  h.state.segments.push({ segmentId: 'seg-3', sourceId: 'mic', speaker: 'self', text: '第三段话', t0Ms: 15000, firstEventOrder: 3, updatedEventOrder: 3 })
  await scheduled[0].fn()
  assert.equal(h.state.summary.coveredEventOrder, 3)

  // handleSessionStopped swallows LLM failures safely without breaking subtitle stop flow
  h.setChatHandler(async () => {
    const err = new Error('network down')
    err.code = LLM_ERROR_CODES.NETWORK_ERROR
    throw err
  })
  const stopResult = await summaryService.handleSessionStopped('sess-1')
  assert.equal(stopResult.status, 'failed')
  assert.equal(cleared.length, 1)
})

test('MeetingSummaryService fails cleanly without blocking when LLM is unconfigured or transcript is empty', async () => {
  const h = createInMemoryHarness({ hasConfigured: false, segments: [] })
  const summaryService = new MeetingSummaryService({
    llmService: h.llmService,
    storageGateway: h.storageGateway
  })

  await assert.rejects(
    () => summaryService.generateSummary({ sessionId: 'sess-1' }),
    (err) => err instanceof MeetingSummaryError && err.code === 'SUMMARY_LLM_NOT_CONFIGURED'
  )

  const stopSkipped = await summaryService.handleSessionStopped('sess-1')
  assert.deepEqual(stopSkipped, { status: 'skipped', reason: 'llm_not_configured' })
})

test('registerMeetingIpc registers all channels, enforces sender/payload checks, and sanitizes errors', async () => {
  const h = createInMemoryHarness({
    segments: [
      { segmentId: 'seg-1', sourceId: 'mic', speaker: 'self', text: '测试麦可普接入', t0Ms: 1000, firstEventOrder: 1, updatedEventOrder: 1 }
    ]
  })
  const glossaryService = new GlossaryService({ storageGateway: h.storageGateway })
  const summaryService = new MeetingSummaryService({
    llmService: h.llmService,
    storageGateway: h.storageGateway,
    glossaryService
  })

  const handlers = new Map()
  const openedArgs = []
  registerMeetingIpc({
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
    storageGateway: h.storageGateway,
    glossaryService,
    meetingSummaryService: summaryService,
    getLiveState: () => ({ sessionId: 'sess-1', active: true }),
    openMeetingsInSettings: (sessionId) => {
      openedArgs.push(sessionId)
      return true
    },
    assertSender: (event) => event?.role === 'history' || event?.role === 'settings'
  })

  const expectedInvokeChannels = Object.values(MEETING_IPC_CHANNELS).filter((ch) => ch !== MEETING_IPC_CHANNELS.SUMMARY_UPDATED)
  assert.deepEqual([...handlers.keys()].sort(), expectedInvokeChannels.sort())

  // Unauthorized sender denied
  const denied = await handlers.get(MEETING_IPC_CHANNELS.GLOSSARY_LIST)({ role: 'caption' })
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'MEETING_PERMISSION_DENIED')

  // Glossary CRUD via IPC
  const upserted = await handlers.get(MEETING_IPC_CHANNELS.GLOSSARY_UPSERT)(
    { role: 'settings' },
    { sourceTerm: '麦可普', targetTerm: 'MCP', note: '协议' }
  )
  assert.equal(upserted.ok, true)
  assert.equal(upserted.value.term.targetTerm, 'MCP')

  const listed = await handlers.get(MEETING_IPC_CHANNELS.GLOSSARY_LIST)({ role: 'settings' })
  assert.equal(listed.ok, true)
  assert.equal(listed.value.items.length, 1)

  const deletedTerm = await handlers.get(MEETING_IPC_CHANNELS.GLOSSARY_DELETE)(
    { role: 'settings' },
    upserted.value.term.termId
  )
  assert.equal(deletedTerm.ok, true)

  // Summary generate + get via IPC
  const gen = await handlers.get(MEETING_IPC_CHANNELS.SUMMARY_GENERATE)(
    { role: 'history' },
    { sessionId: 'sess-1', mode: 'full' }
  )
  assert.equal(gen.ok, true)
  assert.equal(gen.value.status, 'generated')

  const got = await handlers.get(MEETING_IPC_CHANNELS.SUMMARY_GET)({ role: 'settings' }, 'sess-1')
  assert.equal(got.ok, true)
  assert.equal(got.value.summary.coveredEventOrder, 1)
  assert.equal(got.value.title, '双路会议架构评审')
  assert.deepEqual(got.value.tags, ['架构评审', '双路会议'])

  // Search, meta update, live state, open in settings, delete session
  const searched = await handlers.get(MEETING_IPC_CHANNELS.MEETING_SEARCH_SEGMENTS)(
    { role: 'settings' },
    { query: '麦可普' }
  )
  assert.equal(searched.ok, true)
  assert.equal(searched.value.items.length, 1)

  const meta = await handlers.get(MEETING_IPC_CHANNELS.MEETING_UPDATE_SESSION_META)(
    { role: 'settings' },
    { sessionId: 'sess-1', title: '新标题', tags: ['标签A'] }
  )
  assert.equal(meta.ok, true)
  assert.equal(meta.value.title, '新标题')

  const live = await handlers.get(MEETING_IPC_CHANNELS.MEETING_GET_LIVE_STATE)({ role: 'history' })
  assert.deepEqual(live, { ok: true, value: { sessionId: 'sess-1', active: true } })

  const opened = await handlers.get(MEETING_IPC_CHANNELS.MEETING_OPEN_IN_SETTINGS)({ role: 'history' }, 'sess-1')
  assert.deepEqual(opened, { ok: true, value: { opened: true, sessionId: 'sess-1' } })
  assert.deepEqual(openedArgs, ['sess-1'])

  const delSession = await handlers.get(MEETING_IPC_CHANNELS.MEETING_DELETE_SESSION)({ role: 'settings' }, 'sess-1')
  assert.equal(delSession.ok, true)

  // Invalid payloads rejected safely without leaking stack/paths
  const badSearch = await handlers.get(MEETING_IPC_CHANNELS.MEETING_SEARCH_SEGMENTS)({ role: 'settings' }, { query: '' })
  assert.equal(badSearch.ok, false)
  assert.equal(badSearch.error.code, 'INVALID_SEARCH')

  const badMeta = await handlers.get(MEETING_IPC_CHANNELS.MEETING_UPDATE_SESSION_META)({ role: 'settings' }, { sessionId: 'sess-1' })
  assert.equal(badMeta.ok, false)
  assert.equal(badMeta.error.code, 'INVALID_SESSION')
})
