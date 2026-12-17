'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')

const { MCP_ERROR_CODES } = require('../../src/contracts/mcp-config')
const { CredentialVault } = require('../../src/main/security/credential-vault')
const { SubtitleMcpService } = require('../../src/main/services/subtitle-mcp-service')
const { MCP_IPC_CHANNELS, registerMcpIpc } = require('../../src/main/ipc/mcp-ipc')

function createMockDpapiSafeStorage (available = true) {
  const prefix = Buffer.from('DPAPI_MCP_V1:', 'utf8')
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plaintext) => Buffer.concat([prefix, Buffer.from(Buffer.from(plaintext, 'utf8').map((b) => b ^ 0x33))]),
    decryptString: (buffer) => {
      assert.equal(buffer.subarray(0, prefix.length).equals(prefix), true)
      return Buffer.from(buffer.subarray(prefix.length).map((b) => b ^ 0x33)).toString('utf8')
    }
  }
}

function createMinimalStorage () {
  return {
    listSessions: async () => ({ items: [], nextCursor: null }),
    getSessionTranscript: async () => {
      const err = new Error('not found')
      err.code = 'SESSION_NOT_FOUND'
      throw err
    }
  }
}

function sendRawHttp ({ port, method = 'POST', path: reqPath = '/mcp', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8')
        })
      })
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

async function allocateFreePort () {
  const probe = http.createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  return port
}

test('SubtitleMcpService lifecycle, DPAPI token persistence across restarts, rotation, and HTTP security guards', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-service-test-'))
  const configPath = path.join(dir, 'mcp-config.json')
  const vaultDir = path.join(dir, 'mcp-credentials')
  const safeStorage = createMockDpapiSafeStorage(true)
  const port = await allocateFreePort()

  const vault1 = new CredentialVault({ directory: vaultDir, safeStorage })
  const service1 = new SubtitleMcpService({
    configPath,
    credentialVault: vault1,
    storageGateway: createMinimalStorage()
  })
  let service2 = null
  t.after(async () => {
    try { await service2?.close() } catch {}
    try { await service1.close() } catch {}
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 })
  })

  // Initial disabled state; getState() auto-generates DPAPI token without writing plaintext to mcp-config.json
  const initial = await service1.getState()
  assert.equal(initial.enabled, false)
  assert.equal(initial.running, false)
  assert.equal(initial.hasToken, true)
  assert.match(initial.maskedToken, /^sa_mcp_••••/)
  assert.equal(initial.tools.length, 2)

  // Copy token via clipboard callback
  let clipboardText = ''
  await service1.copyTokenToClipboard((txt) => { clipboardText = txt })
  assert.match(clipboardText, /^sa_mcp_/)
  assert.equal(fs.existsSync(configPath), true)
  assert.equal(fs.readFileSync(configPath, 'utf8').includes(clipboardText), false)

  // Enable and start on 127.0.0.1:<port>
  const started = await service1.updateConfig({ enabled: true, port })
  assert.equal(started.enabled, true)
  assert.equal(started.running, true)
  assert.equal(started.port, port)
  assert.equal(started.lastError, null)

  // Security guard 1: Origin header present -> 403 Forbidden (DNS rebinding/CSRF protection)
  const originRes = await sendRawHttp({
    port,
    headers: {
      Host: `127.0.0.1:${port}`,
      Origin: 'https://evil.example.com',
      Authorization: `Bearer ${clipboardText}`,
      'Content-Type': 'application/json'
    },
    body: '{}'
  })
  assert.equal(originRes.status, 403)

  // Security guard 2: Non-loopback Host header -> 403 Forbidden
  const hostRes = await sendRawHttp({
    port,
    headers: {
      Host: `attacker.example.com:${port}`,
      Authorization: `Bearer ${clipboardText}`,
      'Content-Type': 'application/json'
    },
    body: '{}'
  })
  assert.equal(hostRes.status, 403)

  // Security guard 3: Wrong or missing Bearer token -> 401 Unauthorized
  const missingAuthRes = await sendRawHttp({
    port,
    headers: {
      Host: `127.0.0.1:${port}`,
      'Content-Type': 'application/json'
    },
    body: '{}'
  })
  assert.equal(missingAuthRes.status, 401)

  const badAuthRes = await sendRawHttp({
    port,
    headers: {
      Host: `127.0.0.1:${port}`,
      Authorization: 'Bearer sa_mcp_wrong_token_value',
      'Content-Type': 'application/json'
    },
    body: '{}'
  })
  assert.equal(badAuthRes.status, 401)

  // Security guard 4: Wrong path -> 404, wrong method -> 405
  const badPathRes = await sendRawHttp({
    port,
    path: '/other',
    headers: {
      Host: `127.0.0.1:${port}`,
      Authorization: `Bearer ${clipboardText}`
    }
  })
  assert.equal(badPathRes.status, 404)

  const badMethodRes = await sendRawHttp({
    port,
    method: 'PUT',
    headers: {
      Host: `127.0.0.1:${port}`,
      Authorization: `Bearer ${clipboardText}`
    }
  })
  assert.equal(badMethodRes.status, 405)

  // Initialize an MCP session, then rotate token -> old session is closed and old token returns 401
  const initBody = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'raw-test', version: '1.0' }
    }
  })
  const initRes = await sendRawHttp({
    port,
    headers: {
      Host: `localhost:${port}`,
      Authorization: `Bearer ${clipboardText}`,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json'
    },
    body: initBody
  })
  assert.equal(initRes.status, 200)
  const sessionId = initRes.headers['mcp-session-id']
  assert.ok(sessionId)

  const rotated = await service1.rotateToken()
  assert.notEqual(rotated.maskedToken, started.maskedToken)
  let newToken = ''
  await service1.copyTokenToClipboard((txt) => { newToken = txt })
  assert.notEqual(newToken, clipboardText)

  // Old token immediately rejected with 401
  const oldTokenPost = await sendRawHttp({
    port,
    headers: {
      Host: `127.0.0.1:${port}`,
      Authorization: `Bearer ${clipboardText}`,
      'mcp-session-id': sessionId,
      'Content-Type': 'application/json'
    },
    body: '{}'
  })
  assert.equal(oldTokenPost.status, 401)

  // Even with new token, old sessionId was severed -> 404
  const oldSessionPost = await sendRawHttp({
    port,
    headers: {
      Host: `127.0.0.1:${port}`,
      Authorization: `Bearer ${newToken}`,
      'mcp-session-id': sessionId,
      'Content-Type': 'application/json'
    },
    body: '{}'
  })
  assert.equal(oldSessionPost.status, 404)

  await service1.close()

  // Restart with new CredentialVault + new SubtitleMcpService: DPAPI token and enabled config survive!
  const vault2 = new CredentialVault({ directory: vaultDir, safeStorage })
  service2 = new SubtitleMcpService({
    configPath,
    credentialVault: vault2,
    storageGateway: createMinimalStorage()
  })

  const restarted = await service2.initialize()
  assert.equal(restarted.enabled, true)
  assert.equal(restarted.running, true)
  assert.equal(restarted.port, port)
  assert.equal(restarted.maskedToken, rotated.maskedToken)

  let persistedToken = ''
  await service2.copyTokenToClipboard((txt) => { persistedToken = txt })
  assert.equal(persistedToken, newToken)
})

