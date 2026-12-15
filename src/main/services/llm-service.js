'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const {
  LLM_CONFIG_SCHEMA_VERSION,
  LLM_ERROR_CODES,
  assertApiKeyInput,
  assertPreferencesPatch,
  assertProfileId,
  assertProfileInput,
  createDefaultLlmConfig,
  normalizeBaseUrl,
  sanitizePublicState
} = require('../../contracts/llm-config')

const DEFAULT_FETCH_MODELS_TIMEOUT_MS = 10_000
const DEFAULT_TEST_CONNECTION_TIMEOUT_MS = 15_000
const DEFAULT_CHAT_COMPLETION_TIMEOUT_MS = 60_000
const MAX_LLM_RESPONSE_BYTES = 1024 * 1024
const GENERATION_PATTERN = /^generation\.[a-f0-9]{32}$/
const ALLOWED_CHAT_ROLES = Object.freeze(['system', 'user', 'assistant'])

const ERROR_MESSAGES = Object.freeze({
  [LLM_ERROR_CODES.INVALID_INPUT]: '请求参数无效，请检查输入后重试。',
  [LLM_ERROR_CODES.INVALID_BASE_URL]: 'API 地址无效，仅支持 HTTPS 或本机回环地址（localhost / 127.0.0.1）。',
  [LLM_ERROR_CODES.INVALID_PREFERENCES]: '偏好设置参数无效。',
  [LLM_ERROR_CODES.INVALID_API_KEY]: 'API 密钥格式无效，请检查后重试。',
  [LLM_ERROR_CODES.PROFILE_NOT_FOUND]: '未找到指定的模型配置。',
  [LLM_ERROR_CODES.NOT_CONFIGURED]: '尚未选择可用的默认模型配置。',
  [LLM_ERROR_CODES.API_KEY_MISSING]: '未配置 API 密钥，请先保存密钥。',
  [LLM_ERROR_CODES.PERMISSION_DENIED]: '当前窗口无权执行该操作。',
  [LLM_ERROR_CODES.REDIRECT_REJECTED]: '模型服务返回了重定向响应，已出于安全原因拦截。',
  [LLM_ERROR_CODES.AUTH_FAILED]: 'API 密钥无效或权限不足（401/403），请检查密钥与服务商配置。',
  [LLM_ERROR_CODES.ENDPOINT_NOT_FOUND]: '接口路径或模型不存在（404），请检查 Base URL 与模型名称。',
  [LLM_ERROR_CODES.RATE_LIMITED]: '请求过于频繁或额度受限（429），请稍后重试。',
  [LLM_ERROR_CODES.BAD_REQUEST]: '模型服务拒绝了请求参数（400/422），请核对模型名称或参数配置。',
  [LLM_ERROR_CODES.SERVER_ERROR]: '模型服务暂时不可用（服务端错误），请稍后重试。',
  [LLM_ERROR_CODES.TIMEOUT]: '请求超时，请检查网络连接或服务商地址是否可达。',
  [LLM_ERROR_CODES.CANCELLED]: '请求已取消。',
  [LLM_ERROR_CODES.NETWORK_ERROR]: '无法连接到模型服务，请检查网络、代理或 API 地址。',
  [LLM_ERROR_CODES.RESPONSE_TOO_LARGE]: '模型服务响应体超过 1 MiB 上限，已安全中止读取。',
  [LLM_ERROR_CODES.INVALID_RESPONSE]: '模型服务返回了无法解析的响应格式。',
  [LLM_ERROR_CODES.INTERNAL_ERROR]: '模型配置服务暂时不可用，请稍后重试。'
})

class LlmServiceError extends Error {
  constructor (code, message = ERROR_MESSAGES[code] || ERROR_MESSAGES[LLM_ERROR_CODES.INTERNAL_ERROR]) {
    super(message)
    this.name = 'LlmServiceError'
    this.code = code
  }
}

function profileVaultSlotKey (profileId) {
  return `llm.profile.${profileId}`
}

function profileVaultSlotId (profileId) {
  const digest = crypto.createHash('sha256').update(profileVaultSlotKey(profileId)).digest('hex').slice(0, 32)
  return `slot.${digest}`
}

