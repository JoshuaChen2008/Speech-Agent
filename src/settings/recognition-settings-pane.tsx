import { useEffect, useState, type ReactElement } from 'react'

const ERRORS: Record<string, string> = {
  NLS_SESSION_ACTIVE: '请先停止当前字幕会话。',
  NLS_SETTINGS_CONFLICT: '设置已变化，请重新打开本页后保存。',
  NLS_DISCLOSURE_REQUIRED: '请填写 AppKey 并确认音频上传说明。',
  NLS_AUTH_FAILED: '凭据验证失败，请检查 RAM AccessKey 和权限。',
  NLS_CLOCK_INVALID: '系统时间不准确，无法验证身份。请校正系统时间后重试。',
  NLS_CREDENTIAL_CLEANUP_REQUIRED: '加密凭据尚未清理完成，识别暂不可启动。请重启应用重试清理。',
  PERMISSION_DENIED: '当前窗口没有访问语音识别设置的权限。',
  NLS_TOKEN_UNAVAILABLE: '暂时无法获取 NLS 访问令牌，请检查网络后重试。',
  NLS_CANCELLED: '凭据验证已取消。',
  NLS_CONFIGURATION_CHANGED: '验证期间识别设置已变更，请重新验证。',
  NLS_CONFIGURATION_REQUIRED: '请先填写 NLS 项目 AppKey、保存 AccessKey 并确认音频上传说明。',
  NLS_SETTINGS_UNAVAILABLE: '无法读写语音识别设置，请检查存储权限后重试。',
  NLS_INVALID_SETTINGS: '请检查项目配置和凭据格式。',
  DASHSCOPE_AUTH_FAILED: 'API Key 验证失败，请检查百炼 API Key 是否有效。',
  DASHSCOPE_MODEL_INVALID: '所选模型不可用或无权访问，请检查百炼模型权限。',
  DASHSCOPE_QUOTA_EXCEEDED: '百炼调用额度或并发已达上限，请稍后再试。',
  DASHSCOPE_CONNECTION_FAILED: '无法连接阿里云百炼服务，请检查网络后重试。',
  DASHSCOPE_CONNECTION_CLOSED: '百炼连接已断开，请检查网络后重试。',
  DASHSCOPE_INVALID_RESPONSE: '百炼返回的识别响应无效，请重试。',
  DASHSCOPE_SERVICE_FAILED: '百炼验证失败，请检查模型和热词表设置后重试。',
  DASHSCOPE_HEARTBEAT_TIMEOUT: '百炼长时间未响应，请检查网络后重试。',
  DASHSCOPE_STOP_TIMEOUT: '百炼验证未能及时结束，请稍后重试。',
  DASHSCOPE_START_TIMEOUT: '阿里云百炼握手超时，请检查网络后重试。',
  DASHSCOPE_CONFIGURATION_REQUIRED: '请先保存阿里云百炼 API Key。'
}

