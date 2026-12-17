'use strict'

const { randomUUID } = require('node:crypto')
const { assertDeviceSelection, audioFault, captureTarget, DEVICE_KINDS, isEndpointId } = require('../contracts/audio-devices')
const { ONBOARDING_PRESETS, sourceFlagsForPreset } = require('../contracts/listening-mode')

const DEFAULT_DEVICE_CACHE_TTL_MS = 5000
const busy = () => failure('SESSION_ACTIVE', '请先停止当前会话后再切换音频来源或设备。')
const failure = (code, message, nextAction = null) => ({ ok: false, code, message, recoverable: true, nextAction })
const failAudio = error => {
  const fault = audioFault(error?.code) || audioFault('AUDIO_CAPTURE_FAILED')
  return failure(fault.code, fault.message, fault.nextAction)
}

class AudioDeviceService {
  constructor ({
    createHost,
    getConfig,
    saveConfig,
    getSnapshot,
    runCommand,
    onChanged,
    onProbe,
    now = () => Date.now(),
    cacheTtlMs = DEFAULT_DEVICE_CACHE_TTL_MS
  }) {
    Object.assign(this, { createHost, getConfig, saveConfig, getSnapshot, runCommand, onChanged, onProbe, now })
    this.cacheTtlMs = Number.isFinite(cacheTtlMs) && cacheTtlMs >= 0 ? cacheTtlMs : DEFAULT_DEVICE_CACHE_TTL_MS
    this.cacheEpoch = 0
    this.deviceCache = null
    this.deviceListInFlight = null
  }

  invalidateCache () {
    this.cacheEpoch += 1
    this.deviceCache = null
    this.deviceListInFlight = null
  }

  client () {
    if (!this.host || this.host.closing) {
      this.invalidateCache()
      this.host = this.createHost()
      const host = this.host
      host.onControl(message => {
        if (host !== this.host) return
        if (message.type === 'devices-changed') {
          this.invalidateCache()
          this.onChanged()
        }
        const probe = this.probe
        if (probe && (message.sessionId === probe.id ||
            (message.type === 'fault' && !message.sessionId))) {
          if (message.type === 'level') {
            this.emitProbe(probe, 'active', message.rms, message.peak)
          } else if (message.type === 'fault') {
            this.probe = null
            this.emitProbe(probe, 'error', 0, 0, audioFault(message.code) || audioFault('AUDIO_CAPTURE_FAILED'))
          } else if (message.type === 'probe-ended') {
            this.probe = null
            this.emitProbe(probe, 'stopped')
          }
        }
      })
    }
    return this.host
  }

  async list ({ forceRefresh = false } = {}) {
    try {
      if (forceRefresh) {
        this.invalidateCache()
      }
      let cached = !forceRefresh &&
        this.cacheTtlMs > 0 &&
        this.deviceCache &&
        (this.now() - this.deviceCache.cachedAtMs) < this.cacheTtlMs
        ? this.deviceCache
        : null
      if (!cached) {
        if (!this.deviceListInFlight) {
          const host = this.client()
          const epoch = this.cacheEpoch
          const pending = host.request('list').then(({ devices, supportsProcessLoopback }) => {
            const normalizedDevices = (Array.isArray(devices) ? devices : [])
              .filter(item => DEVICE_KINDS.includes(item.kind) && isEndpointId(item.endpointId))
              .map(({ endpointId, label, kind, isDefault, isCommunicationsDefault }) => ({
                endpointId,
                kind,
                label: typeof label === 'string' ? label : '',
                isDefault: isDefault === true,
                isCommunicationsDefault: isCommunicationsDefault === true
              }))
            const entry = {
              devices: normalizedDevices,
              supportsProcessLoopback: supportsProcessLoopback === true,
              cachedAtMs: this.now()
            }
            if (this.cacheEpoch === epoch) {
              this.deviceCache = entry
            }
            return entry
          }).finally(() => {
            if (this.deviceListInFlight === pending) this.deviceListInFlight = null
          })
          this.deviceListInFlight = pending
        }
        cached = await this.deviceListInFlight
      }
      const config = this.getConfig()
      return {
        ok: true,
        value: {
          devices: cached.devices.map(item => ({ ...item })),
          selectedKind: (config.mic && config.loopback) ? 'dual' : (config.mic ? 'mic' : (config.loopback ? 'loopback' : null)),
          selected: { loopback: config.loopbackDeviceId ?? null, mic: config.micDeviceId ?? null },
          supportsProcessLoopback: cached.supportsProcessLoopback
        }
      }
    } catch (error) { return failAudio(error) }
  }

