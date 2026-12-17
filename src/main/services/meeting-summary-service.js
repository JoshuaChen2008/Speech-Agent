'use strict'

const { LLM_ERROR_CODES } = require('../../contracts/llm-config')
const { formatGlossaryForPrompt } = require('./glossary-service')

const SUMMARY_MODES = Object.freeze(['auto', 'full', 'incremental'])

class MeetingSummaryError extends Error {
  constructor (code, message) {
    super(message)
    this.name = 'MeetingSummaryError'
    this.code = code
  }
}

function isPlainObject (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function formatOffset (ms) {
  const totalSeconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  const mm = String(minutes).padStart(2, '0')
  const ss = String(seconds).padStart(2, '0')
  return hours > 0 ? `${String(hours).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`
}

function speakerLabelFor (segment) {
  if (segment?.speaker === 'self') return '我'
  if (segment?.speaker === 'remote') return '对方'
  return segment?.sourceId === 'mic' ? '我' : '对方'
}

function segmentOrder (segment, index) {
  if (Number.isSafeInteger(segment?.updatedEventOrder) && segment.updatedEventOrder > 0) {
    return segment.updatedEventOrder
  }
  if (Number.isSafeInteger(segment?.firstEventOrder) && segment.firstEventOrder > 0) {
    return segment.firstEventOrder
  }
  return index + 1
}

function formatSegmentsForPrompt (segments) {
  return segments
    .map((segment) => {
      const text = typeof segment?.refinedText === 'string' && segment.refinedText.trim().length > 0
        ? segment.refinedText.trim()
        : String(segment?.text || '').trim()
      if (!text) return null
      return `[${formatOffset(segment?.t0Ms)}] [${speakerLabelFor(segment)}] ${text}`
    })
    .filter(Boolean)
    .join('\n')
}

function normalizeStringArray (value, maxItems, maxItemLength) {
  if (!Array.isArray(value)) return []
  const result = []
  const seen = new Set()
  for (const item of value) {
    let text = ''
    if (typeof item === 'string') text = item.trim()
    else if (item && typeof item === 'object' && typeof item.text === 'string') text = item.text.trim()
    if (!text) continue
    if (text.length > maxItemLength) text = text.slice(0, maxItemLength)
    if (seen.has(text)) continue
    seen.add(text)
    result.push(text)
    if (result.length >= maxItems) break
  }
  return result
}

function extractJsonCandidate (rawText) {
  const trimmed = String(rawText || '').trim()
  if (!trimmed) return null
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)
  if (fenceMatch) return fenceMatch[1].trim()
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) return trimmed
  const firstBrace = trimmed.indexOf('{')
  const lastBrace = trimmed.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1)
  }
  return null
}

function parseStructuredSummaryResponse (rawContent) {
  const rawText = String(rawContent || '').trim()
  if (!rawText) {
    throw new MeetingSummaryError('SUMMARY_INVALID_RESPONSE', '模型未返回有效的纪要内容。')
  }

  const candidate = extractJsonCandidate(rawText)
  if (candidate) {
    try {
      const parsed = JSON.parse(candidate)
      if (isPlainObject(parsed)) {
        const title = typeof parsed.title === 'string' && parsed.title.trim().length > 0
          ? parsed.title.trim().slice(0, 80)
          : null
        const tags = normalizeStringArray(parsed.tags, 6, 30)
        const keyPoints = normalizeStringArray(parsed.keyPoints ?? parsed.key_points, 20, 500)
        const actionItems = normalizeStringArray(parsed.actionItems ?? parsed.action_items, 20, 500)
        let summaryMarkdown = typeof (parsed.summaryMarkdown ?? parsed.summary ?? parsed.markdown) === 'string'
          ? String(parsed.summaryMarkdown ?? parsed.summary ?? parsed.markdown).trim()
          : ''

        if (!summaryMarkdown) {
          const parts = []
          if (keyPoints.length > 0) {
            parts.push('## 核心要点\n' + keyPoints.map((item) => `- ${item}`).join('\n'))
          }
          if (actionItems.length > 0) {
            parts.push('## 待办事项\n' + actionItems.map((item) => `- ${item}`).join('\n'))
          }
          summaryMarkdown = parts.join('\n\n')
        }
        if (summaryMarkdown) {
          return {
            title,
            tags,
            summaryMarkdown: summaryMarkdown.slice(0, 200000),
            keyPoints,
            actionItems
          }
        }
      }
    } catch {
      // Fall back cleanly to plain markdown text when provider does not emit strict JSON.
    }
  }

  return {
    title: null,
    tags: [],
    summaryMarkdown: rawText.slice(0, 200000),
    keyPoints: [],
    actionItems: []
  }
}

