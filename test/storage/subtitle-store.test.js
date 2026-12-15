'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')

const { SqliteSubtitleStore } = require('../../src/runtime/storage-worker/subtitle-store')

function tempStore (t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'subtitle-store-'))
  const store = new SqliteSubtitleStore({
    databasePath: path.join(directory, 'data', 'speech-agent-v2.sqlite'),
    now: () => 1770000005000,
    ...options
  })
  t.after(() => {
    store.close()
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 })
  })
  return store
}

function caption (overrides = {}) {
  return {
    schemaVersion: 1,
    sessionId: 'session-loopback',
    sourceId: 'loopback',
    segmentId: 'segment-1',
    sequence: 3,
    revision: 3,
    kind: 'final',
    t0: 0.125,
    t1: 1.625,
    text: '一遍定稿。',
    translation: null,
    ...overrides
  }
}

test('open/append/refine/late-event/close form one strict idempotent history', (t) => {
  const store = tempStore(t)
  const opened = {
    sessionId: 'session-loopback',
    sourceId: 'loopback',
    startedAt: 1770000000000,
    refinementEnabled: true
  }
  assert.equal(store.openSession(opened).status, 'committed')
  assert.equal(store.openSession(opened).status, 'already_processed')
  assert.throws(
    () => store.openSession({ ...opened, startedAt: opened.startedAt + 1 }),
    (error) => error.code === 'SESSION_CONFLICT'
  )

  const final = caption()
  assert.deepEqual(store.appendCaption(final), {
    status: 'committed', eventOrder: 1, projectionUpdated: true
  })
  assert.deepEqual(store.appendCaption(final), {
    status: 'already_processed', eventOrder: 1, projectionUpdated: false
  })
  assert.equal(store.getStats().captionEvents, 1)
  assert.equal(store.getStats().segments, 1)

  const refined = caption({ sequence: 4, revision: 4, kind: 'refined', text: '精修正文。', t1: 1.7 })
  assert.equal(store.appendCaption(refined).projectionUpdated, true)
  const late = caption({ sequence: 5, revision: 2, text: '迟到旧正文。' })
  assert.equal(store.appendCaption(late).projectionUpdated, false)

  const afterRefine = store.getSessionTranscript({ sessionId: 'session-loopback' }).segments[0]
  assert.equal(afterRefine.text, '一遍定稿。')
  assert.equal(afterRefine.refinedText, '精修正文。')
  assert.equal(afterRefine.speaker, 'remote')

  const closed = { sessionId: 'session-loopback', sourceId: 'loopback', endedAt: 1770000010000, state: 'closed' }
  assert.equal(store.closeSession(closed).status, 'committed')
  assert.equal(store.closeSession(closed).status, 'already_processed')
})

test('dual source session accepts both loopback (remote) and mic (self) captions', (t) => {
  const store = tempStore(t)
  assert.deepEqual(store.openSession({
    sessionId: 'session-dual',
    sourceId: 'dual',
    startedAt: 1000,
    title: '双路架构评审',
    refinementEnabled: true
  }), {
    status: 'committed',
    sessionId: 'session-dual',
    sourceId: 'dual'
  })

  store.appendCaption(caption({
    sessionId: 'session-dual',
    sourceId: 'loopback',
    segmentId: 'remote-1',
    sequence: 1,
    revision: 1,
    t0: 1,
    t1: 2,
    text: '对方询问提旧梯项目排期。'
  }))
  store.appendCaption(caption({
    sessionId: 'session-dual',
    sourceId: 'mic',
    segmentId: 'self-1',
    sequence: 1,
    revision: 1,
    t0: 2.5,
    t1: 3.5,
    text: '我这边确认下周交付 WASAPI 模块。'
  }))
  store.appendCaption(caption({
    sessionId: 'session-dual',
    sourceId: 'loopback',
    segmentId: 'remote-1',
    sequence: 2,
    revision: 2,
    kind: 'refined',
    t0: 1,
    t1: 2,
    text: '对方询问 TJUT 项目排期。'
  }))

  const transcript = store.getSessionTranscript({ sessionId: 'session-dual' })
  assert.equal(transcript.session.mode, 'dual')
  assert.equal(transcript.session.sourceMode, 'dual')
  assert.equal(transcript.session.sourceId, 'dual')
  assert.equal(transcript.session.title, '双路架构评审')
  assert.equal(transcript.segments.length, 2)
  assert.equal(transcript.segments[0].speaker, 'remote')
  assert.equal(transcript.segments[0].text, '对方询问提旧梯项目排期。')
  assert.equal(transcript.segments[0].refinedText, '对方询问 TJUT 项目排期。')
  assert.equal(transcript.segments[1].speaker, 'self')
  assert.equal(transcript.segments[1].text, '我这边确认下周交付 WASAPI 模块。')
})

