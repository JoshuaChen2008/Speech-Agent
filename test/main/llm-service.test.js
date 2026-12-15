'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')

const { LLM_ERROR_CODES } = require('../../src/contracts/llm-config')
const { CredentialVault } = require('../../src/main/security/credential-vault')
const { LlmService, profileVaultSlotId, profileVaultSlotKey } = require('../../src/main/services/llm-service')
const { LLM_IPC_CHANNELS, registerLlmIpc } = require('../../src/main/ipc/llm-ipc')

function createMockDpapiSafeStorage (available = true) {
  const prefix = Buffer.from('DPAPI_MOCK_V1:', 'utf8')
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plaintext) => {
      const bytes = Buffer.from(plaintext, 'utf8')
      const obfuscated = Buffer.from(bytes.map((b) => b ^ 0x5a))
      return Buffer.concat([prefix, obfuscated])
    },
    decryptString: (buffer) => {
      assert.equal(buffer.subarray(0, prefix.length).equals(prefix), true)
      const body = buffer.subarray(prefix.length)
      return Buffer.from(body.map((b) => b ^ 0x5a)).toString('utf8')
    }
  }
}

function createTempDir (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-service-test-'))
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

async function startLocalMockServer (t, handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(resolve)
  }))
  const address = server.address()
  return `http://127.0.0.1:${address.port}/v1`
}

test('LlmService initializes with clean defaults and zero dependency on pi-agent-core or SQLite', (t) => {
  const dir = createTempDir(t)
  const vault = new CredentialVault({
    directory: path.join(dir, 'vault'),
    safeStorage: createMockDpapiSafeStorage(true)
  })
  const service = new LlmService({
    configPath: path.join(dir, 'llm-config.json'),
    credentialVault: vault
  })
  t.after(() => service.close())

  assert.equal(service.hasConfiguredActiveProfile(), false)
  assert.deepEqual(service.getPublicState(), {
    schemaVersion: 1,
    activeProfileId: null,
    profiles: [],
    preferences: {
      autoSummarizeOnStop: true,
      autoRefreshMinutes: 0,
      useGlossary: true
    }
  })

  const serviceSource = fs.readFileSync(path.resolve('src/main/services/llm-service.js'), 'utf8')
  const contractSource = fs.readFileSync(path.resolve('src/contracts/llm-config.js'), 'utf8')
  assert.doesNotMatch(serviceSource, /pi-agent-core|node:sqlite/)
  assert.doesNotMatch(contractSource, /pi-agent-core|node:sqlite|node:/)
})

