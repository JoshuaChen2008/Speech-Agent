'use strict'

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { CredentialVault } = require('../security/credential-vault')
const { PUBLIC_CODES, assertUpdateRequest } = require('../../contracts/recognition-settings')
const {
  CLOUD_PROVIDERS,
  DASHSCOPE_PROTOCOLS,
  DASHSCOPE_REGION,
  DASHSCOPE_VOCABULARY_ID_PATTERN,
  DEFAULT_DASHSCOPE_MODEL,
  NLS_PARAMETERS: PARAMETERS,
  dashscopeParametersFor,
  isValidDashScopeModel
} = require('../../contracts/recognition')

const SLOT_PATTERN = /^slot\.[a-f0-9]{32}$/
const GENERATION_PATTERN = /^generation\.[a-f0-9]{32}$/

function failure (code) { return Object.assign(new Error(code), { code }) }
function text (value, max, empty = false) { return typeof value === 'string' && value === value.trim() && (empty || value.length > 0) && value.length <= max && !/[\x00-\x1f\x7f]/.test(value) }
function validVocabularyId (value) { return typeof value === 'string' && value === value.trim() && (value === '' || DASHSCOPE_VOCABULARY_ID_PATTERN.test(value)) }
function validSlot (slot, persistence, generation) {
  if (typeof slot !== 'string' || !SLOT_PATTERN.test(slot)) return false
  if (persistence === 'persistent') return typeof generation === 'string' && GENERATION_PATTERN.test(generation)
  return ['absent', 'session_only'].includes(persistence) && generation === null
}
function randomSlot (exclude = null) {
  let candidate
  do { candidate = `slot.${crypto.randomBytes(16).toString('hex')}` } while (candidate === exclude)
  return candidate
}

async function requestToken (credential) {
  const RPCClient = require('@alicloud/pop-core')
  const client = new RPCClient({ ...credential, endpoint: 'https://nls-meta.cn-shanghai.aliyuncs.com', apiVersion: '2019-02-28' })
  const deadline = setTimeout(() => client.keepAliveAgent.destroy(), 5000)
  try {
    // httpx uses native HTTPS and never follows redirects. POST keeps signed credentials out of URLs.
    return await client.request('CreateToken', {}, { method: 'POST', timeout: 5000, followRedirect: false })
  } finally { clearTimeout(deadline); client.keepAliveAgent.destroy() }
}

async function verifyDashScope ({ apiKey, model, parameters, signal }) {
  const { DashScopeRealtimeProvider } = require('../../runtime/recognition/dashscope-realtime-provider')
  const provider = new DashScopeRealtimeProvider({ apiKey, model, parameters })
  try {
    await provider.open({ signal })
    await provider.finishInput({ signal })
  } finally {
    provider.abort()
  }
}

