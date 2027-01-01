import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import Icons from '../ui/shared/fluent-icons'
import { resolveDashScopeProtocol } from '../contracts/recognition.js'
import { GlossaryPane } from './glossary-pane'
import { LlmSettingsPane } from './llm-settings-pane'
import { McpSettingsPane } from './mcp-settings-pane'
import { MeetingsPane } from './meetings-pane'
import { RecognitionSettingsPane } from './recognition-settings-pane'
import { CaptionLockShortcutPane } from './caption-lock-shortcut-pane'
import { AudioDevicePane } from './audio-device-pane'

type RailPane = 'meetings' | 'glossary' | 'ai-mcp' | 'settings'
type AiMcpTab = 'llm' | 'mcp'
type SettingsSection = 'display' | 'audio' | 'asr' | 'resources' | 'shortcuts' | 'about'
type ModelState = 'missing' | 'downloading' | 'verifying' | 'ready' | 'error'
type Dict = Record<string, any>

const RAIL_ITEMS: ReadonlyArray<readonly [RailPane, string]> = [
  ['meetings', '会议记录'],
  ['glossary', '术语表'],
  ['ai-mcp', 'AI 与 MCP'],
  ['settings', '设置']
]

const AI_MCP_TABS: ReadonlyArray<readonly [AiMcpTab, string]> = [
  ['llm', 'AI 纪要模型'],
  ['mcp', '字幕 MCP']
]

const SETTINGS_SECTIONS: ReadonlyArray<readonly [SettingsSection, string]> = [
  ['display', '显示与字幕'],
  ['audio', '音频来源'],
  ['asr', '语音识别'],
  ['resources', '模型资源'],
  ['shortcuts', '快捷键与退出'],
  ['about', '关于']
]

const MODEL_STATES: readonly ModelState[] = ['missing', 'downloading', 'verifying', 'ready', 'error']
const MODEL_LABEL: Record<ModelState, string> = {
  missing: '未安装', downloading: '正在下载', verifying: '正在校验', ready: '已就绪', error: '安装失败'
}
const MODEL_DETAIL: Record<'core' | 'refinement', Record<ModelState, string>> = {
  core: {
    missing: '需要下载实时字幕模型与语音检测模型。', downloading: '正在下载字幕必需模型。',
    verifying: '正在校验并安装字幕必需模型。', ready: '实时字幕模型与语音检测模型已就绪。',
    error: '字幕必需模型未能完成安装，可以重试。'
  },
  refinement: {
    missing: '可选下载，用于生成精修稿。', downloading: '正在下载精修模型；取消后可以手动继续下载。',
    verifying: '正在校验并安装精修模型。', ready: '精修模型已就绪；开启精修后生效。',
    error: '精修模型未能完成安装，可以重新下载。'
  }
}
const CORE_RESOURCE_COPY = [
  ['x-asr-160ms', '字幕识别模型 · x-asr-160ms', '低占用中英双语实时识别，自带标点并用于保存和导出'],
  ['silero-vad', '语音检测模型 · silero-vad', '检测说话与停顿，为字幕分段']
] as const
const REFINEMENT_RESOURCE_COPY = [
  ['x-asr-offline', '字幕精修模型 · x-asr-offline', '再次识别语音，生成独立的精修稿']
] as const

const LOCAL_MODEL_DETAILS: Record<string, { packageName: string, specs: string }> = {
  'x-asr-160ms': {
    packageName: 'sherpa-onnx-x-asr-160ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05',
    specs: 'sherpa-onnx · Streaming Zipformer Transducer · 160ms 分块 · int8 · 16kHz · numThreads=1'
  },
  'silero-vad': {
    packageName: 'silero_vad.onnx',
    specs: 'Silero VAD · ONNX · 16kHz 端点检测'
  },
  'x-asr-offline': {
    packageName: 'sherpa-onnx-x-asr-zipformer-transducer-zh-en-punct-int8-2026-06-03',
    specs: 'sherpa-onnx · Offline Zipformer Transducer · int8 · 16kHz · numThreads=1'
  }
}

interface TitlebarAsrSummary {
  mode: 'local' | 'cloud' | 'fallback' | 'warning'
  live: boolean
  badge: string
  model: string
  meta: string
  tooltip: string
}