test('LlmService persists multi-profile config atomically without plaintext API keys and survives restart via DPAPI vault', (t) => {
  const dir = createTempDir(t)
  const configPath = path.join(dir, 'llm-config.json')
  const vaultDir = path.join(dir, 'vault')
  const safeStorage = createMockDpapiSafeStorage(true)
  let tick = 1_700_000_000_000

  const vault1 = new CredentialVault({ directory: vaultDir, safeStorage })
  const service1 = new LlmService({ configPath, credentialVault: vault1, now: () => ++tick })

  const state1 = service1.saveProfile({
    label: 'DeepSeek 主配置',
    presetId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1/',
    modelId: 'deepseek-chat',
    apiKey: 'sk-super-secret-deepseek-key'
  })

  assert.equal(state1.profiles.length, 1)
  const p1 = state1.profiles[0]
  assert.equal(state1.activeProfileId, p1.id)
  assert.equal(p1.baseUrl, 'https://api.deepseek.com/v1')
  assert.equal(p1.hasApiKey, true)
  assert.equal(p1.apiKeyScope, 'persistent')
  assert.equal(service1.hasConfiguredActiveProfile(), true)

  const state2 = service1.saveProfile({
    label: '本地 Ollama',
    presetId: 'custom',
    baseUrl: 'http://127.0.0.1:11434/v1/',
    modelId: 'qwen2.5:14b'
  })
  assert.equal(state2.profiles.length, 2)
  assert.equal(state2.activeProfileId, p1.id)
  const p2 = state2.profiles[1]
  assert.equal(p2.hasApiKey, false)
  assert.equal(p2.apiKeyScope, 'absent')

  // Switching active to profile without key makes active profile unconfigured
  const switched = service1.setActiveProfile(p2.id)
  assert.equal(switched.activeProfileId, p2.id)
  assert.equal(service1.hasConfiguredActiveProfile(), false)

  // Updating profile metadata preserves existing DPAPI key
  service1.setActiveProfile(p1.id)
  const updated = service1.saveProfile({
    id: p1.id,
    label: 'DeepSeek 改名',
    presetId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    modelId: 'deepseek-reasoner'
  })
  assert.equal(updated.profiles[0].label, 'DeepSeek 改名')
  assert.equal(updated.profiles[0].modelId, 'deepseek-reasoner')
  assert.equal(updated.profiles[0].hasApiKey, true)
  assert.equal(updated.profiles[0].apiKeyScope, 'persistent')

  // Verify zero plaintext keys in llm-config.json and vault files
  const rawConfigText = fs.readFileSync(configPath, 'utf8')
  assert.equal(rawConfigText.includes('sk-super-secret-deepseek-key'), false)
  for (const fileName of fs.readdirSync(vaultDir)) {
    const content = fs.readFileSync(path.join(vaultDir, fileName))
    assert.equal(content.includes('sk-super-secret-deepseek-key'), false)
  }

  // Verify slot derivation matches llm.profile.<id>
  assert.equal(profileVaultSlotKey(p1.id), `llm.profile.${p1.id}`)
  assert.match(profileVaultSlotId(p1.id), /^slot\.[a-f0-9]{32}$/)

  service1.close()

  // Simulate process restart with new CredentialVault + new LlmService
  const vault2 = new CredentialVault({ directory: vaultDir, safeStorage })
  const service2 = new LlmService({ configPath, credentialVault: vault2 })
  t.after(() => service2.close())

  const restarted = service2.getPublicState()
  assert.equal(restarted.activeProfileId, p1.id)
  assert.equal(restarted.profiles[0].hasApiKey, true)
  assert.equal(restarted.profiles[0].apiKeyScope, 'persistent')
  assert.equal(service2.hasConfiguredActiveProfile(), true)

  // Clear API key -> removes DPAPI binary file and updates public state
  const afterClear = service2.clearApiKey(p1.id)
  assert.equal(afterClear.profiles[0].hasApiKey, false)
  assert.equal(afterClear.profiles[0].apiKeyScope, 'absent')
  assert.equal(service2.hasConfiguredActiveProfile(), false)
  assert.equal(fs.readdirSync(vaultDir).filter((n) => n.endsWith('.bin')).length, 0)

  // Set key again, then delete active profile -> falls back to p2 and removes vault entry
  service2.setApiKey(p1.id, 'sk-second-key')
  const afterDelete = service2.deleteProfile(p1.id)
  assert.equal(afterDelete.profiles.length, 1)
  assert.equal(afterDelete.activeProfileId, p2.id)
  assert.equal(fs.readdirSync(vaultDir).filter((n) => n.endsWith('.bin')).length, 0)
})

test('LlmService supports session_only fallback when DPAPI is unavailable and fails closed on corrupt config', (t) => {
  const dir = createTempDir(t)
  const configPath = path.join(dir, 'llm-config.json')
  fs.writeFileSync(configPath, '{ invalid json !!!', 'utf8')

  const vault = new CredentialVault({
    directory: path.join(dir, 'vault'),
    safeStorage: createMockDpapiSafeStorage(false)
  })
  const service = new LlmService({ configPath, credentialVault: vault })
  t.after(() => service.close())

  assert.equal(service.getPublicState().profiles.length, 0)
  const created = service.saveProfile({
    label: 'Session Only',
    presetId: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    modelId: 'gpt-4o-mini',
    apiKey: 'sk-session-only'
  })
  assert.equal(created.profiles[0].hasApiKey, true)
  assert.equal(created.profiles[0].apiKeyScope, 'session_only')
  assert.equal(service.hasConfiguredActiveProfile(), true)
})

