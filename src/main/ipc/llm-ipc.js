'use strict'

const {
  LLM_ERROR_CODES,
  assertApiKeyInput,
  assertPreferencesPatch,
  assertProfileId,
  assertProfileInput,
  sanitizePublicState
} = require('../../contracts/llm-config')
const { ERROR_MESSAGES, LlmServiceError } = require('../services/llm-service')

const LLM_IPC_CHANNELS = Object.freeze({
  GET_STATE: 'llm:get-state',
  SAVE_PROFILE: 'llm:save-profile',
  DELETE_PROFILE: 'llm:delete-profile',
  SET_ACTIVE_PROFILE: 'llm:set-active-profile',
  SET_API_KEY: 'llm:set-api-key',
  CLEAR_API_KEY: 'llm:clear-api-key',
  UPDATE_PREFERENCES: 'llm:update-preferences',
  FETCH_MODELS: 'llm:fetch-models',
  TEST_CONNECTION: 'llm:test-connection'
})

const KNOWN_ERROR_CODES = new Set(Object.values(LLM_ERROR_CODES))

function isPlainObject (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function invalidInput (message = '请求参数无效，请检查输入后重试。') {
  return new LlmServiceError(LLM_ERROR_CODES.INVALID_INPUT, message)
}

function parseExactKeys (value, allowedKeys) {
  if (!isPlainObject(value)) throw invalidInput()
  const keys = Reflect.ownKeys(value)
  if (keys.some((key) => typeof key !== 'string' || !allowedKeys.includes(key))) {
    throw invalidInput()
  }
  for (const key of allowedKeys) {
    if (!Object.hasOwn(value, key)) throw invalidInput()
  }
  return value
}

function parseProfileIdPayload (args, { allowNull = false } = {}) {
  if (args.length !== 1) throw invalidInput()
  const raw = args[0]
  if (allowNull && raw === null) return null
  if (typeof raw === 'string') return assertProfileId(raw)
  const obj = parseExactKeys(raw, ['profileId'])
  if (allowNull && obj.profileId === null) return null
  return assertProfileId(obj.profileId)
}

function parseSetApiKeyPayload (args) {
  if (args.length === 1) {
    const obj = parseExactKeys(args[0], ['profileId', 'apiKey'])
    return {
      profileId: assertProfileId(obj.profileId),
      apiKey: assertApiKeyInput(obj.apiKey)
    }
  }
  if (args.length === 2) {
    return {
      profileId: assertProfileId(args[0]),
      apiKey: assertApiKeyInput(args[1])
    }
  }
  throw invalidInput()
}

function toPublicIpcError (error) {
  const code = typeof error?.code === 'string' && KNOWN_ERROR_CODES.has(error.code)
    ? error.code
    : LLM_ERROR_CODES.INTERNAL_ERROR
  const message = ERROR_MESSAGES[code] || ERROR_MESSAGES[LLM_ERROR_CODES.INTERNAL_ERROR]
  return { code, message }
}

function registerLlmIpc ({ ipcMain, llmService, assertSender, onPreferencesUpdated = null } = {}) {
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new TypeError('ipcMain with handle() is required')
  }
  if (!llmService || typeof llmService !== 'object') {
    throw new TypeError('llmService is required')
  }
  if (typeof assertSender !== 'function') {
    throw new TypeError('assertSender function is required')
  }

  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (event, ...args) => {
      try {
        const authorized = assertSender(event, channel)
        if (authorized === false) {
          return {
            ok: false,
            error: {
              code: LLM_ERROR_CODES.PERMISSION_DENIED,
              message: ERROR_MESSAGES[LLM_ERROR_CODES.PERMISSION_DENIED]
            }
          }
        }
      } catch {
        return {
          ok: false,
          error: {
            code: LLM_ERROR_CODES.PERMISSION_DENIED,
            message: ERROR_MESSAGES[LLM_ERROR_CODES.PERMISSION_DENIED]
          }
        }
      }

      try {
        const value = await fn(...args)
        return { ok: true, value }
      } catch (error) {
        return { ok: false, error: toPublicIpcError(error) }
      }
    })
  }

  const projectState = (state) => {
    if (!isPlainObject(state)) {
      throw new LlmServiceError(LLM_ERROR_CODES.INTERNAL_ERROR)
    }
    return sanitizePublicState(state, (profile) => {
      const source = Array.isArray(state.profiles)
        ? state.profiles.find((item) => item?.id === profile.id)
        : null
      return {
        present: Boolean(source?.hasApiKey),
        scope: source?.apiKeyScope || 'absent'
      }
    })
  }

  handle(LLM_IPC_CHANNELS.GET_STATE, async (...args) => {
    if (args.length > 0 && args[0] !== undefined) throw invalidInput()
    return projectState(await llmService.getPublicState())
  })

  handle(LLM_IPC_CHANNELS.SAVE_PROFILE, async (...args) => {
    if (args.length !== 1) throw invalidInput()
    const input = assertProfileInput(args[0])
    return projectState(await llmService.saveProfile(input))
  })

  handle(LLM_IPC_CHANNELS.DELETE_PROFILE, async (...args) => {
    const profileId = parseProfileIdPayload(args)
    return projectState(await llmService.deleteProfile(profileId))
  })

  handle(LLM_IPC_CHANNELS.SET_ACTIVE_PROFILE, async (...args) => {
    const profileId = parseProfileIdPayload(args, { allowNull: true })
    return projectState(await llmService.setActiveProfile(profileId))
  })

  handle(LLM_IPC_CHANNELS.SET_API_KEY, async (...args) => {
    const { profileId, apiKey } = parseSetApiKeyPayload(args)
    return projectState(await llmService.setApiKey(profileId, apiKey))
  })

  handle(LLM_IPC_CHANNELS.CLEAR_API_KEY, async (...args) => {
    const profileId = parseProfileIdPayload(args)
    return projectState(await llmService.clearApiKey(profileId))
  })

  handle(LLM_IPC_CHANNELS.UPDATE_PREFERENCES, async (...args) => {
    if (args.length !== 1) throw invalidInput()
    const patch = assertPreferencesPatch(args[0])
    const updated = projectState(await llmService.updatePreferences(patch))
    if (typeof onPreferencesUpdated === 'function') {
      try { await onPreferencesUpdated(updated) } catch {}
    }
    return updated
  })

  handle(LLM_IPC_CHANNELS.FETCH_MODELS, async (...args) => {
    const profileId = parseProfileIdPayload(args)
    const models = await llmService.fetchModels(profileId)
    if (!Array.isArray(models) || models.some((item) => typeof item !== 'string')) {
      throw new LlmServiceError(LLM_ERROR_CODES.INVALID_RESPONSE)
    }
    return [...models]
  })

  handle(LLM_IPC_CHANNELS.TEST_CONNECTION, async (...args) => {
    const profileId = parseProfileIdPayload(args)
    const result = await llmService.testConnection(profileId)
    if (!isPlainObject(result)) {
      throw new LlmServiceError(LLM_ERROR_CODES.INTERNAL_ERROR)
    }
    if (result.ok !== true) {
      const code = typeof result?.error?.code === 'string' && KNOWN_ERROR_CODES.has(result.error.code)
        ? result.error.code
        : LLM_ERROR_CODES.INTERNAL_ERROR
      throw new LlmServiceError(code, ERROR_MESSAGES[code] || ERROR_MESSAGES[LLM_ERROR_CODES.INTERNAL_ERROR])
    }
    return {
      ok: true,
      model: typeof result.model === 'string' ? result.model : '',
      latencyMs: Number.isFinite(result.latencyMs) ? Math.max(0, Math.round(result.latencyMs)) : 0
    }
  })
}

module.exports = {
  LLM_IPC_CHANNELS,
  registerLlmIpc
}