function buildPrompts ({ isIncremental, existingSummary, transcriptText, glossaryText }) {
  const systemLines = [
    '你是一个专业、克制的中文会议纪要助手。',
    '请仅基于提供的字幕原文归纳总结，不得编造未提及的事实、日期或人名。',
    '请严格输出合法 JSON 对象，包含以下字段：',
    '- "title": 简洁会议主题标题（不超过 24 个字）',
    '- "tags": 1 到 4 个简短主题标签字符串数组',
    '- "summaryMarkdown": 结构化 Markdown 纪要正文（涵盖核心结论、关键议题与待办事项）',
    '- "keyPoints": 核心要点字符串数组',
    '- "actionItems": 待办事项字符串数组（若无则为空数组 []）'
  ]
  if (glossaryText) {
    systemLines.push('', glossaryText)
  }

  const userLines = []
  if (isIncremental && existingSummary) {
    userLines.push(
      '请结合已有会议纪要与最新补充的字幕片段，输出融合更新后的完整 JSON 会议纪要：',
      '',
      '【已有纪要】',
      existingSummary.summaryMarkdown || '',
      ''
    )
    if (Array.isArray(existingSummary.keyPoints) && existingSummary.keyPoints.length > 0) {
      userLines.push('【已有核心要点】', existingSummary.keyPoints.map((k) => `- ${k}`).join('\n'), '')
    }
    if (Array.isArray(existingSummary.actionItems) && existingSummary.actionItems.length > 0) {
      userLines.push('【已有待办事项】', existingSummary.actionItems.map((a) => `- ${a}`).join('\n'), '')
    }
    userLines.push('【新增字幕内容】', transcriptText)
  } else {
    userLines.push('请根据以下会议字幕内容生成结构化会议纪要 JSON：', '', '【会议字幕】', transcriptText)
  }

  return [
    { role: 'system', content: systemLines.join('\n') },
    { role: 'user', content: userLines.join('\n') }
  ]
}

class MeetingSummaryService {
  constructor ({
    llmService,
    storageGateway,
    glossaryService = null,
    onSummaryUpdated = () => {},
    onStatusChanged = () => {},
    setInterval: schedule = globalThis.setInterval,
    clearInterval: cancel = globalThis.clearInterval,
    now = Date.now
  } = {}) {
    if (!llmService || typeof llmService.chatCompletion !== 'function' || typeof llmService.hasConfiguredActiveProfile !== 'function') {
      throw new TypeError('llmService is required')
    }
    if (!storageGateway || typeof storageGateway.getSessionTranscript !== 'function' ||
        typeof storageGateway.saveSessionSummary !== 'function' ||
        typeof storageGateway.getSessionSummary !== 'function') {
      throw new TypeError('storageGateway with summary methods is required')
    }

    this.llmService = llmService
    this.storageGateway = storageGateway
    this.glossaryService = glossaryService
    this.onSummaryUpdated = typeof onSummaryUpdated === 'function' ? onSummaryUpdated : () => {}
    this.onStatusChanged = typeof onStatusChanged === 'function' ? onStatusChanged : () => {}
    this.schedule = schedule
    this.cancel = cancel
    this.now = typeof now === 'function' ? now : Date.now

    this.inFlightBySession = new Map()
    this.refreshTimer = null
    this.activeRefreshSessionId = null
  }

