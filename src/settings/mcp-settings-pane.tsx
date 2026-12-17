import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react'
import Icons from '../ui/shared/fluent-icons'

function Icon ({ name }: { name: string }): ReactElement {
  return <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: Icons.iconMarkup(name) }} />
}

type Dict = Record<string, any>

interface McpToolSummary {
  name: string
  summary: string
}

interface McpPublicState {
  enabled: boolean
  running: boolean
  port: number
  url: string
  hasToken: boolean
  maskedToken: string
  lastError: string | { code?: string, message?: string } | null
  tools?: McpToolSummary[]
}

const DEFAULT_PORT = 47890
const MIN_PORT = 1024
const MAX_PORT = 65535

const DEFAULT_TOOLS: McpToolSummary[] = [
  {
    name: 'list_sessions',
    summary: '只读列出本机实时与历史字幕会话目录，支持关键词（FTS5 + 中文）、标签（tag）与是否已有纪要筛选。'
  },
  {
    name: 'read_session',
    summary: '只读读取指定会话（支持 "current" 指代当前直播会话）：mode="auto" 优先返回已生成 AI 纪要，无纪要自动路由字幕正文；mode="transcript" 支持按页读取带「我 / 对方」说话人的逐段字幕。'
  }
]

function unwrap (response: any, fallback = '操作失败，请重试'): Dict {
  if (!response || typeof response !== 'object') throw new Error(fallback)
  if (response.ok === false) throw new Error(response?.error?.message || response?.message || fallback)
  if (response.ok === true) return response.value ?? {}
  return response
}

function formatErrorText (err: McpPublicState['lastError']): string {
  if (!err) return ''
  if (typeof err === 'string') return err
  if (typeof err === 'object' && typeof err.message === 'string') return err.message
  return '本地 MCP 服务异常，请检查端口占用后重试。'
}

