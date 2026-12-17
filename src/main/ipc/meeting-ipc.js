'use strict'

const { LLM_ERROR_CODES } = require('../../contracts/llm-config')
const { ERROR_MESSAGES: LLM_ERROR_MESSAGES } = require('../services/llm-service')
const { SUMMARY_MODES } = require('../services/meeting-summary-service')

const MEETING_IPC_CHANNELS = Object.freeze({
  GLOSSARY_LIST: 'glossary:list',
  GLOSSARY_UPSERT: 'glossary:upsert',
  GLOSSARY_DELETE: 'glossary:delete',
  SUMMARY_GET: 'summary:get',
  SUMMARY_GENERATE: 'summary:generate',
  SUMMARY_UPDATED: 'summary:updated',
  MEETING_SEARCH_SEGMENTS: 'meeting:search-segments',
  MEETING_UPDATE_SESSION_META: 'meeting:update-session-meta',
  MEETING_DELETE_SESSION: 'meeting:delete-session',
  MEETING_GET_LIVE_STATE: 'meeting:get-live-state',
  MEETING_OPEN_IN_SETTINGS: 'meeting:open-in-settings'
})

const SAFE_MEETING_ERRORS = Object.freeze({
  ...LLM_ERROR_MESSAGES,
  MEETING_PERMISSION_DENIED: '当前窗口无权执行该操作。',
  MEETING_INVALID_REQUEST: '请求参数无效，请检查后重试。',
  MEETING_SERVICE_UNAVAILABLE: '会议服务暂时不可用，请稍后重试。',
  MEETING_INTERNAL_ERROR: '操作未能完成，请稍后重试。',
  INVALID_GLOSSARY_TERM: '术语参数无效，请检查后重试。',
  GLOSSARY_TERM_NOT_FOUND: '未找到指定的术语词条。',
  INVALID_SESSION: '会话参数无效，请检查后重试。',
  SESSION_NOT_FOUND: '未找到指定的会议记录。',
  SESSION_ACTIVE: '进行中的会话无法删除，请先停止录制。',
  INVALID_SEARCH: '搜索关键词或参数无效。',
  INVALID_SUMMARY: '会议纪要格式无效。',
  SUMMARY_LLM_NOT_CONFIGURED: '尚未配置可用的 AI 纪要模型，请先在设置中配置服务商和密钥。',
  SUMMARY_EMPTY_TRANSCRIPT: '当前会话暂无字幕内容，无法生成会议纪要。',
  SUMMARY_INVALID_MODE: '不支持的纪要生成模式。',
  SUMMARY_INVALID_INPUT: '纪要请求参数无效。',
  SUMMARY_INVALID_RESPONSE: '模型未能返回有效的纪要内容，请重试。',
  STORAGE_UNAVAILABLE: '本地字幕库暂时不可用。',
  STORAGE_COMMAND_FAILED: '本地数据操作失败，请稍后重试。'
})

class MeetingIpcError extends Error {
  constructor (code, message = SAFE_MEETING_ERRORS[code] || SAFE_MEETING_ERRORS.MEETING_INTERNAL_ERROR) {
    super(message)
    this.name = 'MeetingIpcError'
    this.code = code
  }
}

function isPlainObject (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertAllowedKeys (value, requiredKeys, optionalKeys = [], code = 'MEETING_INVALID_REQUEST') {
  if (!isPlainObject(value)) throw new MeetingIpcError(code)
  const allowed = new Set([...requiredKeys, ...optionalKeys])
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.has(key)) {
      throw new MeetingIpcError(code)
    }
  }
  for (const key of requiredKeys) {
    if (!Object.hasOwn(value, key)) {
      throw new MeetingIpcError(code)
    }
  }
  return value
}

function assertIdString (value, code = 'MEETING_INVALID_REQUEST', maxLen = 160) {
  if (typeof value !== 'string') throw new MeetingIpcError(code)
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > maxLen) {
    throw new MeetingIpcError(code)
  }
  return trimmed
}

function parseSingleId (args, keyName, code) {
  if (args.length !== 1) throw new MeetingIpcError(code)
  const raw = args[0]
  if (typeof raw === 'string') return assertIdString(raw, code)
  const obj = assertAllowedKeys(raw, [keyName], [], code)
  return assertIdString(obj[keyName], code)
}

function parseGlossaryList (args) {
  if (args.length === 0 || (args.length === 1 && args[0] === undefined)) return {}
  if (args.length !== 1) throw new MeetingIpcError('INVALID_GLOSSARY_TERM')
  const obj = assertAllowedKeys(args[0], [], ['query'], 'INVALID_GLOSSARY_TERM')
  if (obj.query !== undefined && obj.query !== null) {
    if (typeof obj.query !== 'string' || obj.query.length > 200) {
      throw new MeetingIpcError('INVALID_GLOSSARY_TERM')
    }
  }
  return obj.query !== undefined ? { query: obj.query } : {}
}