test('LlmService rolls back vault writes if config persistence fails', (t) => {
  const dir = createTempDir(t)
  const configPath = path.join(dir, 'llm-config.json')
  const vault = new CredentialVault({
    directory: path.join(dir, 'vault'),
    safeStorage: createMockDpapiSafeStorage(true)
  })
  const service = new LlmService({ configPath, credentialVault: vault })
  t.after(() => service.close())

  const state = service.saveProfile({
    label: 'Rollback Test',
    presetId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    modelId: 'deepseek-chat'
  })
  const id = state.profiles[0].id

  const originalWrite = fs.writeFileSync
  service.fs = {
    ...fs,
    writeFileSync: () => {
      throw new Error('disk full')
    }
  }

  assert.throws(() => service.setApiKey(id, 'sk-should-rollback'), { code: LLM_ERROR_CODES.INTERNAL_ERROR })
  service.fs = { ...fs, writeFileSync: originalWrite }

  const afterRollback = service.getPublicState()
  assert.equal(afterRollback.profiles[0].hasApiKey, false)
  assert.equal(afterRollback.profiles[0].apiKeyScope, 'absent')
})

test('LlmService fetchModels, testConnection, and chatCompletion work end-to-end against OpenAI-compatible HTTP endpoint', async (t) => {
  const requests = []
  const baseUrl = await startLocalMockServer(t, async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const bodyText = Buffer.concat(chunks).toString('utf8')
    requests.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
      body: bodyText ? JSON.parse(bodyText) : null
    })

    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'qwen2.5:7b' },
          { id: 'deepseek-r1:14b' },
          { id: 'qwen2.5:7b' }
        ]
      }))
      return
    }

    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const parsed = JSON.parse(bodyText)
      if (parsed.max_tokens === 16 && parsed.messages?.[0]?.content === 'ping') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          id: 'chatcmpl-test',
          model: 'qwen2.5:7b',
          choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }]
        }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        id: 'chatcmpl-summary',
        model: parsed.model,
        choices: [{
          index: 0,
          message: { role: 'assistant', content: '{"title":"架构评审","summary":"达成共识"}' },
          finish_reason: 'stop'
        }],
        usage: { prompt_tokens: 120, completion_tokens: 24, total_tokens: 144 }
      }))
      return
    }

    res.writeHead(404)
    res.end()
  })

  const dir = createTempDir(t)
  const vault = new CredentialVault({
    directory: path.join(dir, 'vault'),
    safeStorage: createMockDpapiSafeStorage(true)
  })
  let nowTick = 1000
  const service = new LlmService({
    configPath: path.join(dir, 'llm-config.json'),
    credentialVault: vault,
    now: () => {
      nowTick += 15
      return nowTick
    }
  })
  t.after(() => service.close())

  const state = service.saveProfile({
    label: 'Local vLLM',
    presetId: 'custom',
    baseUrl,
    modelId: 'qwen2.5:7b',
    apiKey: 'sk-local-secret'
  })
  const profileId = state.profiles[0].id

  const models = await service.fetchModels(profileId)
  assert.deepEqual(models, ['qwen2.5:7b', 'deepseek-r1:14b'])

  const probe = await service.testConnection(profileId)
  assert.deepEqual(probe, { ok: true, model: 'qwen2.5:7b', latencyMs: 15 })

  const completion = await service.chatCompletion({
    messages: [
      { role: 'system', content: 'You summarize meetings.' },
      { role: 'user', content: 'Summarize this meeting.' }
    ],
    temperature: 0.2,
    maxTokens: 512,
    responseFormat: { type: 'json_object' }
  })
  assert.deepEqual(completion, {
    content: '{"title":"架构评审","summary":"达成共识"}',
    model: 'qwen2.5:7b',
    usage: { promptTokens: 120, completionTokens: 24, totalTokens: 144 },
    finishReason: 'stop'
  })

  assert.equal(requests.length, 3)
  for (const req of requests) {
    assert.equal(req.authorization, 'Bearer sk-local-secret')
  }
  assert.equal(requests[1].body.max_tokens, 16)
  assert.equal(requests[2].body.temperature, 0.2)
  assert.equal(requests[2].body.max_tokens, 512)
  assert.deepEqual(requests[2].body.response_format, { type: 'json_object' })
})