function isPlainObject (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function classifyHttpStatus (status) {
  if (status >= 300 && status < 400) return LLM_ERROR_CODES.REDIRECT_REJECTED
  if (status === 401 || status === 403) return LLM_ERROR_CODES.AUTH_FAILED
  if (status === 404) return LLM_ERROR_CODES.ENDPOINT_NOT_FOUND
  if (status === 429) return LLM_ERROR_CODES.RATE_LIMITED
  if (status === 408 || status === 504) return LLM_ERROR_CODES.TIMEOUT
  if (status >= 500) return LLM_ERROR_CODES.SERVER_ERROR
  return LLM_ERROR_CODES.BAD_REQUEST
}

function toLlmServiceError (error) {
  if (error instanceof LlmServiceError) return error
  const code = error?.code
  if (code && Object.hasOwn(ERROR_MESSAGES, code)) {
    return new LlmServiceError(code, ERROR_MESSAGES[code])
  }
  return new LlmServiceError(LLM_ERROR_CODES.INTERNAL_ERROR)
}

function cancelBodyQuietly (response) {
  try {
    Promise.resolve(response?.body?.cancel?.()).catch(() => {})
  } catch {}
}

function extractMessageContent (choice) {
  const content = choice?.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts = []
    for (const part of content) {
      if (typeof part === 'string') parts.push(part)
      else if (part && typeof part === 'object' && typeof part.text === 'string') parts.push(part.text)
    }
    return parts.join('')
  }
  return null
}

function normalizeUsage (usage) {
  if (!isPlainObject(usage)) return null
  const promptTokens = Number.isSafeInteger(usage.prompt_tokens) ? usage.prompt_tokens : null
  const completionTokens = Number.isSafeInteger(usage.completion_tokens) ? usage.completion_tokens : null
  const totalTokens = Number.isSafeInteger(usage.total_tokens) ? usage.total_tokens : null
  if (promptTokens === null && completionTokens === null && totalTokens === null) return null
  return { promptTokens, completionTokens, totalTokens }
}

class LlmService {
  constructor (options = {}) {
    if (typeof options.configPath !== 'string' || options.configPath.trim().length === 0) {
      throw new TypeError('configPath is required')
    }
    if (!options.credentialVault || typeof options.credentialVault.borrow !== 'function' || typeof options.credentialVault.state !== 'function') {
      throw new TypeError('credentialVault matching CredentialVault interface is required')
    }
    this.configPath = path.resolve(options.configPath)
    this.credentialVault = options.credentialVault
    this.fetch = options.fetch || globalThis.fetch
    if (typeof this.fetch !== 'function') {
      throw new TypeError('fetch implementation is required')
    }
    this.fs = options.fs || fs
    this.now = typeof options.now === 'function' ? options.now : Date.now
    this.maxResponseBytes = Number.isInteger(options.maxResponseBytes) && options.maxResponseBytes > 0
      ? options.maxResponseBytes
      : MAX_LLM_RESPONSE_BYTES
    this.supportsTransactionalVault = typeof this.credentialVault.prepareSet === 'function' &&
      typeof this.credentialVault.commitSet === 'function' &&
      typeof this.credentialVault.rollbackSet === 'function' &&
      typeof this.credentialVault.prepareClear === 'function' &&
      typeof this.credentialVault.commitClear === 'function' &&
      typeof this.credentialVault.rollbackClear === 'function'

    this.config = createDefaultLlmConfig()
    this.vaultMeta = new Map()
    this.load()
  }

  load () {
    this.config = createDefaultLlmConfig()
    this.vaultMeta.clear()

    if (!this.fs.existsSync(this.configPath)) {
      this.recoverVault()
      return
    }

    let parsed
    try {
      parsed = JSON.parse(this.fs.readFileSync(this.configPath, 'utf8'))
    } catch {
      this.recoverVault()
      return
    }

    if (!isPlainObject(parsed)) {
      this.recoverVault()
      return
    }

    const sanitized = sanitizePublicState(parsed)
    const rawMetaById = new Map()
    if (Array.isArray(parsed.profiles)) {
      for (const item of parsed.profiles) {
        if (!isPlainObject(item) || typeof item.id !== 'string') continue
        const persistence = item.credentialPersistence === 'persistent' &&
          typeof item.credentialGeneration === 'string' &&
          GENERATION_PATTERN.test(item.credentialGeneration)
          ? 'persistent'
          : 'absent'
        const generation = persistence === 'persistent' ? item.credentialGeneration : null
        rawMetaById.set(item.id, { persistence, generation })
      }
    }

    this.config = {
      schemaVersion: LLM_CONFIG_SCHEMA_VERSION,
      activeProfileId: sanitized.activeProfileId,
      profiles: sanitized.profiles.map((profile) => ({
        id: profile.id,
        label: profile.label,
        presetId: profile.presetId,
        baseUrl: profile.baseUrl,
        modelId: profile.modelId,
        createdAt: profile.createdAt,
        updatedAt: profile.updatedAt
      })),
      preferences: { ...sanitized.preferences }
    }

    for (const profile of this.config.profiles) {
      this.vaultMeta.set(profile.id, rawMetaById.get(profile.id) || { persistence: 'absent', generation: null })
    }

    this.recoverVault()
  }

