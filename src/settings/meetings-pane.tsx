import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactElement } from 'react'
import Icons from '../ui/shared/fluent-icons'
import { applyEvent, createState, hydrateState, inferSpeaker } from '../ui/shared/caption-reducer.js'
import { formatSummaryForCopy, normalizeSummaryPayload } from '../ui/shared/meeting-summary'
import { InlineMarkdown, MarkdownView, normalizeMarkdownItemText } from '../ui/shared/markdown-view'

type Dict = Record<string, any>
type Version = 'original' | 'refined'
type ReadingView = 'both' | 'summary' | 'transcript'
type SpeakerFilter = 'all' | 'remote' | 'self'
type SummaryFilter = 'all' | 'summarized' | 'unsummarized'
type CursorEntry = { cursor: Dict | null, offset: number }

const PAGE_SIZE = 50
const LIVE_MAX_SEGMENTS = 5000

const RECOGNITION_FAILURE_TEXT: Record<string, string> = {
  NLS_AUTH_FAILED: '云端身份验证失败',
  NLS_PROJECT_INVALID: '云端项目配置无效',
  NLS_CONNECTION_FAILED: '云端连接失败',
  NLS_CONNECTION_CLOSED: '云端连接断开',
  NLS_SERVICE_FAILED: '云端服务异常',
  NLS_INVALID_RESPONSE: '云端响应无效',
  NLS_HEARTBEAT_TIMEOUT: '云端长时间未响应',
  NLS_START_TIMEOUT: '云端启动超时',
  NLS_STOP_TIMEOUT: '云端识别未能及时结束',
  NLS_BUFFER_EXCEEDED: '等待发送到云端的音频过多',
  NLS_SEGMENT_TIMEOUT: '云端断句超时',
  NLS_INVALID_AUDIO: '音频帧格式无效',
  DASHSCOPE_INVALID_AUDIO: '音频帧格式无效',
  NLS_CANCELLED: '云端识别已取消',
  DASHSCOPE_AUTH_FAILED: '阿里云百炼 API Key 验证失败',
  DASHSCOPE_MODEL_INVALID: '阿里云百炼模型配置无效',
  DASHSCOPE_QUOTA_EXCEEDED: '阿里云百炼配额或并发已达上限',
  DASHSCOPE_CONNECTION_FAILED: '阿里云百炼连接失败',
  DASHSCOPE_CONNECTION_CLOSED: '阿里云百炼连接断开',
  DASHSCOPE_SERVICE_FAILED: '阿里云百炼服务异常',
  DASHSCOPE_INVALID_RESPONSE: '阿里云百炼响应无效',
  DASHSCOPE_HEARTBEAT_TIMEOUT: '阿里云百炼长时间未响应',
  DASHSCOPE_START_TIMEOUT: '阿里云百炼启动超时',
  DASHSCOPE_STOP_TIMEOUT: '阿里云百炼识别未能及时结束',
  DASHSCOPE_BUFFER_EXCEEDED: '等待发送到云端的音频过多',
  DASHSCOPE_CANCELLED: '阿里云百炼识别已取消',
  DASHSCOPE_CONFIGURATION_REQUIRED: '尚未完成阿里云百炼配置',
  RECOGNITION_BUFFER_LIMIT: '待处理的音频过多',
  RECOGNITION_AUDIO_GAP: '切换识别方式时有音频缺失',
  RECOGNITION_FALLBACK_FAILED: '未能切换为本地识别'
}

function Icon ({ name }: { name: string }): ReactElement {
  return <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: Icons.iconMarkup(name) }} />
}

function DrawerToggleIcon ({ collapsed }: { collapsed: boolean }): ReactElement {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M9 4v16" />
      {collapsed ? <path d="M13 10l2.5 2-2.5 2" /> : <path d="M15.5 10L13 12l2.5 2" />}
    </svg>
  )
}

function ChevronIcon ({ collapsed }: { collapsed: boolean }): ReactElement {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {collapsed ? <path d="M6 9l6 6 6-6" /> : <path d="M6 15l6-6 6 6" />}
    </svg>
  )
}

function unwrap (response: any, fallbackMessage = '会议记录暂时不可用'): Dict {
  if (!response || typeof response !== 'object') throw new Error(fallbackMessage)
  if (response.ok === false) throw new Error(response?.error?.message || response?.message || fallbackMessage)
  if (response.ok === true) return response.value ?? {}
  return response
}

function sourceLabel (sourceId: string): string {
  if (sourceId === 'dual') return '会议双路'
  if (sourceId === 'mic') return '麦克风听写'
  return '系统音频字幕'
}

function stateLabel (state: string): string {
  if (state === 'active') return '进行中'
  return state === 'interrupted' ? '会话被中断' : '正常结束'
}

function resolveSpeakerKind (speaker: string | undefined, sourceId: string | undefined): 'self' | 'remote' | 'unknown' {
  if (speaker === 'self' || speaker === 'remote') return speaker
  if (sourceId === 'mic') return 'self'
  if (sourceId === 'loopback') return 'remote'
  return 'unknown'
}

function speakerBadgeLabel (speaker: string | undefined, sourceId: string | undefined): string {
  const resolved = resolveSpeakerKind(speaker, sourceId)
  if (resolved === 'self') return '我'
  if (resolved === 'remote') return '对方'
  return ''
}