function buildTitlebarAsrSummary ({
  runtime,
  recognitionSettings,
  cfg,
  coreState
}: {
  runtime: Dict | null
  recognitionSettings: Dict | null
  cfg: Dict | null
  coreState: ModelState
}): TitlebarAsrSummary {
  const sessionActive = runtime?.sessionId != null
  const liveRec = runtime?.recognition
  if (sessionActive) {
    const phase = typeof runtime?.phase === 'string' ? runtime.phase : 'listening'
    const isLive = phase === 'listening' || phase === 'starting' || phase === 'recovering'
    const phaseMeta = phase === 'paused'
      ? '已暂停'
      : phase === 'starting'
        ? '启动中'
        : phase === 'stopping'
          ? '停止中'
          : phase === 'recovering'
            ? '恢复中'
            : phase === 'error'
              ? '会话异常'
              : '运行中'
    const fallbackLoading = runtime?.recognitionProgress?.phase === 'loading'
    const fallbackReplaying = runtime?.recognitionProgress?.phase === 'replaying'
    if (liveRec?.resultStatus === 'known') {
      if (liveRec.actualProvider === 'dashscope') {
        const model = liveRec.binding?.modelLabel || 'DashScope'
        const proto = liveRec.binding?.parameters?.protocol === 'realtime' ? 'Realtime' : 'Inference'
        return {
          mode: phase === 'error' ? 'warning' : (fallbackLoading ? 'fallback' : 'cloud'),
          live: isLive,
          badge: '云端 · 百炼',
          model,
          meta: fallbackLoading ? '切换本地中' : phaseMeta,
          tooltip: `当前会话正在运行云端识别（阿里云百炼 DashScope · ${proto}）：${model}。点击前往语音识别设置。`
        }
      }
      if (liveRec.actualProvider === 'nls') {
        const model = liveRec.binding?.modelLabel || '阿里云 NLS'
        return {
          mode: phase === 'error' ? 'warning' : (fallbackLoading ? 'fallback' : 'cloud'),
          live: isLive,
          badge: '云端 · NLS',
          model,
          meta: fallbackLoading ? '切换本地中' : phaseMeta,
          tooltip: `当前会话正在运行云端识别（阿里云 NLS 上海）：${model}。点击前往语音识别设置。`
        }
      }
      if (liveRec.fallbackCode != null) {
        return {
          mode: phase === 'error' ? 'warning' : 'fallback',
          live: isLive,
          badge: '本地 · 已降级',
          model: 'x-asr-160ms',
          meta: phase === 'error'
            ? '会话异常'
            : (phase === 'paused'
                ? '已暂停 · 原云端中断'
                : (fallbackReplaying ? '回放补齐中' : '原云端中断')),
          tooltip: `云端识别已降级至本地 ONNX 实时模型（${LOCAL_MODEL_DETAILS['x-asr-160ms'].packageName}）。点击前往语音识别设置。`
        }
      }
      const refined = runtime?.refinement?.refinementEnabled ??
        (cfg?.refinementEnabled === true && runtime?.capabilities?.canRefine === true)
      return {
        mode: phase === 'error' ? 'warning' : 'local',
        live: isLive,
        badge: '本地 ONNX',
        model: 'x-asr-160ms',
        meta: phase === 'error' ? '会话异常' : (refined ? `${phaseMeta} · 含精修` : phaseMeta),
        tooltip: `当前会话正在运行本地 ONNX 引擎：${LOCAL_MODEL_DETAILS['x-asr-160ms'].packageName}${refined ? ` + ${LOCAL_MODEL_DETAILS['x-asr-offline'].packageName}` : ''}。点击前往语音识别设置。`
      }
    }
    const refined = runtime?.refinement?.refinementEnabled ??
      (cfg?.refinementEnabled === true && runtime?.capabilities?.canRefine === true)
    return {
      mode: phase === 'error' ? 'warning' : 'local',
      live: isLive,
      badge: '本地 ONNX',
      model: 'x-asr-160ms',
      meta: phase === 'error' ? '会话异常' : (refined ? `${phaseMeta} · 含精修` : phaseMeta),
      tooltip: `当前会话正在运行本地 ONNX 引擎：${LOCAL_MODEL_DETAILS['x-asr-160ms'].packageName}${refined ? ` + ${LOCAL_MODEL_DETAILS['x-asr-offline'].packageName}` : ''}。点击前往语音识别设置。`
    }
  }

  if (recognitionSettings?.loadError) {
    return {
      mode: 'warning',
      live: false,
      badge: '识别异常',
      model: '设置需修复',
      meta: '',
      tooltip: '语音识别设置损坏或凭据清理未完成，点击前往语音识别设置修复。'
    }
  }

  if (recognitionSettings?.strategy === 'cloud-primary') {
    const provider = recognitionSettings.cloudProvider === 'nls' ? 'nls' : 'dashscope'
    if (provider === 'dashscope') {
      const model = recognitionSettings.dashscopeModel || 'paraformer-realtime-v2'
      const protocol = recognitionSettings.dashscopeProtocol === 'inference' || recognitionSettings.dashscopeProtocol === 'realtime'
        ? recognitionSettings.dashscopeProtocol
        : 'auto'
      const proto = resolveDashScopeProtocol(model, protocol) === 'realtime' ? 'Realtime' : 'Inference'
      const ready = Boolean(recognitionSettings.cloudDisclosureAccepted && recognitionSettings.dashscopeCredential?.present)
      return {
        mode: ready ? 'cloud' : 'warning',
        live: false,
        badge: '云端 · 百炼',
        model,
        meta: ready ? '' : '待配置',
        tooltip: `当前配置为云端识别（阿里云百炼 DashScope · ${proto}）：${model}${ready ? '' : '（尚未完成 API Key 或上传确认）'}。点击前往语音识别设置。`
      }
    }
    const model = recognitionSettings.modelLabel || '阿里云 NLS'
    const ready = Boolean(recognitionSettings.cloudDisclosureAccepted && recognitionSettings.appKey && recognitionSettings.credential?.present)
    return {
      mode: ready ? 'cloud' : 'warning',
      live: false,
      badge: '云端 · NLS',
      model,
      meta: ready ? '' : '待配置',
      tooltip: `当前配置为云端识别（阿里云 NLS 上海）：${model}${ready ? '' : '（尚未完成凭据配置）'}。点击前往语音识别设置。`
    }
  }

  const ready = coreState === 'ready'
  const meta = ready
    ? (cfg?.refinementEnabled === true ? '含精修' : '')
    : (coreState === 'downloading' || coreState === 'verifying'
        ? '准备中'
        : (coreState === 'error' ? '安装失败' : '未下载'))
  return {
    mode: ready ? 'local' : 'warning',
    live: false,
    badge: '本地 ONNX',
    model: 'x-asr-160ms',
    meta,
    tooltip: `当前配置为本地离线识别：${LOCAL_MODEL_DETAILS['x-asr-160ms'].packageName}${cfg?.refinementEnabled === true ? ` + ${LOCAL_MODEL_DETAILS['x-asr-offline'].packageName}` : ''}。点击前往语音识别设置。`
  }
}

function isSettingsSection (value: unknown): value is SettingsSection {
  return typeof value === 'string' && SETTINGS_SECTIONS.some(([id]) => id === value)
}

