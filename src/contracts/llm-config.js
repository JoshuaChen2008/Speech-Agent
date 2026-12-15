'use strict'

const LLM_CONFIG_SCHEMA_VERSION = 1

const LLM_PROVIDER_PRESETS = Object.freeze([
  Object.freeze({
    id: 'deepseek',
    label: 'DeepSeek 官方',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat'
  }),
  Object.freeze({
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini'
  }),
  Object.freeze({
    id: 'dashscope',
    label: '通义千问 DashScope',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus'
  }),
  Object.freeze({
    id: 'siliconflow',
    label: '硅基流动 SiliconFlow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'Qwen/Qwen2.5-72B-Instruct'
  }),
  Object.freeze({
    id: 'custom',
    label: '自定义 OpenAI 兼容接口',
    baseUrl: '',
    defaultModel: ''
  })
])

const LLM_PROVIDER_PRESET_IDS = Object.freeze(LLM_PROVIDER_PRESETS.map((preset) => preset.id))
const LLM_AUTO_REFRESH_OPTIONS = Object.freeze([0, 3, 5, 10])
const LLM_API_KEY_SCOPES = Object.freeze(['absent', 'session_only', 'persistent'])

const LLM_ERROR_CODES = Object.freeze({
  INVALID_INPUT: 'LLM_INVALID_INPUT',
  INVALID_BASE_URL: 'LLM_INVALID_BASE_URL',
  INVALID_PREFERENCES: 'LLM_INVALID_PREFERENCES',
  INVALID_API_KEY: 'LLM_INVALID_API_KEY',
  PROFILE_NOT_FOUND: 'LLM_PROFILE_NOT_FOUND',
  NOT_CONFIGURED: 'LLM_NOT_CONFIGURED',
  API_KEY_MISSING: 'LLM_API_KEY_MISSING',
  PERMISSION_DENIED: 'LLM_PERMISSION_DENIED',
  REDIRECT_REJECTED: 'LLM_REDIRECT_REJECTED',
  AUTH_FAILED: 'LLM_AUTH_FAILED',
  ENDPOINT_NOT_FOUND: 'LLM_ENDPOINT_NOT_FOUND',
  RATE_LIMITED: 'LLM_RATE_LIMITED',
  BAD_REQUEST: 'LLM_BAD_REQUEST',
  SERVER_ERROR: 'LLM_SERVER_ERROR',
  TIMEOUT: 'LLM_TIMEOUT',
  CANCELLED: 'LLM_CANCELLED',
  NETWORK_ERROR: 'LLM_NETWORK_ERROR',
  RESPONSE_TOO_LARGE: 'LLM_RESPONSE_TOO_LARGE',
  INVALID_RESPONSE: 'LLM_INVALID_RESPONSE',
  INTERNAL_ERROR: 'LLM_INTERNAL_ERROR'
})

const PROFILE_ID_PATTERN = /^[A-Za-z0-9._-]+$/
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/
const WHITESPACE_PATTERN = /\s/
const PROFILE_INPUT_KEYS = Object.freeze(['id', 'label', 'presetId', 'baseUrl', 'modelId', 'apiKey'])
const PREFERENCE_KEYS = Object.freeze(['autoSummarizeOnStop', 'autoRefreshMinutes', 'useGlossary'])

function failContract (code, message) {
  const error = new TypeError(message)
  error.code = code
  return error
}

function isPlainObject (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function getLlmProviderPreset (presetId) {
  if (typeof presetId !== 'string') return null
  return LLM_PROVIDER_PRESETS.find((preset) => preset.id === presetId) || null
}

function isLoopbackHostname (hostname) {
  if (typeof hostname !== 'string' || hostname.length === 0) return false
  const normalized = hostname.toLowerCase()
  return normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]'
}