test('current projection is higher revision, stable and isolated across sequential sessions', (t) => {
  const store = tempStore(t)
  store.openSession({
    sessionId: 'session-loopback',
    sourceId: 'loopback',
    startedAt: 1000,
    refinementEnabled: true
  })
  store.appendCaption(caption())
  store.appendCaption(caption({ sequence: 4, revision: 4, kind: 'refined', text: '精修正文。' }))
  store.appendCaption(caption({ sequence: 5, revision: 2, text: '迟到旧正文。' }))
  store.closeSession({ sessionId: 'session-loopback', sourceId: 'loopback', endedAt: 9000, state: 'closed' })

  store.openSession({ sessionId: 'session-mic', sourceId: 'mic', startedAt: 10000 })
  store.appendCaption(caption({
    sessionId: 'session-mic', sourceId: 'mic', segmentId: 'mic-segment',
    sequence: 1, revision: 1, t0: 2, t1: 3, text: '麦克风听写。'
  }))
  store.closeSession({ sessionId: 'session-mic', sourceId: 'mic', endedAt: 20000 })

  const loopback = store.getSessionTranscript({ sessionId: 'session-loopback' })
  assert.equal(loopback.session.mode, 'meeting')
  assert.equal(loopback.session.state, 'closed')
  assert.equal(loopback.segments.length, 1)
  assert.equal(loopback.segments[0].text, '一遍定稿。')
  assert.equal(loopback.segments[0].refinedText, '精修正文。')
  assert.equal(loopback.segments[0].speaker, 'remote')
  assert.equal(loopback.segments[0].textRevision, 3)
  assert.equal(loopback.segments[0].t0Ms, 125)
  assert.equal(loopback.segments[0].t1Ms, 1625)
  const mic = store.getSessionTranscript({ sessionId: 'session-mic' })
  assert.equal(mic.segments[0].sourceId, 'mic')
  assert.equal(mic.segments[0].speaker, 'self')
  assert.deepEqual(store.getStats(), {
    sessions: 2,
    activeSessions: 0,
    captionEvents: 4,
    segments: 2,
    legacyImports: 0,
    journalMode: 'wal',
    integrity: 'ok'
  })
})

test('identity conflicts, ghost refinements and non-subtitle kinds fail closed', (t) => {
  const store = tempStore(t)
  store.openSession({
    sessionId: 'session-loopback',
    sourceId: 'loopback',
    startedAt: 1000,
    refinementEnabled: true
  })
  store.appendCaption(caption())
  for (const divergent of [
    caption({ text: '同序号不同正文。' }),
    caption({ sequence: 9, text: '同段修订不同序号。' })
  ]) {
    assert.throws(() => store.appendCaption(divergent), (error) => error.code === 'EVENT_IDENTITY_CONFLICT')
  }
  assert.throws(
    () => store.appendCaption(caption({ segmentId: 'ghost', sequence: 10, revision: 2, kind: 'refined' })),
    (error) => error.code === 'MISSING_BASE_SEGMENT'
  )
  assert.throws(
    () => store.appendCaption(caption({ sequence: 11, kind: 'partial', text: '临时', translation: null })),
    (error) => error.code === 'UNSUPPORTED_CAPTION_KIND'
  )
  assert.throws(
    () => store.appendCaption(caption({
      sequence: 12,
      revision: 4,
      kind: 'translated',
      translation: { language: 'en', text: 'legacy', basedOnRevision: 3 }
    })),
    (error) => error.code === 'UNSUPPORTED_CAPTION_KIND'
  )
  assert.equal(store.getStats().captionEvents, 1)
  assert.equal(store.getStats().segments, 1)
})

