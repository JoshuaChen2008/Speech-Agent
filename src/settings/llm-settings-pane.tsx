import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import {
  LLM_AUTO_REFRESH_OPTIONS,
  LLM_PROVIDER_PRESETS,
  getLlmProviderPreset,
  normalizeBaseUrl
} from '../contracts/llm-config.js'

type Dict = Record<string, any>

export interface LlmProfilePublic {
  id: string
  label: string
  presetId: string
  baseUrl: string
  modelId: string
  createdAt: number
  updatedAt: number
  hasApiKey: boolean
  apiKeyScope: 'absent' | 'session_only' | 'persistent'
}

export interface LlmPreferences {
  autoSummarizeOnStop: boolean
  autoRefreshMinutes: 0 | 3 | 5 | 10
  useGlossary: boolean
}

export interface LlmPublicState {
  schemaVersion: number
  activeProfileId: string | null
  profiles: LlmProfilePublic[]
  preferences: LlmPreferences
}

export interface LlmShellBridge {
  getLlmState: () => Promise<any>
  saveLlmProfile: (input: any) => Promise<any>
  deleteLlmProfile: (profileId: string) => Promise<any>
  setActiveLlmProfile: (profileId: string | null) => Promise<any>
  setLlmApiKey: (profileId: string, apiKey: string) => Promise<any>
  clearLlmApiKey: (profileId: string) => Promise<any>
  updateLlmPreferences: (patch: Partial<LlmPreferences>) => Promise<any>
  fetchLlmModels: (profileId: string) => Promise<any>
  testLlmConnection: (profileId: string) => Promise<any>
}

interface DraftForm {
  id: string | null
  presetId: string
  label: string
  baseUrl: string
  modelId: string
}

interface NoticeState {
  tone: 'status' | 'error'
  message: string
}

interface ConnectionResult {
  ok: boolean
  message: string
}

const PRESET_SHORT_LABELS: Record<string, string> = {
  deepseek: 'DeepSeek',
  openai: 'OpenAI',
  dashscope: '通义千问',
  siliconflow: '硅基流动',
  custom: '自定义'
}

const DEFAULT_PREFERENCES: LlmPreferences = {
  autoSummarizeOnStop: true,
  autoRefreshMinutes: 0,
  useGlossary: true
}

function defaultDraft (presetId = 'deepseek'): DraftForm {
  const preset = getLlmProviderPreset(presetId)
  return {
    id: null,
    presetId: preset ? preset.id : 'custom',
    label: preset && preset.id !== 'custom' ? preset.label : '',
    baseUrl: preset ? preset.baseUrl : '',
    modelId: preset ? preset.defaultModel : ''
  }
}

function draftFromProfile (profile: LlmProfilePublic): DraftForm {
  return {
    id: profile.id,
    presetId: profile.presetId || 'custom',
    label: profile.label || '',
    baseUrl: profile.baseUrl || '',
    modelId: profile.modelId || ''
  }
}

function unwrapResponse (response: any): { ok: true, value: any } | { ok: false, message: string } {
  if (response && typeof response === 'object' && 'ok' in response) {
    if (response.ok === true) {
      return { ok: true, value: 'value' in response ? response.value : response }
    }
    const message = typeof response?.error?.message === 'string' && response.error.message
      ? response.error.message
      : typeof response?.message === 'string' && response.message
        ? response.message
        : '操作未能完成，请稍后重试。'
    return { ok: false, message }
  }
  return { ok: true, value: response }
}

function keyBadgeText (profile: LlmProfilePublic | null): string {
  if (!profile) return '保存配置后可单独保存密钥，或在上方输入框中一并保存。'
  if (!profile.hasApiKey) return '未保存密钥（API 密钥仅写入 Windows DPAPI 凭据库，不落盘明文）。'
  if (profile.apiKeyScope === 'persistent') return '已通过 Windows DPAPI 加密保存（••••••••）'
  return '已保存密钥（仅本次会话有效 · ••••••••）'
}