class RecognitionSettings {
  constructor ({
    directory,
    safeStorage,
    isActive = () => false,
    tokenRequest = requestToken,
    dashscopeVerify = verifyDashScope,
    now = Date.now
  } = {}) {
    if (!path.isAbsolute(directory || '')) throw failure('NLS_INVALID_SETTINGS')
    this.directory = directory
    this.file = path.join(directory, 'settings.json')
    this.isActive = isActive
    this.tokenRequest = tokenRequest
    this.dashscopeVerify = dashscopeVerify
    this.now = now
    this.generation = 0
    this.cached = null
    this.pending = null
    this.safeStorage = safeStorage || { isEncryptionAvailable: () => false }
    this.loadError = null
    this.vault = null
    const initialNlsSlot = randomSlot()
    const defaults = {
      revision: 0,
      strategy: 'local-only',
      cloudProvider: 'dashscope',
      appKey: '',
      modelLabel: '',
      dashscopeModel: DEFAULT_DASHSCOPE_MODEL,
      dashscopeProtocol: 'auto',
      dashscopeVocabularyId: '',
      cloudDisclosureAccepted: false,
      slot: initialNlsSlot,
      persistence: 'absent',
      credentialGeneration: null,
      dashscopeSlot: randomSlot(initialNlsSlot),
      dashscopePersistence: 'absent',
      dashscopeCredentialGeneration: null
    }
    this.state = defaults
    try {
      if (fs.existsSync(this.file)) {
        const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'))
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw failure('NLS_SETTINGS_UNAVAILABLE')
        // Never feed a partial dual-slot record into legacy recovery. The
        // vault removes generations absent from the committed slot list.
        if (Object.keys(raw).some(key => !Object.hasOwn(defaults, key) && key !== 'credentialDirectory')) {
          throw failure('NLS_SETTINGS_UNAVAILABLE')
        }
        if (!Object.hasOwn(raw, 'cloudProvider')) {
          if (Object.keys(raw).some(key => key.startsWith('dashscope'))) throw failure('NLS_SETTINGS_UNAVAILABLE')
          this.state = {
            ...raw,
            cloudProvider: 'nls',
            dashscopeModel: DEFAULT_DASHSCOPE_MODEL,
            dashscopeProtocol: 'auto',
            dashscopeVocabularyId: '',
            dashscopeSlot: randomSlot(raw.slot),
            dashscopePersistence: 'absent',
            dashscopeCredentialGeneration: null
          }
        } else {
          // Seamless upgrade for v2 settings written before dashscopeProtocol existed.
          this.state = Object.hasOwn(raw, 'dashscopeProtocol')
            ? raw
            : { ...raw, dashscopeProtocol: 'auto' }
        }
      }
      const s = this.state
      if (!Number.isSafeInteger(s.revision) || s.revision < 0 ||
          !['local-only', 'cloud-primary'].includes(s.strategy) ||
          !CLOUD_PROVIDERS.includes(s.cloudProvider) ||
          !text(s.appKey, 256, true) ||
          !text(s.modelLabel, 160, true) ||
          !isValidDashScopeModel(s.dashscopeModel) ||
          !DASHSCOPE_PROTOCOLS.includes(s.dashscopeProtocol) ||
          !validVocabularyId(s.dashscopeVocabularyId) ||
          typeof s.cloudDisclosureAccepted !== 'boolean' ||
          !validSlot(s.slot, s.persistence, s.credentialGeneration) ||
          !validSlot(s.dashscopeSlot, s.dashscopePersistence, s.dashscopeCredentialGeneration) ||
          s.dashscopeSlot === s.slot) {
        throw failure('NLS_SETTINGS_UNAVAILABLE')
      }
      if (s.credentialDirectory !== undefined && (typeof s.credentialDirectory !== 'string' ||
          !/^credentials(?:-[a-f0-9]{32})?$/.test(s.credentialDirectory))) {
        throw failure('NLS_SETTINGS_UNAVAILABLE')
      }
      this.vault = new CredentialVault({
        directory: path.join(directory, s.credentialDirectory || 'credentials'),
        safeStorage: this.safeStorage
      })
      this.vault.recover([
        { credential_slot_id: s.slot, credential_persistence: s.persistence, credential_generation: s.credentialGeneration },
        { credential_slot_id: s.dashscopeSlot, credential_persistence: s.dashscopePersistence, credential_generation: s.dashscopeCredentialGeneration }
      ])
    } catch {
      this.vault?.close(); this.vault = null
      this.state = defaults
      this.loadError = 'NLS_SETTINGS_UNAVAILABLE'
    }
  }

  getPublic () {
    const {
      revision, strategy, cloudProvider, appKey, modelLabel,
      dashscopeModel, dashscopeProtocol, dashscopeVocabularyId, cloudDisclosureAccepted
    } = this.state
    return Object.freeze({
      revision,
      strategy,
      cloudProvider,
      appKey,
      modelLabel,
      dashscopeModel,
      dashscopeProtocol,
      dashscopeVocabularyId,
      cloudDisclosureAccepted,
      region: cloudProvider === 'dashscope' ? DASHSCOPE_REGION : 'cn-shanghai',
      loadError: this.loadError,
      credential: this.vault
        ? this.vault.state(this.state.slot, this.state.persistence, this.state.credentialGeneration)
        : Object.freeze({ present: false, scope: 'absent' }),
      dashscopeCredential: this.vault
        ? this.vault.state(this.state.dashscopeSlot, this.state.dashscopePersistence, this.state.dashscopeCredentialGeneration)
        : Object.freeze({ present: false, scope: 'absent' })
    })
  }