test('caption facts reject unknown SQL and audio-bearing fields instead of silently dropping them', (t) => {
  const store = tempStore(t)
  store.openSession({ sessionId: 'session-loopback', sourceId: 'loopback', startedAt: 1000 })
  for (const extra of [
    { audioPath: 'C:\\private\\capture.wav' },
    { samples: [0.1, 0.2] },
    { pcm: Buffer.from([1, 2, 3]) },
    { sql: 'DROP TABLE caption_events' }
  ]) {
    assert.throws(
      () => store.appendCaption(caption(extra)),
      (error) => error.code === 'INVALID_CAPTION'
    )
  }
  assert.equal(store.getStats().captionEvents, 0)
  assert.equal(store.getStats().segments, 0)
})

test('new events require the active matching session but exact retries remain idempotent after close', (t) => {
  const store = tempStore(t)
  const opened = { sessionId: 'session-loopback', sourceId: 'loopback', startedAt: 1000 }
  store.openSession(opened)
  assert.throws(
    () => store.openSession({ sessionId: 'other', sourceId: 'mic', startedAt: 1001 }),
    (error) => error.code === 'ACTIVE_SESSION_EXISTS'
  )
  assert.throws(
    () => store.appendCaption(caption({ sourceId: 'mic' })),
    (error) => error.code === 'SESSION_CONFLICT'
  )
  const final = caption()
  store.appendCaption(final)
  const close = { sessionId: 'session-loopback', sourceId: 'loopback', endedAt: 9000, state: 'closed' }
  assert.equal(store.closeSession(close).status, 'committed')
  assert.equal(store.closeSession(close).status, 'already_processed')
  assert.equal(store.appendCaption(final).status, 'already_processed')
  assert.throws(
    () => store.appendCaption(caption({ sequence: 4, revision: 4, kind: 'refined', text: '关闭后新事件。' })),
    (error) => error.code === 'SESSION_NOT_ACTIVE'
  )
})

test('faults before commit roll back both facts and projections; lost reply retries once', (t) => {
  let faultPoint = null
  const store = tempStore(t, {
    faultInjector: (point) => {
      if (point === faultPoint) throw new Error(`injected ${point}`)
    }
  })
  store.openSession({ sessionId: 'session-loopback', sourceId: 'loopback', startedAt: 1000 })

  for (const point of ['afterEventInsert', 'afterProjection']) {
    faultPoint = point
    assert.throws(() => store.appendCaption(caption()), /injected/)
    assert.equal(store.getStats().captionEvents, 0)
    assert.equal(store.getStats().segments, 0)
  }

  faultPoint = 'afterCommitBeforeReturn'
  assert.throws(() => store.appendCaption(caption()), /afterCommitBeforeReturn/)
  assert.equal(store.getStats().captionEvents, 1)
  assert.equal(store.getStats().segments, 1)
  faultPoint = null
  assert.equal(store.appendCaption(caption()).status, 'already_processed')
  assert.equal(store.getStats().captionEvents, 1)
  assert.equal(store.getStats().segments, 1)
})