  recoverVault () {
    if (typeof this.credentialVault.recover !== 'function') return
    const records = this.config.profiles.map((profile) => {
      const meta = this.getVaultMeta(profile.id)
      return {
        credential_slot_id: profileVaultSlotId(profile.id),
        credential_persistence: meta.persistence,
        credential_generation: meta.generation
      }
    })
    try {
      this.credentialVault.recover(records)
    } catch {
      // Do not fail application startup on vault recovery noise.
    }
  }

  getVaultMeta (profileId) {
    return this.vaultMeta.get(profileId) || { persistence: 'absent', generation: null }
  }

  getCredentialState (profileId) {
    const slotId = profileVaultSlotId(profileId)
    const meta = this.getVaultMeta(profileId)
    try {
      return this.credentialVault.state(slotId, meta.persistence, meta.generation)
    } catch {
      return { present: false, scope: 'absent' }
    }
  }

  cloneInternalSnapshot () {
    return {
      config: {
        schemaVersion: LLM_CONFIG_SCHEMA_VERSION,
        activeProfileId: this.config.activeProfileId,
        profiles: this.config.profiles.map((profile) => ({ ...profile })),
        preferences: { ...this.config.preferences }
      },
      vaultMeta: new Map(
        Array.from(this.vaultMeta.entries(), ([id, meta]) => [id, { ...meta }])
      )
    }
  }

  restoreInternalSnapshot (snapshot) {
    this.config = snapshot.config
    this.vaultMeta = snapshot.vaultMeta
  }

  serializeForDisk () {
    return {
      schemaVersion: LLM_CONFIG_SCHEMA_VERSION,
      activeProfileId: this.config.activeProfileId,
      profiles: this.config.profiles.map((profile) => {
        const meta = this.getVaultMeta(profile.id)
        const entry = {
          id: profile.id,
          label: profile.label,
          presetId: profile.presetId,
          baseUrl: profile.baseUrl,
          modelId: profile.modelId,
          createdAt: profile.createdAt,
          updatedAt: profile.updatedAt
        }
        if (meta.persistence === 'persistent' && meta.generation) {
          entry.credentialPersistence = meta.persistence
          entry.credentialGeneration = meta.generation
        }
        return entry
      }),
      preferences: { ...this.config.preferences }
    }
  }

