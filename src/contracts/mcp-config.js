'use strict'

const MCP_CONFIG_SCHEMA_VERSION = 1
const DEFAULT_MCP_PORT = 47890
const MIN_MCP_PORT = 1024
const MAX_MCP_PORT = 65535
const MCP_BIND_HOST = '127.0.0.1'
const MCP_ENDPOINT_PATH = '/mcp'
const MCP_TOKEN_PREFIX = 'sa_mcp_'

const MCP_TOOL_SPECS = Object.freeze([
  Object.freeze({
    name: 'list_sessions',
    summary: '列出本机字幕会话目录（支持 FTS5/中文关键词检索、标签与已总结筛选，含进行中会话）'
  }),
  Object.freeze({
    name: 'read_session',
    summary: '读取指定或当前会话（mode=auto 优先返回已生成纪要，无纪要自动路由字幕正文；支持原文/精修稿分页读取）'
  })
])

const MCP_ERROR_CODES = Object.freeze({
  INVALID_INPUT: 'MCP_INVALID_INPUT',
  INVALID_PORT: 'MCP_INVALID_PORT',
  PERMISSION_DENIED: 'MCP_PERMISSION_DENIED',
  TOKEN_UNAVAILABLE: 'MCP_TOKEN_UNAVAILABLE',
  PORT_IN_USE: 'MCP_PORT_IN_USE',
  SERVER_ERROR: 'MCP_SERVER_ERROR',
  INTERNAL_ERROR: 'MCP_INTERNAL_ERROR'
})

const MCP_CONFIG_PATCH_KEYS = Object.freeze(['enabled', 'port'])

function failMcp (code, message) {
  const error = new TypeError(message)
  error.code = code
  return error
}

function isPlainObject (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function createDefaultMcpConfig () {
  return {
    schemaVersion: MCP_CONFIG_SCHEMA_VERSION,
    enabled: false,
    port: DEFAULT_MCP_PORT
  }
}

function assertMcpPort (port) {
  if (!Number.isInteger(port) || port < MIN_MCP_PORT || port > MAX_MCP_PORT) {
    throw failMcp(
      MCP_ERROR_CODES.INVALID_PORT,
      `MCP 端口必须是 ${MIN_MCP_PORT} 到 ${MAX_MCP_PORT} 之间的整数。`
    )
  }
  return port
}

function assertMcpConfigPatch (patch) {
  if (!isPlainObject(patch)) {
    throw failMcp(MCP_ERROR_CODES.INVALID_INPUT, 'MCP 配置参数必须是一个对象。')
  }
  const normalized = {}
  for (const key of Reflect.ownKeys(patch)) {
    if (typeof key !== 'string' || !MCP_CONFIG_PATCH_KEYS.includes(key)) {
      throw failMcp(MCP_ERROR_CODES.INVALID_INPUT, `不支持的 MCP 配置字段：${String(key)}`)
    }
    if (key === 'enabled') {
      if (typeof patch.enabled !== 'boolean') {
        throw failMcp(MCP_ERROR_CODES.INVALID_INPUT, 'enabled 必须为布尔值。')
      }
      normalized.enabled = patch.enabled
    } else if (key === 'port') {
      normalized.port = assertMcpPort(patch.port)
    }
  }
  return normalized
}

function buildMcpUrl (port = DEFAULT_MCP_PORT) {
  const validPort = assertMcpPort(port)
  return `http://${MCP_BIND_HOST}:${validPort}${MCP_ENDPOINT_PATH}`
}

function maskMcpToken (token) {
  if (typeof token !== 'string') return ''
  const trimmed = token.trim()
  if (trimmed.length === 0) return ''
  if (trimmed.length <= 8) return '••••••••'
  const suffix = trimmed.slice(-4)
  if (trimmed.startsWith(MCP_TOKEN_PREFIX)) {
    return `${MCP_TOKEN_PREFIX}••••${suffix}`
  }
  return `••••${suffix}`
}

function buildMcpClientConfigSnippet ({ port = DEFAULT_MCP_PORT, token }) {
  if (typeof token !== 'string' || token.trim().length === 0) {
    throw failMcp(MCP_ERROR_CODES.TOKEN_UNAVAILABLE, 'MCP Bearer Token 暂不可用。')
  }
  const url = buildMcpUrl(port)
  return {
    mcpServers: {
      'speech-agent-subtitles': {
        type: 'http',
        url,
        headers: {
          Authorization: `Bearer ${token.trim()}`
        }
      }
    }
  }
}

function sanitizePublicMcpState (state = {}) {
  const port = Number.isInteger(state.port) && state.port >= MIN_MCP_PORT && state.port <= MAX_MCP_PORT
    ? state.port
    : DEFAULT_MCP_PORT
  const enabled = state.enabled === true
  const running = state.running === true
  const hasToken = state.hasToken === true
  const maskedToken = hasToken && typeof state.maskedToken === 'string' && state.maskedToken.length > 0
    ? state.maskedToken
    : ''
  let lastError = null
  if (isPlainObject(state.lastError) && typeof state.lastError.message === 'string' && state.lastError.message.trim()) {
    lastError = {
      code: typeof state.lastError.code === 'string' ? state.lastError.code : MCP_ERROR_CODES.SERVER_ERROR,
      message: state.lastError.message.trim()
    }
  }
  return {
    enabled,
    running,
    port,
    url: buildMcpUrl(port),
    hasToken,
    maskedToken,
    lastError,
    tools: MCP_TOOL_SPECS.map((tool) => ({ name: tool.name, summary: tool.summary }))
  }
}

module.exports = {
  DEFAULT_MCP_PORT,
  MAX_MCP_PORT,
  MCP_BIND_HOST,
  MCP_CONFIG_PATCH_KEYS,
  MCP_CONFIG_SCHEMA_VERSION,
  MCP_ENDPOINT_PATH,
  MCP_ERROR_CODES,
  MCP_TOKEN_PREFIX,
  MCP_TOOL_SPECS,
  MIN_MCP_PORT,
  assertMcpConfigPatch,
  assertMcpPort,
  buildMcpClientConfigSnippet,
  buildMcpUrl,
  createDefaultMcpConfig,
  maskMcpToken,
  sanitizePublicMcpState
}