function modelState (value: unknown): ModelState {
  return MODEL_STATES.includes(value as ModelState) ? value as ModelState : 'missing'
}
function progress (value: unknown): number {
  const number = Number(value)
  return Number.isFinite(number) ? Math.max(0, Math.min(1, number)) : 0
}
function bytes (value: unknown): string {
  let amount = Number(value)
  if (!Number.isFinite(amount) || amount < 0) amount = 0
  const units = ['B', 'KiB', 'MiB', 'GiB']; let unit = 0
  while (amount >= 1024 && unit < units.length - 1) { amount /= 1024; unit += 1 }
  return `${amount.toFixed(unit === 0 || amount >= 100 ? 0 : 1)} ${units[unit]}`
}
function byteProgress (item: Dict): string { return `${bytes(item.downloadedBytes)} / ${bytes(item.totalBytes)}` }
function fallbackGroup (): Dict {
  return { state: 'missing', progress: 0, downloadedBytes: 0, totalBytes: 0, error: null, canInstall: false }
}
function safeModelErrorMessage (error: unknown): string {
  const code = error && typeof error === 'object' && typeof (error as Dict).code === 'string'
    ? String((error as Dict).code).toUpperCase() : ''
  if (/HASH|INTEGRITY|CHECKSUM|SIZE/.test(code)) return '资源校验未通过，请重新下载。'
  if (/NETWORK|DOWNLOAD|CONNECTION|HTTP/.test(code)) return '下载未完成，请检查网络后重试。'
  if (/ARCHIVE|EXTRACT|CONTENT/.test(code)) return '资源包无法安全安装，请重新下载。'
  if (/SESSION|ACTIVE|BUSY/.test(code)) return '请先停止当前字幕会话，再安装模型资源。'
  if (/ABORT|CANCEL|SHUTDOWN/.test(code)) return '安装已中断，下次可以继续下载。'
  return '模型资源未能完成安装，请重试。'
}

function Icon ({ name }: { name: string }): ReactElement {
  return <span className="button-icon" dangerouslySetInnerHTML={{ __html: Icons.iconMarkup(name) }} />
}

function BrandLogo ({ size = 20, className = 'tb-logo' }: { size?: number, className?: string }): ReactElement {
  return (
    <svg
      className={className}
      viewBox="0 0 64 64"
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
    >
      <rect x="2" y="2" width="60" height="60" rx="15" fill="#1B1C1E" />
      <rect x="2.75" y="2.75" width="58.5" height="58.5" rx="14.25" fill="none" stroke="#36383E" strokeWidth="1.5" />
      <rect x="25" y="10.5" width="14" height="21" rx="7" fill="#FFFFFF" />
      <path d="M 19 24.5 C 19 31.68 24.82 37.5 32 37.5 C 39.18 37.5 45 31.68 45 24.5" fill="none" stroke="#FFFFFF" strokeWidth="4" strokeLinecap="round" />
      <rect x="14.5" y="43.5" width="35" height="4.2" rx="2.1" fill="#A8C7FA" />
      <rect x="20.5" y="50.5" width="23" height="4" rx="2" fill="#5E97F6" />
    </svg>
  )
}