  persistAtomic () {
    const dir = path.dirname(this.configPath)
    this.fs.mkdirSync(dir, { recursive: true })
    const tempPath = `${this.configPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
    const payload = JSON.stringify(this.serializeForDisk(), null, 2)
    try {
      this.fs.writeFileSync(tempPath, payload, 'utf8')
      this.fs.renameSync(tempPath, this.configPath)
    } catch (error) {
      try { this.fs.rmSync(tempPath, { force: true }) } catch {}
      throw error
    }
  }

  getPublicState () {
    const states = new Map()
    for (const profile of this.config.profiles) {
      states.set(profile.id, this.getCredentialState(profile.id))
    }
    return sanitizePublicState(this.config, states)
  }

  generateProfileId (presetId) {
    const prefix = presetId || 'custom'
    for (let attempt = 0; attempt < 16; attempt++) {
      const candidate = `${prefix}-${crypto.randomBytes(4).toString('hex')}`
      if (!this.config.profiles.some((profile) => profile.id === candidate)) {
        return candidate
      }
    }
    return `${prefix}-${crypto.randomUUID()}`
  }

  findProfile (profileId) {
    if (typeof profileId !== 'string') return null
    return this.config.profiles.find((profile) => profile.id === profileId) || null
  }

  resolveTargetProfile (profileId) {
    if (profileId !== undefined && profileId !== null) {
      let normalizedId
      try {
        normalizedId = assertProfileId(profileId)
      } catch (error) {
        throw toLlmServiceError(error)
      }
      const profile = this.findProfile(normalizedId)
      if (!profile) {
        throw new LlmServiceError(LLM_ERROR_CODES.PROFILE_NOT_FOUND)
      }
      return profile
    }
    if (!this.config.activeProfileId) {
      throw new LlmServiceError(LLM_ERROR_CODES.NOT_CONFIGURED)
    }
    const active = this.findProfile(this.config.activeProfileId)
    if (!active) {
      throw new LlmServiceError(LLM_ERROR_CODES.NOT_CONFIGURED)
    }
    return active
  }

  saveProfile (input) {
    let validated
    try {
      validated = assertProfileInput(input)
    } catch (error) {
      throw toLlmServiceError(error)
    }

    const snapshot = this.cloneInternalSnapshot()
    const timestamp = this.now()
    const existingIndex = validated.id
      ? this.config.profiles.findIndex((profile) => profile.id === validated.id)
      : -1

    let profileId
    if (existingIndex >= 0) {
      const existing = this.config.profiles[existingIndex]
      profileId = existing.id
      this.config.profiles[existingIndex] = {
        id: profileId,
        label: validated.label,
        presetId: validated.presetId,
        baseUrl: validated.baseUrl,
        modelId: validated.modelId,
        createdAt: existing.createdAt,
        updatedAt: timestamp
      }
    } else {
      profileId = validated.id || this.generateProfileId(validated.presetId)
      this.config.profiles.push({
        id: profileId,
        label: validated.label,
        presetId: validated.presetId,
        baseUrl: validated.baseUrl,
        modelId: validated.modelId,
        createdAt: timestamp,
        updatedAt: timestamp
      })
      if (!this.vaultMeta.has(profileId)) {
        this.vaultMeta.set(profileId, { persistence: 'absent', generation: null })
      }
      if (this.config.activeProfileId === null) {
        this.config.activeProfileId = profileId
      }
    }

    let setToken = null
    try {
      if (validated.apiKey !== undefined) {
        const slotId = profileVaultSlotId(profileId)
        const previous = this.getVaultMeta(profileId)
        if (this.supportsTransactionalVault) {
          setToken = this.credentialVault.prepareSet(slotId, validated.apiKey, {
            persistence: previous.persistence,
            generation: previous.generation
          })
          this.vaultMeta.set(profileId, setToken.state.scope === 'persistent'
            ? { persistence: 'persistent', generation: setToken.state.generation }
            : { persistence: 'absent', generation: null })
        } else {
          const state = this.credentialVault.set(slotId, validated.apiKey)
          this.vaultMeta.set(profileId, state?.scope === 'persistent'
            ? { persistence: 'persistent', generation: state.generation || null }
            : { persistence: 'absent', generation: null })
        }
      }
      this.persistAtomic()
      if (setToken) this.credentialVault.commitSet(setToken)
    } catch {
      if (setToken) {
        try { this.credentialVault.rollbackSet(setToken) } catch {}
      }
      this.restoreInternalSnapshot(snapshot)
      throw new LlmServiceError(LLM_ERROR_CODES.INTERNAL_ERROR)
    }

    return this.getPublicState()
  }

  deleteProfile (profileId) {
    let normalizedId
    try {
      normalizedId = assertProfileId(profileId)
    } catch (error) {
      throw toLlmServiceError(error)
    }

    const index = this.config.profiles.findIndex((profile) => profile.id === normalizedId)
    if (index < 0) {
      throw new LlmServiceError(LLM_ERROR_CODES.PROFILE_NOT_FOUND)
    }

    const snapshot = this.cloneInternalSnapshot()
    const slotId = profileVaultSlotId(normalizedId)
    const previous = this.getVaultMeta(normalizedId)
    let clearToken = null

    try {
      if (this.supportsTransactionalVault) {
        clearToken = this.credentialVault.prepareClear(slotId, previous.persistence, previous.generation)
      }
      this.config.profiles.splice(index, 1)
      this.vaultMeta.delete(normalizedId)
      if (this.config.activeProfileId === normalizedId) {
        this.config.activeProfileId = this.config.profiles[0]?.id ?? null
      }
      this.persistAtomic()
      if (clearToken) {
        this.credentialVault.commitClear(clearToken)
      } else if (typeof this.credentialVault.clear === 'function') {
        this.credentialVault.clear(slotId)
      }
    } catch {
      if (clearToken) {
        try { this.credentialVault.rollbackClear(clearToken) } catch {}
      }
      this.restoreInternalSnapshot(snapshot)
      throw new LlmServiceError(LLM_ERROR_CODES.INTERNAL_ERROR)
    }

    return this.getPublicState()
  }

  setActiveProfile (profileId) {
    let nextActiveId = null
    if (profileId !== null) {
      try {
        nextActiveId = assertProfileId(profileId)
      } catch (error) {
        throw toLlmServiceError(error)
      }
      if (!this.findProfile(nextActiveId)) {
        throw new LlmServiceError(LLM_ERROR_CODES.PROFILE_NOT_FOUND)
      }
    }

    const snapshot = this.cloneInternalSnapshot()
    try {
      this.config.activeProfileId = nextActiveId
      this.persistAtomic()
    } catch {
      this.restoreInternalSnapshot(snapshot)
      throw new LlmServiceError(LLM_ERROR_CODES.INTERNAL_ERROR)
    }

    return this.getPublicState()
  }

  setApiKey (profileId, apiKey) {
    let normalizedId
    let normalizedKey
    try {
      normalizedId = assertProfileId(profileId)
      normalizedKey = assertApiKeyInput(apiKey)
    } catch (error) {
      throw toLlmServiceError(error)
    }

    const profile = this.findProfile(normalizedId)
    if (!profile) {
      throw new LlmServiceError(LLM_ERROR_CODES.PROFILE_NOT_FOUND)
    }

    const snapshot = this.cloneInternalSnapshot()
    const slotId = profileVaultSlotId(normalizedId)
    const previous = this.getVaultMeta(normalizedId)
    let setToken = null

    try {
      if (this.supportsTransactionalVault) {
        setToken = this.credentialVault.prepareSet(slotId, normalizedKey, {
          persistence: previous.persistence,
          generation: previous.generation
        })
        this.vaultMeta.set(normalizedId, setToken.state.scope === 'persistent'
          ? { persistence: 'persistent', generation: setToken.state.generation }
          : { persistence: 'absent', generation: null })
      } else {
        const state = this.credentialVault.set(slotId, normalizedKey)
        this.vaultMeta.set(normalizedId, state?.scope === 'persistent'
          ? { persistence: 'persistent', generation: state.generation || null }
          : { persistence: 'absent', generation: null })
      }
      profile.updatedAt = this.now()
      this.persistAtomic()
      if (setToken) this.credentialVault.commitSet(setToken)
    } catch {
      if (setToken) {
        try { this.credentialVault.rollbackSet(setToken) } catch {}
      }
      this.restoreInternalSnapshot(snapshot)
      throw new LlmServiceError(LLM_ERROR_CODES.INTERNAL_ERROR)
    }

    return this.getPublicState()
  }

  clearApiKey (profileId) {
    let normalizedId
    try {
      normalizedId = assertProfileId(profileId)
    } catch (error) {
      throw toLlmServiceError(error)
    }

    const profile = this.findProfile(normalizedId)
    if (!profile) {
      throw new LlmServiceError(LLM_ERROR_CODES.PROFILE_NOT_FOUND)
    }

    const snapshot = this.cloneInternalSnapshot()
    const slotId = profileVaultSlotId(normalizedId)
    const previous = this.getVaultMeta(normalizedId)
    let clearToken = null

    try {
      if (this.supportsTransactionalVault) {
        clearToken = this.credentialVault.prepareClear(slotId, previous.persistence, previous.generation)
      }
      this.vaultMeta.set(normalizedId, { persistence: 'absent', generation: null })
      profile.updatedAt = this.now()
      this.persistAtomic()
      if (clearToken) {
        this.credentialVault.commitClear(clearToken)
      } else if (typeof this.credentialVault.clear === 'function') {
        this.credentialVault.clear(slotId)
      }
    } catch {
      if (clearToken) {
        try { this.credentialVault.rollbackClear(clearToken) } catch {}
      }
      this.restoreInternalSnapshot(snapshot)
      throw new LlmServiceError(LLM_ERROR_CODES.INTERNAL_ERROR)
    }

    return this.getPublicState()
  }

  updatePreferences (patch) {
    let validated
    try {
      validated = assertPreferencesPatch(patch)
    } catch (error) {
      throw toLlmServiceError(error)
    }

    const snapshot = this.cloneInternalSnapshot()
    try {
      this.config.preferences = {
        ...this.config.preferences,
        ...validated
      }
      this.persistAtomic()
    } catch {
      this.restoreInternalSnapshot(snapshot)
      throw new LlmServiceError(LLM_ERROR_CODES.INTERNAL_ERROR)
    }

    return this.getPublicState()
  }

  hasConfiguredActiveProfile () {
    if (!this.config.activeProfileId) return false
    const active = this.findProfile(this.config.activeProfileId)
    if (!active || !active.baseUrl || !active.modelId) return false
    const cred = this.getCredentialState(active.id)
    return cred?.present === true
  }

  async readBoundedJson (response, signal) {
    const declared = response?.headers?.get?.('content-length')
    const declaredBytes = typeof declared === 'string' && /^\d+$/.test(declared.trim())
      ? Number(declared.trim())
      : null
    if (declaredBytes !== null && declaredBytes > this.maxResponseBytes) {
      cancelBodyQuietly(response)
      throw new LlmServiceError(LLM_ERROR_CODES.RESPONSE_TOO_LARGE)
    }

    if (typeof response?.body?.getReader === 'function') {
      const reader = response.body.getReader()
      const chunks = []
      let totalBytes = 0
      const abortListener = () => {
        try { Promise.resolve(reader.cancel()).catch(() => {}) } catch {}
      }
      signal?.addEventListener('abort', abortListener, { once: true })
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          if (!(value instanceof Uint8Array)) {
            throw new LlmServiceError(LLM_ERROR_CODES.INVALID_RESPONSE)
          }
          totalBytes += value.byteLength
          if (totalBytes > this.maxResponseBytes) {
            try { Promise.resolve(reader.cancel()).catch(() => {}) } catch {}
            throw new LlmServiceError(LLM_ERROR_CODES.RESPONSE_TOO_LARGE)
          }
          chunks.push(Buffer.from(value))
        }
        const text = Buffer.concat(chunks, totalBytes).toString('utf8')
        try {
          return JSON.parse(text)
        } catch {
          throw new LlmServiceError(LLM_ERROR_CODES.INVALID_RESPONSE)
        }
      } finally {
        signal?.removeEventListener('abort', abortListener)
        try { reader.releaseLock() } catch {}
      }
    }

    if (typeof response?.text === 'function') {
      const text = await response.text()
      if (Buffer.byteLength(text, 'utf8') > this.maxResponseBytes) {
        throw new LlmServiceError(LLM_ERROR_CODES.RESPONSE_TOO_LARGE)
      }
      try {
        return JSON.parse(text)
      } catch {
        throw new LlmServiceError(LLM_ERROR_CODES.INVALID_RESPONSE)
      }
    }

    if (typeof response?.json === 'function') {
      const data = await response.json()
      if (Buffer.byteLength(JSON.stringify(data) || '', 'utf8') > this.maxResponseBytes) {
        throw new LlmServiceError(LLM_ERROR_CODES.RESPONSE_TOO_LARGE)
      }
      return data
    }

    throw new LlmServiceError(LLM_ERROR_CODES.INVALID_RESPONSE)
  }

  async performJsonRequest ({ profile, endpointPath, method, bodyObject, timeoutMs, signal }) {
    let baseUrl
    try {
      baseUrl = normalizeBaseUrl(profile.baseUrl)
    } catch (error) {
      throw toLlmServiceError(error)
    }

    if (signal?.aborted) {
      throw new LlmServiceError(LLM_ERROR_CODES.CANCELLED)
    }

    const credState = this.getCredentialState(profile.id)
    if (!credState?.present) {
      throw new LlmServiceError(LLM_ERROR_CODES.API_KEY_MISSING)
    }

    const slotId = profileVaultSlotId(profile.id)
    const meta = this.getVaultMeta(profile.id)
    const targetUrl = `${baseUrl}${endpointPath}`
    const expectedOrigin = new URL(baseUrl).origin

    let borrowedResult
    try {
      borrowedResult = await this.credentialVault.borrow(slotId, meta.persistence, meta.generation, async (secretBuffer) => {
        const controller = new AbortController()
        let timedOut = false
        let callerAborted = false
        let timer = null

        const onCallerAbort = () => {
          callerAborted = true
          controller.abort()
        }
        signal?.addEventListener('abort', onCallerAbort, { once: true })
        timer = setTimeout(() => {
          timedOut = true
          controller.abort()
        }, timeoutMs)

        const headers = {
          Authorization: `Bearer ${secretBuffer.toString('utf8')}`,
          Accept: 'application/json'
        }
        if (bodyObject !== undefined) {
          headers['Content-Type'] = 'application/json'
        }

        try {
          let response
          try {
            response = await this.fetch(targetUrl, {
              method,
              headers,
              body: bodyObject !== undefined ? JSON.stringify(bodyObject) : undefined,
              redirect: 'manual',
              credentials: 'omit',
              signal: controller.signal
            })
          } catch (error) {
            if (callerAborted || signal?.aborted) throw new LlmServiceError(LLM_ERROR_CODES.CANCELLED)
            if (timedOut || error?.name === 'TimeoutError') throw new LlmServiceError(LLM_ERROR_CODES.TIMEOUT)
            if (error?.code === 'REDIRECT_REJECTED') throw new LlmServiceError(LLM_ERROR_CODES.REDIRECT_REJECTED)
            throw new LlmServiceError(LLM_ERROR_CODES.NETWORK_ERROR)
          }

          if (callerAborted || signal?.aborted) {
            cancelBodyQuietly(response)
            throw new LlmServiceError(LLM_ERROR_CODES.CANCELLED)
          }
          if (timedOut) {
            cancelBodyQuietly(response)
            throw new LlmServiceError(LLM_ERROR_CODES.TIMEOUT)
          }

          const status = Number.isInteger(response?.status) ? response.status : 0
          if (status >= 300 && status < 400) {
            cancelBodyQuietly(response)
            throw new LlmServiceError(LLM_ERROR_CODES.REDIRECT_REJECTED)
          }
          if (response?.url) {
            try {
              if (new URL(response.url).origin !== expectedOrigin) {
                cancelBodyQuietly(response)
                throw new LlmServiceError(LLM_ERROR_CODES.REDIRECT_REJECTED)
              }
            } catch (error) {
              if (error instanceof LlmServiceError) throw error
              cancelBodyQuietly(response)
              throw new LlmServiceError(LLM_ERROR_CODES.REDIRECT_REJECTED)
            }
          }
          if (!response?.ok && !(status >= 200 && status < 300)) {
            cancelBodyQuietly(response)
            throw new LlmServiceError(classifyHttpStatus(status))
          }

          try {
            return await this.readBoundedJson(response, controller.signal)
          } catch (error) {
            if (error instanceof LlmServiceError) throw error
            if (callerAborted || signal?.aborted) throw new LlmServiceError(LLM_ERROR_CODES.CANCELLED)
            if (timedOut || error?.name === 'TimeoutError') throw new LlmServiceError(LLM_ERROR_CODES.TIMEOUT)
            throw new LlmServiceError(LLM_ERROR_CODES.INVALID_RESPONSE)
          }
        } finally {
          headers.Authorization = ''
          if (timer) clearTimeout(timer)
          signal?.removeEventListener('abort', onCallerAbort)
        }
      })
    } catch (error) {
      if (error instanceof LlmServiceError) throw error
      if (error?.code === 'AGENT_CREDENTIAL_UNAVAILABLE') {
        throw new LlmServiceError(LLM_ERROR_CODES.API_KEY_MISSING)
      }
      throw toLlmServiceError(error)
    }

    return borrowedResult
  }

  async fetchModels (profileId) {
    const profile = this.resolveTargetProfile(profileId)
    const payload = await this.performJsonRequest({
      profile,
      endpointPath: '/models',
      method: 'GET',
      timeoutMs: DEFAULT_FETCH_MODELS_TIMEOUT_MS
    })

    if (!isPlainObject(payload) || !Array.isArray(payload.data)) {
      throw new LlmServiceError(LLM_ERROR_CODES.INVALID_RESPONSE)
    }

    const seen = new Set()
    const models = []
    for (const item of payload.data) {
      const id = typeof item?.id === 'string' ? item.id.trim() : ''
      if (!id || id.length > 256 || seen.has(id)) continue
      seen.add(id)
      models.push(id)
    }
    return models
  }

  async testConnection (profileId) {
    const startedAt = this.now()
    try {
      const profile = this.resolveTargetProfile(profileId)
      const payload = await this.performJsonRequest({
        profile,
        endpointPath: '/chat/completions',
        method: 'POST',
        bodyObject: {
          model: profile.modelId,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 16,
          stream: false
        },
        timeoutMs: DEFAULT_TEST_CONNECTION_TIMEOUT_MS
      })

      if (!isPlainObject(payload) || !Array.isArray(payload.choices) || payload.choices.length === 0) {
        throw new LlmServiceError(LLM_ERROR_CODES.INVALID_RESPONSE)
      }

      const latencyMs = Math.max(0, Math.round(this.now() - startedAt))
      const model = typeof payload.model === 'string' && payload.model.trim().length > 0
        ? payload.model.trim()
        : profile.modelId
      return { ok: true, model, latencyMs }
    } catch (error) {
      const normalized = toLlmServiceError(error)
      const latencyMs = Math.max(0, Math.round(this.now() - startedAt))
      return {
        ok: false,
        error: {
          code: normalized.code,
          message: normalized.message
        },
        latencyMs
      }
    }
  }

  async chatCompletion ({
    profileId,
    messages,
    temperature,
    maxTokens,
    responseFormat,
    signal,
    timeoutMs = DEFAULT_CHAT_COMPLETION_TIMEOUT_MS
  } = {}) {
    const profile = this.resolveTargetProfile(profileId)

    if (!Array.isArray(messages) || messages.length === 0) {
      throw new LlmServiceError(LLM_ERROR_CODES.INVALID_INPUT, 'messages 不能为空。')
    }
    const normalizedMessages = messages.map((msg) => {
      if (!isPlainObject(msg) || !ALLOWED_CHAT_ROLES.includes(msg.role) || typeof msg.content !== 'string') {
        throw new LlmServiceError(LLM_ERROR_CODES.INVALID_INPUT, 'messages 格式无效。')
      }
      return { role: msg.role, content: msg.content }
    })

    if (temperature !== undefined && (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
      throw new LlmServiceError(LLM_ERROR_CODES.INVALID_INPUT, 'temperature 参数无效。')
    }
    if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 131072)) {
      throw new LlmServiceError(LLM_ERROR_CODES.INVALID_INPUT, 'maxTokens 参数无效。')
    }
    if (responseFormat !== undefined && !isPlainObject(responseFormat)) {
      throw new LlmServiceError(LLM_ERROR_CODES.INVALID_INPUT, 'responseFormat 参数无效。')
    }
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new LlmServiceError(LLM_ERROR_CODES.INVALID_INPUT, 'timeoutMs 参数无效。')
    }

    const bodyObject = {
      model: profile.modelId,
      messages: normalizedMessages,
      stream: false
    }
    if (temperature !== undefined) bodyObject.temperature = temperature
    if (maxTokens !== undefined) bodyObject.max_tokens = maxTokens
    if (responseFormat !== undefined) bodyObject.response_format = responseFormat

    const payload = await this.performJsonRequest({
      profile,
      endpointPath: '/chat/completions',
      method: 'POST',
      bodyObject,
      timeoutMs,
      signal
    })

    if (!isPlainObject(payload) || !Array.isArray(payload.choices) || payload.choices.length === 0) {
      throw new LlmServiceError(LLM_ERROR_CODES.INVALID_RESPONSE)
    }

    const firstChoice = payload.choices[0]
    const content = extractMessageContent(firstChoice)
    if (content === null) {
      throw new LlmServiceError(LLM_ERROR_CODES.INVALID_RESPONSE)
    }

    return {
      content,
      model: typeof payload.model === 'string' && payload.model.trim().length > 0 ? payload.model.trim() : profile.modelId,
      usage: normalizeUsage(payload.usage),
      finishReason: typeof firstChoice?.finish_reason === 'string' ? firstChoice.finish_reason : null
    }
  }

  close () {
    try {
      this.credentialVault.close?.()
    } catch {}
  }
}

module.exports = {
  DEFAULT_CHAT_COMPLETION_TIMEOUT_MS,
  DEFAULT_FETCH_MODELS_TIMEOUT_MS,
  DEFAULT_TEST_CONNECTION_TIMEOUT_MS,
  ERROR_MESSAGES,
  LlmService,
  LlmServiceError,
  MAX_LLM_RESPONSE_BYTES,
  profileVaultSlotId,
  profileVaultSlotKey
}