test('LlmService enforces 1MiB cap, rejects redirects, classifies errors in Chinese without secret leaks, and supports abort', async (t) => {
  let mode = 'redirect'
  const baseUrl = await startLocalMockServer(t, async (req, res) => {
    if (mode === 'redirect') {
      res.writeHead(302, { Location: 'https://attacker.example.com/steal' })
      res.end()
      return
    }
    if (mode === '401') {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'bad key sk-secret-do-not-echo' } }))
      return
    }
    if (mode === '429') {
      res.writeHead(429)
      res.end()
      return
    }
    if (mode === '502') {
      res.writeHead(502)
      res.end()
      return
    }
    if (mode === 'oversize') {
      const payload = JSON.stringify({ data: [{ id: 'a'.repeat(1024 * 1024 + 128) }] })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(payload)
      return
    }
    if (mode === 'slow') {
      await new Promise((resolve) => setTimeout(resolve, 400))
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { content: 'late' }, finish_reason: 'stop' }] }))
      }
    }
  })

  const dir = createTempDir(t)
  const vault = new CredentialVault({
    directory: path.join(dir, 'vault'),
    safeStorage: createMockDpapiSafeStorage(true)
  })
  const service = new LlmService({
    configPath: path.join(dir, 'llm-config.json'),
    credentialVault: vault
  })
  t.after(() => service.close())

  const state = service.saveProfile({
    label: 'Hardening Test',
    presetId: 'custom',
    baseUrl,
    modelId: 'test-model',
    apiKey: 'sk-secret-do-not-echo'
  })
  const profileId = state.profiles[0].id

  mode = 'redirect'
  const redirectTest = await service.testConnection(profileId)
  assert.equal(redirectTest.ok, false)
  assert.equal(redirectTest.error.code, LLM_ERROR_CODES.REDIRECT_REJECTED)
  assert.match(redirectTest.error.message, /重定向/)

  mode = '401'
  const authTest = await service.testConnection(profileId)
  assert.equal(authTest.ok, false)
  assert.equal(authTest.error.code, LLM_ERROR_CODES.AUTH_FAILED)
  assert.equal(authTest.error.message.includes('sk-secret-do-not-echo'), false)

  mode = '429'
  await assert.rejects(() => service.chatCompletion({ messages: [{ role: 'user', content: 'hi' }] }), {
    code: LLM_ERROR_CODES.RATE_LIMITED
  })

  mode = '502'
  await assert.rejects(() => service.chatCompletion({ messages: [{ role: 'user', content: 'hi' }] }), {
    code: LLM_ERROR_CODES.SERVER_ERROR
  })

  mode = 'oversize'
  await assert.rejects(() => service.fetchModels(profileId), {
    code: LLM_ERROR_CODES.RESPONSE_TOO_LARGE
  })

  // Also verify chunked >1MiB stream without content-length header is aborted safely
  const streamVault = new CredentialVault({
    directory: path.join(dir, 'stream-vault'),
    safeStorage: createMockDpapiSafeStorage(true)
  })
  const streamService = new LlmService({
    configPath: path.join(dir, 'llm-stream-config.json'),
    credentialVault: streamVault,
    fetch: async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: new ReadableStream({
        start (controller) {
          controller.enqueue(Buffer.alloc(600 * 1024, 97))
          controller.enqueue(Buffer.alloc(600 * 1024, 98))
          controller.close()
        }
      })
    })
  })
  const streamSaved = streamService.saveProfile({
    label: 'Stream Cap',
    presetId: 'custom',
    baseUrl: 'https://api.example.com/v1',
    modelId: 'm1',
    apiKey: 'sk-stream'
  })
  await assert.rejects(() => streamService.fetchModels(streamSaved.profiles[0].id), {
    code: LLM_ERROR_CODES.RESPONSE_TOO_LARGE
  })

  mode = 'slow'
  const ac = new AbortController()
  setTimeout(() => ac.abort(), 30)
  await assert.rejects(() => service.chatCompletion({
    messages: [{ role: 'user', content: 'hi' }],
    signal: ac.signal
  }), {
    code: LLM_ERROR_CODES.CANCELLED
  })

  await assert.rejects(() => service.chatCompletion({
    messages: [{ role: 'user', content: 'hi' }],
    timeoutMs: 30
  }), {
    code: LLM_ERROR_CODES.TIMEOUT
  })

  // Missing API key classification
  service.clearApiKey(profileId)
  const missingKeyResult = await service.testConnection(profileId)
  assert.equal(missingKeyResult.ok, false)
  assert.equal(missingKeyResult.error.code, LLM_ERROR_CODES.API_KEY_MISSING)

  // Deactivating active profile makes chatCompletion fail with LLM_NOT_CONFIGURED
  service.setActiveProfile(null)
  assert.equal(service.hasConfiguredActiveProfile(), false)
  await assert.rejects(() => service.chatCompletion({ messages: [{ role: 'user', content: 'hi' }] }), {
    code: LLM_ERROR_CODES.NOT_CONFIGURED
  })
})

