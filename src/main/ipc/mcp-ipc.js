'use strict'

const {
  MCP_ERROR_CODES,
  assertMcpConfigPatch,
  sanitizePublicMcpState
} = require('../../contracts/mcp-config')
const { McpServiceError } = require('../services/subtitle-mcp-service')

const MCP_IPC_CHANNELS = Object.freeze({
  GET_STATE: 'mcp:get-state',
  UPDATE_CONFIG: 'mcp:update-config',
  ROTATE_TOKEN: 'mcp:rotate-token',
  COPY_TOKEN: 'mcp:copy-token',
  COPY_CLIENT_CONFIG: 'mcp:copy-client-config'
})

const SAFE_MCP_ERRORS = Object.freeze({
  [MCP_ERROR_CODES.INVALID_INPUT]: 'MCP 配置请求参数无效，请检查后重试。',
  [MCP_ERROR_CODES.INVALID_PORT]: 'MCP 端口必须是 1024 到 65535 之间的整数。',
  [MCP_ERROR_CODES.PERMISSION_DENIED]: '当前窗口无权执行该操作。',
  [MCP_ERROR_CODES.TOKEN_UNAVAILABLE]: 'MCP 访问令牌暂不可用，请尝试重置令牌。',
  [MCP_ERROR_CODES.PORT_IN_USE]: '所选端口已被其他程序占用，请更换端口后重试。',
  [MCP_ERROR_CODES.SERVER_ERROR]: '本机字幕 MCP 服务异常，请稍后重试。',
  [MCP_ERROR_CODES.INTERNAL_ERROR]: 'MCP 服务暂时不可用，请稍后重试。'
})

const KNOWN_MCP_CODES = new Set(Object.values(MCP_ERROR_CODES))

function toPublicMcpError (error) {
  const code = typeof error?.code === 'string' && KNOWN_MCP_CODES.has(error.code)
    ? error.code
    : MCP_ERROR_CODES.INTERNAL_ERROR
  return {
    code,
    message: SAFE_MCP_ERRORS[code] || SAFE_MCP_ERRORS[MCP_ERROR_CODES.INTERNAL_ERROR]
  }
}

function registerMcpIpc ({ ipcMain, mcpService, copyText, assertSender } = {}) {
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new TypeError('ipcMain with handle() is required')
  }
  if (!mcpService || typeof mcpService !== 'object') {
    throw new TypeError('mcpService is required')
  }
  if (typeof copyText !== 'function') {
    throw new TypeError('copyText function is required')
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
              code: MCP_ERROR_CODES.PERMISSION_DENIED,
              message: SAFE_MCP_ERRORS[MCP_ERROR_CODES.PERMISSION_DENIED]
            }
          }
        }
      } catch {
        return {
          ok: false,
          error: {
            code: MCP_ERROR_CODES.PERMISSION_DENIED,
            message: SAFE_MCP_ERRORS[MCP_ERROR_CODES.PERMISSION_DENIED]
          }
        }
      }

      try {
        const value = await fn(...args)
        return { ok: true, value }
      } catch (error) {
        return { ok: false, error: toPublicMcpError(error) }
      }
    })
  }

  const assertNoPayload = (args) => {
    if (args.length > 0 && args[0] !== undefined) {
      throw new McpServiceError(MCP_ERROR_CODES.INVALID_INPUT, SAFE_MCP_ERRORS[MCP_ERROR_CODES.INVALID_INPUT])
    }
  }

  handle(MCP_IPC_CHANNELS.GET_STATE, async (...args) => {
    assertNoPayload(args)
    const state = typeof mcpService.getState === 'function'
      ? await mcpService.getState()
      : await mcpService.getPublicState()
    return sanitizePublicMcpState(state)
  })

  handle(MCP_IPC_CHANNELS.UPDATE_CONFIG, async (...args) => {
    if (args.length !== 1) {
      throw new McpServiceError(MCP_ERROR_CODES.INVALID_INPUT, SAFE_MCP_ERRORS[MCP_ERROR_CODES.INVALID_INPUT])
    }
    const patch = assertMcpConfigPatch(args[0])
    const state = await mcpService.updateConfig(patch)
    return sanitizePublicMcpState(state)
  })

  handle(MCP_IPC_CHANNELS.ROTATE_TOKEN, async (...args) => {
    assertNoPayload(args)
    const state = await mcpService.rotateToken()
    return sanitizePublicMcpState(state)
  })

  handle(MCP_IPC_CHANNELS.COPY_TOKEN, async (...args) => {
    assertNoPayload(args)
    const res = await mcpService.copyTokenToClipboard(copyText)
    return { copied: Boolean(res?.copied !== false) }
  })

  handle(MCP_IPC_CHANNELS.COPY_CLIENT_CONFIG, async (...args) => {
    assertNoPayload(args)
    const res = await mcpService.copyClientConfigToClipboard(copyText)
    return { copied: Boolean(res?.copied !== false) }
  })
}

module.exports = {
  MCP_IPC_CHANNELS,
  SAFE_MCP_ERRORS,
  registerMcpIpc
}
