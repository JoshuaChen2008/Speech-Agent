'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { RecognitionSettings } = require('../../src/main/recognition/recognition-settings')
const { assertRecognitionBinding } = require('../../src/contracts/recognition')
const credential = { accessKeyId: 'synthetic-id', accessKeySecret: 'synthetic-secret' }
function setup (t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nls-settings-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const settings = new RecognitionSettings({ directory, ...options })
  t.after(() => settings.close())
  return { settings, directory }
}
function save (settings, extra = {}) { return settings.update({ expectedRevision: settings.getPublic().revision, strategy: 'cloud-primary', cloudProvider: 'nls', appKey: 'project-synthetic', modelLabel: 'project model description', cloudDisclosureAccepted: true, credential, ...extra }) }

test('SEM-F12/F25 J20 damaged settings or journal preserve files and require explicit recovery before local start', t => {
  for (const damaged of ['settings', 'journal']) {
    const { settings, directory } = setup(t)
    save(settings)
    const target = damaged === 'settings' ? path.join(directory, 'settings.json') : path.join(directory, 'credentials/journal.v1.json')
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, '{broken')
    const recovered = new RecognitionSettings({ directory })
    t.after(() => recovered.close())
    assert.equal(recovered.getPublic().loadError, 'NLS_SETTINGS_UNAVAILABLE')
    assert.throws(() => recovered.freeze(), { code: 'NLS_SETTINGS_UNAVAILABLE' })
    assert.equal(fs.readFileSync(target, 'utf8'), '{broken')
    save(recovered, { strategy: 'local-only', credential: undefined })
    assert.equal(recovered.getPublic().loadError, null)
    assertRecognitionBinding(recovered.freeze())
    assert.equal(recovered.freeze().modelLabel, '')
    if (damaged === 'journal') assert.equal(fs.readFileSync(target, 'utf8'), '{broken')
    else assert.equal(fs.readdirSync(directory).some(name => name.startsWith('settings.json.recovery-')), true)
    const restart = new RecognitionSettings({ directory }); assertRecognitionBinding(restart.freeze()); restart.close()
  }
})

test('SEM-F14 J20 persistent to session-only credential replacement removes old generation; rollback restores it', t => {
  const { CredentialVault } = require('../../src/main/security/credential-vault')
  const { directory } = setup(t)
  let encrypted = true
  const vault = new CredentialVault({ directory: path.join(directory, 'test-vault'), safeStorage: {
    isEncryptionAvailable: () => encrypted, encryptString: value => Buffer.from(value), decryptString: value => value.toString()
  } })
  t.after(() => vault.close())
  const slot = 'slot.' + 'a'.repeat(32)
  const previous = vault.set(slot, 'old')
  encrypted = false
  let transaction = vault.prepareSet(slot, 'new', { persistence: previous.scope, generation: previous.generation })
  assert.equal(fs.existsSync(vault.file(slot, previous.generation)), false)
  vault.rollbackSet(transaction)
  assert.equal(fs.existsSync(vault.file(slot, previous.generation)), true)
  transaction = vault.prepareSet(slot, 'new', { persistence: previous.scope, generation: previous.generation })
  vault.commitSet(transaction)
  assert.equal(fs.readdirSync(vault.directory).length, 0)
  assert.equal(vault.state(slot, 'session_only', null).present, true)
})

test('SEM-F25 J20 Token clock errors are distinct from credential errors', async t => {
  const { settings } = setup(t, { tokenRequest: async () => { throw Object.assign(new Error('private'), { code: 'InvalidTimeStamp.Expired' }) } })
  save(settings)
  await assert.rejects(settings.getToken(), { code: 'NLS_CLOCK_INVALID' })
})