function RailIcon ({ id }: { id: RailPane }): ReactElement {
  if (id === 'meetings') {
    return (
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v9A2.5 2.5 0 0 1 17.5 17H9l-4.5 3.5V17A2.5 2.5 0 0 1 4 14.5z" />
        <path d="M8 8.5h8M8 12h5" />
      </svg>
    )
  }
  if (id === 'glossary') {
    return (
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M5 4.5A2.5 2.5 0 0 1 7.5 2H19v18H7.5A2.5 2.5 0 0 0 5 22z" />
        <path d="M5 17.5A2.5 2.5 0 0 1 7.5 15H19" />
        <path d="M9.5 7.5h6M9.5 11h4" />
      </svg>
    )
  }
  if (id === 'ai-mcp') {
    return (
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 3l1.9 4.8L19 9.7l-4.5 2.8 1.2 5-3.7-3.4-3.7 3.4 1.2-5L5 9.7l5.1-1.9z" />
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.08a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  )
}

function Segmented ({ name, value, options, disabled, onSelect }: {
  name: string, value: unknown, options: ReadonlyArray<readonly [string | number, string]>,
  disabled?: (value: string | number) => boolean, onSelect: (value: string | number) => void
}): ReactElement {
  return <div className="seg" data-seg={name}>{options.map(([item, label]) =>
    <button key={item} type="button" className={String(item) === String(value) ? 'on' : ''}
      data-val={item} disabled={disabled?.(item) === true} onClick={() => onSelect(item)}>{label}</button>)}</div>
}

function ResourceRow ({ item, title, hint }: { item: Dict, title: string, hint: string }): ReactElement {
  const state = modelState(item.state); const percent = Math.round(progress(item.progress) * 100)
  const detail = LOCAL_MODEL_DETAILS[item.id]
  return <div className="resource-row" data-resource-id={item.id} data-state={state}>
    <div className="resource-row-main">
      <div className="label">{title}</div>
      <div className="hint">{hint}</div>
      {detail && (
        <div className="resource-model-meta">
          <code className="resource-model-id">{detail.packageName}</code>
          <span className="hint resource-model-specs">{detail.specs}</span>
        </div>
      )}
    </div>
    <div className="resource-status"><span data-field="state">{state === 'downloading' || state === 'verifying' ? `${MODEL_LABEL[state]} · ${percent}%` : MODEL_LABEL[state]}</span>
      <span className="hint" data-field="bytes">{byteProgress(item)}</span></div>
  </div>
}

function ModelSummary ({ kind, group, children }: { kind: 'core' | 'refinement', group: Dict, children: ReactElement }): ReactElement {
  const state = modelState(group.state); const percent = Math.round(progress(group.progress) * 100)
  return <div className={`group m3-card model-summary${kind === 'refinement' ? ' refinement-summary' : ''}`}>
    <div className="row"><div><div className="label">{kind === 'core' ? '字幕必需模型' : '精修模型'}</div>
      <div className="hint model-state" id={kind === 'core' ? 'modelOverallState' : 'refinementOverallState'} aria-live="polite">{MODEL_DETAIL[kind][state]}</div></div>{children}</div>
    <div className="model-progress" id={kind === 'core' ? 'modelProgress' : 'refinementProgress'} role="progressbar"
      aria-label={kind === 'core' ? '模型资源总进度' : '精修模型进度'} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
      <span id={kind === 'core' ? 'modelProgressBar' : 'refinementProgressBar'} style={{ width: `${percent}%` }} /></div>
    <div className="model-progress-meta"><span id={kind === 'core' ? 'modelProgressText' : 'refinementProgressText'}>{percent}%</span>
      <span id={kind === 'core' ? 'modelBytes' : 'refinementBytes'}>{byteProgress(group)}</span></div>
    <p className="model-error" id={kind === 'core' ? 'modelError' : 'refinementError'} role="alert" hidden={group.error == null}>
      {group.error == null ? '' : safeModelErrorMessage(group.error)}</p>
  </div>
}

export function SettingsView (): ReactElement {
  const shell = window.shell
  if (!shell) throw new Error('settings preload bridge is missing')
  const [cfg, setCfg] = useState<Dict | null>(null)
  const [runtime, setRuntime] = useState<Dict | null>(null)
  const [models, setModels] = useState<Dict | null>(null)
  const [recognitionSettings, setRecognitionSettings] = useState<Dict | null>(null)
  const [railPane, setRailPane] = useState<RailPane>('meetings')
  const [aiMcpTab, setAiMcpTab] = useState<AiMcpTab>('llm')
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('display')
  const [targetMeetingSessionId, setTargetMeetingSessionId] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [presetPending, setPresetPending] = useState(false)
  const [sourcePending, setSourcePending] = useState(false)
  const [corePending, setCorePending] = useState(false)
  const [refinementPending, setRefinementPending] = useState(false)
  const [preferencePending, setPreferencePending] = useState(false)
  const queuedPatch = useRef<Dict>({})
  const patchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const reflectConfig = useCallback((next: Dict) => {
    setCfg(next)
    document.documentElement.dataset.theme = next.theme === 'auto' ? (next.systemDark ? 'dark' : 'light') : next.theme
    if (next.refinementPreferenceFallback === true) setNotice('精修模型缺失或损坏，已关闭精修。请重新下载模型后再开启。')
  }, [])
  const refreshConfig = useCallback(async () => { try { reflectConfig(await shell.getConfig()) } catch { /* keep last authority */ } }, [reflectConfig, shell])
  const refreshModels = useCallback(async () => {
    try { const next = await shell.getModelStatus(); if (next?.schemaVersion === 1) setModels(next) }
    catch { setNotice('无法读取模型资源状态，请稍后重试。') }
  }, [shell])
  const refreshRecognitionSettings = useCallback(async () => {
    if (typeof shell.getRecognitionSettings !== 'function') return
    try {
      const result = await shell.getRecognitionSettings()
      if (result?.ok && result.value) setRecognitionSettings(result.value)
      else if (result && result.ok === false) setRecognitionSettings({ loadError: result.code || 'NLS_SETTINGS_UNAVAILABLE' })
    } catch { /* keep last known summary */ }
  }, [shell])
  const savePatch = useCallback(async (patch: Dict): Promise<boolean> => {
    try {
      const result = await shell.setConfig(patch)
      if (!result?.ok) { setNotice(result?.message || '设置未保存'); await refreshConfig(); return false }
      setNotice(''); return true
    } catch { setNotice('设置未保存'); await refreshConfig(); return false }
  }, [refreshConfig, shell])
  const saveTogglePatch = useCallback(async (patch: Dict) => {
    setCfg((current) => current ? { ...current, ...patch } : current)
    await savePatch(patch)
  }, [savePatch])
  const flushPatch = useCallback(() => {
    if (patchTimer.current) clearTimeout(patchTimer.current)
    patchTimer.current = null; const patch = queuedPatch.current; queuedPatch.current = {}
    if (Object.keys(patch).length > 0) void savePatch(patch)
  }, [savePatch])
  const previewPatch = useCallback((patch: Dict) => {
    setCfg((current) => current ? { ...current, ...patch } : current)
    queuedPatch.current = { ...queuedPatch.current, ...patch }
    if (patchTimer.current) clearTimeout(patchTimer.current)
    patchTimer.current = setTimeout(flushPatch, 120)
  }, [flushPatch])

  const applyNavigationTarget = useCallback((next: unknown) => {
    if (typeof next === 'string') {
      if (next === 'meetings' || next === 'glossary' || next === 'ai-mcp' || next === 'settings') {
        setRailPane(next)
        return
      }
      if (next === 'llm' || next === 'mcp') {
        setRailPane('ai-mcp')
        setAiMcpTab(next)
        return
      }
      if (isSettingsSection(next)) {
        setRailPane('settings')
        setSettingsSection(next)
      }
      return
    }
    if (!next || typeof next !== 'object' || Array.isArray(next)) return
    const target = next as Dict
    const pane = target.pane
    if (pane === 'meetings') {
      setRailPane('meetings')
      if (Object.hasOwn(target, 'sessionId')) {
        const sid = target.sessionId
        setTargetMeetingSessionId(typeof sid === 'string' && sid.length > 0 ? sid : null)
      }
      return
    }
    if (pane === 'glossary') {
      setRailPane('glossary')
      return
    }
    if (pane === 'ai-mcp' || pane === 'llm' || pane === 'mcp') {
      setRailPane('ai-mcp')
      const tab = target.tab === 'llm' || target.tab === 'mcp'
        ? target.tab
        : (pane === 'mcp' ? 'mcp' : 'llm')
      setAiMcpTab(tab)
      return
    }
    if (pane === 'settings') {
      setRailPane('settings')
      if (isSettingsSection(target.section)) setSettingsSection(target.section)
      return
    }
    if (isSettingsSection(pane)) {
      setRailPane('settings')
      setSettingsSection(pane)
    }
  }, [])

  useEffect(() => {
    if (!cfg) return
    document.documentElement.dataset.theme = cfg.theme === 'auto'
      ? (cfg.systemDark ? 'dark' : 'light')
      : cfg.theme
  }, [cfg?.systemDark, cfg?.theme])

  useEffect(() => {
    const disposers = [
      shell.onConfig(reflectConfig),
      shell.onSnapshot((next: Dict) => setRuntime((current) => !current || next.revision >= current.revision ? next : current)),
      shell.onModelStatus((next: Dict) => { if (next?.schemaVersion === 1) setModels(next) }),
      shell.onNavigate(applyNavigationTarget)
    ]
    void Promise.all([
      refreshConfig(),
      shell.getSnapshot().then(setRuntime).catch(() => {}),
      refreshModels(),
      refreshRecognitionSettings()
    ])
    const beforeUnload = () => flushPatch()
    window.addEventListener('beforeunload', beforeUnload)
    return () => {
      window.removeEventListener('beforeunload', beforeUnload)
      flushPatch()
      disposers.forEach((dispose) => { if (typeof dispose === 'function') dispose() })
    }
  }, [applyNavigationTarget, flushPatch, reflectConfig, refreshConfig, refreshModels, refreshRecognitionSettings, shell])

  const core = models?.core ?? fallbackGroup(); const refinement = models?.refinement ?? fallbackGroup()
  const sessionActive = runtime?.sessionId != null; const runtimeKnown = runtime !== null
  const coreBusy = ['downloading', 'verifying'].includes(core.state); const refinementBusy = ['downloading', 'verifying'].includes(refinement.state)
  const anyBusy = coreBusy || refinementBusy
  const resources = useMemo(() => new Map((models?.resources ?? []).map((item: Dict) => [item.id, item])), [models])
  const resource = (id: string): Dict => resources.get(id) ?? { id, ...fallbackGroup() }
  const profiles: string[] = runtime?.capabilities?.availableProfiles ?? []
  const limitation = runtime?.capabilities?.limitations?.find((item: Dict) => item.capability === 'start')
  const asrNote = profiles.length === 0 ? (limitation?.message ?? '当前没有可用识别档位。') : '仅已下载模型对应的识别档位可用。'
  const preferenceText = cfg == null ? '正在读取精修设置。' : cfg.refinementEnabled === true
    ? '已开启，从下次会话生效；当前会话不变。' : refinement.state === 'ready'
      ? '模型已就绪，可以开启精修；从下次会话生效。' : '默认关闭；请先下载精修模型，再开启精修。'

  const choosePreset = async (preset: string, sourceChange = false) => {
    sourceChange ? setSourcePending(true) : setPresetPending(true); setNotice(sourceChange ? '正在切换监听模式…' : '正在保存场景…')
    try { const result = await shell.selectPreset(preset); if (!result?.ok) { setNotice(result?.message || '设置未保存'); await refreshConfig() } else setNotice('') }
    catch { setNotice(sourceChange ? '监听模式未保存' : '场景未保存'); await refreshConfig() }
    finally { sourceChange ? setSourcePending(false) : setPresetPending(false) }
  }
  const install = async (kind: 'core' | 'refinement') => {
    kind === 'core' ? setCorePending(true) : setRefinementPending(true)
    try {
      const result = kind === 'core' ? await shell.installModelResources() : await shell.installRefinementModel()
      const returned = result?.schemaVersion === 1 ? result : result?.value?.schemaVersion === 1 ? result.value : null
      if (returned) setModels(returned)
      if (result?.ok === false) setNotice(kind === 'core' ? '安装请求未能完成，请稍后重试。' : (result?.error?.message || '精修模型下载请求未能完成。'))
    } catch { setNotice(kind === 'core' ? '安装请求未能完成，请稍后重试。' : '精修模型下载请求未能完成，请稍后重试。') }
    finally { await refreshModels(); kind === 'core' ? setCorePending(false) : setRefinementPending(false) }
  }
  const cancelRefinement = async () => {
    setRefinementPending(true)
    try { const result = await shell.cancelModelInstall(); setNotice(result?.ok ? '已取消下载；需要时可点击“继续下载”。' : (result?.error?.message || '取消下载请求未能完成。')) }
    catch { setNotice('取消下载请求未能完成。') } finally { await refreshModels(); setRefinementPending(false) }
  }
  const setPreference = async (enabled: boolean) => {
    setPreferencePending(true)
    try { const result = await shell.setRefinementPreference(enabled); if (!result?.ok) { setNotice(result?.error?.message || '精修设置未保存。'); await refreshConfig() } else { reflectConfig(result.value); setNotice('') } }
    catch { setNotice('精修设置未保存。'); await refreshConfig() } finally { setPreferencePending(false) }
  }

  const coreDisabled = !runtimeKnown || corePending || sessionActive || anyBusy || core.state === 'ready' || models?.canInstall !== true
  const refinementDisabled = !runtimeKnown || refinementPending || sessionActive || anyBusy || refinement.state === 'ready' || models?.canInstallRefinement !== true
  const installLabel = (kind: 'core' | 'refinement'): string => {
    const group = kind === 'core' ? core : refinement; const pending = kind === 'core' ? corePending : refinementPending
    if (!runtimeKnown) return '正在读取'; if (sessionActive && !['downloading', 'verifying', 'ready'].includes(group.state)) return '请先停止会话'
    if (pending || ['downloading', 'verifying'].includes(group.state)) return group.state === 'verifying' ? '正在校验' : '正在下载'
    if (group.state === 'ready') return '已就绪'; if (group.state === 'error') return kind === 'core' ? '重试下载' : '重新下载'
    if (kind === 'refinement' && group.downloadedBytes > 0) return '继续下载'
    return kind === 'core' ? '下载核心模型' : '下载精修模型'
  }

  const activeSource = cfg?.mic === true && cfg?.loopback === true
    ? 'dual'
    : (cfg?.mic === true ? 'mic' : (cfg?.loopback === true ? 'loopback' : null))
  const asrCard = buildTitlebarAsrSummary({
    runtime,
    recognitionSettings,
    cfg,
    coreState: modelState(core.state)
  })

  return <div className="settings-app m3-workspace">
    <header className="titlebar m3-titlebar">
      <div className="tb-leading">
        <div className="tb-brand">
          <BrandLogo size={20} className="tb-logo" />
          <span className="tb-title">Speech-Agent</span>
        </div>
        <button
          type="button"
          className="tb-asr-card"
          id="titlebarAsrCard"
          data-mode={asrCard.mode}
          data-live={asrCard.live ? 'true' : 'false'}
          title={asrCard.tooltip}
          aria-label={`当前识别模型：${asrCard.badge} ${asrCard.model}${asrCard.meta ? `（${asrCard.meta}）` : ''}，点击打开语音识别设置`}
          onClick={() => {
            setRailPane('settings')
            setSettingsSection('asr')
          }}
        >
          <span className="tb-asr-badge">{asrCard.badge}</span>
          <span className="tb-asr-model">{asrCard.model}</span>
          {asrCard.meta && <span className="tb-asr-meta">{asrCard.meta}</span>}
        </button>
      </div>
      <div className="settings-status" id="settingsStatus" role="status" aria-live="polite">{notice}</div>
      <button type="button" className="tb-close" id="close" title="关闭窗口" aria-label="关闭窗口" onClick={() => shell.closeSettings()}>
        <Icon name="close" />
      </button>
    </header>

    <section className="onboarding" id="onboarding" hidden={cfg === null || cfg.onboardingCompleted === true} aria-labelledby="onboardingTitle">
      <div className="onboarding-panel m3-onboarding-card">
        <p className="onboarding-step">首次使用</p>
        <h1 id="onboardingTitle">你主要想听哪一种声音？</h1>
        <p className="sub">先选一个起点，之后随时可以在「设置 → 音频来源」中调整。</p>
        <div className="preset-grid">
          <button type="button" className="preset-card" data-preset="dual" disabled={presetPending} onClick={() => void choosePreset('dual')}>
            <strong>会议双路</strong>
            <span>同时识别系统音频（对方）与麦克风（我），建议佩戴耳机防回声。</span>
          </button>
          <button type="button" className="preset-card" data-preset="meeting" disabled={presetPending} onClick={() => void choosePreset('meeting')}>
            <strong>系统音频</strong>
            <span>默认监听扬声器输出，适合线上会议、网课与视频字幕。</span>
          </button>
          <button type="button" className="preset-card" data-preset="dictation" disabled={presetPending} onClick={() => void choosePreset('dictation')}>
            <strong>个人听写</strong>
            <span>默认监听麦克风输入，适合口述记录与语音整理。</span>
          </button>
        </div>
        <p className="onboarding-note">选完后再下载语音模型即可开始使用。</p>
      </div>
    </section>

    <div className="layout m3-shell">
      <nav className="m3-rail" aria-label="主工作台导航">
        {RAIL_ITEMS.map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={`m3-rail-item${railPane === id ? ' active' : ''}`}
            data-rail={id}
            aria-current={railPane === id ? 'page' : undefined}
            onClick={() => setRailPane(id)}
          >
            <span className="m3-rail-pill">
              <RailIcon id={id} />
            </span>
            <span className="m3-rail-label">{label}</span>
          </button>
        ))}
      </nav>

      <main className={`content m3-main${railPane === 'meetings' ? ' is-meetings' : ''}`}>
        {railPane === 'meetings' && (
          <section className="pane active meetings-host" data-pane="meetings">
            <MeetingsPane
              shell={shell}
              activePane
              initialSessionId={targetMeetingSessionId}
              onClearInitialSession={() => setTargetMeetingSessionId(null)}
              runtime={runtime}
              showSpeakerLabels={cfg?.showSpeakerLabels !== false}
              onNavigatePane={applyNavigationTarget}
            />
          </section>
        )}

        {railPane === 'glossary' && (
          <div className="m3-subview-container">
            <section className="pane active" data-pane="glossary">
              <GlossaryPane shell={shell} />
            </section>
          </div>
        )}

        {railPane === 'ai-mcp' && (
          <div className="m3-subview-container m3-subview-wide">
            <div className="m3-subview-header">
              <h1>AI 与 MCP</h1>
              <div className="m3-segmented-tabs" role="tablist" aria-label="AI 与 MCP 子页面">
                {AI_MCP_TABS.map(([tab, label]) => (
                  <button
                    key={tab}
                    type="button"
                    role="tab"
                    data-aimcp-tab={tab}
                    aria-selected={aiMcpTab === tab}
                    className={`m3-seg-tab${aiMcpTab === tab ? ' active' : ''}`}
                    onClick={() => setAiMcpTab(tab)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            {aiMcpTab === 'llm' && (
              <section className="pane active" data-pane="llm">
                <LlmSettingsPane shell={shell} />
              </section>
            )}
            {aiMcpTab === 'mcp' && (
              <section className="pane active" data-pane="mcp">
                <McpSettingsPane shell={shell} />
              </section>
            )}
          </div>
        )}

        {railPane === 'settings' && (
          <div className="m3-subview-container">
            <nav className="m3-category-tabs" aria-label="设置类别">
              {SETTINGS_SECTIONS.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={`nav-item m3-cat-tab${settingsSection === id ? ' active' : ''}`}
                  data-pane={id}
                  aria-current={settingsSection === id ? 'page' : undefined}
                  onClick={() => setSettingsSection(id)}
                >
                  {label}
                </button>
              ))}
            </nav>

            {settingsSection === 'display' && (
              <section className="pane active" data-pane="display">
                <h1>显示与字幕</h1>
                <p className="sub">调整字幕条、实时字幕窗与会议阅读流的外观，改动实时生效。</p>
                <div className="group m3-card">
                  <div className="row">
                    <div>
                      <div className="label">显示说话人标识（我 / 对方）</div>
                      <div className="hint">在悬浮字幕条、极简实时字幕窗与会议记录中显示说话人标签，不修改本地存储原文。</div>
                    </div>
                    <label className="switch">
                      <input
                        id="showSpeakerLabelsToggle"
                        type="checkbox"
                        checked={cfg?.showSpeakerLabels !== false}
                        disabled={cfg == null}
                        aria-label="显示说话人标识（我 / 对方）"
                        onChange={(event) => void saveTogglePatch({ showSpeakerLabels: event.currentTarget.checked })}
                      />
                      <span>{cfg?.showSpeakerLabels !== false ? '已开启' : '已关闭'}</span>
                    </label>
                  </div>
                  <div className="row">
                    <div className="label">字号</div>
                    <Segmented name="fontsize" value={cfg?.fontSize} options={[[24, '小'], [30, '中'], [38, '大']]} onSelect={(value) => previewPatch({ fontSize: Number(value) })} />
                  </div>
                  <div className="row">
                    <div className="label">主题</div>
                    <Segmented name="theme" value={cfg?.theme} options={[['light', '浅色'], ['auto', '自动'], ['dark', '深色']]} onSelect={(value) => previewPatch({ theme: value })} />
                  </div>
                  <div className="row">
                    <div className="label">字幕背景不透明度 <span className="hint" id="opacityVal">{Number(cfg?.opacity ?? .86).toFixed(2)}</span></div>
                    <input type="range" id="opacity" min="0" max="1" step="0.01" value={cfg?.opacity ?? .86} aria-label="字幕背景不透明度" onChange={(event) => previewPatch({ opacity: Number(event.currentTarget.value) })} />
                  </div>
                  <div className="row">
                    <div className="label">工具条背景不透明度 <span className="hint" id="toolbarOpacityVal">{Number(cfg?.toolbarOpacity ?? .82).toFixed(2)}</span></div>
                    <input type="range" id="toolbarOpacity" min="0" max="1" step="0.01" value={cfg?.toolbarOpacity ?? .82} aria-label="工具条背景不透明度" onChange={(event) => previewPatch({ toolbarOpacity: Number(event.currentTarget.value) })} />
                  </div>
                  <div className="row">
                    <div className="label">字幕背景颜色 <span className="hint" id="barColorVal">{cfg?.barColor || '跟随主题'}</span></div>
                    <div className="field">
                      <input type="color" id="barColor" value={cfg?.barColor || '#0e202c'} aria-label="字幕背景颜色" onChange={(event) => previewPatch({ barColor: event.currentTarget.value })} />
                      <button type="button" className="link-btn" id="barColorReset" disabled={!cfg?.barColor} onClick={() => previewPatch({ barColor: null })}>跟随主题</button>
                    </div>
                  </div>
                  <div className="row">
                    <div className="label">字幕文字颜色 <span className="hint" id="captionTextColorVal">{cfg?.captionTextColor || '默认白'}</span></div>
                    <div className="field">
                      <input type="color" id="captionTextColor" value={cfg?.captionTextColor || '#ffffff'} aria-label="字幕文字颜色" onChange={(event) => previewPatch({ captionTextColor: event.currentTarget.value })} />
                      <button type="button" className="link-btn" id="captionTextColorReset" disabled={!cfg?.captionTextColor} onClick={() => previewPatch({ captionTextColor: null })}>还原默认</button>
                    </div>
                  </div>
                  <div className="row">
                    <div className="label">圆角 <span className="hint" id="radiusVal">{cfg?.radius ?? 10} px</span></div>
                    <input type="range" id="radius" min="6" max="16" step="1" value={cfg?.radius ?? 10} aria-label="字幕圆角" onChange={(event) => previewPatch({ radius: Number(event.currentTarget.value) })} />
                  </div>
                </div>
                <p className="note">字幕文字颜色不随浅色/深色主题变化，建议选择与背景对比清晰的配色。</p>
              </section>
            )}

            {settingsSection === 'audio' && (
              <section className="pane active" data-pane="audio">
                <h1>音频来源</h1>
                <p className="sub">选择监听模式与音频设备，支持试音检测。</p>
                <div className="group m3-card">
                  <div className="row">
                    <div>
                      <div className="label">监听模式</div>
                      <div className="hint source-hint">监听中不可切换，请先停止当前会话。</div>
                    </div>
                    <div className="seg source-choice" id="audioSourceChoice" role="radiogroup" aria-label="监听模式">
                      {([
                        ['dual', 'dual', '会议双路'],
                        ['loopback', 'meeting', '系统音频'],
                        ['mic', 'dictation', '麦克风']
                      ] as const).map(([source, preset, label]) => (
                        <button
                          key={source}
                          type="button"
                          data-source={source}
                          data-preset={preset}
                          role="radio"
                          aria-checked={activeSource === source}
                          className={activeSource === source ? 'on' : ''}
                          disabled={sessionActive || sourcePending}
                          onClick={() => void choosePreset(preset, true)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
                <AudioDevicePane shell={shell} activePane selectedKind={activeSource} sessionActive={sessionActive} runtime={runtime} sourcePending={sourcePending} />
                <p className="note">会议双路同时采集对方与自己的声音（建议佩戴耳机防回声）；系统音频采集播放声音，麦克风采集语音输入。</p>
              </section>
            )}

            {settingsSection === 'asr' && (
              <section className="pane active" data-pane="asr">
                <h1>语音识别</h1>
                <p className="sub">查看本地 ONNX 引擎与云端模型真实参数，修改后从下次会话生效。</p>
                <RecognitionSettingsPane shell={shell} active={sessionActive} onSettingsChange={setRecognitionSettings} />
                <div className="group m3-card">
                  <div className="row">
                    <div>
                      <div className="label">本地离线识别引擎（ONNX Runtime · sherpa-onnx）</div>
                      <div className="hint">流式分块识别架构，CPU 推理不唤醒独显，断网或云端降级时自动接管。</div>
                    </div>
                  </div>
                  <div className="asr-spec-card" aria-label="本地 ONNX 模型明细">
                    <div className="asr-spec-row">
                      <span className="asr-spec-key">实时模型</span>
                      <code className="asr-spec-code">{LOCAL_MODEL_DETAILS['x-asr-160ms'].packageName}</code>
                    </div>
                    <div className="asr-spec-row">
                      <span className="asr-spec-key">端点检测</span>
                      <code className="asr-spec-code">{LOCAL_MODEL_DETAILS['silero-vad'].packageName}</code>
                    </div>
                    <div className="asr-spec-row">
                      <span className="asr-spec-key">离线精修</span>
                      <code className="asr-spec-code">
                        {LOCAL_MODEL_DETAILS['x-asr-offline'].packageName}
                        {cfg?.refinementEnabled === true ? '（已启用）' : '（未启用）'}
                      </code>
                    </div>
                    <div className="asr-spec-row">
                      <span className="asr-spec-key">推理参数</span>
                      <code className="asr-spec-code">{LOCAL_MODEL_DETAILS['x-asr-160ms'].specs}</code>
                    </div>
                  </div>
                  <div className="row">
                    <div className="label">本地识别档位</div>
                    <Segmented name="latency" value={cfg?.latency} options={[[160, '极速'], [480, '均衡'], [960, '精准']]} disabled={(value) => !profiles.includes(({ 160: 'fast', 480: 'balanced', 960: 'accurate' } as Dict)[value])} onSelect={(value) => void savePatch({ latency: Number(value) })} />
                  </div>
                </div>
                <p className="note" id="asrNote">{asrNote}</p>
              </section>
            )}

            {settingsSection === 'resources' && (
              <section className="pane active" data-pane="resources">
                <h1>模型资源</h1>
                <p className="sub">先下载字幕必需模型。需要精修时，再下载精修模型。</p>
                <ModelSummary kind="core" group={core}>
                  <button type="button" className="primary-btn" id="modelInstallButton" disabled={coreDisabled} aria-busy={corePending || coreBusy} onClick={() => void install('core')}>{installLabel('core')}</button>
                </ModelSummary>
                <div className="resource-list m3-card" aria-label="核心字幕模型资源明细">
                  {CORE_RESOURCE_COPY.map(([id, title, hint]) => <ResourceRow key={id} item={resource(id)} title={title} hint={hint} />)}
                </div>
                <ModelSummary kind="refinement" group={refinement}>
                  <div className="resource-actions">
                    <button type="button" className="secondary-btn" id="refinementCancelButton" hidden={!refinementBusy} disabled={sessionActive || models?.canCancelInstall !== true} onClick={() => void cancelRefinement()}>取消下载</button>
                    <button type="button" className="primary-btn" id="refinementInstallButton" disabled={refinementDisabled} aria-busy={refinementPending || refinementBusy} onClick={() => void install('refinement')}>{installLabel('refinement')}</button>
                  </div>
                </ModelSummary>
                <div className="resource-list m3-card" aria-label="精修模型明细">
                  {REFINEMENT_RESOURCE_COPY.map(([id, title, hint]) => <ResourceRow key={id} item={resource(id)} title={title} hint={hint} />)}
                </div>
                <div className="group m3-card refinement-preference">
                  <div className="row">
                    <div>
                      <div className="label">启用字幕精修</div>
                      <div className="hint" id="refinementPreferenceState">{preferenceText}</div>
                    </div>
                    <label className="switch">
                      <input id="refinementPreferenceToggle" type="checkbox" checked={cfg?.refinementEnabled === true} disabled={cfg == null || refinementBusy || preferencePending} aria-describedby="refinementPreferenceState" onChange={(event) => void setPreference(event.currentTarget.checked)} />
                      <span>启用</span>
                    </label>
                  </div>
                </div>
                <p className="note">本地模型仅用于离线字幕识别。精修模型按需下载并支持断点续传，下载后手动开启即可在下一次会话生效。</p>
              </section>
            )}

            {settingsSection === 'shortcuts' && (
              <section className="pane active" data-pane="shortcuts">
                <CaptionLockShortcutPane shell={shell} config={cfg} onConfigRefresh={refreshConfig} />
              </section>
            )}

            {settingsSection === 'about' && (
              <section className="pane active" data-pane="about">
                <h1>关于</h1>
                <div className="about-brand">
                  <BrandLogo size={40} className="about-logo" />
                  <div>
                    <div className="about-brand-name">Speech-Agent</div>
                    <p className="sub about-brand-version">v0.1.0</p>
                  </div>
                </div>
                <div className="group m3-card">
                  <div className="row">
                    <div>
                      <div className="label">本地实时字幕与会议工作台</div>
                      <div className="hint">字幕采集、显示、持久化与导出完全在本机独立运行；AI 会议纪要与本机只读字幕 MCP 为可选后置增强能力。</div>
                    </div>
                  </div>
                </div>
              </section>
            )}
          </div>
        )}
      </main>
    </div>
  </div>
}