function normalizeBaseUrl (rawUrl) {
  if (typeof rawUrl !== 'string') {
    throw failContract(LLM_ERROR_CODES.INVALID_BASE_URL, 'Base URL must be a string')
  }
  if (CONTROL_CHAR_PATTERN.test(rawUrl)) {
    throw failContract(LLM_ERROR_CODES.INVALID_BASE_URL, 'Base URL contains invalid control characters')
  }
  const trimmed = rawUrl.trim()
  if (trimmed.length === 0 || trimmed.length > 2048 || WHITESPACE_PATTERN.test(trimmed)) {
    throw failContract(LLM_ERROR_CODES.INVALID_BASE_URL, 'Base URL is empty or contains invalid characters')
  }

  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw failContract(LLM_ERROR_CODES.INVALID_BASE_URL, 'Base URL is malformed')
  }

  if (parsed.username || parsed.password) {
    throw failContract(LLM_ERROR_CODES.INVALID_BASE_URL, 'Base URL must not contain embedded credentials')
  }
  if (parsed.search || parsed.hash) {
    throw failContract(LLM_ERROR_CODES.INVALID_BASE_URL, 'Base URL must not contain query parameters or hash fragments')
  }
  if (!parsed.hostname || parsed.hostname === '0.0.0.0') {
    throw failContract(LLM_ERROR_CODES.INVALID_BASE_URL, 'Base URL hostname is invalid')
  }

  const isHttps = parsed.protocol === 'https:'
  const isLoopbackHttp = parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)
  if (!isHttps && !isLoopbackHttp) {
    throw failContract(
      LLM_ERROR_CODES.INVALID_BASE_URL,
      'Base URL must use https:// or loopback http://localhost / http://127.0.0.1'
    )
  }

  const authorityEnd = trimmed.indexOf('/', trimmed.indexOf('://') + 3)
  const rawPath = authorityEnd >= 0 ? trimmed.slice(authorityEnd) : ''
  for (const rawSegment of rawPath.split('/').filter(Boolean)) {
    let decodedRaw
    try {
      decodedRaw = decodeURIComponent(rawSegment)
    } catch {
      throw failContract(LLM_ERROR_CODES.INVALID_BASE_URL, 'Base URL path encoding is invalid')
    }
    if (decodedRaw === '.' || decodedRaw === '..') {
      throw failContract(LLM_ERROR_CODES.INVALID_BASE_URL, 'Base URL must not contain dot path segments')
    }
  }

  const segments = parsed.pathname.split('/').filter(Boolean)
  const normalizedPath = segments.length > 0 ? `/${segments.join('/')}` : ''
  return `${parsed.origin}${normalizedPath}`
}

function assertProfileId (profileId) {
  if (typeof profileId !== 'string') {
    throw failContract(LLM_ERROR_CODES.INVALID_INPUT, 'profileId must be a string')
  }
  if (CONTROL_CHAR_PATTERN.test(profileId)) {
    throw failContract(LLM_ERROR_CODES.INVALID_INPUT, 'profileId contains invalid control characters')
  }
  const trimmed = profileId.trim()
  if (trimmed.length === 0 || trimmed.length > 80 || !PROFILE_ID_PATTERN.test(trimmed)) {
    throw failContract(LLM_ERROR_CODES.INVALID_INPUT, 'profileId has an invalid format')
  }
  return trimmed
}

function assertApiKeyInput (apiKey) {
  if (typeof apiKey !== 'string') {
    throw failContract(LLM_ERROR_CODES.INVALID_API_KEY, 'API key must be a string')
  }
  if (CONTROL_CHAR_PATTERN.test(apiKey)) {
    throw failContract(LLM_ERROR_CODES.INVALID_API_KEY, 'API key contains invalid control characters')
  }
  const trimmed = apiKey.trim()
  if (trimmed.length === 0 || trimmed.length > 4096) {
    throw failContract(LLM_ERROR_CODES.INVALID_API_KEY, 'API key must be between 1 and 4096 characters')
  }
  return trimmed
}