test('SEM-F14/J20 failed credential deletion is explicit and restart finishes the committed cleanup', t => {
  for (const clear of [false, true]) {
    let encrypted = true
    const safeStorage = { isEncryptionAvailable: () => encrypted,
      encryptString: value => Buffer.from(value).map(byte => byte ^ 99),
      decryptString: value => Buffer.from(value).map(byte => byte ^ 99).toString() }
    const { settings, directory } = setup(t, { safeStorage })
    save(settings)
    const priorRevision = settings.state.revision
    settings.cached = { token: 'cached-token', expireTime: Number.MAX_SAFE_INTEGER }
    settings.vault.fs = { ...fs, rmSync: (target, options) => {
      if (String(target).includes('.quarantine.')) throw Object.assign(new Error('external permission failure'), { code: 'EACCES' })
      return fs.rmSync(target, options)
    } }
    encrypted = false
    assert.throws(() => save(settings, clear ? { credential: undefined, clearCredential: true } : {}), { code: 'NLS_CREDENTIAL_CLEANUP_REQUIRED' })
    assert.equal(settings.state.revision, priorRevision + 1)
    assert.equal(settings.cached, null)
    assert.equal(settings.getPublic().loadError, 'NLS_CREDENTIAL_CLEANUP_REQUIRED')
    assert.throws(() => settings.freeze(), { code: 'NLS_CREDENTIAL_CLEANUP_REQUIRED' })
    assert.throws(() => save(settings), { code: 'NLS_CREDENTIAL_CLEANUP_REQUIRED' })
    assert.equal(fs.readdirSync(path.join(directory, 'credentials')).some(name => name.includes('.quarantine.')), true)
    settings.close()
    const restarted = new RecognitionSettings({ directory, safeStorage })
    assert.equal(restarted.getPublic().loadError, null)
    assert.equal(restarted.getPublic().credential.present, false)
    assert.equal(fs.readdirSync(path.join(directory, 'credentials')).length, 0)
    restarted.close()
  }
})

test('SEM-F25 J20 settings freeze exact local/cloud bindings; secrets never appear in public settings or plaintext disk', t => {
  const { settings, directory } = setup(t)
  assertRecognitionBinding(settings.freeze())
  save(settings)
  const binding = settings.freeze()
  assertRecognitionBinding(binding)
  assert.match(binding.projectRef, /^[a-f0-9]{64}$/)
  assert.equal(settings.getPublic().credential.scope, 'session_only')
  for (const value of [JSON.stringify(settings.getPublic()), JSON.stringify(binding), fs.readFileSync(path.join(directory, 'settings.json'), 'utf8')]) assert.equal(value.includes(credential.accessKeySecret), false)
  const restarted = new RecognitionSettings({ directory })
  assert.equal(restarted.getPublic().credential.present, false)
  assert.throws(() => restarted.freeze(), { code: 'NLS_CONFIGURATION_REQUIRED' })
  restarted.close()
})

test('SEM-F25 J20 persistent encrypted credentials survive restart and explicit clear', t => {
  const safeStorage = { isEncryptionAvailable: () => true, encryptString: s => Buffer.from(s).map(v => v ^ 99), decryptString: b => Buffer.from(b).map(v => v ^ 99).toString() }
  const { settings, directory } = setup(t, { safeStorage })
  save(settings)
  settings.close()
  const restarted = new RecognitionSettings({ directory, safeStorage, tokenRequest: async c => { assert.deepEqual(c, credential); return { Token: { Id: 'test-token', ExpireTime: Math.floor(Date.now() / 1000) + 3600 } } } })
  t.after(() => restarted.close())
  assert.equal(restarted.getPublic().credential.scope, 'persistent')
  return restarted.getToken().then(token => {
    assert.equal(token, 'test-token')
    save(restarted, { credential: undefined, clearCredential: true })
    assert.equal(restarted.getPublic().credential.present, false)
    assert.equal(fs.readdirSync(path.join(directory, 'credentials')).length, 0)
  })
})

test('SEM-F25 J20 active session, revision conflict, disclosure and unknown fields fail closed', t => {
  let active = false
  const { settings } = setup(t, { isActive: () => active })
  assert.throws(() => save(settings, { cloudDisclosureAccepted: false }), { code: 'NLS_DISCLOSURE_REQUIRED' })
  assert.throws(() => save(settings, { unexpected: true }), { code: 'NLS_INVALID_SETTINGS' })
  save(settings)
  assert.throws(() => save(settings, { expectedRevision: 0 }), { code: 'NLS_SETTINGS_CONFLICT' })
  active = true
  assert.throws(() => save(settings), { code: 'NLS_SESSION_ACTIVE' })
})

