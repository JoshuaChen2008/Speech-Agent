'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')

const {
  LLM_AUTO_REFRESH_OPTIONS,
  LLM_CONFIG_SCHEMA_VERSION,
  LLM_ERROR_CODES,
  LLM_PROVIDER_PRESETS,
  LLM_PROVIDER_PRESET_IDS,
  assertApiKeyInput,
  assertPreferencesPatch,
  assertProfileId,
  assertProfileInput,
  createDefaultLlmConfig,
  getLlmProviderPreset,
  normalizeBaseUrl,
  sanitizePublicState
} = require('../../src/contracts/llm-config')

test('LLM_PROVIDER_PRESETS exposes the exact frozen built-in presets', () => {
  assert.equal(Object.isFrozen(LLM_PROVIDER_PRESETS), true)
  assert.deepEqual(LLM_PROVIDER_PRESET_IDS, ['deepseek', 'openai', 'dashscope', 'siliconflow', 'custom'])

  assert.deepEqual(
    LLM_PROVIDER_PRESETS.map((p) => ({ id: p.id, label: p.label, baseUrl: p.baseUrl, defaultModel: p.defaultModel })),
    [
      { id: 'deepseek', label: 'DeepSeek 官方', baseUrl: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-chat' },
      { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o-mini' },
      { id: 'dashscope', label: '通义千问 DashScope', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', defaultModel: 'qwen-plus' },
      { id: 'siliconflow', label: '硅基流动 SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1', defaultModel: 'Qwen/Qwen2.5-72B-Instruct' },
      { id: 'custom', label: '自定义 OpenAI 兼容接口', baseUrl: '', defaultModel: '' }
    ]
  )

  for (const preset of LLM_PROVIDER_PRESETS) {
    assert.equal(Object.isFrozen(preset), true)
  }
  assert.equal(getLlmProviderPreset('deepseek')?.defaultModel, 'deepseek-chat')
  assert.equal(getLlmProviderPreset('unknown'), null)
})

test('createDefaultLlmConfig returns fresh clean schema defaults', () => {
  const first = createDefaultLlmConfig()
  const second = createDefaultLlmConfig()

  assert.deepEqual(first, {
    schemaVersion: LLM_CONFIG_SCHEMA_VERSION,
    activeProfileId: null,
    profiles: [],
    preferences: {
      autoSummarizeOnStop: true,
      autoRefreshMinutes: 0,
      useGlossary: true
    }
  })
  assert.notEqual(first, second)
  assert.notEqual(first.profiles, second.profiles)
  assert.notEqual(first.preferences, second.preferences)
})

test('normalizeBaseUrl accepts HTTPS and loopback HTTP, rejects arbitrary HTTP and unsafe URLs', () => {
  assert.equal(normalizeBaseUrl('https://api.deepseek.com/v1/'), 'https://api.deepseek.com/v1')
  assert.equal(normalizeBaseUrl('  HTTPS://API.OPENAI.COM/v1/// '), 'https://api.openai.com/v1')
  assert.equal(normalizeBaseUrl('https://dashscope.aliyuncs.com/compatible-mode/v1'), 'https://dashscope.aliyuncs.com/compatible-mode/v1')
  assert.equal(normalizeBaseUrl('https://example.com/'), 'https://example.com')
  assert.equal(normalizeBaseUrl('http://localhost:11434/v1/'), 'http://localhost:11434/v1')
  assert.equal(normalizeBaseUrl('http://127.0.0.1:8000/v1'), 'http://127.0.0.1:8000/v1')
  assert.equal(normalizeBaseUrl('http://[::1]:11434/v1/'), 'http://[::1]:11434/v1')

  const invalidUrls = [
    '',
    '   ',
    null,
    123,
    'http://api.openai.com/v1',
    'http://192.168.1.20:11434/v1',
    'http://10.0.0.5/v1',
    'http://0.0.0.0:11434/v1',
    'ftp://api.deepseek.com/v1',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://user:pass@api.openai.com/v1',
    'https://api.openai.com/v1?key=secret',
    'https://api.openai.com/v1#frag',
    'https://api.openai.com/v1/../admin',
    'https://api.openai.com/v1/%2e%2e/admin',
    'https://api.openai.com/v1\n'
  ]

  for (const url of invalidUrls) {
    assert.throws(() => normalizeBaseUrl(url), { code: LLM_ERROR_CODES.INVALID_BASE_URL })
  }
})

test('assertProfileInput validates profile fields strictly and allows optional id/apiKey', () => {
  const valid = assertProfileInput({
    label: '  DeepSeek 办公  ',
    presetId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1/',
    modelId: ' deepseek-chat ',
    apiKey: '  sk-test-123  '
  })

  assert.deepEqual(valid, {
    label: 'DeepSeek 办公',
    presetId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    modelId: 'deepseek-chat',
    apiKey: 'sk-test-123'
  })

  const defaultedPreset = assertProfileInput({
    id: 'local-ollama',
    label: 'Local Ollama',
    baseUrl: 'http://127.0.0.1:11434/v1/',
    modelId: 'qwen2.5:7b'
  })
  assert.deepEqual(defaultedPreset, {
    id: 'local-ollama',
    label: 'Local Ollama',
    presetId: 'custom',
    baseUrl: 'http://127.0.0.1:11434/v1',
    modelId: 'qwen2.5:7b'
  })

  assert.throws(() => assertProfileInput(null), { code: LLM_ERROR_CODES.INVALID_INPUT })
  assert.throws(() => assertProfileInput([]), { code: LLM_ERROR_CODES.INVALID_INPUT })
  assert.throws(
    () => assertProfileInput({ label: 'A', presetId: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', modelId: 'm', extra: 1 }),
    { code: LLM_ERROR_CODES.INVALID_INPUT }
  )
  assert.throws(
    () => assertProfileInput({ label: 'A', presetId: 'unknown', baseUrl: 'https://api.deepseek.com/v1', modelId: 'm' }),
    { code: LLM_ERROR_CODES.INVALID_INPUT }
  )
  assert.throws(
    () => assertProfileInput({ label: '  ', presetId: 'custom', baseUrl: 'https://api.deepseek.com/v1', modelId: 'm' }),
    { code: LLM_ERROR_CODES.INVALID_INPUT }
  )
  assert.throws(
    () => assertProfileInput({ label: 'A', presetId: 'custom', baseUrl: 'http://example.com/v1', modelId: 'm' }),
    { code: LLM_ERROR_CODES.INVALID_BASE_URL }
  )
  assert.throws(
    () => assertProfileInput({ label: 'A', presetId: 'custom', baseUrl: 'https://api.deepseek.com/v1', modelId: '' }),
    { code: LLM_ERROR_CODES.INVALID_INPUT }
  )
  assert.throws(
    () => assertProfileInput({ id: '../evil', label: 'A', presetId: 'custom', baseUrl: 'https://api.deepseek.com/v1', modelId: 'm' }),
    { code: LLM_ERROR_CODES.INVALID_INPUT }
  )
  assert.throws(
    () => assertProfileInput({ label: 'A', presetId: 'custom', baseUrl: 'https://api.deepseek.com/v1', modelId: 'm', apiKey: '   ' }),
    { code: LLM_ERROR_CODES.INVALID_API_KEY }
  )

  assert.equal(assertProfileId('prof_1.a-b'), 'prof_1.a-b')
  assert.throws(() => assertApiKeyInput('sk-bad\nline'), { code: LLM_ERROR_CODES.INVALID_API_KEY })
})

test('assertPreferencesPatch validates switches and autoRefreshMinutes whitelist', () => {
  assert.deepEqual(LLM_AUTO_REFRESH_OPTIONS, [0, 3, 5, 10])
  assert.deepEqual(assertPreferencesPatch({ autoSummarizeOnStop: false }), { autoSummarizeOnStop: false })
  assert.deepEqual(assertPreferencesPatch({ autoRefreshMinutes: 5, useGlossary: false }), {
    autoRefreshMinutes: 5,
    useGlossary: false
  })

  for (const invalid of [
    null,
    [],
    { unknownField: true },
    { autoSummarizeOnStop: 'yes' },
    { useGlossary: 1 },
    { autoRefreshMinutes: 1 },
    { autoRefreshMinutes: 15 },
    { autoRefreshMinutes: -5 },
    { autoRefreshMinutes: '5' }
  ]) {
    assert.throws(() => assertPreferencesPatch(invalid), { code: LLM_ERROR_CODES.INVALID_PREFERENCES })
  }
})

test('sanitizePublicState strips secret fields and projects credential status safely', () => {
  const dirty = {
    schemaVersion: 1,
    activeProfileId: 'missing-id',
    secretLeak: 'sk-top-level',
    profiles: [
      {
        id: 'p1',
        label: 'DeepSeek',
        presetId: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1/',
        modelId: 'deepseek-chat',
        createdAt: 100,
        updatedAt: 200,
        apiKey: 'sk-must-be-stripped',
        credentialPersistence: 'persistent',
        credentialGeneration: 'generation.1234',
        credentialSlotId: 'slot.1234'
      },
      {
        id: 'bad id with spaces',
        label: 'Invalid',
        presetId: 'custom',
        baseUrl: 'http://evil.example.com',
        modelId: 'x'
      }
    ],
    preferences: {
      autoSummarizeOnStop: false,
      autoRefreshMinutes: 99,
      useGlossary: 'bad'
    }
  }

  const stateNoMap = sanitizePublicState(dirty)
  assert.equal(JSON.stringify(stateNoMap).includes('sk-'), false)
  assert.equal(JSON.stringify(stateNoMap).includes('generation.'), false)
  assert.deepEqual(stateNoMap, {
    schemaVersion: 1,
    activeProfileId: null,
    profiles: [
      {
        id: 'p1',
        label: 'DeepSeek',
        presetId: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        modelId: 'deepseek-chat',
        createdAt: 100,
        updatedAt: 200,
        hasApiKey: false,
        apiKeyScope: 'absent'
      }
    ],
    preferences: {
      autoSummarizeOnStop: false,
      autoRefreshMinutes: 0,
      useGlossary: true
    }
  })

  const stateWithCred = sanitizePublicState(
    { ...dirty, activeProfileId: 'p1' },
    new Map([['p1', { present: true, scope: 'persistent' }]])
  )
  assert.equal(stateWithCred.activeProfileId, 'p1')
  assert.equal(stateWithCred.profiles[0].hasApiKey, true)
  assert.equal(stateWithCred.profiles[0].apiKeyScope, 'persistent')
})