  async _applyAfterSessionStop (expectedSessionId, buildPatch) {
    const stopped = await this.stopProbe()
    if (!stopped.ok) return stopped
    if (this.closed) return busy()
    const snapshot = this.getSnapshot()
    if (snapshot.sessionId !== expectedSessionId || (expectedSessionId && !snapshot.capabilities.canStop)) return busy()
    if (expectedSessionId !== null) {
      const result = await this.runCommand('stop')
      if (!result.ok) return result
    }
    if (this.closed || this.getSnapshot().sessionId !== null) return busy()
    this.saveConfig(buildPatch())
    this.onChanged()
    return { ok: true }
  }

  async select (input, expectedSessionId = null) {
    if (this.selecting || this.sessionCommand || this.closed) return busy()
    this.selecting = true
    try {
      const { kind, endpointId } = assertDeviceSelection(input)
      const snapshot = this.getSnapshot()
      if (snapshot.sessionId !== expectedSessionId || (expectedSessionId && !snapshot.capabilities.canStop)) return busy()
      if (endpointId !== null) {
        const catalog = await this.list()
        if (!catalog.ok) return catalog
        if (!catalog.value.devices.some(item => item.kind === kind && item.endpointId === endpointId)) {
          return failAudio({ code: 'AUDIO_DEVICE_NOT_FOUND' })
        }
      }
      return await this._applyAfterSessionStop(expectedSessionId, () => {
        const currentConfig = this.getConfig()
        const keepDual = Boolean(currentConfig?.mic && currentConfig?.loopback) ||
          currentConfig?.onboardingPreset === 'dual'
        const onboardingPreset = keepDual ? 'dual' : (kind === 'mic' ? 'dictation' : 'meeting')
        return {
          onboardingCompleted: true,
          onboardingPreset,
          ...sourceFlagsForPreset(onboardingPreset),
          [kind === 'mic' ? 'micDeviceId' : 'loopbackDeviceId']: endpointId
        }
      })
    } catch (error) { return failAudio(error) }
    finally { this.selecting = false }
  }

  async selectMode (onboardingPreset, expectedSessionId = null) {
    if (this.selecting || this.sessionCommand || this.closed) return busy()
    if (!ONBOARDING_PRESETS.includes(onboardingPreset)) return failAudio({ code: 'AUDIO_TARGET_INVALID' })
    this.selecting = true
    try {
      const snapshot = this.getSnapshot()
      if (snapshot.sessionId !== expectedSessionId || (expectedSessionId && !snapshot.capabilities.canStop)) return busy()
      return await this._applyAfterSessionStop(expectedSessionId, () => ({
        onboardingCompleted: true,
        onboardingPreset,
        ...sourceFlagsForPreset(onboardingPreset)
      }))
    } catch (error) { return failAudio(error) }
    finally { this.selecting = false }
  }

  async command (name) {
    if (this.closed || this.selecting || this.sessionCommand) return busy()
    this.sessionCommand = true
    try {
      if (name === 'start' || name === 'retry') {
        const stopped = await this.stopProbe()
        if (!stopped.ok) return stopped
      }
      if (this.closed) return busy()
      return await this.runCommand(name)
    } finally { this.sessionCommand = false }
  }

  async startProbe (input) {
    if (this.closed || this.selecting || this.sessionCommand || this.probeStarting ||
        this.getSnapshot().sessionId !== null) return busy()
    this.probeStarting = true
    try {
      const { kind, endpointId } = assertDeviceSelection(input)
      const stopped = await this.stopProbe()
      if (!stopped.ok) return stopped
      if (this.closed || this.selecting || this.sessionCommand || this.getSnapshot().sessionId !== null) return busy()
      const probe = { id: randomUUID(), kind }
      this.probe = probe
      const host = this.client()
      await host.request('probe', { target: captureTarget(kind, endpointId), sessionId: probe.id })
      return { ok: true, value: { probeId: probe.id } }
    } catch (error) {
      this.probe = null
      return failAudio(error)
    } finally {
      this.probeStarting = false
    }
  }

  emitProbe (probe, state, rms = 0, peak = 0, error = null) {
    this.onProbe({ probeId: probe.id, kind: probe.kind, state, rms, peak, error })
  }

  stopProbe () {
    if (this.probeStopping) return this.probeStopping
    const probe = this.probe
    if (!probe) return Promise.resolve({ ok: true })
    this.probe = null
    const host = this.host
    this.probeStopping = host.request('stop').then(() => {
      this.emitProbe(probe, 'stopped')
      return { ok: true }
    }, async error => {
      await host.dispose()
      return failAudio(error)
    }).finally(() => { this.probeStopping = null })
    return this.probeStopping
  }

  dispose () {
    this.closed = true
    this.probe = null
    this.invalidateCache()
    return Promise.resolve(this.host?.dispose())
  }
}

module.exports = { AudioDeviceService }