test('SEM-F25 J20 Token uses ExpireTime with five minute refresh and singleflight', async t => {
  let calls = 0; let now = 0
  const { settings } = setup(t, { now: () => now, tokenRequest: async () => { calls++; return { Token: { Id: `token-${calls}`, ExpireTime: now / 1000 + 3600 } } } })
  save(settings)
  assert.deepEqual(await Promise.all([settings.getToken(), settings.getToken()]), ['token-1', 'token-1'])
  assert.equal(calls, 1)
  now = 3299000; assert.equal(await settings.getToken(), 'token-1')
  now = 3300000; assert.equal(await settings.getToken(), 'token-2')
})

test('SEM-F25 J20 stale credential generation cannot cache token; authentication errors are sanitized without retry', async t => {
  let resolve; let calls = 0
  const { settings } = setup(t, { tokenRequest: () => { calls++; return new Promise(r => { resolve = r }) } })
  save(settings)
  const pending = settings.getToken()
  save(settings)
  resolve({ Token: { Id: 'stale', ExpireTime: Math.floor(Date.now() / 1000) + 3600 } })
  await assert.rejects(pending, { code: 'NLS_CONFIGURATION_CHANGED' })
  settings.tokenRequest = async () => { calls++; throw Object.assign(new Error('secret-url-and-body'), { code: 'InvalidAccessKeyId' }) }
  await assert.rejects(settings.getToken(), e => e.code === 'NLS_AUTH_FAILED' && !e.message.includes('secret-url'))
  assert.equal(calls, 2)
})

test('SEM-F25 J20 transient network error retries once; cancelled requests do not return token', async t => {
  let calls = 0
  const { settings } = setup(t, { tokenRequest: async () => { calls++; throw Object.assign(new Error('raw'), { code: 'ECONNRESET' }) } })
  save(settings)
  await assert.rejects(settings.getToken(), { code: 'NLS_TOKEN_UNAVAILABLE' })
  assert.equal(calls, 2)
  await assert.rejects(settings.getToken({ signal: AbortSignal.abort() }), { code: 'NLS_CANCELLED' })
  assert.equal(calls, 2)
})

test('Fresh install defaults to DashScope/paraformer-realtime-v2, freezes valid bindings, and verifies via handshake', async t => {
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: s => Buffer.from(s).map(v => v ^ 99),
    decryptString: b => Buffer.from(b).map(v => v ^ 99).toString()
  }
  let verifiedWith = null
  const { settings, directory } = setup(t, {
    safeStorage,
    dashscopeVerify: async opts => { verifiedWith = opts }
  })
  const initial = settings.getPublic()
  assert.equal(initial.cloudProvider, 'dashscope')
  assert.equal(initial.dashscopeModel, 'paraformer-realtime-v2')
  assert.equal(initial.dashscopeVocabularyId, '')
  assert.equal(initial.region, 'cn-beijing')
  assert.equal(initial.dashscopeCredential.present, false)

  // Saving cloud-primary without API key succeeds, but freeze() requires API key
  settings.update({
    expectedRevision: 0,
    strategy: 'cloud-primary',
    cloudProvider: 'dashscope',
    appKey: '',
    modelLabel: '',
    dashscopeModel: 'paraformer-realtime-v2',
    dashscopeVocabularyId: 'vocab-01',
    cloudDisclosureAccepted: true
  })
  assert.throws(() => settings.freeze(), { code: 'DASHSCOPE_CONFIGURATION_REQUIRED' })

  // Save DashScope API key
  settings.update({
    expectedRevision: 1,
    strategy: 'cloud-primary',
    cloudProvider: 'dashscope',
    appKey: '',
    modelLabel: '',
    dashscopeModel: 'paraformer-realtime-v2',
    dashscopeVocabularyId: 'vocab-01',
    cloudDisclosureAccepted: true,
    dashscopeCredential: { apiKey: 'sk-dashscope-secret-999' }
  })
  const binding = settings.freeze()
  assertRecognitionBinding(binding)
  assert.equal(binding.provider, 'dashscope')
  assert.equal(binding.region, 'cn-beijing')
  assert.equal(binding.projectRef, null)
  assert.equal(binding.modelLabel, 'paraformer-realtime-v2')
  assert.equal(binding.parameters.vocabulary_id, 'vocab-01')
  assert.deepEqual(binding.parameters.language_hints, ['zh', 'en'])

  for (const serialized of [
    JSON.stringify(settings.getPublic()),
    JSON.stringify(binding),
    fs.readFileSync(path.join(directory, 'settings.json'), 'utf8')
  ]) {
    assert.equal(serialized.includes('sk-dashscope-secret-999'), false)
  }

  assert.deepEqual(await settings.verifyCredentials(), { verified: true, scope: 'handshake' })
  assert.equal(verifiedWith.apiKey, 'sk-dashscope-secret-999')
  assert.equal(verifiedWith.model, 'paraformer-realtime-v2')

  // Switching to fun-asr-realtime omits language_hints
  settings.update({
    expectedRevision: 2,
    strategy: 'cloud-primary',
    cloudProvider: 'dashscope',
    appKey: '',
    modelLabel: '',
    dashscopeModel: 'fun-asr-realtime',
    dashscopeVocabularyId: '',
    cloudDisclosureAccepted: true
  })
  const funBinding = settings.freeze()
  assertRecognitionBinding(funBinding)
  assert.equal(Object.hasOwn(funBinding.parameters, 'language_hints'), false)
  assert.equal(Object.hasOwn(funBinding.parameters, 'semantic_punctuation_enabled'), false)
})

