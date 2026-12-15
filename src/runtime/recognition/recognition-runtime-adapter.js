'use strict'

const { performance, monitorEventLoopDelay } = require('node:perf_hooks')
const { RealtimeRuntimeAdapter } = require('../realtime-runtime-adapter')
const { RecognitionSessionRouter } = require('./recognition-session-router')
const { NlsRealtimeProvider } = require('./nls-realtime-provider')
const { RECOGNITION_ERROR_CODES } = require('../../contracts/recognition')

function failure (code) { return Object.assign(new Error(code), { code }) }

class RecognitionRuntimeAdapter extends RealtimeRuntimeAdapter {
  constructor (options = {}) {
    super(options)
    this.recognitionSettings = options.recognitionSettings
    this.providerFactory = options.providerFactory || (options => new NlsRealtimeProvider(options))
    this.statusHandler = null
    this.progressHandler = null
    this.output = null
    this.routers = new Map()
    this.cloudPort = null
    this.providers = new Map()
    this.pendingWrites = new Set()
    this.endWaitTimeoutMs = 10000
    this.takeoverTimeoutMs = options.takeoverTimeoutMs ?? 30000
    if (!Number.isInteger(this.takeoverTimeoutMs) || this.takeoverTimeoutMs < 1 || this.takeoverTimeoutMs > 30000) {
      throw new RangeError('takeoverTimeoutMs must be between 1 and 30000')
    }
    super.onCaption(event => {
      const router = this.routers.get(event.sourceId)
      return router ? router.local(event) : this.output?.(event)
    })
  }

  get router () {
    const primary = this.session?.sourceIds?.[0]
    return (primary && this.routers.get(primary)) || this.routers.values().next().value || null
  }

  reportCombinedStatus () {
    if (this.routers.size === 0) return
    const list = Array.from(this.routers.values())
    const first = list[0]
    const localRouter = list.find(r => r.actualProvider === 'local') || null
    const faultedRouter = list.find(r => r.faultCode !== null) || null
    this.statusHandler?.({
      sessionId: first.sessionId,
      actualProvider: localRouter ? 'local' : 'nls',
      fallbackCode: localRouter ? localRouter.fallbackCode : null,
      fallbackAtMs: localRouter ? localRouter.fallbackAtMs : null,
      faultCode: faultedRouter ? faultedRouter.faultCode : null,
      faultAtMs: faultedRouter ? faultedRouter.faultAtMs : null
    })
  }

  onCaption (handler) { this.output = handler; return () => { if (this.output === handler) this.output = null } }
  onRecognitionStatus (handler) { this.statusHandler = handler; return () => { if (this.statusHandler === handler) this.statusHandler = null } }
  onRecognitionProgress (handler) { this.progressHandler = handler; return () => { if (this.progressHandler === handler) this.progressHandler = null } }

  async start (context) {
    const binding = context.recognition
    if (binding?.strategy !== 'cloud-primary') {
      this.routers.clear()
      return super.start(context)
    }
    const existingSessionMatches = this.routers.size === context.sourceIds.length &&
      context.sourceIds.every(sourceId => this.routers.get(sourceId)?.sessionId === context.sessionId)
    if (!existingSessionMatches) {
      this.origin = performance.now()
      this.routers.clear()
      for (const sourceId of context.sourceIds) {
        this.routers.set(sourceId, new RecognitionSessionRouter({
          sessionId: context.sessionId,
          sourceId,
          sequence: context.resume?.sourceSequences?.[sourceId] || 0,
          now: () => performance.now() - this.origin,
          emit: event => this.output?.(event),
          control: message => this.cloudPort?.postMessage({ ...message, sourceId }),
          status: () => this.reportCombinedStatus()
        }))
      }
    } else {
      for (const router of this.routers.values()) {
        if (router.faultCode && router.actualProvider === 'nls') {
          // Explicit Retry after a bounded-buffer failure resumes locally, never
          // silently recaptures or loops on the failed network path.
          router.actualProvider = 'local'
          router.fallbackCode = router.faultCode
          router.fallbackAtMs = Math.round(performance.now() - this.origin)
        }
      }
    }
    this.context = { ...context, refinementEnabled: false }
    this.pausedCloudSession = false
    this.startingCloud = true
    try {
      await super.start(this.context)
      if (this.streamFault) {
        const error = this.streamFault
        await super.stop()
        throw error
      }
      this.reportCombinedStatus()
    } finally { this.startingCloud = false }
  }