function assertProfileInput (input) {
  if (!isPlainObject(input)) {
    throw failContract(LLM_ERROR_CODES.INVALID_INPUT, 'Profile input must be an object')
  }
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== 'string' || !PROFILE_INPUT_KEYS.includes(key)) {
      throw failContract(LLM_ERROR_CODES.INVALID_INPUT, `Unsupported profile input key: ${String(key)}`)
    }
  }

  let id
  if (input.id !== undefined && input.id !== null) {
    id = assertProfileId(input.id)
  }

  const presetId = input.presetId === undefined ? 'custom' : input.presetId
  if (typeof presetId !== 'string' || !LLM_PROVIDER_PRESET_IDS.includes(presetId)) {
    throw failContract(LLM_ERROR_CODES.INVALID_INPUT, 'Unsupported provider presetId')
  }

  if (typeof input.label !== 'string' || CONTROL_CHAR_PATTERN.test(input.label)) {
    throw failContract(LLM_ERROR_CODES.INVALID_INPUT, 'Profile label must be a valid string')
  }
  const label = input.label.trim()
  if (label.length === 0 || label.length > 80) {
    throw failContract(LLM_ERROR_CODES.INVALID_INPUT, 'Profile label must be 1 to 80 characters')
  }

  const baseUrl = normalizeBaseUrl(input.baseUrl)

  if (typeof input.modelId !== 'string' || CONTROL_CHAR_PATTERN.test(input.modelId)) {
    throw failContract(LLM_ERROR_CODES.INVALID_INPUT, 'modelId must be a valid string')
  }
  const modelId = input.modelId.trim()
  if (modelId.length === 0 || modelId.length > 160) {
    throw failContract(LLM_ERROR_CODES.INVALID_INPUT, 'modelId must be 1 to 160 characters')
  }

  const result = {
    ...(id !== undefined ? { id } : {}),
    label,
    presetId,
    baseUrl,
    modelId
  }

  if (input.apiKey !== undefined) {
    result.apiKey = assertApiKeyInput(input.apiKey)
  }

  return result
}

function assertPreferencesPatch (patch) {
  if (!isPlainObject(patch)) {
    throw failContract(LLM_ERROR_CODES.INVALID_PREFERENCES, 'Preferences patch must be an object')
  }
  for (const key of Reflect.ownKeys(patch)) {
    if (typeof key !== 'string' || !PREFERENCE_KEYS.includes(key)) {
      throw failContract(LLM_ERROR_CODES.INVALID_PREFERENCES, `Unsupported preference key: ${String(key)}`)
    }
  }

  const normalized = {}
  if (Object.hasOwn(patch, 'autoSummarizeOnStop')) {
    if (typeof patch.autoSummarizeOnStop !== 'boolean') {
      throw failContract(LLM_ERROR_CODES.INVALID_PREFERENCES, 'autoSummarizeOnStop must be a boolean')
    }
    normalized.autoSummarizeOnStop = patch.autoSummarizeOnStop
  }
  if (Object.hasOwn(patch, 'autoRefreshMinutes')) {
    if (!Number.isInteger(patch.autoRefreshMinutes) || !LLM_AUTO_REFRESH_OPTIONS.includes(patch.autoRefreshMinutes)) {
      throw failContract(LLM_ERROR_CODES.INVALID_PREFERENCES, 'autoRefreshMinutes must be one of 0, 3, 5, 10')
    }
    normalized.autoRefreshMinutes = patch.autoRefreshMinutes
  }
  if (Object.hasOwn(patch, 'useGlossary')) {
    if (typeof patch.useGlossary !== 'boolean') {
      throw failContract(LLM_ERROR_CODES.INVALID_PREFERENCES, 'useGlossary must be a boolean')
    }
    normalized.useGlossary = patch.useGlossary
  }
  return normalized
}

function createDefaultLlmConfig () {
  return {
    schemaVersion: LLM_CONFIG_SCHEMA_VERSION,
    activeProfileId: null,
    profiles: [],
    preferences: {
      autoSummarizeOnStop: true,
      autoRefreshMinutes: 0,
      useGlossary: true
    }
  }
}

