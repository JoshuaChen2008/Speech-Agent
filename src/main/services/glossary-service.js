'use strict'

const REGEX_META_PATTERN = /[.*+?^${}()|[\]\\]/g
const ASCII_WORD_START = /^[A-Za-z0-9_]/
const ASCII_WORD_END = /[A-Za-z0-9_]$/

class GlossaryError extends Error {
  constructor (code, message) {
    super(message)
    this.name = 'GlossaryError'
    this.code = code
  }
}

function isPlainObject (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function escapeRegex (value) {
  return value.replace(REGEX_META_PATTERN, '\\$&')
}

function normalizeValidTerms (terms) {
  if (!Array.isArray(terms) || terms.length === 0) return []
  const byKey = new Map()
  for (const item of terms) {
    if (!item || typeof item !== 'object') continue
    const sourceTerm = typeof item.sourceTerm === 'string' ? item.sourceTerm.trim() : ''
    const targetTerm = typeof item.targetTerm === 'string' ? item.targetTerm.trim() : ''
    if (!sourceTerm || !targetTerm || sourceTerm === targetTerm) continue
    byKey.set(sourceTerm.toLowerCase(), {
      sourceTerm,
      targetTerm,
      note: typeof item.note === 'string' && item.note.trim() ? item.note.trim() : null
    })
  }
  return [...byKey.values()].sort((a, b) => b.sourceTerm.length - a.sourceTerm.length)
}

function compileGlossaryReplacer (terms) {
  const normalized = normalizeValidTerms(terms)
  if (normalized.length === 0) return null
  const lookup = new Map()
  const branches = []
  for (const entry of normalized) {
    lookup.set(entry.sourceTerm.toLowerCase(), entry.targetTerm)
    let pattern = escapeRegex(entry.sourceTerm)
    if (ASCII_WORD_START.test(entry.sourceTerm)) {
      pattern = `(?<![A-Za-z0-9_])${pattern}`
    }
    if (ASCII_WORD_END.test(entry.sourceTerm)) {
      pattern = `${pattern}(?![A-Za-z0-9_])`
    }
    branches.push(pattern)
  }
  const regex = new RegExp(branches.join('|'), 'gi')
  return (text) => {
    if (typeof text !== 'string' || text.length === 0) return text
    return text.replace(regex, (matched) => lookup.get(matched.toLowerCase()) ?? matched)
  }
}

function applyGlossaryCorrections (text, terms) {
  if (typeof text !== 'string' || text.length === 0) return text
  const replacer = compileGlossaryReplacer(terms)
  return replacer ? replacer(text) : text
}

function formatGlossaryForPrompt (terms) {
  if (!Array.isArray(terms) || terms.length === 0) return ''
  const lines = []
  for (const item of terms) {
    if (!item || typeof item !== 'object') continue
    const sourceTerm = typeof item.sourceTerm === 'string' ? item.sourceTerm.trim() : ''
    const targetTerm = typeof item.targetTerm === 'string' ? item.targetTerm.trim() : ''
    if (!sourceTerm || !targetTerm) continue
    const note = typeof item.note === 'string' && item.note.trim() ? `（${item.note.trim()}）` : ''
    lines.push(`- ${sourceTerm} -> ${targetTerm}${note}`)
  }
  if (lines.length === 0) return ''
  return `自定义术语表（请在纪要、标题与标签中统一采用规范写法）：\n${lines.join('\n')}`
}

function validateUpsertInput (input) {
  if (!isPlainObject(input)) {
    throw new GlossaryError('INVALID_GLOSSARY_TERM', '术语参数无效。')
  }
  const allowed = ['termId', 'sourceTerm', 'targetTerm', 'note']
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== 'string' || !allowed.includes(key)) {
      throw new GlossaryError('INVALID_GLOSSARY_TERM', '术语参数包含不支持的字段。')
    }
  }
  let termId
  if (input.termId !== undefined && input.termId !== null) {
    if (typeof input.termId !== 'string' || input.termId.trim().length === 0 || input.termId.length > 160) {
      throw new GlossaryError('INVALID_GLOSSARY_TERM', '术语 ID 无效。')
    }
    termId = input.termId.trim()
  }
  if (typeof input.sourceTerm !== 'string' || typeof input.targetTerm !== 'string') {
    throw new GlossaryError('INVALID_GLOSSARY_TERM', '原词与规范词均不能为空。')
  }
  const sourceTerm = input.sourceTerm.trim()
  const targetTerm = input.targetTerm.trim()
  if (sourceTerm.length < 1 || sourceTerm.length > 200 || targetTerm.length < 1 || targetTerm.length > 200) {
    throw new GlossaryError('INVALID_GLOSSARY_TERM', '术语长度需在 1 到 200 个字符之间。')
  }
  let note = null
  if (input.note !== undefined && input.note !== null) {
    if (typeof input.note !== 'string' || input.note.length > 500) {
      throw new GlossaryError('INVALID_GLOSSARY_TERM', '术语备注长度不能超过 500 个字符。')
    }
    const trimmed = input.note.trim()
    note = trimmed.length > 0 ? trimmed : null
  }
  return {
    ...(termId !== undefined ? { termId } : {}),
    sourceTerm,
    targetTerm,
    note
  }
}