  update (request) {
    assertUpdateRequest(request)
    if (this.loadError === 'NLS_CREDENTIAL_CLEANUP_REQUIRED') throw failure(this.loadError)
    if (this.isActive()) throw failure('NLS_SESSION_ACTIVE')
    if (request.expectedRevision !== this.state.revision || this.state.revision === Number.MAX_SAFE_INTEGER) throw failure('NLS_SETTINGS_CONFLICT')

    const cloudProvider = request.cloudProvider ?? this.state.cloudProvider
    const dashscopeModel = request.dashscopeModel ?? this.state.dashscopeModel
    const dashscopeProtocol = request.dashscopeProtocol ?? this.state.dashscopeProtocol
    const dashscopeVocabularyId = request.dashscopeVocabularyId ?? this.state.dashscopeVocabularyId
    if (request.strategy === 'cloud-primary' &&
        (!request.cloudDisclosureAccepted || (cloudProvider === 'nls' && !request.appKey))) {
      throw failure('NLS_DISCLOSURE_REQUIRED')
    }

    // The vault has one recovery journal. The request contract permits one
    // credential mutation, while both committed slot identities survive.
    let transaction
    const setting = request.credential || request.dashscopeCredential
    const next = {
      ...this.state,
      revision: this.state.revision + 1,
      strategy: request.strategy,
      cloudProvider,
      appKey: request.appKey,
      modelLabel: request.modelLabel,
      dashscopeModel,
      dashscopeProtocol,
      dashscopeVocabularyId,
      cloudDisclosureAccepted: request.cloudDisclosureAccepted
    }
    const recovering = this.loadError !== null
    try {
      if (recovering) {
        next.credentialDirectory = `credentials-${crypto.randomBytes(16).toString('hex')}`
        this.vault = new CredentialVault({ directory: path.join(this.directory, next.credentialDirectory), safeStorage: this.safeStorage })
        // Explicit recovery preserves the unreadable source and leaves its vault untouched.
        if (fs.existsSync(this.file)) fs.copyFileSync(this.file, `${this.file}.recovery-${crypto.randomBytes(16).toString('hex')}`)
      }
      if (setting || request.clearCredential || request.clearDashscopeCredential) {
        const dashscope = request.dashscopeCredential || request.clearDashscopeCredential
        const slot = dashscope ? next.dashscopeSlot : next.slot
        const persistence = dashscope ? 'dashscopePersistence' : 'persistence'
        const generation = dashscope ? 'dashscopeCredentialGeneration' : 'credentialGeneration'
        if (setting) {
          const secret = dashscope ? setting.apiKey : JSON.stringify(setting)
          transaction = this.vault.prepareSet(slot, secret, { persistence: next[persistence], generation: next[generation] })
          next[persistence] = transaction.state.scope
          next[generation] = transaction.state.generation
        } else {
          transaction = this.vault.prepareClear(slot, next[persistence], next[generation])
          next[persistence] = 'absent'
          next[generation] = null
        }
      }
      fs.mkdirSync(this.directory, { recursive: true })
      fs.writeFileSync(`${this.file}.pending`, JSON.stringify(next))
      fs.renameSync(`${this.file}.pending`, this.file)
    } catch {
      try {
        if (transaction) {
          if (setting) this.vault.rollbackSet(transaction)
          else this.vault.rollbackClear(transaction)
        }
      } catch {
        // Keep the journal for startup recovery and block further mutations.
        if (!recovering) this.loadError = 'NLS_CREDENTIAL_CLEANUP_REQUIRED'
      } finally {
        if (recovering) { this.vault?.close(); this.vault = null }
      }
      throw failure(this.loadError || 'NLS_SETTINGS_UNAVAILABLE')
    }
    this.state = next
    this.loadError = null
    const cleaned = !transaction || (setting ? this.vault.commitSet(transaction) : this.vault.commitClear(transaction))
    this.generation++; this.cached = null; this.pending = null
    if (!cleaned) {
      this.loadError = 'NLS_CREDENTIAL_CLEANUP_REQUIRED'
      throw failure(this.loadError)
    }
    return this.getPublic()
  }

  getAppKey () { return this.state.appKey }

  freeze () {
    if (this.loadError) throw failure(this.loadError)
    if (this.state.strategy === 'local-only') {
      return Object.freeze({
        strategy: 'local-only',
        provider: 'local',
        region: null,
        configRevision: this.state.revision,
        projectRef: null,
        modelLabel: '',
        parameters: null
      })
    }
    const pub = this.getPublic()
    if (this.state.cloudProvider === 'dashscope') {
      if (!this.state.cloudDisclosureAccepted || !pub.dashscopeCredential.present) {
        throw failure('DASHSCOPE_CONFIGURATION_REQUIRED')
      }
      return Object.freeze({
        strategy: 'cloud-primary',
        provider: 'dashscope',
        region: DASHSCOPE_REGION,
        configRevision: this.state.revision,
        projectRef: null,
        modelLabel: this.state.dashscopeModel,
        parameters: dashscopeParametersFor(
          this.state.dashscopeModel,
          this.state.dashscopeVocabularyId,
          this.state.dashscopeProtocol
        )
      })
    }
    if (!this.state.cloudDisclosureAccepted || !this.state.appKey || !pub.credential.present) {
      throw failure('NLS_CONFIGURATION_REQUIRED')
    }
    return Object.freeze({
      strategy: 'cloud-primary',
      provider: 'nls',
      region: 'cn-shanghai',
      configRevision: this.state.revision,
      projectRef: crypto.createHash('sha256').update(this.state.appKey).digest('hex'),
      modelLabel: this.state.modelLabel,
      parameters: PARAMETERS
    })
  }