function parseGlossaryUpsert (args) {
  if (args.length !== 1) throw new MeetingIpcError('INVALID_GLOSSARY_TERM')
  const obj = assertAllowedKeys(args[0], ['sourceTerm', 'targetTerm'], ['termId', 'note'], 'INVALID_GLOSSARY_TERM')
  const sourceTerm = assertIdString(obj.sourceTerm, 'INVALID_GLOSSARY_TERM', 200)
  const targetTerm = assertIdString(obj.targetTerm, 'INVALID_GLOSSARY_TERM', 200)
  const out = { sourceTerm, targetTerm }
  if (obj.termId !== undefined && obj.termId !== null) {
    out.termId = assertIdString(obj.termId, 'INVALID_GLOSSARY_TERM', 160)
  }
  if (obj.note !== undefined && obj.note !== null) {
    if (typeof obj.note !== 'string' || obj.note.length > 500) {
      throw new MeetingIpcError('INVALID_GLOSSARY_TERM')
    }
    out.note = obj.note
  } else if (obj.note === null) {
    out.note = null
  }
  return out
}

function parseSummaryGenerate (args) {
  if (args.length !== 1) throw new MeetingIpcError('SUMMARY_INVALID_INPUT')
  const raw = args[0]
  if (typeof raw === 'string') {
    return { sessionId: assertIdString(raw, 'INVALID_SESSION'), trigger: 'manual' }
  }
  const obj = assertAllowedKeys(raw, ['sessionId'], ['mode', 'force'], 'SUMMARY_INVALID_INPUT')
  const sessionId = assertIdString(obj.sessionId, 'INVALID_SESSION')
  const mode = obj.mode === undefined ? 'auto' : obj.mode
  if (typeof mode !== 'string' || !SUMMARY_MODES.includes(mode)) {
    throw new MeetingIpcError('SUMMARY_INVALID_MODE')
  }
  const force = obj.force === undefined ? false : obj.force
  if (typeof force !== 'boolean') {
    throw new MeetingIpcError('SUMMARY_INVALID_INPUT')
  }
  return { sessionId, mode, force, trigger: 'manual' }
}

function parseSearchSegments (args) {
  if (args.length !== 1) throw new MeetingIpcError('INVALID_SEARCH')
  const obj = assertAllowedKeys(args[0], ['query'], ['sessionId', 'limit', 'cursor'], 'INVALID_SEARCH')
  if (typeof obj.query !== 'string') throw new MeetingIpcError('INVALID_SEARCH')
  const query = obj.query.trim()
  if (query.length < 1 || query.length > 200) throw new MeetingIpcError('INVALID_SEARCH')

  const result = { query }
  if (obj.sessionId !== undefined && obj.sessionId !== null) {
    result.sessionId = assertIdString(obj.sessionId, 'INVALID_SEARCH')
  } else if (obj.sessionId === null) {
    result.sessionId = null
  }
  if (obj.limit !== undefined) {
    if (!Number.isInteger(obj.limit) || obj.limit < 1 || obj.limit > 100) {
      throw new MeetingIpcError('INVALID_SEARCH')
    }
    result.limit = obj.limit
  }
  if (obj.cursor !== undefined && obj.cursor !== null) {
    const cursor = assertAllowedKeys(
      obj.cursor,
      ['sessionStartedAt', 'sessionId', 't0Ms', 'firstEventOrder'],
      [],
      'INVALID_SEARCH'
    )
    if (!Number.isSafeInteger(cursor.sessionStartedAt) || cursor.sessionStartedAt < 0 ||
        !Number.isSafeInteger(cursor.t0Ms) || cursor.t0Ms < 0 ||
        !Number.isSafeInteger(cursor.firstEventOrder) || cursor.firstEventOrder < 1) {
      throw new MeetingIpcError('INVALID_SEARCH')
    }
    result.cursor = {
      sessionStartedAt: cursor.sessionStartedAt,
      sessionId: assertIdString(cursor.sessionId, 'INVALID_SEARCH'),
      t0Ms: cursor.t0Ms,
      firstEventOrder: cursor.firstEventOrder
    }
  } else if (obj.cursor === null) {
    result.cursor = null
  }
  return result
}