test('Legacy NLS settings.json migrates in-place without losing slot/credentials and dual-slot recover preserves both providers', t => {
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: s => Buffer.from(s).map(v => v ^ 77),
    decryptString: b => Buffer.from(b).map(v => v ^ 77).toString()
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nls-legacy-migration-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))

  // Write an authentic legacy v1 settings.json + encrypted NLS credential file
  const legacySlot = 'slot.ac36ea6f94aa8fb13f4abb2cd1da8c18'
  const legacyGen = 'generation.' + 'b'.repeat(32)
  fs.mkdirSync(path.join(directory, 'credentials'), { recursive: true })
  fs.writeFileSync(
    path.join(directory, 'credentials', `${legacySlot}.${legacyGen}.bin`),
    safeStorage.encryptString(JSON.stringify(credential))
  )
  fs.writeFileSync(path.join(directory, 'settings.json'), JSON.stringify({
    revision: 2,
    strategy: 'local-only',
    appKey: 'legacy-app-key',
    modelLabel: 'legacy-model',
    cloudDisclosureAccepted: true,
    slot: legacySlot,
    persistence: 'persistent',
    credentialGeneration: legacyGen
  }))

  const loaded = new RecognitionSettings({ directory, safeStorage })
  t.after(() => loaded.close())
  const pub = loaded.getPublic()
  assert.equal(pub.loadError, null)
  assert.equal(pub.strategy, 'local-only')
  assert.equal(pub.cloudProvider, 'nls')
  assert.equal(pub.region, 'cn-shanghai')
  assert.equal(pub.appKey, 'legacy-app-key')
  assert.equal(pub.credential.present, true)
  assert.equal(pub.credential.scope, 'persistent')
  assert.equal(pub.dashscopeCredential.present, false)
  assert.equal(loaded.state.slot, legacySlot)

  // Now switch to dashscope and save DashScope API key; NLS credential must survive restart too!
  loaded.update({
    expectedRevision: 2,
    strategy: 'cloud-primary',
    cloudProvider: 'dashscope',
    appKey: 'legacy-app-key',
    modelLabel: 'legacy-model',
    dashscopeModel: 'paraformer-realtime-v2',
    dashscopeVocabularyId: '',
    cloudDisclosureAccepted: true,
    dashscopeCredential: { apiKey: 'sk-coexist-key' }
  })
  loaded.close()

  const restarted = new RecognitionSettings({ directory, safeStorage })
  t.after(() => restarted.close())
  const restartedPub = restarted.getPublic()
  assert.equal(restartedPub.loadError, null)
  assert.equal(restartedPub.cloudProvider, 'dashscope')
  assert.equal(restartedPub.credential.present, true, 'inactive NLS secret must be preserved by vault.recover')
  assert.equal(restartedPub.dashscopeCredential.present, true, 'active DashScope secret must be preserved by vault.recover')
})