test('cold-start recovery atomically marks stale active sessions interrupted', (t) => {
  let faultPoint = 'afterStaleRecovery'
  const store = tempStore(t, {
    faultInjector: (point) => {
      if (point === faultPoint) throw new Error('injected stale recovery fault')
    }
  })
  store.openSession({ sessionId: 'stale-session', sourceId: 'mic', startedAt: 5000 })

  assert.throws(
    () => store.recoverStaleSessions({ recoveredAt: 4000 }),
    /injected stale recovery fault/
  )
  assert.equal(store.getStats().activeSessions, 1)

  faultPoint = null
  assert.deepEqual(store.recoverStaleSessions({ recoveredAt: 4000 }), {
    status: 'committed',
    recoveredSessionCount: 1
  })
  const transcript = store.getSessionTranscript({ sessionId: 'stale-session' })
  assert.equal(transcript.session.state, 'interrupted')
  assert.equal(transcript.session.endedAt, 5000)
  assert.deepEqual(store.recoverStaleSessions({ recoveredAt: 9000 }), {
    status: 'none',
    recoveredSessionCount: 0
  })
  assert.throws(
    () => store.recoverStaleSessions({ recoveredAt: 9000, sql: 'UPDATE sessions' }),
    (error) => error.code === 'INVALID_SESSION'
  )
})

test('history listing excludes active by default, supports filters, and pages by stable keyset', (t) => {
  const store = tempStore(t)

  assert.deepEqual(store.listSessions({ limit: 10, cursor: null }), {
    items: [], nextCursor: null
  })

  store.openSession({ sessionId: 'terminal-a', sourceId: 'loopback', startedAt: 1000, title: '周会同步' })
  store.closeSession({ sessionId: 'terminal-a', sourceId: 'loopback', endedAt: 1100, state: 'closed' })

  store.openSession({ sessionId: 'terminal-z', sourceId: 'mic', startedAt: 1000 })
  store.appendCaption(caption({
    sessionId: 'terminal-z', sourceId: 'mic', segmentId: 'terminal-z-1', sequence: 1, revision: 1, text: '讨论提旧梯部署。'
  }))
  store.closeSession({ sessionId: 'terminal-z', sourceId: 'mic', endedAt: 1200, state: 'interrupted' })
  store.updateSessionMeta({ sessionId: 'terminal-z', tags: ['架构评审', '部署'] })

  store.openSession({ sessionId: 'terminal-new', sourceId: 'dual', startedAt: 2000 })
  store.appendCaption(caption({
    sessionId: 'terminal-new', sourceId: 'loopback', segmentId: 'terminal-new-1', sequence: 1, revision: 1, text: '议程一。'
  }))
  store.appendCaption(caption({
    sessionId: 'terminal-new', sourceId: 'mic', segmentId: 'terminal-new-2', sequence: 1, revision: 1, text: '议程二。'
  }))
  store.closeSession({ sessionId: 'terminal-new', sourceId: 'dual', endedAt: 2200, state: 'closed' })
  store.saveSessionSummary({
    sessionId: 'terminal-new',
    summaryMarkdown: '## 总结\n完成议程确认',
    keyPoints: ['完成议程一', '完成议程二'],
    actionItems: ['跟进交付'],
    modelLabel: 'deepseek-chat',
    coveredEventOrder: 3,
    updatedAt: 2500,
    title: '产品双路评审',
    tags: ['架构评审']
  })

  store.openSession({ sessionId: 'still-active', sourceId: 'mic', startedAt: 3000 })

  const firstPage = store.listSessions({ limit: 2, cursor: null })
  assert.deepEqual(firstPage, {
    items: [
      {
        sessionId: 'terminal-new',
        mode: 'dual',
        sourceMode: 'dual',
        sourceId: 'dual',
        title: '产品双路评审',
        tags: ['架构评审'],
        hasSummary: true,
        summaryUpdatedAt: 2500,
        startedAt: 2000,
        endedAt: 2200,
        state: 'closed',
        segmentCount: 2
      },
      {
        sessionId: 'terminal-z',
        mode: 'dictation',
        sourceMode: 'mic',
        sourceId: 'mic',
        title: null,
        tags: ['架构评审', '部署'],
        hasSummary: false,
        summaryUpdatedAt: null,
        startedAt: 1000,
        endedAt: 1200,
        state: 'interrupted',
        segmentCount: 1
      }
    ],
    nextCursor: { startedAt: 1000, sessionId: 'terminal-z' }
  })
  assert.equal(firstPage.items.some((item) => item.sessionId === 'still-active'), false)

  assert.deepEqual(store.listSessions({ limit: 2, cursor: firstPage.nextCursor }), {
    items: [{
      sessionId: 'terminal-a',
      mode: 'meeting',
      sourceMode: 'loopback',
      sourceId: 'loopback',
      title: '周会同步',
      tags: [],
      hasSummary: false,
      summaryUpdatedAt: null,
      startedAt: 1000,
      endedAt: 1100,
      state: 'closed',
      segmentCount: 0
    }],
    nextCursor: null
  })

  const withActive = store.listSessions({ limit: 10, cursor: null, includeActive: true })
  assert.equal(withActive.items[0].sessionId, 'still-active')
  assert.equal(withActive.items.length, 4)

  const byTag = store.listSessions({ limit: 10, cursor: null, tag: '部署' })
  assert.deepEqual(byTag.items.map((item) => item.sessionId), ['terminal-z'])

  const byHasSummary = store.listSessions({ limit: 10, cursor: null, hasSummary: true })
  assert.deepEqual(byHasSummary.items.map((item) => item.sessionId), ['terminal-new'])

  const byShortCjkQuery = store.listSessions({ limit: 10, cursor: null, query: '周会' })
  assert.deepEqual(byShortCjkQuery.items.map((item) => item.sessionId), ['terminal-a'])

  const byTrigramQuery = store.listSessions({ limit: 10, cursor: null, query: '提旧梯' })
  assert.deepEqual(byTrigramQuery.items.map((item) => item.sessionId), ['terminal-z'])
})