export function RecognitionSettingsPane ({ shell, active }: { shell: any, active: boolean }): ReactElement {
  const [saved, setSaved] = useState<any>(null)
  const [strategy, setStrategy] = useState('local-only')
  const [cloudProvider, setCloudProvider] = useState<'dashscope' | 'nls'>('dashscope')
  const [dashscopeModel, setDashscopeModel] = useState('paraformer-realtime-v2')
  const [dashscopeVocabularyId, setDashscopeVocabularyId] = useState('')
  const [dashscopeApiKey, setDashscopeApiKey] = useState('')
  const [appKey, setAppKey] = useState('')
  const [modelLabel, setModelLabel] = useState('')
  const [disclosure, setDisclosure] = useState(false)
  const [accessKeyId, setAccessKeyId] = useState('')
  const [accessKeySecret, setAccessKeySecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')

  function hydrate (value: any): void {
    setSaved(value)
    setStrategy(value.strategy)
    setCloudProvider(value.cloudProvider === 'nls' ? 'nls' : 'dashscope')
    setDashscopeModel(value.dashscopeModel || 'paraformer-realtime-v2')
    setDashscopeVocabularyId(value.dashscopeVocabularyId || '')
    setAppKey(value.appKey || '')
    setModelLabel(value.modelLabel || '')
    setDisclosure(Boolean(value.cloudDisclosureAccepted))
  }

  useEffect(() => {
    let live = true
    if (typeof shell.getRecognitionSettings !== 'function') return
    void shell.getRecognitionSettings().then((result: any) => {
      if (!live) return
      if (result.ok) hydrate(result.value)
      else setNotice(ERRORS[result.code] || '语音识别设置暂时无法读取。')
    }).catch(() => { if (live) setNotice('语音识别设置暂时无法读取。') })
    return () => { live = false }
  }, [shell])

  function handleProviderChange (nextProvider: 'dashscope' | 'nls'): void {
    setCloudProvider(nextProvider)
    setNotice('')
    setDashscopeApiKey('')
    setAccessKeyId('')
    setAccessKeySecret('')
    if (saved && nextProvider !== saved.cloudProvider) {
      setDisclosure(false)
    } else if (saved) {
      setDisclosure(Boolean(saved.cloudDisclosureAccepted))
    }
  }

  async function save (clearCredential = false): Promise<void> {
    const request: any = {
      expectedRevision: saved.revision,
      strategy,
      cloudProvider,
      appKey: appKey.trim(),
      modelLabel: modelLabel.trim(),
      dashscopeModel,
      dashscopeVocabularyId: dashscopeVocabularyId.trim(),
      cloudDisclosureAccepted: disclosure
    }
    let submittedSecret = false
    if (cloudProvider === 'dashscope') {
      if (clearCredential) request.clearDashscopeCredential = true
      else if (dashscopeApiKey) {
        request.dashscopeCredential = { apiKey: dashscopeApiKey.trim() }
        submittedSecret = true
      }
    } else {
      if (clearCredential) request.clearCredential = true
      else if (accessKeyId || accessKeySecret) {
        request.credential = { accessKeyId: accessKeyId.trim(), accessKeySecret: accessKeySecret.trim() }
        submittedSecret = true
      }
    }
    setDashscopeApiKey('')
    setAccessKeyId('')
    setAccessKeySecret('')
    setBusy(true)
    setNotice('')
    try {
      const result = await shell.updateRecognitionSettings(request)
      if (result.ok) {
        hydrate(result.value)
        setNotice('识别设置已保存。')
      } else {
        const message = result.code === 'NLS_DISCLOSURE_REQUIRED' && cloudProvider === 'dashscope'
          ? '请勾选确认音频上传说明。'
          : (ERRORS[result.code] || '设置未保存，请重试。')
        setNotice(`${message}${submittedSecret ? '凭据输入已清空，请重新输入后保存。' : ''}`)
      }
    } catch {
      setNotice(`设置未保存，请重试。${submittedSecret ? '凭据输入已清空，请重新输入后保存。' : ''}`)
    } finally {
      delete request.credential
      delete request.dashscopeCredential
      setBusy(false)
    }
  }

  async function verify (): Promise<void> {
    setBusy(true)
    setNotice('')
    try {
      const result = await shell.verifyRecognitionCredentials()
      if (result.ok) {
        setNotice(result.value?.scope === 'handshake'
          ? 'API Key 验证通过（已完成百炼实时识别握手）。'
          : 'AccessKey 验证通过（已获取访问 Token）。')
      } else {
        setNotice(ERRORS[result.code] || '凭据验证未成功，请检查网络与权限。')
      }
    } catch {
      setNotice('凭据验证未成功，请重试。')
    } finally {
      setBusy(false)
    }
  }

  const disabled = active || busy || !saved || saved.loadError === 'NLS_CREDENTIAL_CLEANUP_REQUIRED'
  const unsaved = saved && (saved.cloudProvider !== cloudProvider || (cloudProvider === 'dashscope'
    ? Boolean(dashscopeApiKey) || dashscopeModel !== saved.dashscopeModel || dashscopeVocabularyId.trim() !== saved.dashscopeVocabularyId
    : Boolean(accessKeyId || accessKeySecret) || appKey.trim() !== saved.appKey))
  const dashscopePresent = Boolean(saved?.dashscopeCredential?.present)
  const nlsPresent = Boolean(saved?.credential?.present)
  return <div className="recognition-settings">
    {saved?.loadError && <p role="alert">{saved.loadError === 'NLS_CREDENTIAL_CLEANUP_REQUIRED'
      ? ERRORS.NLS_CREDENTIAL_CLEANUP_REQUIRED
      : '识别设置损坏，暂时无法开始。请选择本地识别，或重新填写云端设置并保存。原设置文件仍会保留，但不再用于识别。'}</p>}
    <div className="group">
      <div className="row">
        <label className="label" htmlFor="recognitionStrategy">识别方式</label>
        <select id="recognitionStrategy" value={strategy} disabled={disabled} onChange={event => setStrategy(event.target.value)}>
          <option value="local-only">本地识别</option>
          <option value="cloud-primary">云端识别（断连后转为本地）</option>
        </select>
      </div>
      <div className="row">
        <label className="label" htmlFor="cloudProvider">云端服务</label>
        <select
          id="cloudProvider"
          value={cloudProvider}
          disabled={disabled}
          onChange={event => handleProviderChange(event.target.value === 'nls' ? 'nls' : 'dashscope')}
        >
          <option value="dashscope">阿里云百炼 DashScope（推荐 · 中英混杂优化）</option>
          <option value="nls">阿里云 NLS（旧版 · 上海）</option>
        </select>
      </div>
      <p className="hint">云端识别暂不叠加离线精修；修改识别方式需先停止当前会话。</p>
    </div>

    {unsaved && <p className="hint">请先保存当前云端服务设置后再验证。</p>}
    {cloudProvider === 'dashscope' ? (
      <div className="group">
        <p className="label">阿里云百炼 DashScope · 北京</p>
        <div className="row">
          <label htmlFor="dashscopeModel">识别模型</label>
          <select id="dashscopeModel" value={dashscopeModel} disabled={disabled} onChange={event => setDashscopeModel(event.target.value)}>
            <option value="paraformer-realtime-v2">Paraformer Realtime v2（推荐 · 中英双语）</option>
            <option value="fun-asr-realtime">Fun-ASR Realtime（自动语种）</option>
          </select>
        </div>
        <div className="row">
          <label htmlFor="dashscopeApiKey">API Key</label>
          <input
            id="dashscopeApiKey"
            type="password"
            autoComplete="new-password"
            value={dashscopeApiKey}
            maxLength={1024}
            disabled={disabled}
            onChange={event => setDashscopeApiKey(event.target.value)}
          />
        </div>
        <p className="hint" aria-live="polite">
          {dashscopePresent
            ? (saved.dashscopeCredential.scope === 'session_only'
                ? 'API Key 仅在本次运行有效，重启后需重新输入。'
                : 'API Key 已加密保存，留空表示不更换。')
            : '尚未设置百炼 API Key，可在阿里云百炼控制台创建。'}
        </p>
        <div className="row">
          <label htmlFor="dashscopeVocabularyId">热词表 ID</label>
          <input
            id="dashscopeVocabularyId"
            value={dashscopeVocabularyId}
            maxLength={128}
            placeholder="可选，阿里云百炼热词表 ID"
            disabled={disabled}
            onChange={event => setDashscopeVocabularyId(event.target.value)}
          />
        </div>
        <label className="row">
          <input type="checkbox" checked={disclosure} disabled={disabled} onChange={event => setDisclosure(event.target.checked)} />
          <span>允许将识别音频发送到阿里云百炼北京（本地不保存录音）</span>
        </label>
        <p className="hint">会议双路云端识别会同时开启双路连接，静音时段也计入云端时长。</p>
        <p className="hint">云端断连时会自动切回本地识别，切换瞬间可能有少量漏字或重复。</p>
        <div className="resource-actions">
          <button className="primary-btn" disabled={disabled} onClick={() => void save()}>保存识别设置</button>
          <button className="secondary-btn" disabled={disabled || !dashscopePresent || unsaved} onClick={() => void verify()}>验证 API Key</button>
          <button className="secondary-btn" disabled={disabled || !dashscopePresent} onClick={() => void save(true)}>清除 API Key</button>
        </div>
      </div>
    ) : (
      <div className="group">
        <p className="label">阿里云 NLS · 上海</p>
        <div className="row"><label htmlFor="nlsAppKey">项目 AppKey</label><input id="nlsAppKey" value={appKey} maxLength={256} disabled={disabled} onChange={event => setAppKey(event.target.value)} /></div>
        <div className="row"><label htmlFor="nlsModelLabel">项目模型备注</label><input id="nlsModelLabel" value={modelLabel} maxLength={160} disabled={disabled} onChange={event => setModelLabel(event.target.value)} /></div>
        <p className="hint">请在阿里云控制台选择 16 kHz 模型，此处仅作本地备注。</p>
        <div className="row"><label htmlFor="nlsAccessKeyId">AccessKey ID</label><input id="nlsAccessKeyId" type="password" autoComplete="off" value={accessKeyId} maxLength={256} disabled={disabled} onChange={event => setAccessKeyId(event.target.value)} /></div>
        <div className="row"><label htmlFor="nlsAccessKeySecret">AccessKey Secret</label><input id="nlsAccessKeySecret" type="password" autoComplete="new-password" value={accessKeySecret} maxLength={1024} disabled={disabled} onChange={event => setAccessKeySecret(event.target.value)} /></div>
        <p className="hint" aria-live="polite">{nlsPresent ? (saved.credential.scope === 'session_only' ? 'AccessKey 仅在本次运行有效，重启后需重新输入。' : '凭据已加密保存，留空表示不更换。') : '尚未设置凭据，建议使用权限受限的 RAM 密钥。'}</p>
        <label className="row"><input type="checkbox" checked={disclosure} disabled={disabled} onChange={event => setDisclosure(event.target.checked)} /><span>允许将识别音频发送到阿里云上海（本地不保存录音）</span></label>
        <p className="hint">云端断连时会自动切回本地识别，切换瞬间可能有少量漏字或重复。</p>
        <div className="resource-actions">
          <button className="primary-btn" disabled={disabled} onClick={() => void save()}>保存识别设置</button>
          <button className="secondary-btn" disabled={disabled || !nlsPresent || unsaved} onClick={() => void verify()}>验证已保存凭据</button>
          <button className="secondary-btn" disabled={disabled || !nlsPresent} onClick={() => void save(true)}>清除凭据</button>
        </div>
      </div>
    )}
    <p className="note" role="status">{notice}</p>
  </div>
}
