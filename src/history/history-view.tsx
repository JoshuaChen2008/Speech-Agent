import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import Icons from '../ui/shared/fluent-icons'
import { applyEvent, createState, hydrateState, inferSpeaker } from '../ui/shared/caption-reducer.js'
import { normalizeSummaryPayload } from '../ui/shared/meeting-summary'
import { InlineMarkdown, MarkdownView, normalizeMarkdownItemText } from '../ui/shared/markdown-view'

type Dict = Record<string, any>

const LIVE_MAX_SEGMENTS = 5000
const DEFAULT_TOAST_DURATION_MS = 6000
const SCROLL_BOTTOM_THRESHOLD_PX = 24

function Icon ({ name }: { name: string }): ReactElement {
  return <span dangerouslySetInnerHTML={{ __html: Icons.iconMarkup(name) }} />
}

function unwrap (response: any, fallbackMessage = '操作失败，请重试'): Dict {
  if (!response || typeof response !== 'object') throw new Error(fallbackMessage)
  if (response.ok === false) {
    const error = new Error(response?.error?.message || response?.message || fallbackMessage) as Error & { code?: string }
    if (typeof response?.error?.code === 'string') error.code = response.error.code
    throw error
  }
  if (response.ok === true) return response.value ?? {}
  return response
}

function isLlmUnconfiguredError (error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = typeof (error as any).code === 'string' ? (error as any).code.toUpperCase() : ''
  if (code === 'LLM_NOT_CONFIGURED' || code === 'SUMMARY_LLM_NOT_CONFIGURED' || code === 'LLM_API_KEY_MISSING') {
    return true
  }
  const msg = typeof (error as any).message === 'string' ? (error as any).message : ''
  return /尚未配置.*(?:AI|模型)/.test(msg)
}