function parseUpdateSessionMeta (args) {
  if (args.length !== 1) throw new MeetingIpcError('INVALID_SESSION')
  const obj = assertAllowedKeys(args[0], ['sessionId'], ['title', 'tags'], 'INVALID_SESSION')
  const sessionId = assertIdString(obj.sessionId, 'INVALID_SESSION')
  const hasTitle = Object.hasOwn(obj, 'title')
  const hasTags = Object.hasOwn(obj, 'tags')
  if (!hasTitle && !hasTags) throw new MeetingIpcError('INVALID_SESSION')

  const result = { sessionId }
  if (hasTitle) {
    if (obj.title !== null && (typeof obj.title !== 'string' || obj.title.length > 200)) {
      throw new MeetingIpcError('INVALID_SESSION')
    }
    result.title = obj.title
  }
  if (hasTags) {
    if (!Array.isArray(obj.tags) || obj.tags.length > 20) {
      throw new MeetingIpcError('INVALID_SESSION')
    }
    result.tags = obj.tags.map((tag) => assertIdString(tag, 'INVALID_SESSION', 80))
  }
  return result
}

function parseDeleteSession (args) {
  if (args.length !== 1) throw new MeetingIpcError('INVALID_SESSION')
  const raw = args[0]
  if (typeof raw === 'string') return { sessionId: assertIdString(raw, 'INVALID_SESSION') }
  const obj = assertAllowedKeys(raw, ['sessionId'], ['deletedAt'], 'INVALID_SESSION')
  const result = { sessionId: assertIdString(obj.sessionId, 'INVALID_SESSION') }
  if (obj.deletedAt !== undefined) {
    if (!Number.isSafeInteger(obj.deletedAt) || obj.deletedAt < 0) {
      throw new MeetingIpcError('INVALID_SESSION')
    }
    result.deletedAt = obj.deletedAt
  }
  return result
}

function parseOpenInSettings (args) {
  if (args.length === 0 || (args.length === 1 && (args[0] === undefined || args[0] === null))) {
    return null
  }
  if (args.length !== 1) throw new MeetingIpcError('MEETING_INVALID_REQUEST')
  const raw = args[0]
  if (typeof raw === 'string') return assertIdString(raw, 'INVALID_SESSION')
  const obj = assertAllowedKeys(raw, [], ['sessionId'], 'MEETING_INVALID_REQUEST')
  if (obj.sessionId === undefined || obj.sessionId === null) return null
  return assertIdString(obj.sessionId, 'INVALID_SESSION')
}

function toPublicMeetingError (error) {
  const code = typeof error?.code === 'string' && Object.hasOwn(SAFE_MEETING_ERRORS, error.code)
    ? error.code
    : (typeof error?.code === 'string' && Object.values(LLM_ERROR_CODES).includes(error.code)
        ? error.code
        : 'MEETING_INTERNAL_ERROR')
  return {
    code,
    message: SAFE_MEETING_ERRORS[code] || SAFE_MEETING_ERRORS.MEETING_INTERNAL_ERROR
  }
}