function formatDate (value: number, full = false): string {
  return new Intl.DateTimeFormat('zh-CN', full
    ? { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }
    : { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(value))
}

function durationText (start: number, end: number): string {
  const total = Math.max(0, Math.round((end - start) / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  return hours > 0 ? `${hours} 小时 ${minutes} 分钟` : minutes > 0 ? `${minutes} 分 ${seconds} 秒` : `${seconds} 秒`
}

function clock (milliseconds: number): string {
  const total = Math.max(0, Math.floor(milliseconds / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return hours > 0 ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`
}

function parseMetadata (value: Dict | null): Dict | null {
  if (!value || !Number.isInteger(value.segmentCount) || value.segmentCount < 0 ||
    !Number.isInteger(value.refinedSegmentCount) || value.refinedSegmentCount < 0 ||
    value.refinedSegmentCount > value.segmentCount) return null
  return {
    segmentCount: value.segmentCount,
    refinedSegmentCount: value.refinedSegmentCount,
    refinementFaultCode: typeof value.refinementFaultCode === 'string' ? value.refinementFaultCode : null,
    refinementResultStatus: value.refinementResultStatus === 'not_recorded' ? 'not_recorded' : 'known'
  }
}

function refinementText (value: Dict | null): string {
  if (!value) return ''
  const { segmentCount: total, refinedSegmentCount: refined, refinementFaultCode: fault, refinementResultStatus: result } = value
  let text = total === 0
    ? (fault ? '精修意外停止；本会话未产生可精修的已保存字幕' : '')
    : refined === 0
      ? '本会话未生成精修稿'
      : fault && refined === total
        ? `精修意外停止，但本次已生成 ${refined}/${total} 段精修稿`
        : refined < total
          ? `已精修 ${refined}/${total} 段，${total - refined} 段使用原文`
          : `已精修 ${refined}/${total} 段`
  if (fault && total > 0 && refined !== total) text = `精修意外停止；${text}`
  if (result === 'not_recorded') text = text ? `${text}；未记录精修状态` : '未记录精修状态'
  return text
}

function assertPage (value: Dict, sessionId: string): Dict {
  if (!value?.session || value.session.sessionId !== sessionId || !Array.isArray(value.items) || value.items.length > PAGE_SIZE ||
    !Number.isSafeInteger(value.totalCount) || value.totalCount < 0 || (value.nextCursor !== null &&
      (!Number.isSafeInteger(value.nextCursor?.t0Ms) || !Number.isSafeInteger(value.nextCursor?.firstEventOrder)))) {
    throw new Error('历史记录分页响应无效')
  }
  return value
}

function RecognitionDetails ({ value }: { value: Dict | undefined }): ReactElement {
  if (!value || value.resultStatus !== 'known') return <p className="detail-recognition" id="detailRecognition">未记录识别方式</p>
  const cloud = value.binding.strategy === 'cloud-primary'
  const isDashScope = cloud && value.binding.provider === 'dashscope'
  const reason = (code: string) => RECOGNITION_FAILURE_TEXT[code] || '识别异常'
  const strategyLabel = isDashScope
    ? '云端识别（断连后转为本地）· 阿里云百炼北京'
    : (cloud ? '云端识别（断连后转为本地）· 阿里云上海' : '本地识别')
  const actualLabel = isDashScope
    ? (value.actualProvider === 'dashscope' ? '百炼 DashScope 云端' : '已转为本地识别')
    : (value.actualProvider === 'nls' ? 'NLS 云端' : cloud ? '已转为本地识别' : '本地')
  return <div className="detail-recognition" id="detailRecognition" aria-label="会话识别状态">
    <p>{strategyLabel}；实际识别：{actualLabel}</p>
    {cloud && <p>{isDashScope ? '识别模型' : '项目模型备注'}：{value.binding.modelLabel || '未填写'}</p>}
    {value.fallbackCode && <p>已转为本地识别 · 会话开始后 {clock(value.fallbackAtMs)} · {reason(value.fallbackCode)}；切换前后的字幕可能漏字或重复。</p>}
    {value.faultCode && <p>识别故障 · 会话开始后 {clock(value.faultAtMs)} · {reason(value.faultCode)}；已保存的字幕原文仍会保留。</p>}
  </div>
}

function renderHighlightedText (text: string, query: string): ReactElement | string {
  const cleanQuery = query.trim()
  if (!cleanQuery) return text
  const lowerText = text.toLowerCase()
  const lowerQuery = cleanQuery.toLowerCase()
  const parts: Array<string | ReactElement> = []
  let start = 0
  let matchIndex = lowerText.indexOf(lowerQuery, start)
  if (matchIndex < 0) return text
  let keyCounter = 0
  while (matchIndex >= 0) {
    if (matchIndex > start) parts.push(text.slice(start, matchIndex))
    parts.push(<mark key={keyCounter++} className="meeting-highlight">{text.slice(matchIndex, matchIndex + cleanQuery.length)}</mark>)
    start = matchIndex + cleanQuery.length
    matchIndex = lowerText.indexOf(lowerQuery, start)
  }
  if (start < text.length) parts.push(text.slice(start))
  return <>{parts}</>
}

async function copyTextToClipboard (text: string): Promise<boolean> {
  if (!text) return false
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch { /* fallback below */ }
  return false
}

export function MeetingsPane ({
  shell,
  activePane,
  initialSessionId = null,
  onClearInitialSession,
  runtime,
  showSpeakerLabels = true,
  onNavigatePane
}: {
  shell: any
  activePane: boolean
  initialSessionId?: string | null
  onClearInitialSession?: () => void
  runtime: Dict | null
  showSpeakerLabels?: boolean
  onNavigatePane?: (target: any) => void
}): ReactElement {
  const [sessions, setSessions] = useState<Dict[]>([])
  const [nextCursor, setNextCursor] = useState<Dict | null>(null)
  const [listPending, setListPending] = useState(false)
  const [searchText, setSearchText] = useState('')
  const [appliedQuery, setAppliedQuery] = useState('')
  const [summaryFilter, setSummaryFilter] = useState<SummaryFilter>('all')
  const [searchMatches, setSearchMatches] = useState<Dict[] | null>(null)
  const [drawerCollapsed, setDrawerCollapsed] = useState(false)

  const [selectedId, setSelectedId] = useState<string | null>(initialSessionId)
  const [version, setVersion] = useState<Version>('original')
  const [readingView, setReadingView] = useState<ReadingView>('both')
  const [speakerFilter, setSpeakerFilter] = useState<SpeakerFilter>('all')
  const [page, setPage] = useState<Dict | null>(null)
  const [pageIndex, setPageIndex] = useState(0)
  const [cursors, setCursors] = useState<CursorEntry[]>([{ cursor: null, offset: 0 }])
  const [detailPending, setDetailPending] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [refinement, setRefinement] = useState<Dict | null>(null)
  const [detailsOpen, setDetailsOpen] = useState(false)

  const hasLiveApi = typeof shell?.getLiveMeetingState === 'function' || typeof shell?.getLiveState === 'function'
  const [liveState, setLiveState] = useState<Dict | null>(null)
  const [liveResolved, setLiveResolved] = useState(!hasLiveApi)
  const liveResolvedRef = useRef(!hasLiveApi)
  const liveFetchSeqRef = useRef(0)
  const [liveSegments, setLiveSegments] = useState<Dict[]>([])
  const liveReducerRef = useRef<any>(createState())
  const liveRevisionRef = useRef(0)
  const liveStartedAtFallbackRef = useRef<{ sessionId: string | null, startedAt: number }>({ sessionId: null, startedAt: 0 })

  const [userScrolledUp, setUserScrolledUp] = useState(false)
  const [unseenLiveCount, setUnseenLiveCount] = useState(0)
  const timelineScrollRef = useRef<HTMLDivElement>(null)
  const userScrolledUpRef = useRef(false)
  userScrolledUpRef.current = userScrolledUp

  const [summaryCollapsed, setSummaryCollapsed] = useState(false)
  const [summaryData, setSummaryData] = useState<Dict | null>(null)
  const [summaryLoading, setSummaryLoading] = useState(false)
  const [summaryGenerating, setSummaryGenerating] = useState(false)
  const [summaryError, setSummaryError] = useState<string | null>(null)
  const [llmState, setLlmState] = useState<Dict | null>(null)

  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [headerEditingTitle, setHeaderEditingTitle] = useState(false)
  const [headerTitleDraft, setHeaderTitleDraft] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [exportPending, setExportPending] = useState(false)
  const [statusMessage, setStatusMessage] = useState('')

  const mountedRef = useRef(true)
  const pageGenerationRef = useRef(0)
  const exportGenerationRef = useRef(0)
  const listGenerationRef = useRef(0)
  const listPendingRef = useRef(false)
  const summaryFilterRef = useRef<SummaryFilter>('all')
  summaryFilterRef.current = summaryFilter
  const sessionsRef = useRef<Dict[]>([])
  sessionsRef.current = sessions
  const selectedIdRef = useRef<string | null>(initialSessionId)
  selectedIdRef.current = selectedId
  const initialSessionIdRef = useRef<string | null>(initialSessionId)
  initialSessionIdRef.current = initialSessionId

  const activeSessionId: string | null = liveState?.activeSession?.sessionId ?? runtime?.sessionId ?? null
  const activeSessionIdRef = useRef<string | null>(activeSessionId)
  activeSessionIdRef.current = activeSessionId
  const lastLiveSessionIdRef = useRef<string | null>(activeSessionId)
  if (activeSessionId) lastLiveSessionIdRef.current = activeSessionId
  const isViewingLive = Boolean(activeSessionId && selectedId === activeSessionId)
  const isViewingLiveRef = useRef(isViewingLive)
  isViewingLiveRef.current = isViewingLive

  const syncLiveReducerSegments = useCallback(() => {
    const nextList = Array.isArray(liveReducerRef.current?.segments)
      ? liveReducerRef.current.segments.map((item: Dict) => ({
          segmentId: item.segmentId,
          sourceId: item.sourceId,
          speaker: inferSpeaker(item.sourceId, item.speaker),
          text: item.text,
          refinedText: null,
          textRevision: item.textRevision,
          t0Ms: Math.round((Number(item.t0) || 0) * 1000),
          t1Ms: Math.round((Number(item.t1) || 0) * 1000),
          kind: item.kind
        }))
      : []
    setLiveSegments(nextList)
  }, [])

  const patchLiveSessionMeta = useCallback((sessionId: string, meta: { title?: string | null, tags?: string[] }) => {
    setLiveState((current) => {
      if (!current || !current.activeSession || current.activeSession.sessionId !== sessionId) return current
      return {
        ...current,
        activeSession: {
          ...current.activeSession,
          ...(meta.title !== undefined ? { title: meta.title } : {}),
          ...(Array.isArray(meta.tags) ? { tags: meta.tags } : {})
        }
      }
    })
  }, [])

  const loadSummary = useCallback(async (sessionId: string) => {
    if (typeof shell?.getSessionSummary !== 'function') {
      setSummaryData(null)
      return
    }
    setSummaryLoading(true)
    setSummaryError(null)
    try {
      const value = unwrap(await shell.getSessionSummary(sessionId), '无法读取会议纪要')
      if (!mountedRef.current || selectedIdRef.current !== sessionId) return
      const normalized = normalizeSummaryPayload(value)
      setSummaryData(normalized)
      if (activeSessionIdRef.current === sessionId && (value?.title !== undefined || Array.isArray(value?.tags))) {
        patchLiveSessionMeta(sessionId, { title: value.title, tags: value.tags })
      }
    } catch (error) {
      if (!mountedRef.current || selectedIdRef.current !== sessionId) return
      setSummaryError(error instanceof Error ? error.message : '无法读取会议纪要')
    } finally {
      if (mountedRef.current && selectedIdRef.current === sessionId) setSummaryLoading(false)
    }
  }, [patchLiveSessionMeta, shell])

  const loadLlmOverview = useCallback(async () => {
    if (typeof shell?.getLlmState !== 'function') return
    try {
      const value = unwrap(await shell.getLlmState(), '')
      if (mountedRef.current) setLlmState(value)
    } catch { /* optional subsystem */ }
  }, [shell])

  const loadSessions = useCallback(async (reset: boolean, overrides?: { query?: string, summaryFilter?: SummaryFilter }) => {
    if ((!reset && listPendingRef.current) || typeof shell?.listSessions !== 'function') return
    const q = overrides?.query !== undefined ? overrides.query : appliedQuery
    const sf = overrides?.summaryFilter !== undefined ? overrides.summaryFilter : summaryFilter
    const token = ++listGenerationRef.current
    listPendingRef.current = true
    setListPending(true)
    try {
      const filterOpts: Dict = {}
      if (q.trim()) filterOpts.query = q.trim()
      if (sf === 'summarized') filterOpts.hasSummary = true
      else if (sf === 'unsummarized') filterOpts.hasSummary = false
      const result = unwrap(await shell.listSessions(PAGE_SIZE, reset ? null : nextCursor, filterOpts), '历史记录暂时不可用')
      if (!mountedRef.current || token !== listGenerationRef.current) return
      setSessions((current) => reset ? (result.items ?? []) : current.concat(result.items ?? []))
      setNextCursor(result.nextCursor ?? null)
    } catch (error) {
      if (!mountedRef.current || token !== listGenerationRef.current) return
      setStatusMessage(error instanceof Error ? error.message : '历史记录暂时不可用')
    } finally {
      if (token === listGenerationRef.current) {
        listPendingRef.current = false
        if (mountedRef.current) setListPending(false)
      }
    }
  }, [appliedQuery, nextCursor, shell, summaryFilter])

  const loadSessionsRef = useRef(loadSessions)
  loadSessionsRef.current = loadSessions

  const loadPage = useCallback(async (sessionId: string, index: number, stack: CursorEntry[]) => {
    const cursorEntry = stack[index]
    if (!cursorEntry || typeof shell?.getSessionPage !== 'function') return
    const token = ++pageGenerationRef.current
    exportGenerationRef.current += 1
    setExportPending(false)
    setDetailPending(true)
    setDetailError(null)
    setPage(null)
    setPageIndex(index)
    try {
      const result = assertPage(unwrap(await shell.getSessionPage(sessionId, PAGE_SIZE, cursorEntry.cursor)), sessionId)
      if (!mountedRef.current || token !== pageGenerationRef.current) return
      const nextMetadata = parseMetadata(result.refinement)
      setRefinement(nextMetadata)
      if (!nextMetadata || nextMetadata.refinedSegmentCount === 0) setVersion('original')
      setPage(result)
      const nextStack = stack.slice(0, index + 1)
      if (result.nextCursor !== null) {
        nextStack.push({ cursor: result.nextCursor, offset: cursorEntry.offset + result.items.length })
      }
      setCursors(nextStack)
    } catch (error) {
      if (!mountedRef.current || token !== pageGenerationRef.current) return
      setDetailError(error instanceof Error ? error.message : '历史记录暂时不可用')
    } finally {
      if (mountedRef.current && token === pageGenerationRef.current) setDetailPending(false)
    }
  }, [shell])

  const selectSession = useCallback((sessionId: string, isLive = false) => {
    setSelectedId(sessionId)
    selectedIdRef.current = sessionId
    setVersion('original')
    setSpeakerFilter('all')
    setRefinement(null)
    setDetailError(null)
    setSummaryError(null)
    setConfirmDeleteId(null)
    setHeaderEditingTitle(false)
    setUserScrolledUp(false)
    setUnseenLiveCount(0)
    setStatusMessage('')
    void loadSummary(sessionId)
    if (isLive) {
      pageGenerationRef.current += 1
      setPage(null)
      setCursors([{ cursor: null, offset: 0 }])
      setPageIndex(0)
      return
    }
    const stack = [{ cursor: null, offset: 0 }]
    setCursors(stack)
    setPageIndex(0)
    setPage(null)
    void loadPage(sessionId, 0, stack)
  }, [loadPage, loadSummary])

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const refreshLiveState = useCallback(async ({ autoSelectIfIdle = false }: { autoSelectIfIdle?: boolean } = {}) => {
    const fetchLive = shell?.getLiveMeetingState ?? shell?.getLiveState
    if (typeof fetchLive !== 'function') {
      liveResolvedRef.current = true
      setLiveResolved(true)
      return
    }
    const seq = ++liveFetchSeqRef.current
    liveResolvedRef.current = false
    setLiveResolved(false)
    try {
      const value = unwrap(await fetchLive(), '')
      if (!mountedRef.current || seq !== liveFetchSeqRef.current) return
      setLiveState(value)
      if (value?.activeSession?.sessionId) {
        liveStartedAtFallbackRef.current = {
          sessionId: value.activeSession.sessionId,
          startedAt: value.activeSession.startedAt ?? Date.now()
        }
      }
      if (value?.captionState) {
        liveReducerRef.current = hydrateState(value.captionState, null, { maxSegments: LIVE_MAX_SEGMENTS })
        liveRevisionRef.current = Number(value.captionState.revision) || 0
        syncLiveReducerSegments()
      } else if (!value?.activeSession?.sessionId) {
        liveReducerRef.current = createState()
        liveRevisionRef.current = 0
        setLiveSegments([])
      }
      const liveId = value?.activeSession?.sessionId ?? runtime?.sessionId ?? null
      const liveSummary = normalizeSummaryPayload(value, value?.activeSession)
      if (liveId && selectedIdRef.current === liveId && liveSummary) {
        setSummaryData(liveSummary)
      }
      if (autoSelectIfIdle && !selectedIdRef.current && !initialSessionIdRef.current && liveId) {
        selectSession(liveId, true)
      }
    } catch {
      /* 实时状态获取失败不应阻碍历史列表加载 */
    } finally {
      if (mountedRef.current && seq === liveFetchSeqRef.current) {
        liveResolvedRef.current = true
        setLiveResolved(true)
      }
    }
  }, [runtime?.sessionId, selectSession, shell, syncLiveReducerSegments])

  useEffect(() => {
    if (!activePane) return
    void Promise.all([
      loadSessions(true),
      loadLlmOverview(),
      refreshLiveState({ autoSelectIfIdle: true })
    ])
  }, [activePane]) // concurrent load when visiting Meetings workspace

  useEffect(() => {
    if (!activePane || !initialSessionId || !liveResolved || !liveResolvedRef.current) return
    const isLive = Boolean(activeSessionId && initialSessionId === activeSessionId)
    selectSession(initialSessionId, isLive)
    onClearInitialSession?.()
  }, [activePane, activeSessionId, initialSessionId, liveResolved, onClearInitialSession, selectSession])

  useEffect(() => {
    const disposers: Array<() => void> = []
    if (typeof shell?.onCaption === 'function') {
      const off = shell.onCaption((event: Dict) => {
        if (!mountedRef.current || !event?.sessionId) return
        const prevCount = Array.isArray(liveReducerRef.current?.segments) ? liveReducerRef.current.segments.length : 0
        liveReducerRef.current = applyEvent(liveReducerRef.current, event, { maxSegments: LIVE_MAX_SEGMENTS })
        const nextCount = Array.isArray(liveReducerRef.current?.segments) ? liveReducerRef.current.segments.length : 0
        syncLiveReducerSegments()
        if (isViewingLiveRef.current && userScrolledUpRef.current && nextCount > prevCount) {
          setUnseenLiveCount((n) => n + (nextCount - prevCount))
        }
      })
      if (typeof off === 'function') disposers.push(off)
    }
    if (typeof shell?.onCaptionState === 'function') {
      const off = shell.onCaptionState((canonical: Dict) => {
        if (!mountedRef.current || !canonical) return
        const rev = Number(canonical.revision) || 0
        if (rev > 0 && rev <= liveRevisionRef.current) return
        liveRevisionRef.current = rev
        liveReducerRef.current = hydrateState(canonical, liveReducerRef.current, { maxSegments: LIVE_MAX_SEGMENTS })
        syncLiveReducerSegments()
      })
      if (typeof off === 'function') disposers.push(off)
    }
    if (typeof shell?.onSummaryUpdated === 'function') {
      const off = shell.onSummaryUpdated((event: Dict) => {
        if (!mountedRef.current || !event?.sessionId) return
        const normalized = normalizeSummaryPayload(event)
        if (selectedIdRef.current === event.sessionId && normalized) {
          setSummaryData(normalized)
        }
        if (activeSessionIdRef.current === event.sessionId) {
          patchLiveSessionMeta(event.sessionId, { title: event.title, tags: event.tags })
        }
        setPage((current) => current && current.session?.sessionId === event.sessionId
          ? {
              ...current,
              session: {
                ...current.session,
                hasSummary: true,
                summaryUpdatedAt: event.summary?.updatedAt ?? Date.now(),
                ...(event.title !== undefined ? { title: event.title } : {}),
                ...(Array.isArray(event.tags) ? { tags: event.tags } : {})
              }
            }
          : current)
        if (summaryFilterRef.current === 'unsummarized') {
          setSessions((current) => current.filter((item) => item.sessionId !== event.sessionId))
        } else if (summaryFilterRef.current === 'summarized' &&
            activeSessionIdRef.current !== event.sessionId &&
            !sessionsRef.current.some((item) => item.sessionId === event.sessionId)) {
          void loadSessionsRef.current(true, { summaryFilter: 'summarized' })
        } else {
          setSessions((current) => current.map((item) => item.sessionId === event.sessionId
            ? {
                ...item,
                hasSummary: true,
                summaryUpdatedAt: event.summary?.updatedAt ?? Date.now(),
                ...(event.title !== undefined ? { title: event.title } : {}),
                ...(Array.isArray(event.tags) ? { tags: event.tags } : {})
              }
            : item))
        }
      })
      if (typeof off === 'function') disposers.push(off)
    }
    return () => { disposers.forEach((dispose) => { if (typeof dispose === 'function') dispose() }) }
  }, [patchLiveSessionMeta, shell, syncLiveReducerSegments])

  const prevRuntimeSessionRef = useRef<string | null>(runtime?.sessionId ?? null)
  useEffect(() => {
    const nextSessionId = runtime?.sessionId ?? null
    const prevSessionId = prevRuntimeSessionRef.current
    prevRuntimeSessionRef.current = nextSessionId
    if (prevSessionId && !nextSessionId) {
      setLiveState(null)
      liveReducerRef.current = createState()
      liveRevisionRef.current = 0
      setLiveSegments([])
      if (activePane) void loadSessions(true)
      if (selectedIdRef.current === prevSessionId) {
        selectSession(prevSessionId, false)
      }
    } else if (!prevSessionId && nextSessionId) {
      liveReducerRef.current = createState()
      liveRevisionRef.current = 0
      setLiveSegments([])
      const activeSources = Array.isArray(runtime?.sources)
        ? runtime.sources.filter((item: Dict) => item && item.state !== 'unavailable')
        : []
      const inferredSourceId = activeSources.length >= 2 ? 'dual' : (activeSources[0]?.id || 'loopback')
      const startedAt = Date.now()
      liveStartedAtFallbackRef.current = { sessionId: nextSessionId, startedAt }
      setLiveState({
        activeSession: { sessionId: nextSessionId, sourceId: inferredSourceId, title: null, tags: [], startedAt },
        captionState: null,
        summary: null
      })
      if (activePane) {
        const shouldFollowLive = !selectedIdRef.current || selectedIdRef.current === lastLiveSessionIdRef.current
        if (shouldFollowLive) selectSession(nextSessionId, true)
        void refreshLiveState({ autoSelectIfIdle: false })
      }
    }
  }, [activePane, loadSessions, refreshLiveState, runtime?.sessionId, runtime?.sources, selectSession])

  useEffect(() => {
    if (!isViewingLive || userScrolledUp || !timelineScrollRef.current) return
    const el = timelineScrollRef.current
    el.scrollTop = el.scrollHeight
  }, [isViewingLive, liveSegments.length, userScrolledUp])

  const handleTimelineScroll = () => {
    const el = timelineScrollRef.current
    if (!el || !isViewingLive) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 48
    if (nearBottom) {
      setUserScrolledUp(false)
      setUnseenLiveCount(0)
    } else {
      setUserScrolledUp(true)
    }
  }

  const jumpToBottom = () => {
    const el = timelineScrollRef.current
    if (el) el.scrollTop = el.scrollHeight
    setUserScrolledUp(false)
    setUnseenLiveCount(0)
  }

  const handleSearchSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const clean = searchText.trim()
    setAppliedQuery(clean)
    const searchFn = typeof shell?.searchMeetingSegments === 'function'
      ? shell.searchMeetingSegments
      : (typeof shell?.searchSegments === 'function' ? shell.searchSegments : null)
    const [, searchRes] = await Promise.all([
      loadSessions(true, { query: clean }),
      clean && searchFn
        ? Promise.resolve(searchFn({ query: clean, limit: 25 })).catch(() => null)
        : Promise.resolve(null)
    ])
    if (!mountedRef.current) return
    if (clean && searchRes) {
      try {
        const result = unwrap(searchRes, '')
        setSearchMatches(Array.isArray(result.items) ? result.items : [])
      } catch {
        setSearchMatches(null)
      }
    } else {
      setSearchMatches(null)
    }
  }

  const clearSearch = () => {
    setSearchText('')
    if (appliedQuery) {
      setAppliedQuery('')
      setSearchMatches(null)
      void loadSessions(true, { query: '' })
    }
  }

  const commitRename = async (sessionId: string, rawDraft: string, source: 'list' | 'header') => {
    if (typeof shell?.updateSessionMeta !== 'function') return
    const nextTitle = rawDraft.trim() || null
    try {
      const value = unwrap(await shell.updateSessionMeta({ sessionId, title: nextTitle }), '重命名失败')
      if (!mountedRef.current) return
      const resolvedTitle = value.title ?? nextTitle
      setSessions((current) => current.map((item) => item.sessionId === sessionId
        ? { ...item, title: resolvedTitle }
        : item))
      setPage((current) => current?.session?.sessionId === sessionId
        ? { ...current, session: { ...current.session, title: resolvedTitle } }
        : current)
      patchLiveSessionMeta(sessionId, { title: resolvedTitle })
      if (source === 'list') setRenamingId(null)
      else setHeaderEditingTitle(false)
      setStatusMessage('会议标题已更新。')
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : '重命名失败')
    }
  }

  const handleRenameKeyDown = (event: KeyboardEvent<HTMLInputElement>, sessionId: string, rawDraft: string, source: 'list' | 'header') => {
    if (event.key === 'Enter') {
      event.preventDefault()
      void commitRename(sessionId, rawDraft, source)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      if (source === 'list') setRenamingId(null)
      else setHeaderEditingTitle(false)
    }
  }

  const handleDeleteSession = async (sessionId: string) => {
    if (typeof shell?.deleteSession !== 'function') return
    try {
      unwrap(await shell.deleteSession(sessionId), '删除会话失败')
      if (!mountedRef.current) return
      setSessions((current) => current.filter((item) => item.sessionId !== sessionId))
      setConfirmDeleteId(null)
      if (selectedIdRef.current === sessionId) {
        setSelectedId(null)
        setPage(null)
        setSummaryData(null)
      }
      setStatusMessage('已删除该会议记录。')
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : '删除会话失败')
    }
  }

  const handleExport = async (format: string) => {
    if (!selectedId || isViewingLive || exportPending || typeof shell?.exportSession !== 'function') return
    const token = ++exportGenerationRef.current
    const pageToken = pageGenerationRef.current
    setExportPending(true)
    setStatusMessage('正在准备导出…')
    try {
      const result = unwrap(await shell.exportSession(selectedId, format, version), '导出不可用')
      if (!mountedRef.current || token !== exportGenerationRef.current || pageToken !== pageGenerationRef.current) return
      setStatusMessage(result.status === 'saved'
        ? (version === 'refined' ? '字幕精修稿已导出' : '字幕原文已导出')
        : '已取消导出')
    } catch (error) {
      if (mountedRef.current && token === exportGenerationRef.current && pageToken === pageGenerationRef.current) {
        setStatusMessage(error instanceof Error ? error.message : '导出不可用')
      }
    } finally {
      if (mountedRef.current && token === exportGenerationRef.current && pageToken === pageGenerationRef.current) {
        setExportPending(false)
      }
    }
  }

  const handleGenerateSummary = async () => {
    if (!selectedId || summaryGenerating || typeof shell?.generateSessionSummary !== 'function') return
    const targetSessionId = selectedId
    const targetWasLive = isViewingLive
    setSummaryGenerating(true)
    setSummaryError(null)
    try {
      const value = unwrap(
        await shell.generateSessionSummary({ sessionId: targetSessionId, mode: targetWasLive ? 'incremental' : 'full' }),
        '生成纪要失败，请检查 AI 模型配置'
      )
      if (!mountedRef.current) return
      const normalized = normalizeSummaryPayload(value)
      if (selectedIdRef.current === targetSessionId && normalized) setSummaryData(normalized)
      if (targetSessionId === activeSessionIdRef.current) {
        patchLiveSessionMeta(targetSessionId, { title: value?.title, tags: value?.tags })
      } else {
        setPage((current) => current && current.session?.sessionId === targetSessionId
          ? {
              ...current,
              session: {
                ...current.session,
                hasSummary: true,
                summaryUpdatedAt: value?.summary?.updatedAt ?? Date.now(),
                ...(value?.title !== undefined ? { title: value.title } : {}),
                ...(Array.isArray(value?.tags) ? { tags: value.tags } : {})
              }
            }
          : current)
      }
      if (!targetWasLive) void loadSessionsRef.current(true)
      setStatusMessage('AI 会议纪要已更新。')
    } catch (error) {
      if (!mountedRef.current) return
      if (selectedIdRef.current === targetSessionId) {
        setSummaryError(error instanceof Error ? error.message : '生成纪要失败')
      }
    } finally {
      if (mountedRef.current) setSummaryGenerating(false)
    }
  }

  const selectedSession = useMemo(() => {
    if (isViewingLive && activeSessionId) {
      const runtimeSources = Array.isArray(runtime?.sources)
        ? runtime.sources.filter((item: Dict) => item && item.state !== 'unavailable')
        : []
      const runtimeSourceId = runtimeSources.length >= 2 ? 'dual' : (runtimeSources[0]?.id || 'loopback')
      if (liveStartedAtFallbackRef.current.sessionId !== activeSessionId) {
        liveStartedAtFallbackRef.current = { sessionId: activeSessionId, startedAt: Date.now() }
      }
      return {
        sessionId: activeSessionId,
        sourceId: liveState?.activeSession?.sourceId ?? runtimeSourceId,
        title: liveState?.activeSession?.title ?? summaryData?.title ?? '进行中的会议',
        tags: Array.isArray(liveState?.activeSession?.tags) && liveState.activeSession.tags.length > 0
          ? liveState.activeSession.tags
          : (Array.isArray(summaryData?.tags) ? summaryData.tags : []),
        startedAt: liveState?.activeSession?.startedAt ?? liveStartedAtFallbackRef.current.startedAt,
        endedAt: null,
        state: 'active'
      }
    }
    return sessions.find((item) => item.sessionId === selectedId) ?? page?.session ?? null
  }, [activeSessionId, isViewingLive, liveState?.activeSession, page?.session, runtime?.sources, selectedId, sessions, summaryData?.tags, summaryData?.title])

  const canRefine = !isViewingLive && refinement !== null && refinement.refinedSegmentCount > 0
  const rawDisplayedItems = isViewingLive ? liveSegments : (page?.items ?? [])
  const displayedItems = useMemo(() => {
    if (speakerFilter === 'all') return rawDisplayedItems
    return rawDisplayedItems.filter((item: Dict) => resolveSpeakerKind(item.speaker, item.sourceId) === speakerFilter)
  }, [rawDisplayedItems, speakerFilter])

  const offset = isViewingLive ? 0 : (cursors[pageIndex]?.offset ?? 0)
  const itemText = (item: Dict) => !isViewingLive && version === 'refined'
    ? (typeof item.refinedText === 'string' && item.refinedText.length > 0 ? item.refinedText : `[此段使用原文] ${item.text}`)
    : item.text
  const hasLlmProfile = Boolean(llmState?.activeProfileId && Array.isArray(llmState.profiles) &&
    llmState.profiles.some((p: Dict) => p.id === llmState.activeProfileId && p.hasApiKey))
  const autoRefreshMinutes = Number(llmState?.preferences?.autoRefreshMinutes ?? 0)

  const handleCopyAll = async () => {
    if (displayedItems.length === 0) return
    const text = displayedItems.map((item: Dict) => {
      const badge = showSpeakerLabels ? speakerBadgeLabel(item.speaker, item.sourceId) : ''
      const stamp = clock(item.t0Ms ?? 0)
      return badge ? `[${stamp}] ${badge}：${itemText(item)}` : `[${stamp}] ${itemText(item)}`
    }).join('\n')
    const copied = await copyTextToClipboard(text)
    setStatusMessage(copied ? '已复制当前字幕内容。' : '当前环境不支持剪贴板写入。')
  }

  const handleReadingViewChange = (nextView: ReadingView) => {
    setReadingView(nextView)
    if (nextView === 'summary' && summaryCollapsed) {
      setSummaryCollapsed(false)
    }
  }

  const workbenchClass = `meetings-workbench${summaryCollapsed ? ' summary-collapsed' : ''}${drawerCollapsed ? ' drawer-collapsed' : ''}`
  const hasActiveFilter = summaryFilter !== 'all' || appliedQuery.trim().length > 0
  const isEmptyWorkspace = !hasActiveFilter && !selectedSession && sessions.length === 0 && !activeSessionId && !listPending

  return <section className="meetings-pane" aria-labelledby="meetingsPaneTitle">
    <div className="meetings-header">
      <div className="meetings-header-title">
        <button
          type="button"
          className="m3-icon-btn"
          id="meetingsToggleDrawerBtn"
          aria-expanded={!drawerCollapsed}
          title={drawerCollapsed ? '展开会议列表' : '收起会议列表'}
          aria-label={drawerCollapsed ? '展开会议列表' : '收起会议列表'}
          onClick={() => setDrawerCollapsed((prev) => !prev)}
        >
          <DrawerToggleIcon collapsed={drawerCollapsed} />
        </button>
        <div>
          <h1 id="meetingsPaneTitle">会议记录</h1>
        </div>
      </div>
      <div className="meetings-header-actions">
        {statusMessage && (
          <span className="hint meetings-status" id="meetingsStatus" role="status" aria-live="polite">{statusMessage}</span>
        )}
      </div>
    </div>

    <div className={workbenchClass}>
      {/* 左抽屉：可折叠会议目录（默认 276px） */}
      <aside className="meetings-col-sessions" aria-label="会议列表" aria-hidden={drawerCollapsed}>
        <form className="meetings-search-form" onSubmit={handleSearchSubmit}>
          <div className="meetings-search-input-wrap">
            <Icon name="search" />
            <input
              id="meetingSearchInput"
              type="search"
              aria-label="全文搜索会议字幕与标题"
              placeholder="搜索标题或字幕…"
              value={searchText}
              onChange={(event) => {
                const next = event.currentTarget.value
                setSearchText(next)
                if (!next && appliedQuery) {
                  setAppliedQuery('')
                  setSearchMatches(null)
                  void loadSessions(true, { query: '' })
                }
              }}
            />
            {searchText && (
              <button type="button" className="meetings-search-clear" title="清空搜索" aria-label="清空搜索" onClick={clearSearch}>
                <Icon name="close" />
              </button>
            )}
          </div>
          <button type="submit" className="secondary-btn" id="meetingSearchSubmit">搜索</button>
        </form>

        <div className="meetings-filter-chips" role="radiogroup" aria-label="会议总结状态筛选">
          {([
            ['all', '全部'],
            ['summarized', '已总结'],
            ['unsummarized', '未总结']
          ] as const).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              role="radio"
              data-summary-filter={mode}
              aria-checked={summaryFilter === mode}
              className={summaryFilter === mode ? 'chip on' : 'chip'}
              onClick={() => {
                if (summaryFilter === mode) return
                setSummaryFilter(mode)
                void loadSessions(true, { summaryFilter: mode })
              }}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="meetings-session-scroll" id="meetingsSessionList" role="region" aria-label="会话列表">
          {activeSessionId && (
            <button
              type="button"
              className={`meeting-card is-live${isViewingLive ? ' selected' : ''}`}
              data-session-id={activeSessionId}
              aria-current={isViewingLive ? 'true' : undefined}
              onClick={() => selectSession(activeSessionId, true)}
            >
              <div className="meeting-card-top">
                <span className="badge badge-live">进行中 · 实时会话</span>
                <span className="hint">{liveSegments.length} 段</span>
              </div>
              <strong>{liveState?.activeSession?.title || '当前实时字幕会话'}</strong>
            </button>
          )}

          {searchMatches && searchMatches.length > 0 && (
            <div className="meetings-search-hits" aria-label="字幕片段匹配结果">
              <div className="hint meetings-hits-heading">字幕片段匹配（{searchMatches.length}）</div>
              {searchMatches.slice(0, 8).map((hit: Dict) => (
                <button
                  key={`${hit.sessionId}:${hit.segmentId}`}
                  type="button"
                  className="meeting-hit-item"
                  onClick={() => selectSession(hit.sessionId, Boolean(activeSessionId && hit.sessionId === activeSessionId))}
                >
                  <span className="hit-snippet">{renderHighlightedText(hit.text || '', appliedQuery)}</span>
                </button>
              ))}
            </div>
          )}

          {sessions.length === 0 && !activeSessionId && (
            <div className="meetings-empty-list" id="meetingsEmptyList">
              {listPending
                ? '正在加载会议记录…'
                : appliedQuery
                  ? '没有找到匹配的会议记录。'
                  : summaryFilter === 'summarized'
                    ? '暂无已总结的会议记录。'
                    : summaryFilter === 'unsummarized'
                      ? '暂无未总结的会议记录。'
                      : '暂无历史会议记录。'}
            </div>
          )}

          {sessions.map((item) => {
            const isSelected = selectedId === item.sessionId && !isViewingLive
            const displayTitle = item.title || `${sourceLabel(item.sourceId)} · ${formatDate(item.startedAt)}`
            const metaLine = `${formatDate(item.startedAt)}${item.endedAt != null ? ` · ${durationText(item.startedAt, item.endedAt)}` : ''} · ${sourceLabel(item.sourceId)}`
            return <div className={`meeting-card-wrap${isSelected ? ' is-selected' : ''}`} key={item.sessionId}>
              <div className={`meeting-card-shell${isSelected ? ' selected' : ''}`}>
                <button
                  type="button"
                  className={`meeting-card${isSelected ? ' selected' : ''}`}
                  data-session-id={item.sessionId}
                  aria-current={isSelected ? 'true' : undefined}
                  onClick={() => selectSession(item.sessionId, false)}
                >
                  <div className="meeting-card-row1">
                    <strong>{displayTitle}</strong>
                    {item.hasSummary && (
                      <span
                        className="meeting-summary-badge"
                        role="img"
                        title="已总结"
                        aria-label="已总结"
                      >
                        <Icon name="checkmark" />
                      </span>
                    )}
                  </div>
                  <span className="hint meeting-card-meta">{metaLine}</span>
                  {Array.isArray(item.tags) && item.tags.length > 0 && (
                    <div className="meeting-card-tags">
                      {item.tags.slice(0, 3).map((tag: string) => <span className="mini-tag" key={tag}>{tag}</span>)}
                    </div>
                  )}
                </button>

                <div className="meeting-card-hover-actions">
                  <button
                    type="button"
                    className="icon-inline-btn"
                    title="重命名"
                    aria-label="重命名会议"
                    data-rename-session={item.sessionId}
                    onClick={(event) => {
                      event.stopPropagation()
                      setRenamingId(item.sessionId)
                      setConfirmDeleteId(null)
                      setRenameDraft(item.title || '')
                    }}
                  >
                    <Icon name="edit" />
                  </button>
                  <button
                    type="button"
                    className="icon-inline-btn danger-btn"
                    title="删除"
                    aria-label="删除会议"
                    data-delete-session={item.sessionId}
                    onClick={(event) => {
                      event.stopPropagation()
                      setConfirmDeleteId(item.sessionId)
                      setRenamingId(null)
                    }}
                  >
                    <Icon name="delete" />
                  </button>
                </div>
              </div>

              {renamingId === item.sessionId && (
                <div className="meeting-card-inline-tools">
                  <div className="meeting-rename-box">
                    <input
                      id={`renameInput-${item.sessionId}`}
                      type="text"
                      aria-label="输入新会议标题"
                      placeholder="输入会议标题，回车保存…"
                      value={renameDraft}
                      onChange={(event) => setRenameDraft(event.currentTarget.value)}
                      onKeyDown={(event) => handleRenameKeyDown(event, item.sessionId, renameDraft, 'list')}
                    />
                    <button type="button" className="secondary-btn" onClick={() => void commitRename(item.sessionId, renameDraft, 'list')}>保存</button>
                    <button type="button" className="link-btn" onClick={() => setRenamingId(null)}>取消</button>
                  </div>
                </div>
              )}

              {confirmDeleteId === item.sessionId && (
                <div className="meeting-card-inline-tools">
                  <div className="meeting-delete-confirm">
                    <span className="hint">确认删除这条记录？</span>
                    <button type="button" className="secondary-btn danger-btn" data-confirm-delete-session={item.sessionId} onClick={() => void handleDeleteSession(item.sessionId)}>确认删除</button>
                    <button type="button" className="link-btn" onClick={() => setConfirmDeleteId(null)}>取消</button>
                  </div>
                </div>
              )}
            </div>
          })}

          {nextCursor && (
            <button
              type="button"
              className="secondary-btn meetings-load-more"
              disabled={listPending}
              onClick={() => void loadSessions(false)}
            >
              {listPending ? '正在加载…' : '加载更多'}
            </button>
          )}
        </div>
      </aside>

      {/* 右侧：宽敞纸张式 M3 阅读画布（纪要置顶 + 780px 舒适正文流） */}
      <div className="meetings-reading-paper" aria-label="会议阅读画布">
        {isEmptyWorkspace && (
          <div className="meetings-placeholder meetings-warm-empty" id="meetingsDetailEmpty">
            <div className="meetings-empty-badge"><Icon name="document" /></div>
            <h2>还没有会议记录</h2>
            <p className="hint">点击悬浮工具条的「开始」按钮即可开始实时识别，结束会话后会自动保存在这里。</p>
            {onNavigatePane && (
              <div className="meetings-empty-cta">
                <button type="button" className="secondary-btn" onClick={() => onNavigatePane({ pane: 'settings', section: 'audio' })}>
                  检查音频来源
                </button>
                <button type="button" className="secondary-btn" onClick={() => onNavigatePane({ pane: 'ai-mcp', tab: 'llm' })}>
                  配置 AI 纪要模型
                </button>
              </div>
            )}
          </div>
        )}

        {!isEmptyWorkspace && !selectedSession && (
          <div className="meetings-placeholder" id="meetingsDetailEmpty">
            <h2>选择一条会议记录</h2>
            <p className="hint">在左侧选择进行中的会话或历史记录，即可阅读宽敞字幕正文、查看 AI 总结或导出文件。</p>
          </div>
        )}

        {selectedSession && (
          <div className="meetings-paper-scroll" ref={timelineScrollRef} onScroll={handleTimelineScroll}>
            <div className="meetings-detail-head">
              <div className="meetings-detail-title">
                <div className="eyebrow">
                  {sourceLabel(selectedSession.sourceId)} · {stateLabel(selectedSession.state)}
                </div>

                {!isViewingLive && headerEditingTitle ? (
                  <div className="meetings-header-rename">
                    <input
                      id="detailTitleInput"
                      type="text"
                      aria-label="编辑会议标题"
                      value={headerTitleDraft}
                      onChange={(event) => setHeaderTitleDraft(event.currentTarget.value)}
                      onKeyDown={(event) => handleRenameKeyDown(event, selectedSession.sessionId, headerTitleDraft, 'header')}
                    />
                    <button type="button" className="secondary-btn" onClick={() => void commitRename(selectedSession.sessionId, headerTitleDraft, 'header')}>保存</button>
                    <button type="button" className="link-btn" onClick={() => setHeaderEditingTitle(false)}>取消</button>
                  </div>
                ) : (
                  <div className="meetings-title-row">
                    <h2>{selectedSession.title || `${sourceLabel(selectedSession.sourceId)} · ${formatDate(selectedSession.startedAt, true)}`}</h2>
                    {!isViewingLive && (
                      <button
                        type="button"
                        className="icon-inline-btn"
                        title="编辑会议标题"
                        aria-label="编辑会议标题"
                        onClick={() => {
                          setHeaderTitleDraft(selectedSession.title || '')
                          setHeaderEditingTitle(true)
                        }}
                      >
                        <Icon name="edit" />
                      </button>
                    )}
                  </div>
                )}

                <div className="meetings-meta-pills">
                  <span className="hint">
                    {formatDate(selectedSession.startedAt, true)}
                    {selectedSession.endedAt != null ? ` · 时长 ${durationText(selectedSession.startedAt, selectedSession.endedAt)}` : ' · 实时同步中'}
                  </span>
                  {(summaryData?.tags?.length || selectedSession.tags?.length) ? (
                    <div className="meeting-card-tags">
                      {(summaryData?.tags?.length ? summaryData.tags : selectedSession.tags).map((tag: string) => (
                        <span className="mini-tag" key={tag}>{tag}</span>
                      ))}
                    </div>
                  ) : null}
                </div>

                {!isViewingLive && (
                  <div className="meetings-tech-meta">
                    <button
                      type="button"
                      className="link-btn meetings-tech-toggle"
                      aria-expanded={detailsOpen}
                      onClick={() => setDetailsOpen((prev) => !prev)}
                    >
                      {detailsOpen ? '收起识别与精修详情' : '识别与精修状态'}
                    </button>
                    <div hidden={!detailsOpen}>
                      <p className="detail-refinement" id="detailRefinement">{refinementText(refinement)}</p>
                      <RecognitionDetails value={page?.recognition} />
                    </div>
                  </div>
                )}
              </div>

              <div className="meetings-detail-actions">
                <div className="seg" role="tablist" aria-label="阅读模式切换">
                  {([
                    ['both', '纪要 + 全文'],
                    ['summary', '仅看纪要'],
                    ['transcript', '仅看字幕']
                  ] as const).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      role="tab"
                      data-reading-view={mode}
                      aria-selected={readingView === mode}
                      className={readingView === mode ? 'on' : ''}
                      onClick={() => handleReadingViewChange(mode)}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  className="secondary-btn"
                  id="copyAllTranscriptBtn"
                  disabled={displayedItems.length === 0}
                  onClick={() => void handleCopyAll()}
                >
                  <Icon name="copy" />
                  <span>复制字幕</span>
                </button>

                {!isViewingLive && (
                  <div className="meetings-export-row">
                    <button type="button" className="secondary-btn" data-export="txt" disabled={detailPending || exportPending || page === null} onClick={() => void handleExport('txt')}>TXT</button>
                    <button type="button" className="secondary-btn" data-export="md" disabled={detailPending || exportPending || page === null} onClick={() => void handleExport('md')}>Markdown</button>
                    <button type="button" className="secondary-btn" data-export="srt" disabled={detailPending || exportPending || page === null} onClick={() => void handleExport('srt')}>SRT</button>
                  </div>
                )}
              </div>
            </div>

            {/* 顶部可折叠 AI 会议纪要 tonal 卡片（彻底替代窄第 3 列） */}
            {readingView !== 'transcript' && (
              <section className="meetings-summary-card" aria-label="AI 会议纪要">
                <div className="meetings-summary-head">
                  <div className="meetings-summary-title">
                    <Icon name="sparkle" />
                    <div>
                      <strong>AI 会议纪要</strong>
                      <div className="hint">
                        {autoRefreshMinutes > 0 ? `会中自动增量刷新：每 ${autoRefreshMinutes} 分钟` : '会中自动增量刷新：已关闭'}
                      </div>
                    </div>
                  </div>
                  <div className="meetings-summary-actions">
                    {summaryData && !summaryCollapsed && (
                      <button
                        type="button"
                        className="secondary-btn"
                        id="copySummaryBtn"
                        onClick={() => {
                          const resolvedTags = Array.isArray(summaryData.tags) && summaryData.tags.length > 0
                            ? summaryData.tags
                            : (Array.isArray(selectedSession.tags) ? selectedSession.tags : [])
                          const resolvedTitle = selectedSession.title || summaryData.title || ''
                          void copyTextToClipboard(formatSummaryForCopy(summaryData, resolvedTitle, resolvedTags))
                            .then((ok) => setStatusMessage(ok ? '已复制会议纪要。' : '当前环境不支持剪贴板写入。'))
                        }}
                      >
                        <Icon name="copy" />
                        <span>复制纪要</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="primary-btn"
                      id="generateSummaryBtn"
                      disabled={summaryGenerating || typeof shell?.generateSessionSummary !== 'function'}
                      onClick={() => void handleGenerateSummary()}
                    >
                      <Icon name="sparkle" />
                      <span>{summaryGenerating ? '正在总结…' : (summaryData ? '重新生成' : '生成纪要')}</span>
                    </button>
                    <button
                      type="button"
                      className="m3-icon-btn"
                      id="meetingsToggleSummaryPanel"
                      aria-expanded={!summaryCollapsed}
                      title={summaryCollapsed ? '展开 AI 纪要' : '收起 AI 纪要'}
                      aria-label={summaryCollapsed ? '展开 AI 纪要' : '收起 AI 纪要'}
                      onClick={() => setSummaryCollapsed((prev) => !prev)}
                    >
                      <ChevronIcon collapsed={summaryCollapsed} />
                    </button>
                  </div>
                </div>

                {!summaryCollapsed && (
                  <div className="meetings-summary-content">
                    {summaryLoading && <p className="hint">正在读取会议纪要…</p>}

                    {summaryError && (
                      <div className="meetings-summary-error-row">
                        <p className="meetings-summary-error" role="alert">{summaryError}</p>
                        {onNavigatePane && /未配置|模型/.test(summaryError) && (
                          <button type="button" className="secondary-btn" onClick={() => onNavigatePane({ pane: 'ai-mcp', tab: 'llm' })}>
                            前往配置 AI 纪要模型
                          </button>
                        )}
                      </div>
                    )}

                    {!summaryLoading && !summaryData && (
                      <div className="meetings-summary-empty">
                        <p className="hint">
                          {hasLlmProfile
                            ? '当前会议尚未生成 AI 纪要，点击右上角「生成纪要」即可总结重点与待办。'
                            : '尚未配置可用的 AI 纪要模型。实时字幕、记录查询与导出完全独立运行；配置模型后可一键生成纪要。'}
                        </p>
                        {!hasLlmProfile && onNavigatePane && (
                          <button type="button" className="secondary-btn" onClick={() => onNavigatePane({ pane: 'ai-mcp', tab: 'llm' })}>
                            前往配置 AI 纪要模型
                          </button>
                        )}
                      </div>
                    )}

                    {summaryData && (() => {
                      const resolvedTags = Array.isArray(summaryData.tags) && summaryData.tags.length > 0
                        ? summaryData.tags
                        : (Array.isArray(selectedSession.tags) ? selectedSession.tags : [])
                      return <div className="meetings-summary-body" id="meetingsSummaryBody">
                        <div className="meetings-summary-meta">
                          {summaryData.modelLabel && <span className="badge">{summaryData.modelLabel}</span>}
                          {summaryData.updatedAt && <span className="hint">更新于 {formatDate(summaryData.updatedAt)}</span>}
                          {resolvedTags.map((tag: string) => <span className="mini-tag" key={tag}>{tag}</span>)}
                        </div>
                        {summaryData.summaryMarkdown && (
                          <MarkdownView content={summaryData.summaryMarkdown} className="summary-markdown" />
                        )}
                        <div className="meetings-summary-columns">
                          {Array.isArray(summaryData.keyPoints) && summaryData.keyPoints.length > 0 && (
                            <div className="summary-section">
                              <h3>关键要点</h3>
                              <ul>
                                {summaryData.keyPoints.map((point: unknown, i: number) => (
                                  <li key={i}><InlineMarkdown text={normalizeMarkdownItemText(point)} /></li>
                                ))}
                              </ul>
                            </div>
                          )}
                          {Array.isArray(summaryData.actionItems) && summaryData.actionItems.length > 0 && (
                            <div className="summary-section">
                              <h3>待办事项</h3>
                              <ul>
                                {summaryData.actionItems.map((item: unknown, i: number) => (
                                  <li key={i}><InlineMarkdown text={normalizeMarkdownItemText(item)} /></li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      </div>
                    })()}
                  </div>
                )}
              </section>
            )}

            {/* 下方全宽舒适对话流正文（780px 阅读列宽） */}
            {readingView !== 'summary' && (
              <div className="meetings-transcript-flow">
                <div className="meetings-transcript-controls">
                  {!isViewingLive && (
                    <div className="seg" role="radiogroup" aria-label="字幕版本">
                      <button
                        type="button"
                        data-version="original"
                        role="radio"
                        aria-checked={version === 'original'}
                        className={version === 'original' ? 'on' : ''}
                        disabled={detailPending || page === null}
                        onClick={() => setVersion('original')}
                      >
                        原文
                      </button>
                      <button
                        type="button"
                        data-version="refined"
                        role="radio"
                        aria-checked={version === 'refined'}
                        className={version === 'refined' ? 'on' : ''}
                        disabled={detailPending || page === null || !canRefine}
                        onClick={() => setVersion('refined')}
                      >
                        精修
                      </button>
                    </div>
                  )}

                  <div className="seg" role="radiogroup" aria-label="说话人筛选">
                    {([
                      ['all', '全部说话人'],
                      ['remote', '仅看对方'],
                      ['self', '仅看我']
                    ] as const).map(([kind, label]) => (
                      <button
                        key={kind}
                        type="button"
                        role="radio"
                        data-speaker-filter={kind}
                        aria-checked={speakerFilter === kind}
                        className={speakerFilter === kind ? 'on' : ''}
                        onClick={() => setSpeakerFilter(kind)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {!isViewingLive && (
                  <div className="meetings-pagination">
                    <button
                      type="button"
                      className="secondary-btn"
                      id="prevPage"
                      disabled={detailPending || pageIndex === 0}
                      onClick={() => selectedId && void loadPage(selectedId, pageIndex - 1, cursors)}
                    >
                      上一页
                    </button>
                    <span className="hint" id="rangeStatus">
                      {detailPending
                        ? '正在读取字幕…'
                        : page
                          ? (page.totalCount === 0
                              ? '本会话没有已保存的字幕'
                              : `第 ${offset + 1} - ${offset + page.items.length} 条 · 共 ${page.totalCount} 条`)
                          : detailError || ''}
                    </span>
                    <button
                      type="button"
                      className="secondary-btn"
                      id="nextPage"
                      disabled={detailPending || !cursors[pageIndex + 1]}
                      onClick={() => selectedId && void loadPage(selectedId, pageIndex + 1, cursors)}
                    >
                      下一页
                    </button>
                    {detailError && (
                      <button
                        type="button"
                        className="secondary-btn"
                        id="retryPage"
                        disabled={detailPending}
                        onClick={() => selectedId && void loadPage(selectedId, pageIndex, cursors)}
                      >
                        重试
                      </button>
                    )}
                  </div>
                )}

                <ol className="meetings-timeline m3-reading-measure" id="timeline" aria-busy={detailPending} tabIndex={0}>
                  {displayedItems.length === 0 && !detailPending && (
                    <li className="timeline-empty">
                      {speakerFilter !== 'all'
                        ? '当前筛选条件下没有对应的说话人字幕。'
                        : (isViewingLive ? '等待语音输入，识别结果会实时显示在这里…' : '本会话未产生可显示的历史字幕。')}
                    </li>
                  )}
                  {displayedItems.map((item: Dict, index: number) => {
                    const badge = showSpeakerLabels ? speakerBadgeLabel(item.speaker, item.sourceId) : ''
                    const text = itemText(item)
                    return <li
                      key={item.segmentId}
                      className={`timeline-item m3-turn-item${item.kind === 'partial' ? ' is-partial' : ''}`}
                      aria-posinset={offset + index + 1}
                      aria-setsize={isViewingLive ? displayedItems.length : (page?.totalCount ?? displayedItems.length)}
                    >
                      <div className="m3-turn-head">
                        {badge && (
                          <span className={`speaker-pill speaker-${badge === '我' ? 'self' : 'remote'}`}>
                            {badge}
                          </span>
                        )}
                        <strong className="m3-turn-time">{clock(item.t0Ms ?? 0)}</strong>
                        <button
                          type="button"
                          className="line-copy-btn"
                          title="复制此句"
                          aria-label="复制此句字幕"
                          onClick={() => void copyTextToClipboard(text).then((ok) => setStatusMessage(ok ? '已复制该条字幕。' : '当前环境不支持剪贴板写入。'))}
                        >
                          <Icon name="copy" />
                        </button>
                      </div>
                      <div className="caption-text">
                        <span>{renderHighlightedText(text, appliedQuery)}</span>
                      </div>
                    </li>
                  })}
                </ol>
              </div>
            )}

            {isViewingLive && userScrolledUp && (
              <button type="button" className="m3-back-to-bottom-pill" id="meetingsBackToBottomBtn" onClick={jumpToBottom}>
                <Icon name="arrowDown" />
                <span>{unseenLiveCount > 0 ? `回到底部 · ${unseenLiveCount} 条新字幕` : '回到底部'}</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  </section>
}