export function LlmSettingsPane ({ shell }: { shell: LlmShellBridge | Dict }): ReactElement {
  const [state, setState] = useState<LlmPublicState | null>(null)
  const [creatingNew, setCreatingNew] = useState(false)
  const [draft, setDraft] = useState<DraftForm>(() => defaultDraft('deepseek'))
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [fetchingModels, setFetchingModels] = useState(false)
  const [testingConnection, setTestingConnection] = useState(false)
  const [remoteModels, setRemoteModels] = useState<string[]>([])
  const [notice, setNotice] = useState<NoticeState | null>(null)
  const [testResult, setTestResult] = useState<ConnectionResult | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const mountedRef = useRef(true)

  const syncEditorFromState = useCallback((nextState: LlmPublicState, preferNew = false) => {
    const profiles = Array.isArray(nextState.profiles) ? nextState.profiles : []
    if (preferNew || profiles.length === 0) {
      setCreatingNew(profiles.length > 0 && preferNew)
      setDraft(defaultDraft('deepseek'))
      return
    }
    const active = profiles.find((item) => item.id === nextState.activeProfileId) || profiles[0]
    setCreatingNew(false)
    setDraft(draftFromProfile(active))
  }, [])

  const loadState = useCallback(async (keepForm = false) => {
    if (typeof shell?.getLlmState !== 'function') {
      if (mountedRef.current) setUnavailable(true)
      return
    }
    try {
      const unwrapped = unwrapResponse(await shell.getLlmState())
      if (!mountedRef.current) return
      if (!unwrapped.ok || !unwrapped.value) {
        setUnavailable(true)
        return
      }
      const next = unwrapped.value as LlmPublicState
      setState(next)
      setUnavailable(false)
      if (!keepForm) {
        syncEditorFromState(next, false)
      }
    } catch {
      if (mountedRef.current) setUnavailable(true)
    }
  }, [shell, syncEditorFromState])

  useEffect(() => {
    mountedRef.current = true
    void loadState(false)
    return () => {
      mountedRef.current = false
    }
  }, [loadState])

  const profiles = state?.profiles ?? []
  const activeProfile = profiles.find((item) => item.id === state?.activeProfileId) ?? null
  const editingProfile = creatingNew
    ? null
    : (profiles.find((item) => item.id === draft.id) ?? activeProfile ?? null)
  const preferences: LlmPreferences = state?.preferences ?? DEFAULT_PREFERENCES

  const isDirty = editingProfile !== null && (
    draft.label.trim() !== editingProfile.label ||
    draft.presetId !== editingProfile.presetId ||
    draft.baseUrl.trim() !== editingProfile.baseUrl ||
    draft.modelId.trim() !== editingProfile.modelId
  )

  const applyPreset = (presetId: string) => {
    const preset = getLlmProviderPreset(presetId)
    if (!preset) return
    const builtInLabels = new Set<string>(LLM_PROVIDER_PRESETS.map((item) => item.label))
    const builtInUrls = new Set<string>(LLM_PROVIDER_PRESETS.map((item) => item.baseUrl).filter(Boolean))
    setNotice(null)
    setTestResult(null)
    setRemoteModels([])
    setDraft((prev) => {
      if (preset.id === 'custom') {
        return {
          ...prev,
          presetId: 'custom',
          label: builtInLabels.has(prev.label) ? '' : prev.label,
          baseUrl: builtInUrls.has(prev.baseUrl) ? '' : prev.baseUrl,
          modelId: builtInUrls.has(prev.baseUrl) ? '' : prev.modelId
        }
      }
      return {
        ...prev,
        presetId: preset.id,
        label: !prev.label.trim() || builtInLabels.has(prev.label) ? preset.label : prev.label,
        baseUrl: preset.baseUrl,
        modelId: preset.defaultModel
      }
    })
  }

  const handleSelectActiveProfile = async (nextId: string) => {
    if (busy || typeof shell?.setActiveLlmProfile !== 'function') return
    setBusy(true)
    setNotice(null)
    setTestResult(null)
    setRemoteModels([])
    setApiKeyInput('')
    try {
      const unwrapped = unwrapResponse(await shell.setActiveLlmProfile(nextId || null))
      if (!mountedRef.current) return
      if (!unwrapped.ok) {
        setNotice({ tone: 'error', message: unwrapped.message })
        return
      }
      const next = unwrapped.value as LlmPublicState
      setState(next)
      syncEditorFromState(next, false)
    } catch {
      if (mountedRef.current) setNotice({ tone: 'error', message: '切换当前配置失败，请重试。' })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleStartCreate = () => {
    setCreatingNew(true)
    setDraft(defaultDraft('deepseek'))
    setApiKeyInput('')
    setRemoteModels([])
    setTestResult(null)
    setNotice(null)
  }

  const handleCancelCreate = () => {
    if (!state) return
    setApiKeyInput('')
    setRemoteModels([])
    setTestResult(null)
    setNotice(null)
    syncEditorFromState(state, false)
  }

  const handleDeleteCurrent = async () => {
    const targetId = editingProfile?.id || state?.activeProfileId
    if (!targetId || busy || typeof shell?.deleteLlmProfile !== 'function') return
    setBusy(true)
    setNotice(null)
    setTestResult(null)
    setRemoteModels([])
    setApiKeyInput('')
    try {
      const unwrapped = unwrapResponse(await shell.deleteLlmProfile(targetId))
      if (!mountedRef.current) return
      if (!unwrapped.ok) {
        setNotice({ tone: 'error', message: unwrapped.message })
        return
      }
      const next = unwrapped.value as LlmPublicState
      setState(next)
      syncEditorFromState(next, false)
      setNotice({ tone: 'status', message: '已删除模型配置及其关联密钥。' })
    } catch {
      if (mountedRef.current) setNotice({ tone: 'error', message: '删除模型配置失败，请重试。' })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleSaveProfile = async () => {
    if (busy || typeof shell?.saveLlmProfile !== 'function') return
    if (!draft.label.trim()) {
      setNotice({ tone: 'error', message: '请填写配置名称。' })
      return
    }
    let normalizedUrl: string
    try {
      normalizedUrl = normalizeBaseUrl(draft.baseUrl)
    } catch {
      setNotice({ tone: 'error', message: 'API 地址无效，仅支持 HTTPS 或本机 localhost / 127.0.0.1。' })
      return
    }
    if (!draft.modelId.trim()) {
      setNotice({ tone: 'error', message: '请填写模型 ID。' })
      return
    }

    const previousIds = new Set(profiles.map((item) => item.id))
    const trimmedKey = apiKeyInput.trim()
    const payload: Dict = {
      ...(editingProfile ? { id: editingProfile.id } : {}),
      label: draft.label.trim(),
      presetId: draft.presetId,
      baseUrl: normalizedUrl,
      modelId: draft.modelId.trim()
    }
    if (trimmedKey) {
      payload.apiKey = trimmedKey
    }

    setBusy(true)
    setNotice(null)
    setTestResult(null)
    try {
      const unwrapped = unwrapResponse(await shell.saveLlmProfile(payload))
      if (!mountedRef.current) return
      if (!unwrapped.ok) {
        setNotice({ tone: 'error', message: unwrapped.message })
        return
      }
      let next = unwrapped.value as LlmPublicState
      if (!editingProfile && typeof shell?.setActiveLlmProfile === 'function') {
        const created = next.profiles.find((item) => !previousIds.has(item.id))
        if (created && next.activeProfileId !== created.id) {
          const activated = unwrapResponse(await shell.setActiveLlmProfile(created.id))
          if (mountedRef.current && activated.ok && activated.value) {
            next = activated.value as LlmPublicState
          }
        }
      }
      if (!mountedRef.current) return
      setState(next)
      setApiKeyInput('')
      syncEditorFromState(next, false)
      setNotice({ tone: 'status', message: '模型配置已保存。' })
    } catch {
      if (mountedRef.current) setNotice({ tone: 'error', message: '保存模型配置失败，请重试。' })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleSaveApiKey = async () => {
    if (!editingProfile || busy || typeof shell?.setLlmApiKey !== 'function') return
    const trimmed = apiKeyInput.trim()
    if (!trimmed) {
      setNotice({ tone: 'error', message: '请输入有效的 API 密钥。' })
      return
    }
    setBusy(true)
    setNotice(null)
    setTestResult(null)
    try {
      const unwrapped = unwrapResponse(await shell.setLlmApiKey(editingProfile.id, trimmed))
      if (!mountedRef.current) return
      if (!unwrapped.ok) {
        setNotice({ tone: 'error', message: unwrapped.message })
        return
      }
      setState(unwrapped.value as LlmPublicState)
      setApiKeyInput('')
      setNotice({ tone: 'status', message: 'API 密钥已加密保存。' })
    } catch {
      if (mountedRef.current) setNotice({ tone: 'error', message: '保存 API 密钥失败，请重试。' })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleClearApiKey = async () => {
    if (!editingProfile || busy || typeof shell?.clearLlmApiKey !== 'function') return
    setBusy(true)
    setNotice(null)
    setTestResult(null)
    setApiKeyInput('')
    try {
      const unwrapped = unwrapResponse(await shell.clearLlmApiKey(editingProfile.id))
      if (!mountedRef.current) return
      if (!unwrapped.ok) {
        setNotice({ tone: 'error', message: unwrapped.message })
        return
      }
      setState(unwrapped.value as LlmPublicState)
      setNotice({ tone: 'status', message: '已清除该配置的 API 密钥。' })
    } catch {
      if (mountedRef.current) setNotice({ tone: 'error', message: '清除 API 密钥失败，请重试。' })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleFetchModels = async () => {
    if (!editingProfile || busy || fetchingModels || typeof shell?.fetchLlmModels !== 'function') return
    if (isDirty) {
      setNotice({ tone: 'error', message: '配置有未保存修改，请先点击“保存配置”后再拉取模型。' })
      return
    }
    setFetchingModels(true)
    setNotice(null)
    try {
      const unwrapped = unwrapResponse(await shell.fetchLlmModels(editingProfile.id))
      if (!mountedRef.current) return
      if (!unwrapped.ok) {
        setNotice({ tone: 'error', message: unwrapped.message })
        return
      }
      const list = Array.isArray(unwrapped.value) ? unwrapped.value.filter((item) => typeof item === 'string') : []
      setRemoteModels(list)
      setNotice({
        tone: 'status',
        message: list.length > 0 ? `已拉取 ${list.length} 个可用模型。` : '接口未返回模型列表，请手动填写模型 ID。'
      })
    } catch {
      if (mountedRef.current) setNotice({ tone: 'error', message: '拉取模型列表失败，请检查网络或配置。' })
    } finally {
      if (mountedRef.current) setFetchingModels(false)
    }
  }

  const handleTestConnection = async () => {
    if (!editingProfile || busy || testingConnection || typeof shell?.testLlmConnection !== 'function') return
    if (isDirty) {
      setNotice({ tone: 'error', message: '配置有未保存修改，请先点击“保存配置”后再测试连接。' })
      return
    }
    setTestingConnection(true)
    setTestResult(null)
    setNotice(null)
    try {
      const unwrapped = unwrapResponse(await shell.testLlmConnection(editingProfile.id))
      if (!mountedRef.current) return
      if (!unwrapped.ok) {
        setTestResult({ ok: false, message: unwrapped.message })
        return
      }
      const value = unwrapped.value
      const model = typeof value?.model === 'string' && value.model ? value.model : editingProfile.modelId
      const latency = Number.isFinite(value?.latencyMs) ? value.latencyMs : 0
      setTestResult({ ok: true, message: `连接成功 · 模型 ${model} · 延迟 ${latency} ms` })
    } catch {
      if (mountedRef.current) setTestResult({ ok: false, message: '连接测试失败，请稍后重试。' })
    } finally {
      if (mountedRef.current) setTestingConnection(false)
    }
  }

  const handleUpdatePreferences = async (patch: Partial<LlmPreferences>) => {
    if (busy || typeof shell?.updateLlmPreferences !== 'function') return
    setBusy(true)
    setNotice(null)
    try {
      const unwrapped = unwrapResponse(await shell.updateLlmPreferences(patch))
      if (!mountedRef.current) return
      if (!unwrapped.ok) {
        setNotice({ tone: 'error', message: unwrapped.message })
        return
      }
      setState(unwrapped.value as LlmPublicState)
    } catch {
      if (mountedRef.current) setNotice({ tone: 'error', message: '保存纪要偏好失败，请重试。' })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  if (unavailable) {
    return (
      <section aria-labelledby="llmSettingsTitle">
        <h1 id="llmSettingsTitle">AI 纪要模型</h1>
        <p className="sub">配置用于会后纪要、标题标签与会中增量刷新的 OpenAI 兼容模型。</p>
        <div className="group">
          <div className="row">
            <div className="label">AI 纪要模型配置暂时不可用。</div>
            <button type="button" className="secondary-btn" onClick={() => void loadState(false)}>重试</button>
          </div>
        </div>
        <p className="note">未配置模型时，实时字幕、历史记录与导出完全不受影响。</p>
      </section>
    )
  }

  if (!state) {
    return (
      <section aria-labelledby="llmSettingsTitle">
        <h1 id="llmSettingsTitle">AI 纪要模型</h1>
        <p className="sub">正在读取模型配置…</p>
      </section>
    )
  }

  return (
    <section className="llm-settings" aria-labelledby="llmSettingsTitle">
      <h1 id="llmSettingsTitle">AI 纪要模型</h1>
      <p className="sub">配置多套 OpenAI 兼容模型服务商，用于会后纪要、标题标签生成与会中增量总结。</p>

      {notice && (
        <p
          className={notice.tone === 'error' ? 'settings-status' : 'hint'}
          role={notice.tone === 'error' ? 'alert' : 'status'}
          aria-live="polite"
        >
          {notice.message}
        </p>
      )}

      <div className="group" aria-label="激活模型配置">
        <div className="row">
          <div>
            <label className="label" htmlFor="llm-active-profile">当前激活配置</label>
            <div className="hint">切换后立即用于后续纪要与标题生成任务。</div>
          </div>
          <div className="field">
            <select
              id="llm-active-profile"
              value={creatingNew ? '' : (state.activeProfileId ?? '')}
              disabled={busy || profiles.length === 0}
              onChange={(event) => void handleSelectActiveProfile(event.currentTarget.value)}
            >
              <option value="">{profiles.length === 0 ? '尚未添加配置' : '暂不启用（仅本地字幕）'}</option>
              {profiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.label}（{profile.modelId}）
                </option>
              ))}
            </select>
            <button
              type="button"
              className="secondary-btn"
              disabled={busy}
              onClick={handleStartCreate}
            >
              新增配置
            </button>
            <button
              type="button"
              className="secondary-btn danger-btn"
              disabled={busy || !editingProfile}
              onClick={() => void handleDeleteCurrent()}
            >
              删除当前配置
            </button>
          </div>
        </div>
      </div>

      <div className="group agent-model-editor" style={{ marginTop: 14 }} aria-label="模型服务商配置编辑器">
        <div className="row">
          <div>
            <div className="label">{creatingNew || profiles.length === 0 ? '新增模型配置' : `编辑配置 · ${editingProfile?.label ?? ''}`}</div>
            <div className="hint">支持官方云端接口与本机 Ollama / vLLM 回环地址。</div>
          </div>
          {creatingNew && profiles.length > 0 && (
            <button type="button" className="link-btn" disabled={busy} onClick={handleCancelCreate}>
              取消新增
            </button>
          )}
        </div>

        <div className="row">
          <div className="label">服务商预设</div>
          <div className="seg" role="group" aria-label="服务商预设快速填充">
            {LLM_PROVIDER_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                data-preset={preset.id}
                className={draft.presetId === preset.id ? 'on' : ''}
                disabled={busy}
                onClick={() => applyPreset(preset.id)}
              >
                {PRESET_SHORT_LABELS[preset.id] || preset.label}
              </button>
            ))}
          </div>
        </div>

        <div className="row">
          <label className="label" htmlFor="llm-profile-label">配置名称</label>
          <div className="field">
            <input
              id="llm-profile-label"
              type="text"
              maxLength={80}
              disabled={busy}
              placeholder="例如：DeepSeek 官方 / 公司内网模型"
              value={draft.label}
              onChange={(event) => {
                const value = event.currentTarget.value
                setDraft((prev) => ({ ...prev, label: value }))
              }}
            />
          </div>
        </div>

        <div className="row">
          <div>
            <label className="label" htmlFor="llm-base-url">Base URL</label>
            <div className="hint">仅允许 https:// 或本机 http://127.0.0.1 / http://localhost</div>
          </div>
          <div className="field">
            <input
              id="llm-base-url"
              type="url"
              maxLength={2048}
              disabled={busy}
              placeholder="https://api.deepseek.com/v1"
              value={draft.baseUrl}
              onChange={(event) => {
                const value = event.currentTarget.value
                setDraft((prev) => ({ ...prev, baseUrl: value }))
              }}
            />
          </div>
        </div>

        <div className="row">
          <div>
            <label className="label" htmlFor="llm-api-key">API Key</label>
            <div className="hint" aria-live="polite">{keyBadgeText(editingProfile)}</div>
          </div>
          <div className="field">
            <input
              id="llm-api-key"
              type="password"
              autoComplete="new-password"
              maxLength={4096}
              disabled={busy}
              placeholder={editingProfile?.hasApiKey ? '已加密保存，输入新密钥可覆盖' : 'sk-...（本地 Ollama 可填 ollama）'}
              value={apiKeyInput}
              onChange={(event) => setApiKeyInput(event.currentTarget.value)}
            />
            <button
              type="button"
              className="secondary-btn"
              disabled={busy || !editingProfile || !apiKeyInput.trim()}
              onClick={() => void handleSaveApiKey()}
            >
              保存密钥
            </button>
            <button
              type="button"
              className="secondary-btn"
              disabled={busy || !editingProfile || !editingProfile.hasApiKey}
              onClick={() => void handleClearApiKey()}
            >
              清除密钥
            </button>
          </div>
        </div>

        <div className="row">
          <div>
            <label className="label" htmlFor="llm-model-id">模型 ID</label>
            <div className="hint">可手动输入模型名称，或点击右侧“拉取模型”自动获取列表。</div>
          </div>
          <div className="field">
            <input
              id="llm-model-id"
              type="text"
              maxLength={160}
              disabled={busy}
              placeholder="deepseek-chat"
              value={draft.modelId}
              onChange={(event) => {
                const value = event.currentTarget.value
                setDraft((prev) => ({ ...prev, modelId: value }))
              }}
            />
            <button
              type="button"
              className="secondary-btn"
              disabled={busy || fetchingModels || !editingProfile || !editingProfile.hasApiKey}
              onClick={() => void handleFetchModels()}
            >
              {fetchingModels ? '拉取中…' : '拉取模型'}
            </button>
            <button
              type="button"
              className="secondary-btn"
              disabled={busy || testingConnection || !editingProfile || !editingProfile.hasApiKey}
              onClick={() => void handleTestConnection()}
            >
              {testingConnection ? '测试中…' : '测试连接'}
            </button>
          </div>
        </div>

        {remoteModels.length > 0 && (
          <div className="row">
            <label className="label" htmlFor="llm-fetched-models">选择已拉取模型</label>
            <div className="field">
              <select
                id="llm-fetched-models"
                value={remoteModels.includes(draft.modelId) ? draft.modelId : ''}
                disabled={busy}
                onChange={(event) => {
                  const chosen = event.currentTarget.value
                  if (chosen) setDraft((prev) => ({ ...prev, modelId: chosen }))
                }}
              >
                <option value="">请选择一个模型（共 {remoteModels.length} 个）</option>
                {remoteModels.map((model) => (
                  <option key={model} value={model}>{model}</option>
                ))}
              </select>
            </div>
          </div>
        )}

        <div className="row">
          <div>
            {testResult && (
              <span
                className={testResult.ok ? 'test-result success' : 'test-result'}
                role="status"
                aria-live="polite"
              >
                {testResult.message}
              </span>
            )}
            {!testResult && isDirty && (
              <span className="hint">配置已修改，请保存后使其生效。</span>
            )}
          </div>
          <div className="resource-actions">
            <button
              type="button"
              className="primary-btn"
              disabled={busy}
              onClick={() => void handleSaveProfile()}
            >
              {busy ? '保存中…' : '保存配置'}
            </button>
          </div>
        </div>
      </div>

      <div className="group" style={{ marginTop: 14 }} aria-label="纪要生成偏好">
        <div className="row">
          <div>
            <div className="label">会话结束后自动生成纪要、标题与标签</div>
            <div className="hint">停止录制后自动总结本次会议内容并提取关键词标签。</div>
          </div>
          <label className="switch">
            <input
              type="checkbox"
              aria-label="会话结束后自动生成纪要、标题与标签"
              checked={preferences.autoSummarizeOnStop}
              disabled={busy}
              onChange={(event) => void handleUpdatePreferences({ autoSummarizeOnStop: event.currentTarget.checked })}
            />
            <span>{preferences.autoSummarizeOnStop ? '已开启' : '已关闭'}</span>
          </label>
        </div>

        <div className="row">
          <div>
            <div className="label">会中定时自动增量刷新纪要</div>
            <div className="hint">默认关闭，避免长会议频繁调用；开启后将按间隔自动刷新增量纪要。</div>
          </div>
          <div className="seg" role="group" aria-label="会中定时自动增量刷新纪要">
            {LLM_AUTO_REFRESH_OPTIONS.map((minutes) => (
              <button
                key={minutes}
                type="button"
                data-minutes={minutes}
                className={preferences.autoRefreshMinutes === minutes ? 'on' : ''}
                disabled={busy}
                onClick={() => void handleUpdatePreferences({ autoRefreshMinutes: minutes as 0 | 3 | 5 | 10 })}
              >
                {minutes === 0 ? '关闭' : `${minutes} 分钟`}
              </button>
            ))}
          </div>
        </div>

        <div className="row">
          <div>
            <div className="label">纪要与标题生成时联动自定义术语表</div>
            <div className="hint">生成纪要和标题时自动参考你的自定义术语映射，提升专有名词准确率。</div>
          </div>
          <label className="switch">
            <input
              type="checkbox"
              aria-label="纪要与标题生成时联动自定义术语表"
              checked={preferences.useGlossary}
              disabled={busy}
              onChange={(event) => void handleUpdatePreferences({ useGlossary: event.currentTarget.checked })}
            />
            <span>{preferences.useGlossary ? '已开启' : '已关闭'}</span>
          </label>
        </div>
      </div>

      <p className="note">未配置模型时，实时字幕、历史记录与导出完全不受影响。</p>
    </section>
  )
}