function registerMeetingIpc ({
  ipcMain,
  storageGateway = null,
  glossaryService = null,
  meetingSummaryService = null,
  historyService = null,
  getLiveState = null,
  openMeetingsInSettings = null,
  assertSender
} = {}) {
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new TypeError('ipcMain with handle() is required')
  }
  if (typeof assertSender !== 'function') {
    throw new TypeError('assertSender function is required')
  }

  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (event, ...args) => {
      try {
        const allowed = assertSender(event, channel)
        if (allowed === false) {
          return {
            ok: false,
            error: {
              code: 'MEETING_PERMISSION_DENIED',
              message: SAFE_MEETING_ERRORS.MEETING_PERMISSION_DENIED
            }
          }
        }
      } catch {
        return {
          ok: false,
          error: {
            code: 'MEETING_PERMISSION_DENIED',
            message: SAFE_MEETING_ERRORS.MEETING_PERMISSION_DENIED
          }
        }
      }

      try {
        const value = await fn(event, ...args)
        return { ok: true, value }
      } catch (error) {
        return { ok: false, error: toPublicMeetingError(error) }
      }
    })
  }

  handle(MEETING_IPC_CHANNELS.GLOSSARY_LIST, async (_event, ...args) => {
    const query = parseGlossaryList(args)
    if (glossaryService && typeof glossaryService.list === 'function') {
      return glossaryService.list(query)
    }
    if (storageGateway && typeof storageGateway.listGlossaryTerms === 'function') {
      return storageGateway.listGlossaryTerms(query)
    }
    throw new MeetingIpcError('MEETING_SERVICE_UNAVAILABLE')
  })

  handle(MEETING_IPC_CHANNELS.GLOSSARY_UPSERT, async (_event, ...args) => {
    const input = parseGlossaryUpsert(args)
    if (glossaryService && typeof glossaryService.upsert === 'function') {
      return glossaryService.upsert(input)
    }
    if (storageGateway && typeof storageGateway.upsertGlossaryTerm === 'function') {
      return storageGateway.upsertGlossaryTerm(input)
    }
    throw new MeetingIpcError('MEETING_SERVICE_UNAVAILABLE')
  })

  handle(MEETING_IPC_CHANNELS.GLOSSARY_DELETE, async (_event, ...args) => {
    const termId = parseSingleId(args, 'termId', 'INVALID_GLOSSARY_TERM')
    if (glossaryService && typeof glossaryService.deleteTerm === 'function') {
      return glossaryService.deleteTerm(termId)
    }
    if (storageGateway && typeof storageGateway.deleteGlossaryTerm === 'function') {
      return storageGateway.deleteGlossaryTerm({ termId })
    }
    throw new MeetingIpcError('MEETING_SERVICE_UNAVAILABLE')
  })

  handle(MEETING_IPC_CHANNELS.SUMMARY_GET, async (_event, ...args) => {
    const sessionId = parseSingleId(args, 'sessionId', 'INVALID_SESSION')
    if (meetingSummaryService && typeof meetingSummaryService.getSummary === 'function') {
      return meetingSummaryService.getSummary(sessionId)
    }
    if (storageGateway && typeof storageGateway.getSessionSummary === 'function') {
      return storageGateway.getSessionSummary({ sessionId })
    }
    throw new MeetingIpcError('MEETING_SERVICE_UNAVAILABLE')
  })

  handle(MEETING_IPC_CHANNELS.SUMMARY_GENERATE, async (_event, ...args) => {
    if (!meetingSummaryService || typeof meetingSummaryService.generateSummary !== 'function') {
      throw new MeetingIpcError('MEETING_SERVICE_UNAVAILABLE')
    }
    const request = parseSummaryGenerate(args)
    return meetingSummaryService.generateSummary(request)
  })

  handle(MEETING_IPC_CHANNELS.MEETING_SEARCH_SEGMENTS, async (_event, ...args) => {
    const request = parseSearchSegments(args)
    if (historyService && typeof historyService.searchSegments === 'function') {
      return historyService.searchSegments(request)
    }
    if (storageGateway && typeof storageGateway.searchSegments === 'function') {
      return storageGateway.searchSegments(request)
    }
    throw new MeetingIpcError('MEETING_SERVICE_UNAVAILABLE')
  })

  handle(MEETING_IPC_CHANNELS.MEETING_UPDATE_SESSION_META, async (_event, ...args) => {
    const request = parseUpdateSessionMeta(args)
    if (historyService && typeof historyService.updateSessionMeta === 'function') {
      return historyService.updateSessionMeta(request)
    }
    if (storageGateway && typeof storageGateway.updateSessionMeta === 'function') {
      return storageGateway.updateSessionMeta(request)
    }
    throw new MeetingIpcError('MEETING_SERVICE_UNAVAILABLE')
  })

  handle(MEETING_IPC_CHANNELS.MEETING_DELETE_SESSION, async (_event, ...args) => {
    const request = parseDeleteSession(args)
    if (historyService && typeof historyService.deleteSession === 'function') {
      return historyService.deleteSession(request)
    }
    if (storageGateway && typeof storageGateway.deleteSession === 'function') {
      return storageGateway.deleteSession(request)
    }
    throw new MeetingIpcError('MEETING_SERVICE_UNAVAILABLE')
  })

  handle(MEETING_IPC_CHANNELS.MEETING_GET_LIVE_STATE, async (_event, ...args) => {
    if (args.length > 0 && args[0] !== undefined) {
      throw new MeetingIpcError('MEETING_INVALID_REQUEST')
    }
    if (typeof getLiveState !== 'function') {
      throw new MeetingIpcError('MEETING_SERVICE_UNAVAILABLE')
    }
    return getLiveState()
  })

  handle(MEETING_IPC_CHANNELS.MEETING_OPEN_IN_SETTINGS, async (event, ...args) => {
    if (typeof openMeetingsInSettings !== 'function') {
      throw new MeetingIpcError('MEETING_SERVICE_UNAVAILABLE')
    }
    const sessionId = parseOpenInSettings(args)
    const opened = await openMeetingsInSettings(sessionId, event?.sender)
    return { opened: opened !== false, sessionId }
  })
}

module.exports = {
  MEETING_IPC_CHANNELS,
  MeetingIpcError,
  SAFE_MEETING_ERRORS,
  registerMeetingIpc
}