  assertSessionId (sessionId) {
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0 || sessionId.length > 160) {
      throw new MeetingSummaryError('INVALID_SESSION', '会话标识无效。')
    }
    return sessionId
  }

  async getSummary (sessionId) {
    const id = this.assertSessionId(sessionId)
    const result = await this.storageGateway.getSessionSummary({ sessionId: id })
    let title = result?.title ?? null
    let tags = Array.isArray(result?.tags) ? [...result.tags] : []
    if ((result?.title === undefined || !Array.isArray(result?.tags)) &&
        typeof this.storageGateway.getSessionTranscript === 'function') {
      try {
        const transcript = await this.storageGateway.getSessionTranscript({ sessionId: id })
        if (result?.title === undefined) title = transcript?.session?.title ?? null
        if (!Array.isArray(result?.tags)) {
          tags = Array.isArray(transcript?.session?.tags) ? [...transcript.session.tags] : []
        }
      } catch {
        // Session metadata lookup failure must not block reading stored summary.
      }
    }
    return {
      sessionId: result?.sessionId || id,
      summary: result?.summary ?? null,
      title,
      tags
    }
  }

  async readGlossaryTermsSafe () {
    if (!this.glossaryService) return []
    try {
      if (typeof this.glossaryService.list === 'function' && !this.glossaryService.loaded) {
        const res = await this.glossaryService.list({})
        return Array.isArray(res?.items) ? res.items : []
      }
      if (typeof this.glossaryService.getCachedTerms === 'function') {
        return this.glossaryService.getCachedTerms()
      }
      if (typeof this.glossaryService.list === 'function') {
        const res = await this.glossaryService.list({})
        return Array.isArray(res?.items) ? res.items : []
      }
    } catch {
      return []
    }
    return []
  }

  async generateSummary ({ sessionId, mode = 'auto', force = false, trigger = 'manual', signal } = {}) {
    const id = this.assertSessionId(sessionId)
    if (!SUMMARY_MODES.includes(mode)) {
      throw new MeetingSummaryError('SUMMARY_INVALID_MODE', '不支持的纪要生成模式。')
    }
    if (typeof force !== 'boolean') {
      throw new MeetingSummaryError('SUMMARY_INVALID_INPUT', 'force 参数必须为布尔值。')
    }

    const existingFlight = this.inFlightBySession.get(id)
    if (existingFlight) {
      return existingFlight
    }

    const work = this.runGenerateSummary({ sessionId: id, mode, force, trigger, signal })
    this.inFlightBySession.set(id, work)
    try {
      return await work
    } finally {
      if (this.inFlightBySession.get(id) === work) {
        this.inFlightBySession.delete(id)
      }
    }
  }

  async runGenerateSummary ({ sessionId, mode, force, trigger, signal }) {
    if (!this.llmService.hasConfiguredActiveProfile()) {
      throw new MeetingSummaryError('SUMMARY_LLM_NOT_CONFIGURED', '尚未配置可用的 AI 纪要模型，请先在设置中配置服务商和密钥。')
    }

    const transcript = await this.storageGateway.getSessionTranscript({ sessionId })
    const segments = Array.isArray(transcript?.segments) ? transcript.segments : []
    if (segments.length === 0) {
      throw new MeetingSummaryError('SUMMARY_EMPTY_TRANSCRIPT', '当前会话暂无可用字幕内容，无法生成纪要。')
    }

    const maxEventOrder = segments.reduce((max, seg, idx) => Math.max(max, segmentOrder(seg, idx)), 0)
    const existingSummary = transcript?.summary || null
    const prevCovered = Number.isSafeInteger(existingSummary?.coveredEventOrder)
      ? existingSummary.coveredEventOrder
      : 0

    const wantIncremental = (mode === 'incremental' || (mode === 'auto' && !force)) &&
      existingSummary !== null &&
      prevCovered > 0

    let targetSegments = segments
    let isIncremental = false
    if (wantIncremental) {
      const deltaSegments = segments.filter((seg, idx) => segmentOrder(seg, idx) > prevCovered)
      if (deltaSegments.length === 0) {
        if (!force) {
          return {
            status: 'up_to_date',
            sessionId,
            summary: existingSummary,
            title: transcript?.session?.title ?? null,
            tags: Array.isArray(transcript?.session?.tags) ? transcript.session.tags : [],
            trigger,
            updated: false
          }
        }
        // Forced incremental refresh with no unseen lines regenerates cleanly from all segments.
        targetSegments = segments
        isIncremental = false
      } else {
        targetSegments = deltaSegments
        isIncremental = true
      }
    }

    const transcriptText = formatSegmentsForPrompt(targetSegments)
    if (!transcriptText) {
      throw new MeetingSummaryError('SUMMARY_EMPTY_TRANSCRIPT', '当前会话暂无有效字幕文本，无法生成纪要。')
    }

    const publicLlmState = typeof this.llmService.getPublicState === 'function'
      ? this.llmService.getPublicState()
      : null
    const useGlossary = publicLlmState?.preferences?.useGlossary !== false
    const glossaryTerms = useGlossary ? await this.readGlossaryTermsSafe() : []
    const glossaryText = useGlossary ? formatGlossaryForPrompt(glossaryTerms) : ''

    const messages = buildPrompts({
      isIncremental,
      existingSummary,
      transcriptText,
      glossaryText
    })

    let completion
    try {
      completion = await this.llmService.chatCompletion({
        messages,
        temperature: 0.2,
        maxTokens: 2048,
        responseFormat: { type: 'json_object' },
        signal
      })
    } catch (error) {
      if (error?.code === LLM_ERROR_CODES.BAD_REQUEST) {
        completion = await this.llmService.chatCompletion({
          messages,
          temperature: 0.2,
          maxTokens: 2048,
          signal
        })
      } else {
        throw error
      }
    }

    const parsed = parseStructuredSummaryResponse(completion?.content)
    const existingTitle = typeof transcript?.session?.title === 'string' && transcript.session.title.trim().length > 0
      ? transcript.session.title.trim()
      : null
    const existingTags = Array.isArray(transcript?.session?.tags) ? transcript.session.tags : []

    const explicitFullRegenerate = mode === 'full' && force === true
    const shouldUpdateTitle = Boolean(parsed.title) && (!existingTitle || explicitFullRegenerate)
    const shouldUpdateTags = parsed.tags.length > 0 && (existingTags.length === 0 || !existingTitle || explicitFullRegenerate)

    const savePayload = {
      sessionId,
      summaryMarkdown: parsed.summaryMarkdown,
      keyPoints: parsed.keyPoints,
      actionItems: parsed.actionItems,
      modelLabel: typeof completion?.model === 'string' && completion.model.trim() ? completion.model.trim() : null,
      coveredEventOrder: maxEventOrder,
      updatedAt: this.now()
    }
    if (shouldUpdateTitle) savePayload.title = parsed.title
    if (shouldUpdateTags) savePayload.tags = parsed.tags

    const saved = await this.storageGateway.saveSessionSummary(savePayload)
    const finalTitle = shouldUpdateTitle ? parsed.title : existingTitle
    const finalTags = shouldUpdateTags ? parsed.tags : existingTags

    const eventPayload = {
      sessionId,
      summary: saved.summary,
      title: finalTitle,
      tags: finalTags,
      trigger
    }
    try {
      this.onSummaryUpdated(eventPayload)
    } catch {}

    return {
      status: 'generated',
      ...eventPayload,
      updated: true
    }
  }

  async handleSessionStopped (sessionId) {
    this.stopLiveAutoRefresh()
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      return { status: 'skipped', reason: 'invalid_session' }
    }
    if (!this.llmService.hasConfiguredActiveProfile()) {
      return { status: 'skipped', reason: 'llm_not_configured' }
    }
    const prefs = this.llmService.getPublicState?.()?.preferences
    if (prefs?.autoSummarizeOnStop === false) {
      return { status: 'skipped', reason: 'auto_summarize_disabled' }
    }

    try {
      const result = await this.generateSummary({
        sessionId,
        mode: 'full',
        force: false,
        trigger: 'auto-stop'
      })
      try {
        this.onStatusChanged({ sessionId, status: 'generated', trigger: 'auto-stop' })
      } catch {}
      return result
    } catch (error) {
      if (error?.code === 'SUMMARY_EMPTY_TRANSCRIPT') {
        return { status: 'skipped', reason: 'empty_transcript' }
      }
      const safeError = {
        code: typeof error?.code === 'string' ? error.code : 'SUMMARY_FAILED',
        message: typeof error?.message === 'string' ? error.message : '会话自动总结失败。'
      }
      try {
        this.onStatusChanged({ sessionId, status: 'failed', trigger: 'auto-stop', error: safeError })
      } catch {}
      return { status: 'failed', sessionId, error: safeError }
    }
  }

  startLiveAutoRefresh (sessionId) {
    this.stopLiveAutoRefresh()
    if (typeof sessionId !== 'string' || !sessionId.trim()) return false
    const minutes = this.llmService.getPublicState?.()?.preferences?.autoRefreshMinutes ?? 0
    if (!Number.isInteger(minutes) || minutes <= 0) {
      return false
    }

    this.activeRefreshSessionId = sessionId
    const intervalMs = minutes * 60_000
    const timer = this.schedule(() => this.runPeriodicRefreshTick(sessionId), intervalMs)
    timer?.unref?.()
    this.refreshTimer = timer
    return true
  }

  async runPeriodicRefreshTick (sessionId) {
    if (this.activeRefreshSessionId !== sessionId) return null
    if (!this.llmService.hasConfiguredActiveProfile()) return null
    const minutes = this.llmService.getPublicState?.()?.preferences?.autoRefreshMinutes ?? 0
    if (!Number.isInteger(minutes) || minutes <= 0) {
      this.stopLiveAutoRefresh()
      return null
    }
    try {
      const transcript = await this.storageGateway.getSessionTranscript({ sessionId })
      const segments = Array.isArray(transcript?.segments) ? transcript.segments : []
      if (segments.length === 0) return null
      const covered = Number.isSafeInteger(transcript?.summary?.coveredEventOrder)
        ? transcript.summary.coveredEventOrder
        : 0
      const hasNew = segments.some((seg, idx) => segmentOrder(seg, idx) > covered)
      if (!hasNew) return null
      return await this.generateSummary({
        sessionId,
        mode: 'incremental',
        force: false,
        trigger: 'auto-interval'
      })
    } catch (error) {
      try {
        this.onStatusChanged({
          sessionId,
          status: 'failed',
          trigger: 'auto-interval',
          error: {
            code: typeof error?.code === 'string' ? error.code : 'SUMMARY_FAILED',
            message: typeof error?.message === 'string' ? error.message : '定时增量刷新纪要失败。'
          }
        })
      } catch {}
      return null
    }
  }

  stopLiveAutoRefresh () {
    if (this.refreshTimer !== null) {
      try {
        this.cancel(this.refreshTimer)
      } catch {}
      this.refreshTimer = null
    }
    this.activeRefreshSessionId = null
  }

  refreshLiveAutoRefreshSchedule () {
    const activeId = this.activeRefreshSessionId
    if (!activeId) return false
    return this.startLiveAutoRefresh(activeId)
  }

  dispose () {
    this.stopLiveAutoRefresh()
  }
}

module.exports = {
  MeetingSummaryError,
  MeetingSummaryService,
  SUMMARY_MODES,
  buildPrompts,
  formatSegmentsForPrompt,
  parseStructuredSummaryResponse
}