test('history listing fails closed for malformed pagination and over-privileged fields', (t) => {
  const store = tempStore(t)
  for (const input of [
    { limit: 0, cursor: null },
    { limit: 101, cursor: null },
    { limit: 1.5, cursor: null },
    { limit: 1, cursor: {} },
    { limit: 1, cursor: { startedAt: -1, sessionId: 'session' } },
    { limit: 1, cursor: { startedAt: 1000, sessionId: '', audioPath: 'C:\\private\\audio.wav' } },
    { limit: 1, cursor: null, sql: 'DROP TABLE sessions' },
    { limit: 1, cursor: null, audioPath: 'C:\\private\\audio.wav' },
    { limit: 1, cursor: null, includeActive: 'true' },
    { limit: 1, cursor: null, hasSummary: 1 }
  ]) {
    assert.throws(() => store.listSessions(input), (error) => error.code === 'INVALID_SESSION')
  }
})

test('history detail pages 205 same-timestamp segments without gaps, duplicates or internal fields', (t) => {
  const store = tempStore(t)
  const sessionId = 'paged-history'
  store.openSession({ sessionId, sourceId: 'loopback', startedAt: 1000 })
  for (let index = 0; index < 205; index += 1) {
    const t0 = Math.floor(index / 7)
    store.appendCaption(caption({
      sessionId,
      segmentId: `segment-${String(index).padStart(3, '0')}`,
      sequence: index + 1,
      revision: 1,
      t0,
      t1: t0 + 0.5,
      text: `字幕 ${index}`
    }))
  }
  store.closeSession({ sessionId, sourceId: 'loopback', endedAt: 40000, state: 'closed' })

  let cursor = null
  let pageCount = 0
  const collected = []
  let firstPageLast = null
  let secondPageFirst = null
  do {
    const page = store.getSessionPage({ sessionId, limit: 50, cursor })
    pageCount += 1
    assert.deepEqual(Object.keys(page).sort(), ['items', 'nextCursor', 'recognition', 'refinement', 'session', 'totalCount'])
    assert.deepEqual(page.session, {
      sessionId,
      mode: 'meeting',
      sourceMode: 'loopback',
      sourceId: 'loopback',
      title: null,
      tags: [],
      hasSummary: false,
      summaryUpdatedAt: null,
      startedAt: 1000,
      endedAt: 40000,
      state: 'closed'
    })
    assert.equal(page.totalCount, 205)
    assert.deepEqual(page.refinement, {
      segmentCount: 205,
      refinedSegmentCount: 0,
      refinementResultStatus: 'known',
      refinementEnabled: false,
      refinementFaultCode: null
    })
    for (const item of page.items) {
      assert.deepEqual(Object.keys(item).sort(), [
        'refinedText', 'segmentId', 'sourceId', 'speaker', 't0Ms', 't1Ms', 'text', 'textRevision'
      ])
      assert.equal(item.speaker, 'remote')
      assert.equal(item.refinedText, null)
    }
    if (pageCount === 1) firstPageLast = page.items.at(-1)
    if (pageCount === 2) secondPageFirst = page.items[0]
    collected.push(...page.items)
    cursor = page.nextCursor
  } while (cursor !== null)

  assert.equal(pageCount, 5)
  assert.equal(firstPageLast.t0Ms, secondPageFirst.t0Ms)
  assert.equal(collected.length, 205)
  assert.equal(new Set(collected.map((item) => item.segmentId)).size, 205)
})