function clock (milliseconds: number): string {
  const total = Math.max(0, Math.floor(milliseconds / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return hours > 0 ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`
}

function sourceModeLabel (sourceId: string | null | undefined): string {
  if (sourceId === 'dual') return '会议双路'
  if (sourceId === 'mic') return '麦克风'
  if (sourceId === 'loopback') return '系统音频'
  return '实时字幕'
}

function speakerLabel (speaker: string | undefined, sourceId: string | undefined): string {
  const resolved = speaker === 'self' || speaker === 'remote'
    ? speaker
    : (sourceId === 'mic' ? 'self' : sourceId === 'loopback' ? 'remote' : 'unknown')
  if (resolved === 'self') return '我'
  if (resolved === 'remote') return '对方'
  return ''
}

function buildSegmentsFromReducer (reducerState: any): Dict[] {
  const list = Array.isArray(reducerState?.segments) ? reducerState.segments : []
  return list.map((item: Dict) => ({
    segmentId: item.segmentId,
    sourceId: item.sourceId,
    speaker: inferSpeaker(item.sourceId, item.speaker),
    text: item.text,
    kind: item.kind,
    t0Ms: Math.round((Number(item.t0) || 0) * 1000)
  }))
}

export function HistoryView ({ toastDurationMs = DEFAULT_TOAST_DURATION_MS }: { toastDurationMs?: number } = {}): ReactElement {
  const api = window.historyApi
  if (!api) throw new Error('history preload bridge is missing')

  const [activeSession, setActiveSession] = useState<Dict | null>(null)
  const [segments, setSegments] = useState<Dict[]>([])
  const [summary, setSummary] = useState<Dict | null>(null)
  const [summaryPending, setSummaryPending] = useState(false)
  const [companionOpen, setCompanionOpen] = useState(false)
  const [toastOpen, setToastOpen] = useState(false)
  const [toastPaused, setToastPaused] = useState(false)
  const [scrolledUp, setScrolledUp] = useState(false)
  const [unreadCount, setUnreadCount] = useState(0)
  const [statusMessage, setStatusMessage] = useState('')
  const [unconfiguredError, setUnconfiguredError] = useState<string | null>(null)
  const [showSpeakerLabels, setShowSpeakerLabels] = useState(true)

  const mountedRef = useRef(true)
  const titlebarRef = useRef<HTMLElement>(null)
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const reducerRef = useRef<any>(createState())
  const canonicalRevisionRef = useRef(0)
  const knownSegmentIdsRef = useRef<Set<string>>(new Set())
  const atBottomRef = useRef(true)
  const companionOpenRef = useRef(companionOpen)
  companionOpenRef.current = companionOpen
  const activeSessionIdRef = useRef<string | null>(null)
  activeSessionIdRef.current = activeSession?.sessionId ?? null
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastToastedKeyRef = useRef<string | null>(null)

  const clearToastTimer = useCallback(() => {
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current)
      toastTimerRef.current = null
    }
  }, [])

  const scheduleToastRetract = useCallback(() => {
    clearToastTimer()
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null
      if (mountedRef.current) setToastOpen(false)
    }, toastDurationMs)
  }, [clearToastTimer, toastDurationMs])

  const popSummaryToast = useCallback((nextSummary: Dict | null) => {
    if (!nextSummary) return
    setSummary(nextSummary)
    const sessionKey = nextSummary.sessionId ?? activeSessionIdRef.current ?? ''
    const toastKey = `${sessionKey}:${nextSummary.updatedAt ?? ''}:${nextSummary.summaryMarkdown?.length ?? 0}`
    if (toastKey === lastToastedKeyRef.current) return
    lastToastedKeyRef.current = toastKey
    if (!companionOpenRef.current) {
      setToastOpen(true)
      setToastPaused(false)
      scheduleToastRetract()
    }
  }, [scheduleToastRetract])

  const syncSegmentsState = useCallback((resetUnread = false) => {
    const nextList = buildSegmentsFromReducer(reducerRef.current)
    let addedCount = 0
    for (const seg of nextList) {
      if (!knownSegmentIdsRef.current.has(seg.segmentId)) {
        knownSegmentIdsRef.current.add(seg.segmentId)
        addedCount += 1
      }
    }
    setSegments(nextList)
    if (resetUnread || atBottomRef.current) {
      setUnreadCount(0)
    } else if (addedCount > 0) {
      setUnreadCount((count) => count + addedCount)
    }
  }, [])

  const resetLiveSessionState = useCallback((nextSession: Dict | null, nextSummary: Dict | null = null) => {
    const nextSessionId = nextSession?.sessionId ?? null
    activeSessionIdRef.current = nextSessionId
    setActiveSession(nextSession)
    knownSegmentIdsRef.current.clear()
    atBottomRef.current = true
    setScrolledUp(false)
    setUnreadCount(0)
    setSummary(nextSummary)
    setToastOpen(false)
    setToastPaused(false)
    lastToastedKeyRef.current = null
    clearToastTimer()
    setStatusMessage('')
    setUnconfiguredError(null)
    if (!nextSessionId) {
      reducerRef.current = createState()
      canonicalRevisionRef.current = 0
      setSegments([])
    }
  }, [clearToastTimer])

  const applyLiveSnapshotState = useCallback((payload: Dict) => {
    const nextSession = payload?.activeSession ?? null
    const nextSessionId = nextSession?.sessionId ?? null
    const prevSessionId = activeSessionIdRef.current
    const incomingSummary = normalizeSummaryPayload(payload, nextSession)

    if (!nextSessionId) {
      resetLiveSessionState(null, null)
      return
    }

    if (nextSessionId !== prevSessionId) {
      resetLiveSessionState(nextSession, incomingSummary)
    } else {
      setActiveSession((current) => ({
        ...current,
        ...nextSession,
        sourceId: nextSession.sourceId === 'dual' || current?.sourceId === 'dual'
          ? 'dual'
          : (nextSession.sourceId || current?.sourceId)
      }))
      if (incomingSummary) setSummary(incomingSummary)
    }

    if (payload?.captionState) {
      const rev = Number(payload.captionState.revision) || 0
      if (rev === 0 || rev >= canonicalRevisionRef.current || nextSessionId !== prevSessionId) {
        canonicalRevisionRef.current = rev
        reducerRef.current = hydrateState(payload.captionState, null, { maxSegments: LIVE_MAX_SEGMENTS })
        syncSegmentsState(true)
      }
    }
  }, [resetLiveSessionState, syncSegmentsState])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearToastTimer()
    }
  }, [clearToastTimer])

  useEffect(() => {
    const drag = window.ManualWindowDrag?.bindManualWindowDrag({
      handle: titlebarRef.current,
      canStart: () => true,
      onStart: () => api.dragStart?.('history'),
      onEnd: () => api.dragEnd?.()
    })
    return () => { drag?.end?.() }
  }, [api])

  useEffect(() => {
    const disposers: Array<() => void> = []
    const applyConfig = (config: Dict) => {
      if (!config) return
      document.documentElement.dataset.theme = config.theme === 'auto'
        ? (config.systemDark ? 'dark' : 'light')
        : config.theme
      setShowSpeakerLabels(config.showSpeakerLabels !== false)
    }

    if (typeof api.onConfig === 'function') {
      const off = api.onConfig(applyConfig)
      if (typeof off === 'function') disposers.push(off)
    }
    if (typeof api.getConfig === 'function') {
      void Promise.resolve(api.getConfig()).then(applyConfig).catch(() => {})
    }

    if (typeof api.onCaption === 'function') {
      const off = api.onCaption((event: Dict) => {
        if (!mountedRef.current || !event?.sessionId) return
        if (activeSessionIdRef.current !== event.sessionId) {
          reducerRef.current = createState()
          canonicalRevisionRef.current = 0
          resetLiveSessionState(
            { sessionId: event.sessionId, sourceId: event.sourceId || 'loopback', startedAt: Date.now() },
            null
          )
        } else if (event.sourceId === 'mic' || event.sourceId === 'loopback') {
          setActiveSession((current) => {
            if (!current || current.sessionId !== event.sessionId) return current
            if (current.sourceId === 'dual') return current
            if (current.sourceId && current.sourceId !== event.sourceId) {
              return { ...current, sourceId: 'dual' }
            }
            return current
          })
        }
        reducerRef.current = applyEvent(reducerRef.current, event, { maxSegments: LIVE_MAX_SEGMENTS })
        syncSegmentsState(false)
      })
      if (typeof off === 'function') disposers.push(off)
    }

    if (typeof api.onCaptionState === 'function') {
      const off = api.onCaptionState((canonical: Dict) => {
        if (!mountedRef.current || !canonical) return
        const rev = Number(canonical.revision) || 0
        if (rev > 0 && rev <= canonicalRevisionRef.current && canonical.sessionId === activeSessionIdRef.current) return
        canonicalRevisionRef.current = rev
        if (!canonical.sessionId) {
          applyLiveSnapshotState({ activeSession: null })
          return
        }
        if (activeSessionIdRef.current !== canonical.sessionId) {
          const segs = Array.isArray(canonical.segments) ? canonical.segments : []
          const hasMic = segs.some((s: Dict) => s?.sourceId === 'mic' || s?.speaker === 'self')
          const hasLoopback = segs.some((s: Dict) => s?.sourceId === 'loopback' || s?.speaker === 'remote')
          const inferredSource = hasMic && hasLoopback ? 'dual' : (segs[0]?.sourceId || 'loopback')
          resetLiveSessionState({ sessionId: canonical.sessionId, sourceId: inferredSource, startedAt: Date.now() }, null)
        }
        reducerRef.current = hydrateState(canonical, reducerRef.current, { maxSegments: LIVE_MAX_SEGMENTS })
        syncSegmentsState(false)
      })
      if (typeof off === 'function') disposers.push(off)
    }

    if (typeof api.onSnapshot === 'function') {
      const off = api.onSnapshot((snapshot: Dict) => {
        if (!mountedRef.current || !snapshot) return
        if (snapshot.sessionId == null) {
          applyLiveSnapshotState({ activeSession: null })
          return
        }
        const activeSources = Array.isArray(snapshot.sources)
          ? snapshot.sources.filter((item: Dict) => item && item.state !== 'unavailable')
          : []
        const derivedSourceId = activeSources.length >= 2
          ? 'dual'
          : (activeSources[0]?.id || 'loopback')
        if (activeSessionIdRef.current !== snapshot.sessionId) {
          reducerRef.current = createState()
          canonicalRevisionRef.current = 0
          resetLiveSessionState(
            { sessionId: snapshot.sessionId, sourceId: derivedSourceId, startedAt: Date.now() },
            null
          )
          setSegments([])
          return
        }
        setActiveSession((current) => {
          if (!current || current.sessionId !== snapshot.sessionId) {
            return { sessionId: snapshot.sessionId, sourceId: derivedSourceId, startedAt: Date.now() }
          }
          const nextSourceId = derivedSourceId === 'dual'
            ? 'dual'
            : (activeSources.length > 0 ? derivedSourceId : current.sourceId)
          return nextSourceId === current.sourceId ? current : { ...current, sourceId: nextSourceId }
        })
      })
      if (typeof off === 'function') disposers.push(off)
    }

    if (typeof api.onSummaryUpdated === 'function') {
      const off = api.onSummaryUpdated((event: Dict) => {
        if (!mountedRef.current || !event?.summary) return
        if (activeSessionIdRef.current && event.sessionId === activeSessionIdRef.current) {
          const normalized = normalizeSummaryPayload(event)
          if (normalized) popSummaryToast(normalized)
        }
      })
      if (typeof off === 'function') disposers.push(off)
    }

    const liveFetcher = api.getLiveMeetingState ?? api.getLiveState
    if (typeof liveFetcher === 'function') {
      void Promise.resolve(liveFetcher())
        .then((raw) => {
          if (!mountedRef.current) return
          applyLiveSnapshotState(unwrap(raw, ''))
        })
        .catch(() => {})
    }

    return () => { disposers.forEach((dispose) => { if (typeof dispose === 'function') dispose() }) }
  }, [api, applyLiveSnapshotState, popSummaryToast, resetLiveSessionState, syncSegmentsState])

  useEffect(() => {
    if (!toastOpen) {
      clearToastTimer()
      return
    }
    if (toastPaused) {
      clearToastTimer()
      return
    }
    scheduleToastRetract()
    return clearToastTimer
  }, [clearToastTimer, scheduleToastRetract, toastOpen, toastPaused])

  useEffect(() => {
    const el = scrollContainerRef.current
    if (!el || !atBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [segments])

  const handleScroll = () => {
    const el = scrollContainerRef.current
    if (!el) return
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = distance <= SCROLL_BOTTOM_THRESHOLD_PX
    atBottomRef.current = nearBottom
    setScrolledUp(!nearBottom)
    if (nearBottom) setUnreadCount(0)
  }

  const scrollToBottom = () => {
    const el = scrollContainerRef.current
    atBottomRef.current = true
    setScrolledUp(false)
    setUnreadCount(0)
    if (el) el.scrollTop = el.scrollHeight
  }

  const handleSummarize = async () => {
    const sessionId = activeSession?.sessionId
    const summarizeFn = api.generateSessionSummary ?? api.generateSummary
    if (!sessionId || summaryPending || typeof summarizeFn !== 'function') return
    setSummaryPending(true)
    setStatusMessage('')
    setUnconfiguredError(null)
    lastToastedKeyRef.current = null
    try {
      const response = summarizeFn === api.generateSessionSummary
        ? await summarizeFn({ sessionId, mode: 'incremental' })
        : await summarizeFn(sessionId, 'incremental')
      const value = unwrap(response, '生成总结失败，请检查模型设置')
      if (!mountedRef.current) return
      const nextSummary = normalizeSummaryPayload(value)
      if (nextSummary) popSummaryToast(nextSummary)
    } catch (error) {
      if (!mountedRef.current) return
      if (isLlmUnconfiguredError(error)) {
        setStatusMessage('')
        setUnconfiguredError('尚未配置 AI 纪要模型')
      } else {
        setStatusMessage(error instanceof Error ? error.message : '生成总结失败')
      }
    } finally {
      if (mountedRef.current) setSummaryPending(false)
    }
  }

  const handleToggleCompanion = () => {
    setCompanionOpen((prev) => {
      const next = !prev
      if (next) {
        setToastOpen(false)
        clearToastTimer()
      }
      return next
    })
  }

  const handleOpenDetails = () => {
    const openFn = api.openMeetingsInSettings ?? api.openInSettings
    void Promise.resolve(openFn?.(activeSession?.sessionId ?? null)).catch(() => {})
  }

  const handleOpenAiConfig = () => {
    setUnconfiguredError(null)
    if (typeof api.openSettings === 'function') {
      void Promise.resolve(api.openSettings({ pane: 'ai-mcp', tab: 'llm' })).catch(() => {})
      return
    }
    if (typeof api.openAiSettings === 'function') {
      void Promise.resolve(api.openAiSettings()).catch(() => {})
      return
    }
    const openFn = api.openMeetingsInSettings ?? api.openInSettings
    void Promise.resolve(openFn?.(null)).catch(() => {})
  }

  const activeSessionId = activeSession?.sessionId ?? null
  const isDual = useMemo(() => {
    if (activeSession?.sourceId === 'dual') return true
    let hasMic = false
    let hasLoopback = false
    for (const seg of segments) {
      if (seg.sourceId === 'mic' || seg.speaker === 'self') hasMic = true
      if (seg.sourceId === 'loopback' || seg.speaker === 'remote') hasLoopback = true
      if (hasMic && hasLoopback) return true
    }
    return false
  }, [activeSession?.sourceId, segments])

  const summarizeLabel = summaryPending ? '总结中…' : (summary ? '刷新总结' : '总结')
  const toggleSummaryLabel = companionOpen ? '隐藏 AI 总结' : '显示 AI 总结'

  return <div className="live-window-shell">
    <header className="titlebar" id="titlebar" ref={titlebarRef}>
      <div className="title-group">
        <span className={`live-status-dot${activeSessionId ? '' : ' is-idle'}`} aria-hidden="true" />
        <strong>实时字幕</strong>
        <span className="title-meta" id="liveSessionBadge">
          {activeSessionId ? sourceModeLabel(activeSession?.sourceId) : '待命中'}
        </span>
      </div>

      <div className="title-actions">
        {statusMessage && (
          <span className="global-status" id="globalStatus" role="status" aria-live="polite">{statusMessage}</span>
        )}
        <button
          type="button"
          className="icon-button m3-tonal-icon-btn"
          id="summarizeBtn"
          title={summaryPending ? '正在生成 AI 总结…' : (summary ? '刷新 AI 总结' : '一键总结')}
          aria-label={summarizeLabel}
          disabled={!activeSessionId || summaryPending}
          aria-busy={summaryPending}
          onClick={() => void handleSummarize()}
        >
          <Icon name="sparkle" />
          <span className="sr-only">{summarizeLabel}</span>
        </button>
        <button
          type="button"
          className={`icon-button${companionOpen ? ' is-active' : ''}`}
          id="toggleSummaryBtn"
          title={toggleSummaryLabel}
          aria-label={toggleSummaryLabel}
          aria-pressed={companionOpen}
          onClick={handleToggleCompanion}
        >
          <Icon name="panelRight" />
          <span className="sr-only">{toggleSummaryLabel}</span>
        </button>
        <button
          type="button"
          className="icon-button"
          id="openDetailsBtn"
          title="在主工作台查看详细"
          aria-label="在主工作台查看详细"
          onClick={handleOpenDetails}
        >
          <Icon name="document" />
          <span className="sr-only">查看详细</span>
        </button>
        <button
          type="button"
          className="icon-button close-button"
          id="close"
          title="关闭"
          aria-label="关闭"
          onClick={() => api.close()}
        >
          <Icon name="close" />
        </button>
      </div>
    </header>

    {unconfiguredError && (
      <section
        className="summary-toast is-warning"
        id="llmUnconfiguredToast"
        role="status"
        aria-live="polite"
        aria-label="未配置 AI 纪要模型"
      >
        <div className="summary-toast-head">
          <div className="summary-toast-title">
            <Icon name="alert" />
            <strong>{unconfiguredError}</strong>
          </div>
          <div className="summary-toast-actions">
            <button
              type="button"
              className="toast-primary-btn"
              id="goConfigureLlmBtn"
              onClick={handleOpenAiConfig}
            >
              去配置模型
            </button>
            <button
              type="button"
              className="icon-button toast-close-btn"
              id="dismissUnconfiguredToastBtn"
              aria-label="关闭提示"
              onClick={() => setUnconfiguredError(null)}
            >
              <Icon name="close" />
            </button>
          </div>
        </div>
        <p className="summary-toast-body">前往 M3 主工作台的「AI 与 MCP」填写接口地址与密钥后，即可一键生成会议总结。</p>
      </section>
    )}

    {/* 瞬时弹出总结提示卡片：生成完成自动滑出，约 6 秒后自动收回，悬停或聚焦时暂停 */}
    {toastOpen && summary && !companionOpen && (
      <section
        className={`summary-toast${toastPaused ? ' is-paused' : ''}`}
        id="summaryToastCard"
        role="status"
        aria-live="polite"
        aria-label="AI 总结通知"
        tabIndex={-1}
        style={{ '--toast-duration': `${toastDurationMs}ms` } as Record<string, string>}
        onMouseEnter={() => setToastPaused(true)}
        onMouseLeave={() => setToastPaused(false)}
        onFocus={() => setToastPaused(true)}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setToastPaused(false)
          }
        }}
      >
        <div className="summary-toast-head">
          <div className="summary-toast-title">
            <Icon name="sparkle" />
            <strong>{summary.title || 'AI 阶段性总结已更新'}</strong>
          </div>
          <div className="summary-toast-actions">
            <button
              type="button"
              className="toast-link-btn"
              id="pinSummaryToastBtn"
              onClick={() => {
                setCompanionOpen(true)
                setToastOpen(false)
                clearToastTimer()
              }}
            >
              固定显示
            </button>
            <button
              type="button"
              className="icon-button toast-close-btn"
              id="dismissToastBtn"
              aria-label="收起总结提示"
              onClick={() => {
                setToastOpen(false)
                clearToastTimer()
              }}
            >
              <Icon name="close" />
            </button>
          </div>
        </div>
        {summary.summaryMarkdown && (
          <MarkdownView content={summary.summaryMarkdown} className="summary-toast-body" compact />
        )}
        {Array.isArray(summary.keyPoints) && summary.keyPoints.length > 0 && (
          <ul className="summary-toast-points">
            {summary.keyPoints.slice(0, 3).map((point: unknown, index: number) => (
              <li key={index}><InlineMarkdown text={normalizeMarkdownItemText(point)} /></li>
            ))}
          </ul>
        )}
        <div className="summary-toast-progress" aria-hidden="true">
          <span className="summary-toast-progress-bar" />
        </div>
      </section>
    )}

    <main className={`live-body${companionOpen ? ' with-companion' : ''}`}>
      <section className="live-stream-col" aria-label="实时字幕列表">
        {!activeSessionId && (
          <div className="live-empty-state" id="liveEmptyState">
            <h1 id="liveEmptyTitle">当前没有正在进行的字幕</h1>
            <p className="live-empty-hint">开始字幕识别后，本窗口会实时滚动显示当前对话内容与 AI 阶段总结。</p>
            <button
              type="button"
              className="secondary-action-button"
              id="viewHistoryMeetingsBtn"
              onClick={() => void Promise.resolve((api.openMeetingsInSettings ?? api.openInSettings)?.(null)).catch(() => {})}
            >
              查看历史会议记录
            </button>
          </div>
        )}

        {activeSessionId && <>
          <div
            className="live-caption-scroll"
            id="liveCaptionScroll"
            ref={scrollContainerRef}
            role="log"
            aria-live="off"
            aria-label="实时字幕内容"
            tabIndex={0}
            onScroll={handleScroll}
          >
            {segments.length === 0 && (
              <div className="live-waiting" id="liveWaitingState">正在聆听语音，识别结果将实时显示在这里…</div>
            )}
            <ol className="live-caption-list" id="liveCaptionList">
              {segments.map((seg: Dict) => {
                const badge = speakerLabel(seg.speaker, seg.sourceId)
                return <li
                  key={seg.segmentId}
                  className={`live-caption-item${seg.kind === 'partial' ? ' is-partial' : ''}`}
                  data-segment-id={seg.segmentId}
                >
                  <span className="live-time">{clock(seg.t0Ms ?? 0)}</span>
                  {showSpeakerLabels && (isDual || badge) && badge && (
                    <span className={`live-speaker speaker-${badge === '我' ? 'self' : 'remote'}`}>{badge}</span>
                  )}
                  <span className="live-text">{seg.text}</span>
                </li>
              })}
            </ol>
          </div>

          {scrolledUp && (
            <button
              type="button"
              className="scroll-bottom-pill"
              id="scrollToBottomBtn"
              onClick={scrollToBottom}
            >
              <Icon name="arrowDown" />
              <span>{unreadCount > 0 ? `回到底部 · 有 ${unreadCount} 条新字幕` : '回到底部'}</span>
            </button>
          )}
        </>}
      </section>

      {companionOpen && (
        <aside className="companion-summary-panel" id="companionSummaryPanel" aria-label="伴随 AI 总结">
          <div className="companion-summary-head">
            <strong>AI 总结</strong>
            <button
              type="button"
              className="icon-button"
              aria-label="隐藏 AI 总结"
              onClick={() => setCompanionOpen(false)}
            >
              <Icon name="close" />
            </button>
          </div>
          {!summary && (
            <p className="companion-empty">
              {activeSessionId
                ? '尚未生成总结。点击上方“总结”即可生成当前会议的实时要点。'
                : '当前没有正在进行的字幕会话，可点击“查看详细”浏览历史会议纪要。'}
            </p>
          )}
          {summary && (
            <div className="companion-content">
              {summary.title && <h3>{summary.title}</h3>}
              {Array.isArray(summary.tags) && summary.tags.length > 0 && (
                <div className="companion-tags">
                  {summary.tags.map((tag: string) => <span className="companion-tag" key={tag}>{tag}</span>)}
                </div>
              )}
              {summary.summaryMarkdown && (
                <MarkdownView content={summary.summaryMarkdown} className="companion-markdown" compact />
              )}
              {Array.isArray(summary.keyPoints) && summary.keyPoints.length > 0 && (
                <div className="companion-section">
                  <h4>关键要点</h4>
                  <ul>
                    {summary.keyPoints.map((point: unknown, i: number) => (
                      <li key={i}><InlineMarkdown text={normalizeMarkdownItemText(point)} /></li>
                    ))}
                  </ul>
                </div>
              )}
              {Array.isArray(summary.actionItems) && summary.actionItems.length > 0 && (
                <div className="companion-section">
                  <h4>待办事项</h4>
                  <ul>
                    {summary.actionItems.map((item: unknown, i: number) => (
                      <li key={i}><InlineMarkdown text={normalizeMarkdownItemText(item)} /></li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </aside>
      )}
    </main>
  </div>
}
