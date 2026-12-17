'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')

const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js')

const { CredentialVault } = require('../../src/main/security/credential-vault')
const { GlossaryService } = require('../../src/main/services/glossary-service')
const { SubtitleMcpService } = require('../../src/main/services/subtitle-mcp-service')
const { SqliteSubtitleStore } = require('../../src/runtime/storage-worker/subtitle-store')

async function allocateFreePort () {
  const probe = http.createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  return port
}

test('Official @modelcontextprotocol/sdk Client E2E: read-only 2-tool catalog, FTS5/CJK search, summary-first auto routing, live "current", and transcript pagination', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-journey-'))

  const store = new SqliteSubtitleStore({
    databasePath: path.join(dir, 'data', 'speech-agent-v2.sqlite'),
    now: () => 1_770_000_050_000
  })

  let client = null
  let mcpService = null
  t.after(async () => {
    try { await client?.close() } catch {}
    try { await mcpService?.close() } catch {}
    try { store.close() } catch {}
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 })
  })

  // 1) Historical summarized session (dual-source with original vs refined + glossary)
  store.openSession({
    sessionId: 'sess-summarized',
    sourceId: 'dual',
    startedAt: 1_770_000_000_000,
    refinementEnabled: true,
    title: '架构与麦可普方案评审'
  })
  store.appendCaption({
    schemaVersion: 1,
    sessionId: 'sess-summarized',
    sourceId: 'loopback',
    segmentId: 'seg-1',
    sequence: 1,
    revision: 1,
    kind: 'final',
    t0: 1.2,
    t1: 4.5,
    text: '我们准备接入微萨比和麦可普',
    translation: null
  })
  store.appendCaption({
    schemaVersion: 1,
    sessionId: 'sess-summarized',
    sourceId: 'loopback',
    segmentId: 'seg-1',
    sequence: 2,
    revision: 2,
    kind: 'refined',
    t0: 1.2,
    t1: 4.5,
    text: '我们准备接入微萨比和麦可普协议',
    translation: null
  })
  store.appendCaption({
    schemaVersion: 1,
    sessionId: 'sess-summarized',
    sourceId: 'mic',
    segmentId: 'seg-2',
    sequence: 1,
    revision: 1,
    kind: 'final',
    t0: 5.0,
    t1: 8.0,
    text: '收到，我会完成提旧梯环境联调',
    translation: null
  })
  store.closeSession({
    sessionId: 'sess-summarized',
    sourceId: 'dual',
    endedAt: 1_770_000_020_000,
    state: 'closed'
  })
  store.saveSessionSummary({
    sessionId: 'sess-summarized',
    summaryMarkdown: '## 核心结论\n- 完成 WASAPI 与 MCP 协议联调计划。',
    keyPoints: ['确认采用只读 2 工具 MCP'],
    actionItems: ['完成 TJUT 环境联调'],
    modelLabel: 'deepseek-chat',
    coveredEventOrder: 3,
    updatedAt: 1_770_000_021_000,
    tags: ['架构评审', 'MCP']
  })

  // 2) Historical unsummarized session (3 segments to verify pagination)
  store.openSession({
    sessionId: 'sess-unsummarized',
    sourceId: 'mic',
    startedAt: 1_770_000_030_000,
    refinementEnabled: false,
    title: '早会同步'
  })
  for (let i = 1; i <= 3; i++) {
    store.appendCaption({
      schemaVersion: 1,
      sessionId: 'sess-unsummarized',
      sourceId: 'mic',
      segmentId: `u-seg-${i}`,
      sequence: i,
      revision: 1,
      kind: 'final',
      t0: i * 2,
      t1: i * 2 + 1,
      text: `第${i}条早会字幕记录`,
      translation: null
    })
  }
  store.closeSession({
    sessionId: 'sess-unsummarized',
    sourceId: 'mic',
    endedAt: 1_770_000_038_000,
    state: 'closed'
  })

  // 3) Active live session in SQLite + live runtime state
  store.openSession({
    sessionId: 'sess-live',
    sourceId: 'dual',
    startedAt: 1_770_000_040_000,
    refinementEnabled: false
  })
  store.appendCaption({
    schemaVersion: 1,
    sessionId: 'sess-live',
    sourceId: 'loopback',
    segmentId: 'live-1',
    sequence: 1,
    revision: 1,
    kind: 'final',
    t0: 1.0,
    t1: 3.0,
    text: '正在进行中的双路直播会议',
    translation: null
  })

  const storageAdapter = {
    listSessions: async (input) => store.listSessions(input),
    getSessionTranscript: async (sessionId) => {
      assert.equal(typeof sessionId, 'string')
      return store.getSessionTranscript({ sessionId })
    },
    listGlossaryTerms: async (input) => store.listGlossaryTerms(input),
    upsertGlossaryTerm: async (input) => store.upsertGlossaryTerm(input),
    deleteGlossaryTerm: async (input) => store.deleteGlossaryTerm(input)
  }

  const glossaryService = new GlossaryService({ storageGateway: storageAdapter })
  await glossaryService.upsert({ sourceTerm: '微萨比', targetTerm: 'WASAPI' })
  await glossaryService.upsert({ sourceTerm: '麦可普', targetTerm: 'MCP' })
  await glossaryService.upsert({ sourceTerm: '提旧梯', targetTerm: 'TJUT' })

  const port = await allocateFreePort()
  const vault = new CredentialVault({
    directory: path.join(dir, 'mcp-credentials'),
    safeStorage: { isEncryptionAvailable: () => false }
  })

  mcpService = new SubtitleMcpService({
    configPath: path.join(dir, 'mcp-config.json'),
    credentialVault: vault,
    storageGateway: storageAdapter,
    glossaryService,
    getLiveState: () => ({
      activeSession: {
        sessionId: 'sess-live',
        sourceId: 'dual',
        title: null,
        tags: ['实时'],
        startedAt: 1_770_000_040_000
      },
      captionState: {
        schemaVersion: 1,
        revision: 2,
        sessionId: 'sess-live',
        segments: [
          {
            segmentId: 'live-1',
            sourceId: 'loopback',
            speaker: 'remote',
            sequence: 1,
            kind: 'final',
            text: '正在进行中的双路直播会议',
            textRevision: 1,
            translationRevision: 0,
            t0: 1.0,
            t1: 3.0,
            translation: null
          },
          {
            segmentId: 'live-2',
            sourceId: 'mic',
            speaker: 'self',
            sequence: 1,
            kind: 'final',
            text: '我在实时补充发言',
            textRevision: 1,
            translationRevision: 0,
            t0: 4.0,
            t1: 6.0,
            translation: null
          }
        ]
      },
      summary: null
    })
  })

  await mcpService.updateConfig({ enabled: true, port })
  let bearerToken = ''
  await mcpService.copyTokenToClipboard((txt) => { bearerToken = txt })

  // Connect official MCP SDK Client over StreamableHTTPClientTransport
  client = new Client({ name: 'e2e-mcp-client', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${port}/mcp`),
    {
      requestInit: {
        headers: {
          Authorization: `Bearer ${bearerToken}`
        }
      }
    }
  )
  await client.connect(transport)

  assert.deepEqual(client.getServerVersion(), { name: 'speech-agent-subtitles', version: '1.0.0' })
  assert.match(client.getInstructions() || '', /只读访问/)

  // Verify EXACTLY 2 read-only tools
  const toolsResult = await client.listTools()
  assert.equal(toolsResult.tools.length, 2)
  assert.deepEqual(
    toolsResult.tools.map((tool) => tool.name).sort(),
    ['list_sessions', 'read_session']
  )
  for (const tool of toolsResult.tools) {
    assert.equal(tool.annotations?.readOnlyHint, true)
    assert.equal(tool.annotations?.destructiveHint, false)
  }

  // 1. list_sessions includes active live session + historical sessions
  const allList = JSON.parse((await client.callTool({ name: 'list_sessions', arguments: {} })).content[0].text)
  assert.deepEqual(
    allList.sessions.map((s) => s.sessionId),
    ['sess-live', 'sess-unsummarized', 'sess-summarized']
  )
  assert.equal(allList.sessions[0].state, 'active')
  assert.equal(allList.sessions[0].segmentCount, 2)

  // 2. list_sessions CJK 2-char LIKE fallback + FTS5 + tag + hasSummary filters
  const cjkSearch = JSON.parse((await client.callTool({ name: 'list_sessions', arguments: { query: '早会' } })).content[0].text)
  assert.deepEqual(cjkSearch.sessions.map((s) => s.sessionId), ['sess-unsummarized'])

  const ftsSearch = JSON.parse((await client.callTool({
    name: 'list_sessions',
    arguments: { query: '微萨比', tag: '架构评审', hasSummary: true }
  })).content[0].text)
  assert.deepEqual(ftsSearch.sessions.map((s) => s.sessionId), ['sess-summarized'])

  // 3. read_session(mode: 'auto') on summarized session returns summary directly
  const autoSummarized = JSON.parse((await client.callTool({
    name: 'read_session',
    arguments: { sessionId: 'sess-summarized' }
  })).content[0].text)
  assert.equal(autoSummarized.resolvedMode, 'summary')
  assert.equal(autoSummarized.hasSummary, true)
  assert.match(autoSummarized.summary.summaryMarkdown, /WASAPI/)
  assert.equal(autoSummarized.transcriptAvailable, true)
  assert.equal(autoSummarized.segmentCount, 2)

  // 4. read_session(mode: 'transcript', version: 'refined') applies display glossary without mutating original
  const refinedTranscript = JSON.parse((await client.callTool({
    name: 'read_session',
    arguments: { sessionId: 'sess-summarized', mode: 'transcript', version: 'refined' }
  })).content[0].text)
  assert.equal(refinedTranscript.resolvedMode, 'transcript')
  assert.equal(refinedTranscript.items[0].speaker, '对方')
  assert.equal(refinedTranscript.items[0].text, '我们准备接入WASAPI和MCP协议')
  assert.equal(refinedTranscript.items[1].speaker, '我')
  assert.equal(refinedTranscript.items[1].text, '收到，我会完成TJUT环境联调')

  // Verify original text in DB is untouched and returned verbatim when version: 'original'
  const originalTranscript = JSON.parse((await client.callTool({
    name: 'read_session',
    arguments: { sessionId: 'sess-summarized', mode: 'transcript', version: 'original' }
  })).content[0].text)
  assert.equal(originalTranscript.items[0].text, '我们准备接入微萨比和麦可普')
  assert.equal(originalTranscript.items[1].text, '收到，我会完成提旧梯环境联调')

  // 5. read_session(mode: 'auto') on unsummarized session auto-routes to transcript + paginates cleanly
  const autoUnsummarizedPage1 = JSON.parse((await client.callTool({
    name: 'read_session',
    arguments: { sessionId: 'sess-unsummarized', limit: 2 }
  })).content[0].text)
  assert.equal(autoUnsummarizedPage1.resolvedMode, 'transcript')
  assert.equal(autoUnsummarizedPage1.routedReason, 'no_summary_available')
  assert.equal(autoUnsummarizedPage1.items.length, 2)
  assert.equal(autoUnsummarizedPage1.totalCount, 3)
  assert.ok(autoUnsummarizedPage1.nextCursor)

  const autoUnsummarizedPage2 = JSON.parse((await client.callTool({
    name: 'read_session',
    arguments: { sessionId: 'sess-unsummarized', limit: 2, cursor: autoUnsummarizedPage1.nextCursor }
  })).content[0].text)
  assert.equal(autoUnsummarizedPage2.items.length, 1)
  assert.equal(autoUnsummarizedPage2.items[0].text, '第3条早会字幕记录')
  assert.equal(autoUnsummarizedPage2.nextCursor, null)

  // 6. read_session(sessionId: 'current') reads active live session including unpersisted live segment
  const currentLive = JSON.parse((await client.callTool({
    name: 'read_session',
    arguments: { sessionId: 'current' }
  })).content[0].text)
  assert.equal(currentLive.resolvedMode, 'transcript')
  assert.equal(currentLive.routedReason, 'no_summary_available')
  assert.equal(currentLive.session.sessionId, 'sess-live')
  assert.equal(currentLive.items.length, 2)
  assert.equal(currentLive.items[0].speaker, '对方')
  assert.equal(currentLive.items[1].speaker, '我')
  assert.equal(currentLive.items[1].text, '我在实时补充发言')

  // 7. read_session(mode: 'summary') on unsummarized session returns clear guidance
  const missingSummary = JSON.parse((await client.callTool({
    name: 'read_session',
    arguments: { sessionId: 'sess-unsummarized', mode: 'summary' }
  })).content[0].text)
  assert.equal(missingSummary.resolvedMode, 'summary')
  assert.equal(missingSummary.hasSummary, false)
  assert.match(missingSummary.message, /mode: "transcript"/)
})