  workerConfiguration () {
    return Array.from(this.routers.values()).some(r => r.actualProvider === 'nls')
      ? { cloudAudio: true, initialCredits: 2, creditBatch: 1,
          recognizer: undefined, draftRecognizer: undefined, vad: undefined, refinement: false }
      : {}
  }

  async beforeCapture (session, context) {
    if (this.routers.size === 0) return
    this.streamFault = null
    this.audioEnded = false
    this.pendingWrites.clear()
    this.delayMonitor = monitorEventLoopDelay({ resolution: 10 })
    this.delayMonitor.enable()
    session.unsubscribers.push(session.worker.onControl(message => {
      if (this.session !== session || session.faulted) return
      if (message.type === 'recognition-fault') { this.failRecognition(session, message.code); return }
      if (session.stopping) return
      if (message.type === 'recognition-local-loading') {
        void this.loadLocalFallback(session, context)
      } else if (message.type === 'recognition-local-ready') {
        if (session.takeoverCancelled || !session.fallbackReady) return
        const targetRouters = message.sourceId
          ? [this.routers.get(message.sourceId)].filter(r => r?.pendingFallback)
          : Array.from(this.routers.values()).filter(r => r.pendingFallback)
        if (targetRouters.length === 0) return
        clearTimeout(this.takeoverTimer)
        this.takeoverTimer = null
        for (const router of targetRouters) router.confirmTakeover()
        this.progress(session, 'replaying')
        try {
          for (const router of targetRouters) {
            this.cloudPort.postMessage({ type: 'local-start', sourceId: router.sourceId })
          }
        } catch { this.failRecognition(session, 'RECOGNITION_FALLBACK_FAILED') }
      } else if (message.type === 'recognition-local-progress') {
        this.progress(session, message.phase)
      }
    }))
    const nlsRouters = Array.from(this.routers.values()).filter(r => r.actualProvider === 'nls')
    for (const router of this.routers.values()) {
      if (router.actualProvider === 'local') router.openStream((performance.now() - this.origin) / 1000)
    }
    if (nlsRouters.length === 0) return
    const token = await this.recognitionSettings.getToken({ signal: context.signal })
    const appKey = this.recognitionSettings.getAppKey()
    const opened = await Promise.all(nlsRouters.map(async (router) => {
      const generation = router.generation + 1
      const provider = this.providerFactory({
        token,
        appKey,
        onResult: result => {
          if (this.providers.get(router.sourceId) !== provider || this.session !== session || session.faulted) return
          try { router.result(generation, result) } catch (error) { this.providerFault(session, error.message, router.sourceId) }
        },
        onFault: error => {
          if (this.providers.get(router.sourceId) === provider) this.providerFault(session, error.code, router.sourceId)
        }
      })
      this.providers.set(router.sourceId, provider)
      await provider.open({ signal: context.signal })
      return { router, provider }
    }))
    if (context.signal?.aborted || this.session !== session) {
      for (const { provider } of opened) provider.abort()
      throw failure('NLS_CANCELLED')
    }
    for (const { router } of opened) {
      router.openStream((performance.now() - this.origin) / 1000)
    }
    const channel = new this.electron.MessageChannelMain()
    this.cloudPort = channel.port1
    session.worker.attachCloudPort(channel.port2)
    const port = this.cloudPort
    port.on('message', ({ data }) => {
      if (this.session !== session || session.faulted || this.cloudPort !== port) return
      if (data?.type === 'fault') { this.failRecognition(session, data.code); return }
      if (data?.type === 'audio-end') { this.audioEnded = true; return }
      const sourceId = data?.sourceId || session.sourceIds[0]
      const router = this.routers.get(sourceId)
      const provider = this.providers.get(sourceId)
      if (data?.type !== 'audio' || !router?.accepting || !provider) return
      try {
        if (!(data.pcm instanceof Uint8Array) || data.pcm.byteLength !== data.sampleCount * 2 ||
            !Number.isInteger(data.id) || data.id < 0) throw failure('RECOGNITION_AUDIO_GAP')
        router.audio(data.startSample, data.sampleCount)
        const write = provider.writeAudio(data.pcm).then(() => {
          if (this.cloudPort === port) port.postMessage({ type: 'ack', sourceId, id: data.id })
        }).catch(error => {
          if (this.providers.get(sourceId) === provider) this.providerFault(session, error.code, sourceId)
        }).finally(() => this.pendingWrites.delete(write))
        this.pendingWrites.add(write)
      } catch (error) { this.failRecognition(session, error.code || error.message) }
    })
    port.start()
  }

  progress (session, phase) {
    if (this.session !== session || session.stopping || session.faulted || session.fallbackPhase === phase) return
    session.fallbackPhase = phase
    this.progressHandler?.({ sessionId: session.sessionId, phase })
  }