test('FTS5 trigram + 1-2 char CJK LIKE fallback + soft delete cleanup', (t) => {
  const store = tempStore(t)
  store.openSession({ sessionId: 's-fts-1', sourceId: 'dual', startedAt: 1000, title: '架构讨论', refinementEnabled: true })
  store.appendCaption(caption({
    sessionId: 's-fts-1',
    sourceId: 'loopback',
    segmentId: 'seg-1',
    sequence: 1,
    revision: 1,
    t0: 1,
    t1: 2,
    text: '我们需要核对提旧梯接口与预算。'
  }))
  store.appendCaption(caption({
    sessionId: 's-fts-1',
    sourceId: 'mic',
    segmentId: 'seg-2',
    sequence: 1,
    revision: 1,
    t0: 3,
    t1: 4,
    text: '好，我下午把 AI 总结补齐。'
  }))
  store.appendCaption(caption({
    sessionId: 's-fts-1',
    sourceId: 'loopback',
    segmentId: 'seg-1',
    sequence: 2,
    revision: 2,
    kind: 'refined',
    t0: 1,
    t1: 2,
    text: '我们需要核对 TJUT 接口与 100% 预算。'
  }))
  store.closeSession({ sessionId: 's-fts-1', sourceId: 'dual', endedAt: 5000, state: 'closed' })

  store.openSession({ sessionId: 's-fts-2', sourceId: 'mic', startedAt: 2000, title: '站会' })
  store.appendCaption(caption({
    sessionId: 's-fts-2',
    sourceId: 'mic',
    segmentId: 'seg-3',
    sequence: 1,
    revision: 1,
    t0: 1,
    t1: 2,
    text: '今天主要确认预算和发布节奏。'
  }))
  store.closeSession({ sessionId: 's-fts-2', sourceId: 'mic', endedAt: 3000, state: 'closed' })

  // >= 3 char trigram query
  const ftsHits = store.searchSegments({ query: 'TJUT' })
  assert.equal(ftsHits.items.length, 1)
  assert.equal(ftsHits.items[0].sessionId, 's-fts-1')
  assert.equal(ftsHits.items[0].text, '我们需要核对提旧梯接口与预算。')
  assert.equal(ftsHits.items[0].refinedText, '我们需要核对 TJUT 接口与 100% 预算。')

  // 2 char CJK LIKE fallback + keyset pagination
  const shortCjk = store.searchSegments({ query: '预算' })
  assert.deepEqual(shortCjk.items.map((item) => item.sessionId), ['s-fts-2', 's-fts-1'])
  const page1 = store.searchSegments({ query: '预算', limit: 1, cursor: null })
  assert.equal(page1.items.length, 1)
  assert.equal(page1.items[0].sessionId, 's-fts-2')
  assert.ok(page1.nextCursor !== null)
  const page2 = store.searchSegments({ query: '预算', limit: 1, cursor: page1.nextCursor })
  assert.equal(page2.items.length, 1)
  assert.equal(page2.items[0].sessionId, 's-fts-1')
  assert.equal(page2.nextCursor, null)

  for (const bad of [
    { query: '   ' },
    { query: '预算', limit: 0 },
    { query: '预算', limit: 101 },
    { query: '预算', audioPath: 'C:\\private\\a.wav' }
  ]) {
    assert.throws(() => store.searchSegments(bad), (error) => error.code === 'INVALID_SEARCH')
  }

  // 1 char CJK LIKE fallback
  const singleChar = store.searchSegments({ query: '好' })
  assert.equal(singleChar.items.length, 1)
  assert.equal(singleChar.items[0].speaker, 'self')

  // Literal wildcard % in query
  const pct = store.searchSegments({ query: '100%' })
  assert.equal(pct.items.length, 1)
  assert.equal(pct.items[0].sessionId, 's-fts-1')

  // Soft delete removes from FTS5, LIKE search, and listSessions, while caption_events remain intact
  assert.deepEqual(store.deleteSession({ sessionId: 's-fts-1', deletedAt: 9999 }), {
    status: 'committed',
    sessionId: 's-fts-1',
    deletedAt: 9999
  })
  assert.deepEqual(store.deleteSession({ sessionId: 's-fts-1', deletedAt: 12345 }), {
    status: 'already_processed',
    sessionId: 's-fts-1',
    deletedAt: 9999
  })
  assert.equal(store.searchSegments({ query: 'TJUT' }).items.length, 0)
  assert.deepEqual(store.searchSegments({ query: '预算' }).items.map((item) => item.sessionId), ['s-fts-2'])
  assert.deepEqual(store.listSessions({ limit: 10, cursor: null }).items.map((item) => item.sessionId), ['s-fts-2'])
  assert.throws(() => store.getSessionTranscript({ sessionId: 's-fts-1' }), (error) => error.code === 'SESSION_NOT_FOUND')
  assert.equal(Number(store.database.prepare(
    "SELECT COUNT(*) AS count FROM caption_events WHERE session_id = 's-fts-1'"
  ).get().count), 3)
  assert.equal(Number(store.database.prepare(
    "SELECT COUNT(*) AS count FROM segments_fts WHERE session_id = 's-fts-1'"
  ).get().count), 0)
})