test('Simultaneous NLS and DashScope credential mutations in one update are rejected to prevent single-journal collision', t => {
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: s => Buffer.from(s).map(v => v ^ 55),
    decryptString: b => Buffer.from(b).map(v => v ^ 55).toString()
  }
  const { settings } = setup(t, { safeStorage })
  const base = {
    expectedRevision: 0,
    strategy: 'local-only',
    cloudProvider: 'dashscope',
    appKey: '',
    modelLabel: '',
    cloudDisclosureAccepted: false
  }
  for (const mutation of [
    { credential, dashscopeCredential: { apiKey: 'sk-both' } },
    { credential, clearDashscopeCredential: true },
    { clearCredential: true, dashscopeCredential: { apiKey: 'sk-both' } },
    { clearCredential: true, clearDashscopeCredential: true }
  ]) {
    assert.throws(() => settings.update({ ...base, ...mutation }), { code: 'NLS_INVALID_SETTINGS' })
  }
  // Explicit false clear flag on the inactive provider must remain allowed
  assert.doesNotThrow(() => settings.update({
    ...base,
    clearCredential: false,
    dashscopeCredential: { apiKey: 'sk-only-dashscope' }
  }))
  assert.equal(settings.getPublic().dashscopeCredential.present, true)
})

test('DashScope recovery rolls back a failed save, keeps distinct vault slots and preserves damaged input', t => {
  const { settings, directory } = setup(t)
  save(settings)
  const file = path.join(directory, 'settings.json')
  fs.writeFileSync(file, '{broken')
  const recovered = new RecognitionSettings({ directory })
  t.after(() => recovered.close())
  const request = {
    expectedRevision: 0, strategy: 'cloud-primary', cloudProvider: 'dashscope',
    appKey: '', modelLabel: '', cloudDisclosureAccepted: true, dashscopeCredential: { apiKey: 'fixture-key' }
  }
  const pending = file + '.pending'
  fs.mkdirSync(pending)
  assert.throws(() => recovered.update(request), { code: 'NLS_SETTINGS_UNAVAILABLE' })
  assert.equal(recovered.vault, null)
  assert.equal(recovered.getPublic().dashscopeCredential.present, false)
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken')
  fs.rmdirSync(pending)
  assert.equal(recovered.update(request).loadError, null)
  assert.equal(recovered.freeze().provider, 'dashscope')
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.match(raw.slot, /^slot\.[a-f0-9]{32}$/)
  assert.match(raw.dashscopeSlot, /^slot\.[a-f0-9]{32}$/)
  assert.notEqual(raw.slot, raw.dashscopeSlot)
  assert.equal(JSON.stringify(raw).includes('fixture-key'), false)
  assert.equal(recovered.getPublic().credential.present, false)
})

test('damaged dual-slot records cannot trigger destructive legacy credential recovery', t => {
  const safeStorage = { isEncryptionAvailable: () => true, encryptString: v => Buffer.from(v).map(x => x ^ 53) }
  const { settings, directory } = setup(t, { safeStorage })
  save(settings)
  save(settings, { cloudProvider: 'dashscope', credential: undefined, dashscopeCredential: { apiKey: 'fixture-key' } })
  const file = path.join(directory, 'settings.json')
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  const { cloudProvider, ...partial } = raw
  for (const damaged of [partial, { ...raw, dashscopeSlot: raw.slot }, { ...raw, slot: [raw.slot] },
    { ...raw, dashscopeCredentialGeneration: null }, { ...raw, credentialGeneration: null }]) {
    fs.writeFileSync(file, JSON.stringify(damaged))
    const loaded = new RecognitionSettings({ directory, safeStorage })
    assert.equal(loaded.getPublic().loadError, 'NLS_SETTINGS_UNAVAILABLE')
    loaded.close()
    assert.equal(fs.readdirSync(path.join(directory, 'credentials')).filter(name => name.endsWith('.bin')).length, 2)
  }
})

