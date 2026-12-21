'use strict'

const { performance, monitorEventLoopDelay } = require('node:perf_hooks')
const { RealtimeRuntimeAdapter } = require('../realtime-runtime-adapter')
const { RecognitionSessionRouter } = require('./recognition-session-router')
const { NlsRealtimeProvider } = require('./nls-realtime-provider')
const { DashScopeRealtimeProvider } = require('./dashscope-realtime-provider')
const { RECOGNITION_ERROR_CODES } = require('../../contracts/recognition')

function failure (code) { return Object.assign(new Error(code), { code }) }

class RecognitionRuntimeAdapter extends RealtimeRuntimeAdapter {
  constructor (options = {}) {
    super(options)
    this.recognitionSettings = options.recognitionSettings
    this.providerFactory = options.providerFactory || (opts => opts.provider === 'dashscope'
      ? new DashScopeRealtimeProvider(opts)
      : new NlsRealtimeProvider(opts))
    this.cloudProvider = 'nls'
    this.statusHandler = null
    this.progressHandler = null
    this.output = null
    this.routers = new Map()
    this.cloudPort = null
    this.takeoverTimer = null
    this.providers = new Map()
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
    const allLocal = list.every(r => r.actualProvider === 'local')
    const localRouter = allLocal ? (list.find(r => r.fallbackCode !== null) || first) : null
    const faultedRouter = list.find(r => r.faultCode !== null) || null
    this.statusHandler?.({
      sessionId: first.sessionId,
      actualProvider: allLocal ? 'local' : this.cloudProvider,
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
    this.cloudProvider = binding.provider === 'dashscope' ? 'dashscope' : 'nls'
    const existingSessionMatches = this.routers.size === context.sourceIds.length &&
      context.sourceIds.every(sourceId => this.routers.get(sourceId)?.sessionId === context.sessionId)
    if (!existingSessionMatches) {
      this.origin = performance.now()
      this.routers.clear()
      for (const sourceId of context.sourceIds) {
        this.routers.set(sourceId, new RecognitionSessionRouter({
          sessionId: context.sessionId,
          sourceId,
          cloudProvider: this.cloudProvider,
          sequence: context.resume?.sourceSequences?.[sourceId] || 0,
          now: () => performance.now() - this.origin,
          emit: event => this.output?.(event),
          control: message => this.cloudPort?.postMessage({ ...message, sourceId }),
          status: () => this.reportCombinedStatus()
        }))
      }
    } else {
      // A retry is session-wide even if just one source reported the fault.
      const fault = Array.from(this.routers.values()).find(router => router.faultCode)
      if (fault) {
        const at = Math.round(performance.now() - this.origin)
        for (const router of this.routers.values()) {
          if (router.actualProvider === 'local') continue
          router.actualProvider = 'local'
          router.fallbackCode = fault.faultCode
          router.fallbackAtMs = at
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
    return Array.from(this.routers.values()).some(r => r.actualProvider !== 'local')
      ? { cloudAudio: true, initialCredits: 2, creditBatch: 1,
          recognizer: undefined, vad: undefined, refinement: false }
      : {}
  }

  async beforeCapture (session, context) {
    if (this.routers.size === 0) return
    this.streamFault = null
    this.delayMonitor = monitorEventLoopDelay({ resolution: 50 })
    this.delayMonitor.enable()
    session.unsubscribers.push(session.worker.onControl(message => {
      if (this.session !== session || session.faulted) return
      if (message.type === 'recognition-fault') { this.failRecognition(session, message.code); return }
      if (session.stopping) return
      if (message.type === 'recognition-local-loading') {
        void this.loadLocalFallback(session, context)
      } else if (message.type === 'recognition-local-ready') {
        if (session.takeoverCancelled || !session.fallbackReady) return
        const routers = Array.from(this.routers.values())
        if (!routers.every(router => router.pendingFallback)) return
        try {
          this.cloudPort.postMessage({ type: 'local-start' })
        } catch {
          this.failRecognition(session, 'RECOGNITION_FALLBACK_FAILED')
          return
        }
        clearTimeout(this.takeoverTimer)
        this.takeoverTimer = null
        for (const router of routers) router.confirmTakeover({ report: false })
        this.reportCombinedStatus()
        this.progress(session, 'replaying')
      } else if (message.type === 'recognition-local-progress') {
        this.progress(session, message.phase)
      }
    }))
    const routers = Array.from(this.routers.values())
    const local = routers.every(router => router.actualProvider === 'local')
    if (!local) {
      const open = credentials => Promise.all(routers.map(router => this.openProvider(session, context, router, credentials)))
      if (this.cloudProvider === 'dashscope') {
        await this.recognitionSettings.borrowDashScopeApiKey(apiKey => open({ apiKey }))
      } else {
        const token = await this.recognitionSettings.getToken({ signal: context.signal })
        await open({ token, appKey: this.recognitionSettings.getAppKey() })
      }
      if (this.streamFault) throw this.streamFault
    }
    this.checkSession(session, context.signal)
    const offset = (performance.now() - this.origin) / 1000
    for (const router of routers) router.openStream(offset)
    if (local) return

    const channel = new this.electron.MessageChannelMain()
    this.cloudPort = channel.port1
    session.worker.attachCloudPort(channel.port2)
    const port = this.cloudPort
    port.on('message', ({ data }) => {
      if (this.session !== session || this.cloudPort !== port) return
      if (data?.type === 'fault') { this.failRecognition(session, data.code); return }
      // The PCM and worker stats channels have independent delivery order.
      // Acknowledge the last packet on its own port before the worker flushes.
      if (data?.type === 'audio-end') {
        try { port.postMessage({ type: 'drain' }) } catch { this.failRecognition(session, 'RECOGNITION_AUDIO_GAP') }
        return
      }
      if (session.faulted) return
      const sourceId = data?.sourceId
      const router = this.routers.get(sourceId)
      const provider = this.providers.get(sourceId)
      if (data?.type !== 'audio') return
      if (!router) { this.failRecognition(session, 'RECOGNITION_AUDIO_GAP'); return }
      if (!router.accepting || !provider) return
      try {
        if (!(data.pcm instanceof Uint8Array) || data.pcm.byteLength !== data.sampleCount * 2 ||
            !Number.isInteger(data.id) || data.id < 0) throw failure('RECOGNITION_AUDIO_GAP')
        router.audio(data.startSample, data.sampleCount)
        void provider.writeAudio(data.pcm).then(() => {
          if (this.cloudPort === port) port.postMessage({ type: 'ack', sourceId, id: data.id })
        }).catch(error => {
          if (this.providers.get(sourceId) === provider) this.providerFault(session, error.code, sourceId)
        })
      } catch (error) { this.failRecognition(session, error.code || error.message) }
    })
    port.start()
  }

  checkSession (session, signal) {
    if (signal?.aborted || this.session !== session || session.stopping || session.takeoverCancelled) {
      throw failure(this.cloudProvider === 'dashscope' ? 'DASHSCOPE_CANCELLED' : 'NLS_CANCELLED')
    }
  }

  async openProvider (session, context, router, credentials) {
    this.checkSession(session, context.signal)
    const { sourceId } = router
    const generation = router.generation + 1
    const provider = this.providerFactory({
      provider: this.cloudProvider,
      ...credentials,
      model: context.recognition.modelLabel,
      parameters: context.recognition.parameters,
      onResult: result => {
        if (this.providers.get(sourceId) !== provider || this.session !== session || session.faulted) return
        try { router.result(generation, result) } catch (error) { this.providerFault(session, error.message, sourceId) }
      },
      onFault: error => {
        if (this.providers.get(sourceId) === provider) this.providerFault(session, error.code, sourceId)
      }
    })
    this.providers.set(sourceId, provider)
    await provider.open({ signal: context.signal })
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
      if (session.stopping || session.faulted || session.takeoverCancelled ||
          !Array.from(this.routers.values()).some(r => r.pendingFallback)) return
      const worker = this.workerFactory()
      session.fallbackWorker = worker
      session.unsubscribers.push(worker.onCaption(event => {
        if (this.session === session && !session.faulted && !session.takeoverCancelled) this.captionHandler?.(event)
      }))
      session.unsubscribers.push(worker.onExit(() => {
        if (session.fallbackReady && !session.stopping) this.failRecognition(session, 'RECOGNITION_FALLBACK_FAILED')
      }))
      const recognizerProfile = this.profileMap[context.profile]
      await worker.start({
        sessionId: session.sessionId,
        sourceIds: session.sourceIds,
        recognizerProfile,
        recognizer: recognizerProfile !== 'null' ? this.recognizer : undefined,
        vad: recognizerProfile !== 'null' ? this.vad : undefined,
        vadOptions: this.vadOptions,
        refinement: false,
        initialCredits: 1,
        creditBatch: 1,
        configureTimeoutMs: this.takeoverTimeoutMs,
        attempt: context.resume?.attempt || 0,
        sequenceBases: context.resume?.sourceSequences || {}
      })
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
      this.streamFault ??= failure(this.safeCode(code))
      return
    }
    if (['RECOGNITION_BUFFER_LIMIT', 'NLS_BUFFER_EXCEEDED', 'DASHSCOPE_BUFFER_EXCEEDED', 'RECOGNITION_AUDIO_GAP'].includes(code)) {
      this.failRecognition(session, code)
      return
    }
    if (!this.routers.has(sourceId)) return
    const safe = this.safeCode(code)
    this.abortProviders()

    let anyRequested = false
    for (const router of this.routers.values()) {
      if (router.actualProvider === 'local' || router.pendingFallback) continue
      try {
        if (router.fallback(safe)) anyRequested = true
      } catch {
        this.failRecognition(session, 'RECOGNITION_FALLBACK_FAILED')
        return
      }
    }
    if (anyRequested && !session.takeoverCancelled && !this.takeoverTimer) {
      this.takeoverTimer = setTimeout(() => this.failRecognition(session, 'RECOGNITION_FALLBACK_FAILED'), this.takeoverTimeoutMs)
    }
  }

  abortProviders () {
    const providers = Array.from(this.providers.values())
    this.providers.clear()
    for (const provider of providers) provider.abort()
  }

  safeCode (code) {
    return RECOGNITION_ERROR_CODES.includes(code)
      ? code
      : (this.cloudProvider === 'dashscope' ? 'DASHSCOPE_SERVICE_FAILED' : 'NLS_SERVICE_FAILED')
  }

  failRouters (code) {
    for (const router of this.routers.values()) router.fail(code, { report: false })
    this.reportCombinedStatus()
  }

  failRecognition (session, code) {
    if (this.session !== session || session.faulted || session.takeoverCancelled) return
    const safe = this.safeCode(code)
    clearTimeout(this.takeoverTimer)
    this.takeoverTimer = null
    session.takeoverCancelled = true
    try { this.cloudPort?.postMessage({ type: 'local-cancel' }) } catch {}
    this.streamFault = failure(safe)
    this.failRouters(safe)
    this.abortProviders()
    if (session.stopping) return
    this.fault(session, { scope: 'audio', code: safe,
      message: '语音识别中断，已停止采集；请重试或停止会话', recoverable: true })
  }

  async afterCaptureEnd (session, options) {
    if (this.routers.size === 0) return
    for (const sourceId of session.sourceIds) {
      const capture = session.captureMetrics?.[sourceId]
      if (capture && ['droppedFrames', 'lostInFlightFrames', 'discardedAtStop', 'discardedSamples'].some(key => capture[key] > 0)) {
        throw failure('RECOGNITION_AUDIO_GAP')
      }
    }
    if (this.streamFault) throw this.streamFault
    if (session.worker.lastStats?.endReceived !== true) throw failure('RECOGNITION_AUDIO_GAP')
    // Confirm that native flush captions have arrived over the parent channel.
    if (session.fallbackReady && !await session.fallbackWorker.waitForEnd(this.endWaitTimeoutMs)) {
      throw failure('RECOGNITION_FALLBACK_FAILED')
    }
    // finishInput drains each provider's paced writes under its own timeout.
    await Promise.all(Array.from(this.providers.entries(), async ([sourceId, provider]) => {
      const router = this.routers.get(sourceId)
      if (router && router.actualProvider !== 'local') {
        await provider.finishInput({ signal: options.signal })
        if (router.active) throw failure(this.cloudProvider === 'dashscope' ? 'DASHSCOPE_INVALID_RESPONSE' : 'NLS_INVALID_RESPONSE')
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
    if (!this.pausedCloudSession) {
      throw failure(this.cloudProvider === 'dashscope' ? 'DASHSCOPE_CONNECTION_CLOSED' : 'NLS_CONNECTION_CLOSED')
    }
    await this.start({ ...this.context, signal: options.signal })
  }

  async stop (options = {}) {
    const session = this.session
    if (!session || this.routers.size === 0) return super.stop(options)
    const cancel = () => this.failRecognition(session, this.cloudProvider === 'dashscope' ? 'DASHSCOPE_CANCELLED' : 'NLS_CANCELLED')
    if (options.signal?.aborted) {
      // Still stop capture and reap the children when cancellation won the race.
      session.stopping = true
      cancel()
      return super.stop()
    }
    if (Array.from(this.routers.values()).some(r => r.pendingFallback)) {
      session.stopping = true
      this.failRecognition(session, 'RECOGNITION_FALLBACK_FAILED')
    }
    options.signal?.addEventListener('abort', cancel, { once: true })
    try {
      await super.stop(options)
    } catch (error) {
      if (Array.from(this.routers.values()).some(router => !router.faultCode)) {
        this.failRouters(this.safeCode(error.code))
      }
      throw error
    } finally {
      options.signal?.removeEventListener('abort', cancel)
    }
  }

  teardownSession (session, mode) {
    if (session.teardownPromise) return session.teardownPromise
    if (this.session !== session) return super.teardownSession(session, mode)
    clearTimeout(this.takeoverTimer)
    this.takeoverTimer = null
    session.takeoverCancelled = true
    for (const router of this.routers.values()) router.accepting = false
    this.abortProviders()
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