test('session summary upsert, get, metadata tags, and glossary CRUD', (t) => {
  const store = tempStore(t)
  store.openSession({ sessionId: 's-meta', sourceId: 'loopback', startedAt: 1000 })
  store.closeSession({ sessionId: 's-meta', sourceId: 'loopback', endedAt: 2000, state: 'closed' })

  assert.deepEqual(store.getSessionSummary({ sessionId: 's-meta' }), {
    sessionId: 's-meta',
    summary: null
  })

  const meta = store.updateSessionMeta({
    sessionId: 's-meta',
    title: '  第一季度复盘  ',
    tags: ['复盘', '核心', '复盘']
  })
  assert.deepEqual(meta, {
    status: 'committed',
    sessionId: 's-meta',
    title: '第一季度复盘',
    tags: ['复盘', '核心']
  })

  const saved1 = store.saveSessionSummary({
    sessionId: 's-meta',
    summaryMarkdown: '# 会议纪要\n初步整理完成',
    keyPoints: ['结论 A'],
    actionItems: ['跟进 B'],
    modelLabel: 'deepseek-chat',
    coveredEventOrder: 2,
    updatedAt: 3000
  })
  assert.equal(saved1.status, 'committed')
  assert.equal(saved1.summary.coveredEventOrder, 2)

  const saved2 = store.saveSessionSummary({
    sessionId: 's-meta',
    summaryMarkdown: '# 会议纪要\n增量更新版',
    keyPoints: ['结论 A', '结论 C'],
    actionItems: [{ text: '周五前完成', owner: '我' }],
    modelLabel: 'qwen-plus',
    coveredEventOrder: 5,
    updatedAt: 4000
  })
  assert.equal(saved2.summary.modelLabel, 'qwen-plus')
  assert.deepEqual(store.getSessionSummary({ sessionId: 's-meta' }).summary, saved2.summary)

  const list = store.listSessions({ limit: 10, cursor: null })
  assert.equal(list.items[0].hasSummary, true)
  assert.equal(list.items[0].summaryUpdatedAt, 4000)

  // Glossary CRUD
  const t1 = store.upsertGlossaryTerm({
    termId: 'term-tjut',
    sourceTerm: '提旧梯',
    targetTerm: 'TJUT',
    note: '学校简称'
  })
  assert.equal(t1.status, 'committed')
  assert.equal(t1.term.targetTerm, 'TJUT')

  const t2 = store.upsertGlossaryTerm({
    sourceTerm: '微萨比',
    targetTerm: 'WASAPI'
  })
  assert.ok(t2.term.termId.startsWith('term-'))

  const updated = store.upsertGlossaryTerm({
    termId: 'term-tjut',
    sourceTerm: '提旧梯',
    targetTerm: 'TJUT (Tianjin University of Technology)',
    note: null
  })
  assert.equal(updated.term.note, null)

  assert.equal(store.listGlossaryTerms().items.length, 2)
  assert.equal(store.listGlossaryTerms({ query: 'WASAPI' }).items.length, 1)

  assert.deepEqual(store.deleteGlossaryTerm({ termId: t2.term.termId }), {
    status: 'committed',
    termId: t2.term.termId
  })
  assert.throws(
    () => store.deleteGlossaryTerm({ termId: t2.term.termId }),
    (error) => error.code === 'GLOSSARY_TERM_NOT_FOUND'
  )
})