export function McpSettingsPane ({ shell }: { shell: any }): ReactElement {
  const hasMcpApi = typeof shell?.getMcpState === 'function'
  const [state, setState] = useState<McpPublicState | null>(null)
  const [loading, setLoading] = useState(hasMcpApi)
  const [saving, setSaving] = useState(false)
  const [rotating, setRotating] = useState(false)
  const [confirmRotate, setConfirmRotate] = useState(false)
  const [portDraft, setPortDraft] = useState(String(DEFAULT_PORT))
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const applyState = useCallback((next: McpPublicState) => {
    setState(next)
    if (Number.isInteger(next?.port)) {
      setPortDraft(String(next.port))
    }
  }, [])

  const loadState = useCallback(async () => {
    if (!hasMcpApi) {
      setLoading(false)
      return
    }
    setLoading(true)
    setError('')
    try {
      const value = unwrap(await shell.getMcpState(), '无法读取字幕 MCP 服务状态') as McpPublicState
      if (!mountedRef.current) return
      applyState(value)
    } catch (err) {
      if (!mountedRef.current) return
      setError(err instanceof Error ? err.message : '无法读取字幕 MCP 服务状态')
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [applyState, hasMcpApi, shell])

  useEffect(() => {
    void loadState()
  }, [loadState])

  if (!hasMcpApi) {
    return <section className="mcp-pane" aria-labelledby="mcpPaneTitle">
      <h1 id="mcpPaneTitle">字幕 MCP</h1>
      <p className="sub">当前运行环境未启用本机 MCP 控制接口。</p>
    </section>
  }

  const busy = loading || saving || rotating
  const lastErrorText = formatErrorText(state?.lastError ?? null)
  const endpointUrl = state?.url || `http://127.0.0.1:${state?.port ?? DEFAULT_PORT}/mcp`
  const tools = Array.isArray(state?.tools) && state.tools.length > 0 ? state.tools : DEFAULT_TOOLS

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    if (busy || typeof shell?.updateMcpConfig !== 'function') return
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const next = unwrap(
        await shell.updateMcpConfig({ enabled: nextEnabled }),
        nextEnabled ? '启动字幕 MCP 服务失败' : '停止字幕 MCP 服务失败'
      ) as McpPublicState
      if (!mountedRef.current) return
      applyState(next)
      if (next.enabled && next.lastError) {
        setError(formatErrorText(next.lastError))
      } else {
        setNotice(next.enabled
          ? `字幕 MCP 服务已开启（监听 ${next.url || endpointUrl}）。`
          : '字幕 MCP 服务已停用。')
      }
    } catch (err) {
      if (!mountedRef.current) return
      setError(err instanceof Error ? err.message : '更新 MCP 开关失败')
    } finally {
      if (mountedRef.current) setSaving(false)
    }
  }

  const handleSavePort = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || typeof shell?.updateMcpConfig !== 'function') return
    const parsedPort = Number(portDraft.trim())
    if (!Number.isInteger(parsedPort) || parsedPort < MIN_PORT || parsedPort > MAX_PORT) {
      setError(`端口必须是 ${MIN_PORT}–${MAX_PORT} 之间的整数。`)
      return
    }
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const next = unwrap(
        await shell.updateMcpConfig({ port: parsedPort }),
        '保存端口失败'
      ) as McpPublicState
      if (!mountedRef.current) return
      applyState(next)
      if (next.enabled && next.lastError) {
        setError(formatErrorText(next.lastError))
      } else {
        setNotice(next.running
          ? `端口已更新并平滑重启至 ${next.port}。`
          : `端口已保存为 ${next.port}（开启服务后将在 127.0.0.1:${next.port} 监听）。`)
      }
    } catch (err) {
      if (!mountedRef.current) return
      setError(err instanceof Error ? err.message : '保存端口失败')
    } finally {
      if (mountedRef.current) setSaving(false)
    }
  }

  const handleCopyToken = async () => {
    if (typeof shell?.copyMcpToken !== 'function') return
    setError('')
    setNotice('')
    try {
      const result = unwrap(await shell.copyMcpToken(), '复制 Bearer Token 失败')
      if (!mountedRef.current) return
      if (result?.copied !== false) {
        setNotice('Bearer Token 已安全写入系统剪贴板。')
      }
    } catch (err) {
      if (!mountedRef.current) return
      setError(err instanceof Error ? err.message : '复制 Bearer Token 失败')
    }
  }

  const handleCopyClientConfig = async () => {
    if (typeof shell?.copyMcpClientConfig !== 'function') return
    setError('')
    setNotice('')
    try {
      const result = unwrap(await shell.copyMcpClientConfig(), '复制客户端配置失败')
      if (!mountedRef.current) return
      if (result?.copied !== false) {
        setNotice('标准 Streamable HTTP 客户端配置 JSON 已复制到剪贴板。')
      }
    } catch (err) {
      if (!mountedRef.current) return
      setError(err instanceof Error ? err.message : '复制客户端配置失败')
    }
  }

  const handleConfirmRotate = async () => {
    if (busy || typeof shell?.rotateMcpToken !== 'function') return
    setRotating(true)
    setError('')
    setNotice('')
    try {
      const next = unwrap(await shell.rotateMcpToken(), '重置 Token 失败') as McpPublicState
      if (!mountedRef.current) return
      applyState(next)
      setConfirmRotate(false)
      setNotice('已生成新的 Bearer Token，旧客户端连接已全部断开，请更新客户端配置。')
    } catch (err) {
      if (!mountedRef.current) return
      setError(err instanceof Error ? err.message : '重置 Token 失败')
    } finally {
      if (mountedRef.current) setRotating(false)
    }
  }

  const statusTone = state?.enabled
    ? (lastErrorText ? 'danger' : (state.running ? 'live' : 'warn'))
    : 'neutral'
  const statusLabel = loading
    ? '正在读取状态…'
    : state?.enabled
      ? (lastErrorText
          ? `异常 · ${lastErrorText}`
          : (state.running ? `运行中 · ${endpointUrl}` : `已开启 · 未监听`))
      : '已停用'

  return <section className="mcp-pane" aria-labelledby="mcpPaneTitle">
    <h1 id="mcpPaneTitle">字幕 MCP</h1>
    <p className="sub">通过官方 MCP Streamable HTTP 协议为本地 AI 客户端提供只读字幕上下文，仅绑定本机回环地址。</p>

    {error && (
      <p className="mcp-alert" id="mcpErrorAlert" data-tone="danger" role="alert">{error}</p>
    )}
    {notice && !error && (
      <p className="mcp-status-note" id="mcpActionNotice" role="status" aria-live="polite">{notice}</p>
    )}

    {/* 1. 服务开关与端口设置 */}
    <div className="group mcp-group">
      <div className="row">
        <div>
          <div className="label">启用本机字幕 MCP 服务</div>
          <p className="hint mcp-hint">开启后可在会议中或会后直接被外部客户端读取，服务异常不影响字幕识别与落库。</p>
        </div>
        <label className="switch">
          <input
            id="mcpEnabledToggle"
            type="checkbox"
            checked={Boolean(state?.enabled)}
            disabled={busy}
            aria-label="启用本机字幕 MCP 服务"
            onChange={(event) => void handleToggleEnabled(event.currentTarget.checked)}
          />
          <span>{state?.enabled ? '已开启' : '未开启'}</span>
        </label>
      </div>

      <div className="row">
        <div className="label">服务状态</div>
        <span className="mcp-status-badge" id="mcpStatusBadge" data-tone={statusTone} role="status" aria-live="polite">
          {statusLabel}
        </span>
      </div>

      <form className="row mcp-port-row" onSubmit={(event) => void handleSavePort(event)}>
        <div>
          <label className="label" htmlFor="mcpPortInput">固定监听端口（仅绑定 127.0.0.1）</label>
          <p className="hint mcp-hint">范围 {MIN_PORT}–{MAX_PORT}，默认 {DEFAULT_PORT}；保存后若服务处于运行态将自动平滑重启。</p>
        </div>
        <div className="mcp-port-controls">
          <input
            id="mcpPortInput"
            type="number"
            min={MIN_PORT}
            max={MAX_PORT}
            step={1}
            value={portDraft}
            disabled={busy}
            aria-label="MCP 服务监听端口"
            onChange={(event) => setPortDraft(event.currentTarget.value)}
          />
          <button type="submit" className="secondary-btn" id="mcpPortSaveBtn" disabled={busy}>
            {saving ? '保存中…' : '保存端口'}
          </button>
        </div>
      </form>
    </div>

    {/* 2. 访问令牌（静态 Bearer Token） */}
    <div className="group mcp-group" style={{ marginTop: 14 }}>
      <div className="row">
        <div>
          <div className="label">访问令牌（Bearer Token）</div>
          <p className="hint mcp-hint">令牌仅以 DPAPI 加密保存在本机凭据库中，界面不显示明文；复制动作在主进程直接写入剪贴板。</p>
        </div>
        <code className="mcp-token-value" id="mcpMaskedToken">
          {state?.hasToken ? state.maskedToken : '未生成（首次启用时自动生成）'}
        </code>
      </div>

      <div className="row mcp-token-actions-row">
        <div className="mcp-action-buttons">
          <button
            type="button"
            className="secondary-btn"
            id="mcpCopyTokenBtn"
            disabled={busy}
            onClick={() => void handleCopyToken()}
          >
            <Icon name="copy" />
            <span>复制 Token</span>
          </button>
          <button
            type="button"
            className="primary-btn"
            id="mcpCopyConfigBtn"
            disabled={busy}
            onClick={() => void handleCopyClientConfig()}
          >
            <Icon name="copy" />
            <span>复制客户端配置 JSON</span>
          </button>
        </div>

        {!confirmRotate ? (
          <button
            type="button"
            className="secondary-btn"
            id="mcpRotateTokenBtn"
            disabled={busy}
            onClick={() => setConfirmRotate(true)}
          >
            重置 Token
          </button>
        ) : (
          <div className="mcp-rotate-confirm" role="alertdialog" aria-label="确认重置 MCP Token">
            <span className="hint">确认重置？旧连接将立即失效。</span>
            <button
              type="button"
              className="secondary-btn danger-btn"
              id="mcpRotateConfirmBtn"
              disabled={busy}
              onClick={() => void handleConfirmRotate()}
            >
              确认重置
            </button>
            <button
              type="button"
              className="link-btn"
              id="mcpRotateCancelBtn"
              disabled={busy}
              onClick={() => setConfirmRotate(false)}
            >
              取消
            </button>
          </div>
        )}
      </div>
    </div>

    {/* 3. 只读 2 工具契约说明卡 */}
    <div className="group mcp-group mcp-tools-card" style={{ marginTop: 14 }}>
      <div className="mcp-tools-header">
        <div className="label">只读 2 工具契约（Read-Only MCP）</div>
        <span className="badge">readOnlyHint: true</span>
      </div>
      <p className="hint mcp-hint">
        外部客户端仅能只读查询本机字幕与纪要，无法删除记录、修改配置或控制音频采集；适合接入 TJUTBOT、Claude Desktop、Cursor 等任意标准 Streamable HTTP MCP 客户端。
      </p>
      <div className="mcp-tool-list" id="mcpToolsList">
        {tools.map((tool) => (
          <div className="mcp-tool-card" key={tool.name} data-mcp-tool={tool.name}>
            <div className="mcp-tool-head">
              <code>{tool.name}</code>
              <span className="mini-tag">只读</span>
            </div>
            <p className="hint">{tool.summary}</p>
          </div>
        ))}
      </div>
    </div>
  </section>
}