  async loadLocalFallback (session, context) {
    const anyPendingFallback = Array.from(this.routers.values()).some(r => r.pendingFallback)
    if (this.session !== session || session.stopping || session.faulted || session.fallbackWorker || session.fallbackLoading ||
        session.takeoverCancelled || !anyPendingFallback) return
    session.fallbackLoading = true
    this.progress(session, 'loading')
    try {
      // A stop requested by the newly published snapshot enters the adapter
      // on a microtask. Give it that turn before allocating a native child.
      await Promise.resolve()
      if (session.stopping || session.faulted || session.takeoverCancelled || !this.router.pendingFallback) return
      const worker = this.workerFactory()
      session.fallbackWorker = worker
      session.unsubscribers.push(worker.onCaption(event => {
        if (this.session === session && !session.faulted && !session.takeoverCancelled) this.captionHandler?.(event)
      }))
      session.unsubscribers.push(worker.onExit(() => {
        if (session.fallbackReady && !session.stopping) this.failRecognition(session, 'RECOGNITION_FALLBACK_FAILED')
      }))
      session.unsubscribers.push(worker.onControl(message => {
        // Draft failure still degrades to the authoritative recognizer only.
        if (message.type === 'draft-recognizer-fault' && this.session === session && !session.stopping && !session.draftRecognizerFaulted) {
          session.draftRecognizerFaulted = true
          session.draftRecognizerFaultStage = message.stage
          this.draftFaultHandler?.(Object.freeze({ code: message.code, stage: message.stage, count: 1 }))
        }
      }))
      const recognizerProfile = this.profileMap[context.profile]
      await worker.start({ sessionId: session.sessionId, sourceIds: session.sourceIds, recognizerProfile,
        recognizer: recognizerProfile !== 'null' ? this.recognizer : undefined,
        draftRecognizer: recognizerProfile !== 'null' ? this.draftRecognizer : undefined,
        vad: recognizerProfile !== 'null' ? this.vad : undefined,
        vadOptions: this.vadOptions, refinement: false,
        initialCredits: 1, creditBatch: 1, configureTimeoutMs: this.takeoverTimeoutMs,
        attempt: context.resume?.attempt || 0, sequenceBases: context.resume?.sourceSequences || {} })
      if (this.session !== session || session.stopping || session.faulted || session.takeoverCancelled ||
          !Array.from(this.routers.values()).some(r => r.pendingFallback)) return
      session.fallbackReady = true
      const channel = new this.electron.MessageChannelMain()
      worker.attachPort(channel.port1)
      session.worker.attachFallbackPort(channel.port2)
    } catch {
      if (!session.stopping && !session.takeoverCancelled) this.failRecognition(session, 'RECOGNITION_FALLBACK_FAILED')
    }
  }

  providerFault (session, code, sourceId = session.sourceIds[0]) {
    if (this.session !== session || session.faulted) return
    if (session.stopping || this.startingCloud || this.context?.signal?.aborted) {
      this.streamFault = failure(this.safeCode(code))
      return
    }
    if (['RECOGNITION_BUFFER_LIMIT', 'NLS_BUFFER_EXCEEDED', 'RECOGNITION_AUDIO_GAP'].includes(code)) {
      this.failRecognition(session, code)
      return
    }
    const router = this.routers.get(sourceId)
    if (!router) return
    let requested
    try { requested = router.fallback(this.safeCode(code)) } catch {
      this.failRecognition(session, 'RECOGNITION_FALLBACK_FAILED')
      return
    }
    if (requested) {
      if (!this.takeoverTimer) {
        this.takeoverTimer = setTimeout(() => this.failRecognition(session, 'RECOGNITION_FALLBACK_FAILED'), this.takeoverTimeoutMs)
      }
      const provider = this.providers.get(sourceId)
      this.providers.delete(sourceId)
      provider?.abort()
    }
  }

  safeCode (code) { return RECOGNITION_ERROR_CODES.includes(code) ? code : 'NLS_SERVICE_FAILED' }

  failRecognition (session, code) {
    if (this.session !== session || session.faulted) return
    const safe = this.safeCode(code)
    clearTimeout(this.takeoverTimer)
    this.takeoverTimer = null
    session.takeoverCancelled = true
    try { this.cloudPort?.postMessage({ type: 'local-cancel' }) } catch {}
    this.streamFault = failure(safe)
    for (const router of this.routers.values()) router.fail(safe)
    for (const provider of this.providers.values()) provider.abort()
    this.providers.clear()
    if (session.stopping) return
    this.fault(session, { scope: 'audio', code: safe,
      message: '语音识别中断，已停止采集；请重试或停止会话', recoverable: true })
  }

