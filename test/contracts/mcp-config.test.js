'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')

const {
  DEFAULT_MCP_PORT,
  MAX_MCP_PORT,
  MCP_BIND_HOST,
  MCP_CONFIG_SCHEMA_VERSION,
  MCP_ENDPOINT_PATH,
  MCP_ERROR_CODES,
  MCP_TOOL_SPECS,
  MIN_MCP_PORT,
  assertMcpConfigPatch,
  assertMcpPort,
  buildMcpClientConfigSnippet,
  buildMcpUrl,
  createDefaultMcpConfig,
  maskMcpToken,
  sanitizePublicMcpState
} = require('../../src/contracts/mcp-config')

test('createDefaultMcpConfig and MCP constants match spec defaults', () => {
  assert.equal(MCP_BIND_HOST, '127.0.0.1')
  assert.equal(MCP_ENDPOINT_PATH, '/mcp')
  assert.equal(DEFAULT_MCP_PORT, 47890)
  assert.equal(MIN_MCP_PORT, 1024)
  assert.equal(MAX_MCP_PORT, 65535)
  assert.deepEqual(MCP_TOOL_SPECS.map((t) => t.name), ['list_sessions', 'read_session'])

  const first = createDefaultMcpConfig()
  const second = createDefaultMcpConfig()
  assert.deepEqual(first, {
    schemaVersion: MCP_CONFIG_SCHEMA_VERSION,
    enabled: false,
    port: 47890
  })
  assert.notEqual(first, second)
})

test('assertMcpPort and assertMcpConfigPatch enforce strict bounds and reject unknown keys', () => {
  assert.equal(assertMcpPort(1024), 1024)
  assert.equal(assertMcpPort(47890), 47890)
  assert.equal(assertMcpPort(65535), 65535)
  assert.equal(buildMcpUrl(47890), 'http://127.0.0.1:47890/mcp')

  for (const badPort of [0, 80, 443, 1023, 65536, -1, 47890.5, '47890', null, NaN]) {
    assert.throws(() => assertMcpPort(badPort), { code: MCP_ERROR_CODES.INVALID_PORT })
  }

  assert.deepEqual(assertMcpConfigPatch({ enabled: true, port: 48000 }), { enabled: true, port: 48000 })
  assert.deepEqual(assertMcpConfigPatch({ enabled: false }), { enabled: false })

  assert.throws(() => assertMcpConfigPatch(null), { code: MCP_ERROR_CODES.INVALID_INPUT })
  assert.throws(() => assertMcpConfigPatch([]), { code: MCP_ERROR_CODES.INVALID_INPUT })
  assert.throws(() => assertMcpConfigPatch({ token: 'leak' }), { code: MCP_ERROR_CODES.INVALID_INPUT })
  assert.throws(() => assertMcpConfigPatch({ enabled: 'true' }), { code: MCP_ERROR_CODES.INVALID_INPUT })
  assert.throws(() => assertMcpConfigPatch({ port: 999 }), { code: MCP_ERROR_CODES.INVALID_PORT })
})

test('maskMcpToken, buildMcpClientConfigSnippet, and sanitizePublicMcpState never expose raw secrets', () => {
  const token = 'sa_mcp_superSecretTokenValue1234567890abcd'
  const masked = maskMcpToken(token)
  assert.equal(masked, 'sa_mcp_••••abcd')
  assert.equal(masked.includes('superSecret'), false)
  assert.equal(maskMcpToken(''), '')
  assert.equal(maskMcpToken('short'), '••••••••')

  const snippet = buildMcpClientConfigSnippet({ port: 48123, token })
  assert.deepEqual(snippet, {
    mcpServers: {
      'speech-agent-subtitles': {
        type: 'http',
        url: 'http://127.0.0.1:48123/mcp',
        headers: {
          Authorization: `Bearer ${token}`
        }
      }
    }
  })

  const publicState = sanitizePublicMcpState({
    enabled: true,
    running: true,
    port: 48123,
    hasToken: true,
    maskedToken: masked,
    token,
    credentialGeneration: 'generation.123',
    lastError: { code: MCP_ERROR_CODES.PORT_IN_USE, message: '端口冲突' }
  })
  assert.equal(JSON.stringify(publicState).includes(token), false)
  assert.equal(JSON.stringify(publicState).includes('generation.123'), false)
  assert.equal(publicState.url, 'http://127.0.0.1:48123/mcp')
  assert.equal(publicState.tools.length, 2)
})