test('registerLlmIpc enforces strict sender/payload validation and zero secret or path leaks', async (t) => {
  const baseUrl = await startLocalMockServer(t, async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }))
      return
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        model: 'gpt-4o-mini',
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }]
      }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  const dir = createTempDir(t)
  const configPath = path.join(dir, 'llm-config.json')
  const vault = new CredentialVault({
    directory: path.join(dir, 'vault'),
    safeStorage: createMockDpapiSafeStorage(true)
  })
  const service = new LlmService({ configPath, credentialVault: vault })
  t.after(() => service.close())

  const handlers = new Map()
  const ipcMain = {
    handle: (channel, fn) => {
      handlers.set(channel, fn)
    }
  }

  registerLlmIpc({
    ipcMain,
    llmService: service,
    assertSender: (event, channel) => {
      if (event?.role !== 'settings') {
        throw new Error(`Denied ${channel}`)
      }
      return true
    }
  })

  assert.deepEqual(
    [...handlers.keys()].sort(),
    Object.values(LLM_IPC_CHANNELS).sort()
  )

  const settingsEvent = { role: 'settings' }
  const captionEvent = { role: 'caption' }

  // Sender denial across channels
  for (const channel of Object.values(LLM_IPC_CHANNELS)) {
    const denied = await handlers.get(channel)(captionEvent)
    assert.equal(denied.ok, false)
    assert.equal(denied.error.code, LLM_ERROR_CODES.PERMISSION_DENIED)
  }

  // Payload validation
  const badGet = await handlers.get(LLM_IPC_CHANNELS.GET_STATE)(settingsEvent, { unexpected: true })
  assert.equal(badGet.ok, false)
  assert.equal(badGet.error.code, LLM_ERROR_CODES.INVALID_INPUT)

  const badUrl = await handlers.get(LLM_IPC_CHANNELS.SAVE_PROFILE)(settingsEvent, {
    label: 'Bad',
    presetId: 'custom',
    baseUrl: 'http://evil.example.com/v1',
    modelId: 'm1'
  })
  assert.equal(badUrl.ok, false)
  assert.equal(badUrl.error.code, LLM_ERROR_CODES.INVALID_BASE_URL)

  const badPref = await handlers.get(LLM_IPC_CHANNELS.UPDATE_PREFERENCES)(settingsEvent, {
    autoRefreshMinutes: 7
  })
  assert.equal(badPref.ok, false)
  assert.equal(badPref.error.code, LLM_ERROR_CODES.INVALID_PREFERENCES)

  // Save profile + set key + fetch models + test connection + update preferences + clear key + delete
  const saved = await handlers.get(LLM_IPC_CHANNELS.SAVE_PROFILE)(settingsEvent, {
    label: 'OpenAI Local Mock',
    presetId: 'custom',
    baseUrl,
    modelId: 'gpt-4o-mini'
  })
  assert.equal(saved.ok, true)
  const profileId = saved.value.profiles[0].id

  const withKey = await handlers.get(LLM_IPC_CHANNELS.SET_API_KEY)(settingsEvent, {
    profileId,
    apiKey: 'sk-ipc-private-token'
  })
  assert.equal(withKey.ok, true)
  assert.equal(withKey.value.profiles[0].hasApiKey, true)
  assert.equal(JSON.stringify(withKey).includes('sk-ipc-private-token'), false)

  const models = await handlers.get(LLM_IPC_CHANNELS.FETCH_MODELS)(settingsEvent, profileId)
  assert.deepEqual(models, { ok: true, value: ['gpt-4o-mini'] })

  const conn = await handlers.get(LLM_IPC_CHANNELS.TEST_CONNECTION)(settingsEvent, profileId)
  assert.equal(conn.ok, true)
  assert.equal(conn.value.ok, true)
  assert.equal(conn.value.model, 'gpt-4o-mini')

  const prefs = await handlers.get(LLM_IPC_CHANNELS.UPDATE_PREFERENCES)(settingsEvent, {
    autoSummarizeOnStop: false,
    autoRefreshMinutes: 5,
    useGlossary: false
  })
  assert.equal(prefs.ok, true)
  assert.deepEqual(prefs.value.preferences, {
    autoSummarizeOnStop: false,
    autoRefreshMinutes: 5,
    useGlossary: false
  })

  const stateRes = await handlers.get(LLM_IPC_CHANNELS.GET_STATE)(settingsEvent)
  assert.equal(stateRes.ok, true)
  assert.equal(JSON.stringify(stateRes).includes('sk-ipc-private-token'), false)
  assert.equal(JSON.stringify(stateRes).includes(dir), false)

  // Unhandled internal error never leaks filesystem paths or secrets
  const brokenHandlers = new Map()
  registerLlmIpc({
    ipcMain: { handle: (c, f) => brokenHandlers.set(c, f) },
    llmService: {
      getPublicState: () => {
        throw new Error(`ENOENT: open ${configPath} with sk-secret-123`)
      }
    },
    assertSender: () => true
  })
  const leaked = await brokenHandlers.get(LLM_IPC_CHANNELS.GET_STATE)(settingsEvent)
  assert.equal(leaked.ok, false)
  assert.equal(leaked.error.code, LLM_ERROR_CODES.INTERNAL_ERROR)
  assert.equal(leaked.error.message.includes(dir), false)
  assert.equal(leaked.error.message.includes('sk-secret-123'), false)

  // Clear key + delete profile via IPC
  const cleared = await handlers.get(LLM_IPC_CHANNELS.CLEAR_API_KEY)(settingsEvent, profileId)
  assert.equal(cleared.ok, true)
  assert.equal(cleared.value.profiles[0].hasApiKey, false)

  const deleted = await handlers.get(LLM_IPC_CHANNELS.DELETE_PROFILE)(settingsEvent, profileId)
  assert.equal(deleted.ok, true)
  assert.equal(deleted.value.profiles.length, 0)
})