test('SubtitleMcpService reports port-in-use non-blockingly without throwing and registerMcpIpc keeps tokens out of IPC', async (t) => {
  const blocker = http.createServer((_req, res) => res.end('busy'))
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve))
  const occupiedPort = blocker.address().port

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-service-test-'))
  const vault = new CredentialVault({
    directory: path.join(dir, 'mcp-credentials'),
    safeStorage: createMockDpapiSafeStorage(true)
  })
  const service = new SubtitleMcpService({
    configPath: path.join(dir, 'mcp-config.json'),
    credentialVault: vault,
    storageGateway: createMinimalStorage()
  })
  t.after(async () => {
    try { await service.close() } catch {}
    try {
      blocker.closeAllConnections?.()
      await new Promise((resolve) => blocker.close(resolve))
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 })
  })

  const handlers = new Map()
  const clipboardWrites = []
  registerMcpIpc({
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
    mcpService: service,
    copyText: (txt) => clipboardWrites.push(txt),
    assertSender: (event) => event?.role === 'settings'
  })

  assert.deepEqual([...handlers.keys()].sort(), Object.values(MCP_IPC_CHANNELS).sort())

  // Unauthorized sender denied
  const denied = await handlers.get(MCP_IPC_CHANNELS.GET_STATE)({ role: 'caption' })
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, MCP_ERROR_CODES.PERMISSION_DENIED)

  // Enabling on an occupied port returns clean non-blocking state with lastError (does not reject!)
  const conflictRes = await handlers.get(MCP_IPC_CHANNELS.UPDATE_CONFIG)(
    { role: 'settings' },
    { enabled: true, port: occupiedPort }
  )
  assert.equal(conflictRes.ok, true)
  assert.equal(conflictRes.value.enabled, true)
  assert.equal(conflictRes.value.running, false)
  assert.equal(conflictRes.value.lastError.code, MCP_ERROR_CODES.PORT_IN_USE)

  // Copy token & client config write directly to clipboard without returning raw token over IPC
  const copyTokenRes = await handlers.get(MCP_IPC_CHANNELS.COPY_TOKEN)({ role: 'settings' })
  assert.deepEqual(copyTokenRes, { ok: true, value: { copied: true } })
  assert.match(clipboardWrites[0], /^sa_mcp_/)

  const copyConfigRes = await handlers.get(MCP_IPC_CHANNELS.COPY_CLIENT_CONFIG)({ role: 'settings' })
  assert.deepEqual(copyConfigRes, { ok: true, value: { copied: true } })
  const parsedSnippet = JSON.parse(clipboardWrites[1])
  assert.equal(
    parsedSnippet.mcpServers['speech-agent-subtitles'].headers.Authorization,
    `Bearer ${clipboardWrites[0]}`
  )

  // get-state and rotate-token never expose the raw token
  const stateRes = await handlers.get(MCP_IPC_CHANNELS.GET_STATE)({ role: 'settings' })
  assert.equal(stateRes.ok, true)
  assert.equal(JSON.stringify(stateRes).includes(clipboardWrites[0]), false)

  // Invalid port rejected by IPC validation
  const badPort = await handlers.get(MCP_IPC_CHANNELS.UPDATE_CONFIG)({ role: 'settings' }, { port: 80 })
  assert.equal(badPort.ok, false)
  assert.equal(badPort.error.code, MCP_ERROR_CODES.INVALID_PORT)
})