class GlossaryService {
  constructor ({ storageGateway, onChanged = () => {} } = {}) {
    if (!storageGateway ||
        typeof storageGateway.listGlossaryTerms !== 'function' ||
        typeof storageGateway.upsertGlossaryTerm !== 'function' ||
        typeof storageGateway.deleteGlossaryTerm !== 'function') {
      throw new TypeError('storageGateway with glossary methods is required')
    }
    this.storageGateway = storageGateway
    this.onChanged = typeof onChanged === 'function' ? onChanged : () => {}
    this.terms = []
    this.replacer = null
    this.loaded = false
    this.refreshPromise = null
  }

  setCache (items) {
    this.terms = Array.isArray(items) ? items.map((item) => ({ ...item })) : []
    this.replacer = compileGlossaryReplacer(this.terms)
    this.loaded = true
  }

  async initialize () {
    return this.refresh()
  }

  async refresh () {
    if (this.refreshPromise) return this.refreshPromise
    this.refreshPromise = (async () => {
      const response = await this.storageGateway.listGlossaryTerms({})
      const items = Array.isArray(response?.items) ? response.items : []
      this.setCache(items)
      return this.getCachedTerms()
    })()
    try {
      return await this.refreshPromise
    } finally {
      this.refreshPromise = null
    }
  }

  getCachedTerms () {
    return this.terms.map((item) => ({ ...item }))
  }

  applyToText (text) {
    if (typeof text !== 'string' || text.length === 0 || !this.replacer) return text
    return this.replacer(text)
  }

  async list ({ query, refresh = false } = {}) {
    if (!this.loaded || refresh) {
      await this.refresh()
    }
    const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
    if (!needle) {
      return { items: this.getCachedTerms() }
    }
    const filtered = this.terms.filter((item) => {
      const s = (item.sourceTerm || '').toLowerCase()
      const t = (item.targetTerm || '').toLowerCase()
      const n = (item.note || '').toLowerCase()
      return s.includes(needle) || t.includes(needle) || n.includes(needle)
    })
    return { items: filtered.map((item) => ({ ...item })) }
  }

  async upsert (input) {
    const validated = validateUpsertInput(input)
    const result = await this.storageGateway.upsertGlossaryTerm(validated)
    if (result?.term && typeof result.term === 'object') {
      const next = this.terms.filter((item) => item.termId !== result.term.termId)
      next.unshift({ ...result.term })
      this.setCache(next)
    } else {
      await this.refresh()
    }
    this.onChanged({ items: this.getCachedTerms() })
    return result
  }

  async deleteTerm (termId) {
    if (typeof termId !== 'string' || termId.trim().length === 0 || termId.length > 160) {
      throw new GlossaryError('INVALID_GLOSSARY_TERM', '术语 ID 无效。')
    }
    const trimmedId = termId.trim()
    const result = await this.storageGateway.deleteGlossaryTerm({ termId: trimmedId })
    const next = this.terms.filter((item) => item.termId !== trimmedId)
    this.setCache(next)
    this.onChanged({ items: this.getCachedTerms() })
    return result
  }

  delete (termId) {
    return this.deleteTerm(termId)
  }
}

module.exports = {
  GlossaryError,
  GlossaryService,
  applyGlossaryCorrections,
  compileGlossaryReplacer,
  formatGlossaryForPrompt
}