  async afterCaptureEnd (session, options) {
    if (this.routers.size === 0) return
    for (const sourceId of session.sourceIds) {
      const capture = session.captureMetrics?.[sourceId]
      if (capture && ['droppedFrames', 'lostInFlightFrames', 'discardedAtStop'].some(key => capture[key] > 0)) {
        throw failure('RECOGNITION_AUDIO_GAP')
      }
    }
    if (session.worker.lastStats?.endReceived !== true && !this.audioEnded) throw failure('RECOGNITION_AUDIO_GAP')
    const deadline = Date.now() + 10000
    while (this.pendingWrites.size) {
      if (Date.now() >= deadline || options.signal?.aborted) throw failure('NLS_STOP_TIMEOUT')
      await Promise.race([Promise.all([...this.pendingWrites]), new Promise(resolve => setTimeout(resolve, 25))])
    }
    if (this.streamFault) throw this.streamFault
    // Native captions and stats share its parent channel. Waiting for its end
    // ensures all flush captions are delivered before removing subscriptions.
    if (session.fallbackReady) await session.fallbackWorker.waitForEnd(this.endWaitTimeoutMs)
    await Promise.all(Array.from(this.providers.entries(), async ([sourceId, provider]) => {
      const router = this.routers.get(sourceId)
      if (router?.actualProvider === 'nls') {
        await provider.finishInput({ signal: options.signal })
        if (router.active) throw failure('NLS_INVALID_RESPONSE')
      }
    }))
    if (Array.from(this.routers.values()).some(r => r.pendingFallback)) throw failure('RECOGNITION_FALLBACK_FAILED')
    if (this.streamFault) throw this.streamFault
  }

  async pause (options = {}) {
    if (this.routers.size === 0) return super.pause(options)
    await this.stop(options)
    this.pausedCloudSession = true
  }

  async resume (options = {}) {
    if (this.routers.size === 0) return super.resume(options)
    if (!this.pausedCloudSession) throw failure('NLS_CONNECTION_CLOSED')
    await this.start({ ...this.context, signal: options.signal })
  }

  async stop (options = {}) {
    const session = this.session
    if (session && Array.from(this.routers.values()).some(r => r.pendingFallback)) {
      session.takeoverCancelled = true
      clearTimeout(this.takeoverTimer)
      this.takeoverTimer = null
      this.streamFault = failure('RECOGNITION_FALLBACK_FAILED')
      for (const router of this.routers.values()) router.fail('RECOGNITION_FALLBACK_FAILED')
      try { this.cloudPort?.postMessage({ type: 'local-cancel' }) } catch {}
    }
    try { await super.stop(options) } catch (error) {
      for (const router of this.routers.values()) {
        if (!router.faultCode) router.fail(this.safeCode(error.code))
      }
      throw error
    }
  }

  teardownSession (session, mode) {
    if (session.teardownPromise) return session.teardownPromise
    if (this.session !== session) return super.teardownSession(session, mode)
    clearTimeout(this.takeoverTimer)
    this.takeoverTimer = null
    session.takeoverCancelled = true
    for (const router of this.routers.values()) router.accepting = false
    for (const provider of this.providers.values()) provider.abort()
    this.providers.clear()
    this.cloudPort?.close()
    this.cloudPort = null
    this.delayMonitor?.disable()
    if (this.delayMonitor) {
      this.recognitionMetrics = this.eventLoopMetrics()
    }
    return super.teardownSession(session, mode)
  }

  captureDiagnostics (session) {
    super.captureDiagnostics(session)
    if (session.fallbackWorker) this.lastRunDiagnostics.localFallback = session.fallbackWorker.lastStats
  }

  getLiveDiagnostics () {
    const value = super.getLiveDiagnostics()
    if (value && this.routers.size > 0 && this.delayMonitor) value.recognition = this.eventLoopMetrics()
    return value
  }

  eventLoopMetrics () {
    return {
      eventLoopP95Ms: Number((this.delayMonitor.percentile(95) / 1e6).toFixed(3)),
      eventLoopP99Ms: Number((this.delayMonitor.percentile(99) / 1e6).toFixed(3))
    }
  }

  getLastRunDiagnostics () {
    const value = super.getLastRunDiagnostics()
    if (value && this.routers.size > 0 && this.recognitionMetrics) value.recognition = { ...this.recognitionMetrics }
    return value
  }
}

module.exports = { RecognitionRuntimeAdapter }