test('J15b/J15c: first-final pointer and refinement faults remain intact in v1', (t) => {
  const store = tempStore(t)
  const sessionId = 'j15c-known-fault'
  store.openSession({
    sessionId,
    sourceId: 'loopback',
    startedAt: 1000,
    refinementEnabled: true
  })
  store.appendCaption(caption({ sessionId, sequence: 1, revision: 1, text: '原始版。' }))
  store.appendCaption(caption({
    sessionId,
    sequence: 2,
    revision: 2,
    kind: 'refined',
    text: '精修稿。'
  }))

  assert.deepEqual(store.recordRefinementFault({
    sessionId,
    faultCode: 'REFINE_WORKER_EXITED',
    faultAtMs: 640
  }), {
    status: 'committed',
    sessionId,
    faultCode: 'REFINE_WORKER_EXITED'
  })
  store.closeSession({ sessionId, sourceId: 'loopback', endedAt: 2000, state: 'closed' })

  const transcript = store.getSessionTranscript({ sessionId })
  assert.deepEqual(transcript.refinement, {
    segmentCount: 1,
    refinedSegmentCount: 1,
    refinementResultStatus: 'known',
    refinementEnabled: true,
    refinementFaultCode: 'REFINE_WORKER_EXITED'
  })
  assert.equal(transcript.segments[0].text, '原始版。')
  assert.equal(transcript.segments[0].refinedText, '精修稿。')
  assert.deepEqual(store.getSessionPage({ sessionId, limit: 50, cursor: null }).refinement, transcript.refinement)
})