test('DashScope allows arbitrary non-hardcoded ASR models, protocol overrides, and upgrades existing v2 settings without data loss', async t => {
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: s => Buffer.from(s).map(v => v ^ 37),
    decryptString: b => Buffer.from(b).map(v => v ^ 37).toString()
  }
  const verifiedCalls = []
  const { settings, directory } = setup(t, {
    safeStorage,
    dashscopeVerify: async opts => { verifiedCalls.push(opts) }
  })

  // 1. Qwen 3.1 streaming model (auto -> inference)
  settings.update({
    expectedRevision: 0,
    strategy: 'cloud-primary',
    cloudProvider: 'dashscope',
    appKey: '',
    modelLabel: '',
    dashscopeModel: 'qwen-audio-3.1-asr-flash-streaming',
    dashscopeProtocol: 'auto',
    dashscopeVocabularyId: 'vocab-q31',
    cloudDisclosureAccepted: true,
    dashscopeCredential: { apiKey: 'sk-flex-key' }
  })
  const q31Binding = settings.freeze()
  assertRecognitionBinding(q31Binding)
  assert.equal(q31Binding.modelLabel, 'qwen-audio-3.1-asr-flash-streaming')
  assert.equal(q31Binding.parameters.vocabulary_id, 'vocab-q31')
  assert.equal(Object.hasOwn(q31Binding.parameters, 'protocol'), false)

  // 2. Qwen3 Realtime model (auto -> realtime)
  settings.update({
    expectedRevision: 1,
    strategy: 'cloud-primary',
    cloudProvider: 'dashscope',
    appKey: '',
    modelLabel: '',
    dashscopeModel: 'qwen3-asr-flash-realtime-2026-02-10',
    dashscopeProtocol: 'auto',
    dashscopeVocabularyId: 'vocab-q31',
    cloudDisclosureAccepted: true
  })
  const q3RtBinding = settings.freeze()
  assertRecognitionBinding(q3RtBinding)
  assert.equal(q3RtBinding.modelLabel, 'qwen3-asr-flash-realtime-2026-02-10')
  assert.equal(q3RtBinding.parameters.protocol, 'realtime')
  assert.equal(Object.hasOwn(q3RtBinding.parameters, 'vocabulary_id'), false)
  assert.deepEqual(await settings.verifyCredentials(), { verified: true, scope: 'handshake' })
  assert.equal(verifiedCalls.at(-1).model, 'qwen3-asr-flash-realtime-2026-02-10')
  assert.equal(verifiedCalls.at(-1).parameters.protocol, 'realtime')

  // 3. Arbitrary custom model with explicit realtime override
  settings.update({
    expectedRevision: 2,
    strategy: 'cloud-primary',
    cloudProvider: 'dashscope',
    appKey: '',
    modelLabel: '',
    dashscopeModel: 'custom-org.asr-v5',
    dashscopeProtocol: 'realtime',
    dashscopeVocabularyId: '',
    cloudDisclosureAccepted: true
  })
  const customBinding = settings.freeze()
  assertRecognitionBinding(customBinding)
  assert.equal(customBinding.modelLabel, 'custom-org.asr-v5')
  assert.equal(customBinding.parameters.protocol, 'realtime')

  // 4. Reject malformed model IDs or unknown protocol
  for (const badPatch of [
    { dashscopeModel: '' },
    { dashscopeModel: 'bad model' },
    { dashscopeModel: '../escape' },
    { dashscopeProtocol: 'grpc' }
  ]) {
    assert.throws(() => settings.update({
      expectedRevision: 3,
      strategy: 'cloud-primary',
      cloudProvider: 'dashscope',
      appKey: '',
      modelLabel: '',
      cloudDisclosureAccepted: true,
      ...badPatch
    }), { code: 'NLS_INVALID_SETTINGS' })
  }

  // 5. Existing v2 settings.json written before dashscopeProtocol existed loads cleanly with 'auto'
  const file = path.join(directory, 'settings.json')
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  delete raw.dashscopeProtocol
  fs.writeFileSync(file, JSON.stringify(raw))
  const upgraded = new RecognitionSettings({ directory, safeStorage })
  t.after(() => upgraded.close())
  const pub = upgraded.getPublic()
  assert.equal(pub.loadError, null)
  assert.equal(pub.dashscopeProtocol, 'auto')
  assert.equal(pub.dashscopeModel, 'custom-org.asr-v5')
  assert.equal(pub.dashscopeCredential.present, true)
})