function resolveCredentialStatus (profile, credentialStates) {
  if (!credentialStates) return { present: false, scope: 'absent' }
  let raw
  if (typeof credentialStates === 'function') {
    raw = credentialStates(profile)
  } else if (credentialStates instanceof Map) {
    raw = credentialStates.get(profile.id)
  } else if (isPlainObject(credentialStates)) {
    raw = credentialStates[profile.id]
  }
  const present = Boolean(raw?.present)
  const scope = LLM_API_KEY_SCOPES.includes(raw?.scope)
    ? raw.scope
    : (present ? 'session_only' : 'absent')
  return {
    present: scope !== 'absent' && present,
    scope: present ? scope : 'absent'
  }
}

function sanitizePublicState (config, credentialStates) {
  const defaults = createDefaultLlmConfig()
  const rawProfiles = Array.isArray(config?.profiles) ? config.profiles : []
  const seenIds = new Set()
  const profiles = []

  for (const item of rawProfiles) {
    if (!isPlainObject(item)) continue
    let id
    let label
    let baseUrl
    let modelId
    try {
      id = assertProfileId(item.id)
      if (seenIds.has(id)) continue
      const validated = assertProfileInput({
        id,
        label: item.label,
        presetId: item.presetId === undefined ? 'custom' : item.presetId,
        baseUrl: item.baseUrl,
        modelId: item.modelId
      })
      label = validated.label
      baseUrl = validated.baseUrl
      modelId = validated.modelId
      const presetId = validated.presetId
      const createdAt = Number.isSafeInteger(item.createdAt) && item.createdAt >= 0 ? item.createdAt : 0
      const updatedAt = Number.isSafeInteger(item.updatedAt) && item.updatedAt >= 0 ? item.updatedAt : createdAt
      const cred = resolveCredentialStatus({ id }, credentialStates)

      seenIds.add(id)
      profiles.push({
        id,
        label,
        presetId,
        baseUrl,
        modelId,
        createdAt,
        updatedAt,
        hasApiKey: cred.present,
        apiKeyScope: cred.scope
      })
    } catch {
      continue
    }
  }

  const activeProfileId = typeof config?.activeProfileId === 'string' && seenIds.has(config.activeProfileId)
    ? config.activeProfileId
    : null

  const rawPrefs = isPlainObject(config?.preferences) ? config.preferences : {}
  const preferences = {
    autoSummarizeOnStop: typeof rawPrefs.autoSummarizeOnStop === 'boolean'
      ? rawPrefs.autoSummarizeOnStop
      : defaults.preferences.autoSummarizeOnStop,
    autoRefreshMinutes: Number.isInteger(rawPrefs.autoRefreshMinutes) && LLM_AUTO_REFRESH_OPTIONS.includes(rawPrefs.autoRefreshMinutes)
      ? rawPrefs.autoRefreshMinutes
      : defaults.preferences.autoRefreshMinutes,
    useGlossary: typeof rawPrefs.useGlossary === 'boolean'
      ? rawPrefs.useGlossary
      : defaults.preferences.useGlossary
  }

  return {
    schemaVersion: LLM_CONFIG_SCHEMA_VERSION,
    activeProfileId,
    profiles,
    preferences
  }
}

module.exports = {
  LLM_API_KEY_SCOPES,
  LLM_AUTO_REFRESH_OPTIONS,
  LLM_CONFIG_SCHEMA_VERSION,
  LLM_ERROR_CODES,
  LLM_PROVIDER_PRESET_IDS,
  LLM_PROVIDER_PRESETS,
  assertApiKeyInput,
  assertPreferencesPatch,
  assertProfileId,
  assertProfileInput,
  createDefaultLlmConfig,
  getLlmProviderPreset,
  isLoopbackHostname,
  normalizeBaseUrl,
  sanitizePublicState
}