test('SubtitleMcpService getState awaits non-blocking initialize and stopServerInternal bounds hanging close', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-service-close-test-'))
  const vault = new CredentialVault({
    directory: path.join(dir, 'mcp-credentials'),
    safeStorage: createMockDpapiSafeStorage(true)
  })
  const port = await allocateFreePort()
  const configPath = path.join(dir, 'mcp-config.json')
  fs.writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, enabled: true, port }))

  const service = new SubtitleMcpService({
    configPath,
    credentialVault: vault,
    storageGateway: createMinimalStorage(),
    serverCloseTimeoutMs: 60
  })
  t.after(async () => {
    try { await service.close() } catch {}
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 })
  })

  // Launch initialize non-blockingly (as bootstrapApplication now does) and call getState() + clipboard helpers immediately
  const copiedValues = []
  const initPromise = service.initialize()
  const [state, tokenCopy, configCopy] = await Promise.all([
    service.getState(),
    service.copyTokenToClipboard((txt) => copiedValues.push({ type: 'token', txt })),
    service.copyClientConfigToClipboard((txt) => copiedValues.push({ type: 'config', txt }))
  ])
  assert.equal(state.enabled, true)
  assert.equal(state.running, true)
  assert.equal(state.port, port)
  assert.deepEqual(tokenCopy, { copied: true })
  assert.deepEqual(configCopy, { copied: true })
  assert.equal(copiedValues.length, 2)
  const parsedConfig = JSON.parse(copiedValues.find((entry) => entry.type === 'config').txt)
  const rawToken = copiedValues.find((entry) => entry.type === 'token').txt
  assert.match(rawToken, /^sa_mcp_/)
  assert.equal(parsedConfig.mcpServers['speech-agent-subtitles'].url, `http://127.0.0.1:${port}/mcp`)
  assert.equal(parsedConfig.mcpServers['speech-agent-subtitles'].headers.Authorization, `Bearer ${rawToken}`)
  await initPromise

  // Force a hanging server.close() and confirm stop/close resolves within bounded serverCloseTimeoutMs
  const realServer = service.server
  realServer.close = () => { /* intentionally never invoke callback */ }
  const startedCloseAt = Date.now()
  await service.close()
  const elapsedMs = Date.now() - startedCloseAt
  assert.equal(elapsedMs < 1500, true, `expected bounded close timeout, got ${elapsedMs}ms`)
  realServer.listening && http.Server.prototype.close.call(realServer)
})