  async borrowDashScopeApiKey (consume) {
    if (this.loadError) throw failure(this.loadError)
    if (typeof consume !== 'function') throw new TypeError('credential consumer is required')
    const state = { ...this.state }
    try {
      return await this.vault.borrow(
        state.dashscopeSlot,
        state.dashscopePersistence,
        state.dashscopeCredentialGeneration,
        async bytes => await consume(bytes.toString('utf8'))
      )
    } catch (error) {
      if (error?.code === 'AGENT_CREDENTIAL_UNAVAILABLE') {
        throw failure('DASHSCOPE_CONFIGURATION_REQUIRED')
      }
      throw error
    }
  }

  async getToken ({ signal } = {}) {
    if (this.loadError) throw failure(this.loadError)
    if (signal?.aborted) throw failure('NLS_CANCELLED')
    const generation = this.generation
    if (this.cached && this.cached.expireTime * 1000 > this.now() + 300000) return this.cached.token
    if (!this.pending) {
      const state = { ...this.state }
      const pending = this.vault.borrow(state.slot, state.persistence, state.credentialGeneration, async bytes => {
        for (let attempt = 0; attempt < 2; attempt++) {
          let timer
          try {
            const response = await Promise.race([this.tokenRequest(JSON.parse(bytes.toString('utf8'))), new Promise((resolve, reject) => { timer = setTimeout(() => reject(failure('NLS_TOKEN_TIMEOUT')), 5000) })])
            if (!text(response?.Token?.Id, 4096) || !Number.isSafeInteger(response?.Token?.ExpireTime) || response.Token.ExpireTime * 1000 <= this.now() + 300000) throw failure('NLS_TOKEN_INVALID')
            if (generation !== this.generation) throw failure('NLS_CONFIGURATION_CHANGED')
            this.cached = { token: response.Token.Id, expireTime: response.Token.ExpireTime }
            return this.cached.token
          } catch (error) {
            if (['InvalidTimeStamp.Expired', 'InvalidTimeStamp.Format', 'SignatureNonceUsed', 'RequestTimeTooSkewed'].includes(error?.code)) throw failure('NLS_CLOCK_INVALID')
            const transient = ['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'ECONNREFUSED', 'NLS_TOKEN_TIMEOUT'].includes(error?.code)
            if (attempt === 0 && transient && generation === this.generation) continue
            throw failure(error?.code === 'NLS_CONFIGURATION_CHANGED' ? error.code : transient ? 'NLS_TOKEN_UNAVAILABLE' : 'NLS_AUTH_FAILED')
          } finally { clearTimeout(timer) }
        }
      }).catch(error => { throw failure(error?.code?.startsWith('NLS_') ? error.code : 'NLS_AUTH_FAILED') })
      this.pending = pending
      pending.finally(() => { if (this.pending === pending) this.pending = null }).catch(() => {})
    }
    let onAbort
    const cancelled = signal && new Promise((resolve, reject) => {
      onAbort = () => reject(failure('NLS_CANCELLED'))
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
    })
    let result
    try { result = await (cancelled ? Promise.race([this.pending, cancelled]) : this.pending) } finally { signal?.removeEventListener('abort', onAbort) }
    if (signal?.aborted) throw failure('NLS_CANCELLED')
    if (generation !== this.generation) throw failure('NLS_CONFIGURATION_CHANGED')
    return result
  }

  async verifyCredentials (options = {}) {
    if (this.state.cloudProvider === 'dashscope') {
      if (this.loadError) throw failure(this.loadError)
      if (options?.signal?.aborted) throw failure('NLS_CANCELLED')
      const generation = this.generation
      const model = this.state.dashscopeModel
      const parameters = dashscopeParametersFor(model, this.state.dashscopeVocabularyId, this.state.dashscopeProtocol)
      try {
        await this.borrowDashScopeApiKey(async apiKey => {
          await this.dashscopeVerify({ apiKey, model, parameters, signal: options?.signal })
        })
      } catch (error) {
        if (error?.code === 'DASHSCOPE_CANCELLED' || error?.code === 'NLS_CANCELLED') {
          throw failure('NLS_CANCELLED')
        }
        if (PUBLIC_CODES.includes(error?.code)) throw failure(error.code)
        throw failure('DASHSCOPE_CONNECTION_FAILED')
      }
      if (options?.signal?.aborted) throw failure('NLS_CANCELLED')
      if (generation !== this.generation) throw failure('NLS_CONFIGURATION_CHANGED')
      return { verified: true, scope: 'handshake' }
    }
    await this.getToken(options)
    return { verified: true, scope: 'token-only' }
  }

  close () { this.generation++; this.cached = null; this.vault?.close() }
}

module.exports = { RecognitionSettings, PARAMETERS }
