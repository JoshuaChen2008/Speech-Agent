'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')

const {
  GlossaryError,
  GlossaryService,
  applyGlossaryCorrections,
  formatGlossaryForPrompt
} = require('../../src/main/services/glossary-service')

test('applyGlossaryCorrections handles longest-first single-pass matching, CJK, regex chars, and ASCII boundaries', () => {
  const terms = [
    { sourceTerm: '提旧梯', targetTerm: 'TJUT' },
    { sourceTerm: '微萨比', targetTerm: 'WASAPI' },
    { sourceTerm: '麦可普', targetTerm: 'MCP' },
    { sourceTerm: 'MCP', targetTerm: 'MCP Protocol' },
    { sourceTerm: 'Speech Agent', targetTerm: 'Speech-Agent' },
    { sourceTerm: 'Speech Agent Pro', targetTerm: 'Speech-Agent Pro' },
    { sourceTerm: 'ai', targetTerm: 'AI' },
    { sourceTerm: 'c++', targetTerm: 'C++' }
  ]

  assert.equal(applyGlossaryCorrections('', terms), '')
  assert.equal(applyGlossaryCorrections('hello', []), 'hello')

  // Longest-first avoids partial overlap; single-pass avoids re-rewriting 麦可普 -> MCP -> MCP Protocol
  assert.equal(
    applyGlossaryCorrections('欢迎在提旧梯使用微萨比和麦可普接入 Speech Agent Pro！', terms),
    '欢迎在TJUT使用WASAPI和MCP接入 Speech-Agent Pro！'
  )

  // Case-insensitive ASCII matching without corrupting substrings inside English words
  assert.equal(
    applyGlossaryCorrections('He said ai is ready for C++ and 用ai测试.', terms),
    'He said AI is ready for C++ and 用AI测试.'
  )
})

test('formatGlossaryForPrompt renders clean glossary hints or empty string when absent', () => {
  assert.equal(formatGlossaryForPrompt([]), '')
  const prompt = formatGlossaryForPrompt([
    { sourceTerm: '提旧梯', targetTerm: 'TJUT', note: '学校缩写' },
    { sourceTerm: '微萨比', targetTerm: 'WASAPI', note: null }
  ])
  assert.match(prompt, /提旧梯 -> TJUT（学校缩写）/)
  assert.match(prompt, /微萨比 -> WASAPI/)
})

test('GlossaryService caches terms in memory, refreshes on upsert/delete, and supports instant synchronous correction', async () => {
  const rows = [
    { termId: 't1', sourceTerm: '微萨比', targetTerm: 'WASAPI', note: '音频接口', createdAt: 1, updatedAt: 1 }
  ]
  let listCalls = 0
  const storageGateway = {
    listGlossaryTerms: async () => {
      listCalls += 1
      return { items: rows.map((r) => ({ ...r })) }
    },
    upsertGlossaryTerm: async (input) => {
      const term = {
        termId: input.termId || `t-${rows.length + 1}`,
        sourceTerm: input.sourceTerm,
        targetTerm: input.targetTerm,
        note: input.note ?? null,
        createdAt: 10,
        updatedAt: 20
      }
      const idx = rows.findIndex((r) => r.termId === term.termId)
      if (idx >= 0) rows[idx] = term
      else rows.unshift(term)
      return { status: 'committed', term }
    },
    deleteGlossaryTerm: async ({ termId }) => {
      const idx = rows.findIndex((r) => r.termId === termId)
      if (idx < 0) throw new Error('not found')
      rows.splice(idx, 1)
      return { status: 'committed', termId }
    }
  }

  const events = []
  const service = new GlossaryService({
    storageGateway,
    onChanged: (evt) => events.push(evt.items.length)
  })

  await service.initialize()
  assert.equal(listCalls, 1)
  assert.equal(service.applyToText('打开微萨比采集'), '打开WASAPI采集')

  // Subsequent list/filter hits memory cache without redundant DB calls
  const filtered = await service.list({ query: 'wasapi' })
  assert.equal(filtered.items.length, 1)
  assert.equal(listCalls, 1)

  const created = await service.upsert({ sourceTerm: '提旧梯', targetTerm: 'TJUT', note: '高校' })
  assert.equal(created.status, 'committed')
  assert.equal(service.applyToText('提旧梯与微萨比'), 'TJUT与WASAPI')
  assert.deepEqual(events, [2])

  await service.deleteTerm('t1')
  assert.equal(service.applyToText('提旧梯与微萨比'), 'TJUT与微萨比')
  assert.deepEqual(events, [2, 1])

  await assert.rejects(() => service.upsert({ sourceTerm: '  ', targetTerm: 'X' }), GlossaryError)
  await assert.rejects(() => service.deleteTerm(''), GlossaryError)
})
