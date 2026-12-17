'use strict'

// @ts-check

/* realtime worker 的主进程宿主（B2.3）。
   职责：fork utilityProcess、configure、转移 PCM 端口、把 worker 的
   caption/stats 消息路由给订阅者（caption 在边界用契约校验，非法即弃），
   观测退出。不做的事：不接 SessionCoordinator（I2 接线时由 runtime
   adapter 组合本类）、不做自动重启策略（那是 coordinator 的恢复语义）。 */

const path = require('node:path')
const { performance } = require('node:perf_hooks')
const { assertSourceIds, isCaptionEvent } = require('../../contracts')
const { RECOGNITION_ERROR_CODES } = require('../../contracts/recognition')
const { MAIN_CLOCK_ID, selectClockCalibration } = require('../clock-calibration')

const WORKER_PATH = path.join(__dirname, 'realtime-worker.js')
const REFINEMENT_FAULT_CODES = new Set([
  'REFINE_WORKER_START_FAILED',
  'REFINE_WORKER_EXITED',
  'REFINE_DECODE_FAILED',
  'REFINE_INVALID_RESPONSE',
  'REFINE_INTERNAL_FAILURE'
])
const REFINEMENT_FAULT_STAGES = new Set([
  'startup',
  'worker-exit',
  'decode',
  'response',
  'transport',
  'delivery',
  'internal'
])
const SERVICE_NAME = 'Speech Agent realtime ASR'
/* Native model construction and ONNX inference are synchronous inside the
   utility process.  A shutdown message cannot be observed until that work
   yields back to the event loop, so the graceful phase must cover the same
   order of magnitude as model configuration.  Forced termination remains a
   separate, shorter, exact-child reap deadline. */
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30000
const DEFAULT_FORCE_KILL_TIMEOUT_MS = 5000
const UTILITY_CLOCK_ID = 'realtime-utility-performance-v1'

function positiveTimeout (value) {
  if (!Number.isInteger(value) || value < 1) throw new RangeError('timeoutMs must be a positive integer')
  return value
}

function waitWithTimeout (promise, timeoutMs, message) {
  let timer = null
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs)
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

function finiteClockMs (value) {
  return Number.isFinite(value) && value >= 0
}

function sanitizeCaptionTiming (value, event, workerHostMainClockMs) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const keys = [
    'schemaVersion', 'sourceId', 'segmentId', 'sequence',
    'audioHostClockId', 'vadStartAudioTimestampMs', 'vadStartFrameAudioHostClockMs',
    'partialTriggerAudioEndMs', 'partialTriggerFrameAudioHostClockMs',
    'utilityClockId', 'partialTriggerUtilityIngressClockMs', 'partialPublishUtilityClockMs'
  ]
  if (Object.keys(value).sort().join('|') !== keys.sort().join('|')) return null
  if (value.schemaVersion !== 2 || value.sourceId !== event.sourceId ||
      value.segmentId !== event.segmentId || value.sequence !== event.sequence) return null
  if (typeof value.audioHostClockId !== 'string' || value.audioHostClockId.length < 1 ||
      value.audioHostClockId.length > 120 || value.utilityClockId !== UTILITY_CLOCK_ID) return null
  if (!Number.isFinite(value.vadStartAudioTimestampMs) || value.vadStartAudioTimestampMs < 0 ||
      !Number.isFinite(value.partialTriggerAudioEndMs) ||
      value.partialTriggerAudioEndMs < value.vadStartAudioTimestampMs) return null
  if (!finiteClockMs(value.vadStartFrameAudioHostClockMs) ||
      !finiteClockMs(value.partialTriggerFrameAudioHostClockMs) ||
      !finiteClockMs(value.partialTriggerUtilityIngressClockMs) ||
      !finiteClockMs(value.partialPublishUtilityClockMs) ||
      !finiteClockMs(workerHostMainClockMs)) return null
  /* Each comparison stays inside its sampled clock domain.  The evidence
     composer may later use separately captured offsets; it must not pretend
     these monotonic values are directly comparable across processes. */
  if (value.partialTriggerFrameAudioHostClockMs < value.vadStartFrameAudioHostClockMs ||
      value.partialPublishUtilityClockMs < value.partialTriggerUtilityIngressClockMs) return null
  return Object.freeze({
    schemaVersion: 2,
    sourceId: event.sourceId,
    segmentId: event.segmentId,
    sequence: event.sequence,
    audioHostClockId: value.audioHostClockId,
    vadStartAudioTimestampMs: Number(value.vadStartAudioTimestampMs.toFixed(3)),
    vadStartFrameAudioHostClockMs: Number(value.vadStartFrameAudioHostClockMs.toFixed(3)),
    partialTriggerAudioEndMs: Number(value.partialTriggerAudioEndMs.toFixed(3)),
    partialTriggerFrameAudioHostClockMs: Number(value.partialTriggerFrameAudioHostClockMs.toFixed(3)),
    utilityClockId: value.utilityClockId,
    partialTriggerUtilityIngressClockMs: Number(value.partialTriggerUtilityIngressClockMs.toFixed(3)),
    partialPublishUtilityClockMs: Number(value.partialPublishUtilityClockMs.toFixed(3)),
    mainClockId: MAIN_CLOCK_ID,
    workerHostMainClockMs: Number(workerHostMainClockMs.toFixed(3))
  })
}

class RealtimeWorkerHost {
  constructor (options = {}) {
    this.electron = options.electron || require('electron')
    this.childEnvironment = options.childEnvironment ? { ...options.childEnvironment } : null
    this.child = null
    this.captionListeners = new Set()
    this.statsListeners = new Set()
    this.controlListeners = new Set()
    this.exitListeners = new Set()
    this.lastStats = null
    this.exited = null
    this.childExit = null
    this.shutdownPromise = null
    this.terminatePromise = null
    this.terminationChild = null
    this.onFatalError = typeof options.onFatalError === 'function' ? options.onFatalError : () => {}
    /* 边界丢弃必须可观测：isCaptionEvent 拒绝的事件计数。 */
    this.droppedCaptionCount = 0
    this.captionTimings = new Map()
    this.clockCalibration = null
    this.clockProbeSequence = 0
    this.disposed = false
  }

  installChild (child) {
    let resolveExit
    const exitPromise = new Promise((resolve) => { resolveExit = resolve })
    this.childExit = { child, promise: exitPromise }
    /* Electron 的 UtilityProcess error 不是普通业务错误，而是即将终止的
       V8 fatal。必须注册 listener，避免 EventEmitter 把未监听的 error
       继续抛向主进程；diagnostic 只保留固定角色/类型，绝不转存 report、
       location、路径、字幕或 PCM。最终状态仍由紧随其后的 exit 统一收束。 */
    child.on('error', () => {
      try { this.onFatalError(Object.freeze({ role: 'realtime-asr', type: 'FatalError' })) } catch { /* observer isolation */ }
    })
    child.once('exit', (code) => {
      this.exited = { code }
      if (this.child === child) this.child = null
      this.emit(this.exitListeners, { code })
      resolveExit(code)
    })
    return this.childExit
  }

  onCaption (listener) {
    this.captionListeners.add(listener)
    return () => this.captionListeners.delete(listener)
  }

  onStats (listener) {
    this.statsListeners.add(listener)
    return () => this.statsListeners.delete(listener)
  }

  onControl (listener) {
    this.controlListeners.add(listener)
    return () => this.controlListeners.delete(listener)
  }

  onExit (listener) {
    this.exitListeners.add(listener)
    return () => this.exitListeners.delete(listener)
  }

  takeCaptionTiming (event) {
    const key = `${event?.sourceId}:${event?.sequence}`
    const timing = this.captionTimings.get(key) || null
    this.captionTimings.delete(key)
    return timing ? { ...timing } : null
  }

  async calibrateClock (sampleCount = 7) {
    if (!Number.isInteger(sampleCount) || sampleCount < 3 || sampleCount > 31) {
      throw new RangeError('sampleCount must be an integer between 3 and 31')
    }
    const child = this.child
    if (!child) throw new Error('worker is not running')
    const samples = []
    for (let index = 0; index < sampleCount; index += 1) {
      samples.push(await this.probeClock(child))
    }
    const calibration = selectClockCalibration(samples, UTILITY_CLOCK_ID, performance.now())
    if (!calibration) throw new Error('worker clock calibration failed')
    this.clockCalibration = Object.freeze({ ...calibration })
    return { ...this.clockCalibration }
  }

  probeClock (child) {
    const probeId = `realtime-clock-${++this.clockProbeSequence}`
    return new Promise((resolve, reject) => {
      const mainSentClockMs = performance.now()
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error('worker clock probe timed out'))
      }, 1000)
      const onExit = (code) => {
        cleanup()
        reject(new Error(`worker exited during clock probe (code ${code})`))
      }
      const onMessage = (message) => {
        if (message?.type !== 'clock-probe-result' || message.probeId !== probeId) return
        const mainReceivedClockMs = performance.now()
        cleanup()
        if (message.clockId !== UTILITY_CLOCK_ID || !finiteClockMs(message.r1) || !finiteClockMs(message.r2) ||
            message.r2 < message.r1) {
          reject(new Error('worker clock probe returned invalid sample'))
          return
        }
        resolve(Object.freeze({
          mainSentClockMs,
          remoteReceivedClockMs: message.r1,
          remoteSentClockMs: message.r2,
          mainReceivedClockMs,
          clockId: message.clockId
        }))
      }
      const cleanup = () => {
        clearTimeout(timer)
        child.removeListener('message', onMessage)
        child.removeListener('exit', onExit)
      }
      child.on('message', onMessage)
      child.once('exit', onExit)
      try {
        child.postMessage({ type: 'clock-probe', probeId })
      } catch (error) {
        cleanup()
        reject(error)
      }
    })
  }

  emit (listeners, value) {
    for (const listener of listeners) {
      try { listener(value) } catch { /* observer failures stay isolated */ }
    }
  }

  /**
   * fork + configure。@returns {Promise<void>} configure 完成
   */
  async start (config) {
    if (this.disposed) throw new Error('worker host is disposed')
    if (this.child) throw new Error('worker is already running')
    if (!config || typeof config.sessionId !== 'string' || config.sessionId.length === 0) {
      throw new TypeError('sessionId is required')
    }
    assertSourceIds(config.sourceIds)
    const child = this.electron.utilityProcess.fork(WORKER_PATH, [], {
      serviceName: config.cloudAudio === true ? 'Speech Agent cloud audio' : SERVICE_NAME,
      ...(this.childEnvironment ? { env: { ...this.childEnvironment } } : {})
    })
    this.child = child
    this.clockCalibration = null
    this.installChild(child)
    child.on('message', (message) => {
      if (message?.type === 'caption') {
        /* 契约边界：worker 是独立进程，事件先过 isCaptionEvent 再进主进程
           路由；非法事件丢弃并计数（coordinator 的 acceptCaption 还会再守一层）。 */
        if (isCaptionEvent(message.event)) {
          const receivedAtMainClockMs = performance.now()
          const timing = sanitizeCaptionTiming(message.timing, message.event, receivedAtMainClockMs)
          if (timing) {
            const key = `${message.event.sourceId}:${message.event.sequence}`
            this.captionTimings.set(key, timing)
            while (this.captionTimings.size > 256) this.captionTimings.delete(this.captionTimings.keys().next().value)
          }
          this.emit(this.captionListeners, message.event)
        }
        else this.droppedCaptionCount += 1
        return
      }
      if (['recognition-local-ready', 'recognition-local-loading'].includes(message?.type)) {
        this.emit(this.controlListeners, Object.freeze({
          type: message.type,
          ...(typeof message.sourceId === 'string' ? { sourceId: message.sourceId } : {})
        }))
        return
      }
      if (message?.type === 'recognition-local-progress' && ['replaying', 'local'].includes(message.phase)) {
        this.emit(this.controlListeners, Object.freeze({ type: message.type, phase: message.phase }))
        return
      }
      if (message?.type === 'recognition-fault') {
        if (RECOGNITION_ERROR_CODES.includes(message.code)) {
          this.emit(this.controlListeners, Object.freeze({ type: message.type, code: message.code }))
        }
        return
      }
      if (message?.type === 'refinement-fault') {
        if (REFINEMENT_FAULT_CODES.has(message.code) && REFINEMENT_FAULT_STAGES.has(message.stage)) {
          this.emit(this.controlListeners, Object.freeze({
            type: 'refinement-fault',
            code: message.code,
            stage: message.stage
          }))
        }
        return
      }
      if (message?.type === 'draft-recognizer-fault') {
        const stages = new Set(['accept-frame', 'poll', 'end-segment', 'discard-provisional'])
        if (message.code === 'DRAFT_RECOGNIZER_FAILED' && stages.has(message.stage) && message.count === 1) {
          this.emit(this.controlListeners, Object.freeze({
            type: 'draft-recognizer-fault',
            code: message.code,
            stage: message.stage,
            count: 1
          }))
        }
        return
      }
      if (message?.type === 'stats') {
        this.lastStats = message.stats
        this.emit(this.statsListeners, message.stats)
      }
    })
    /* 真实 recognizer 的 configure 包含同步模型载入（int8 encoder 秒级），
       超时相应放宽；结构/null 路径维持快失败。 */
    const configureTimeoutMs = Number.isInteger(config?.configureTimeoutMs)
      ? config.configureTimeoutMs
      : (config?.recognizer ? 30000 : 5000)
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('worker configure timed out')), configureTimeoutMs)
        const onExit = (code) => {
          clearTimeout(timer)
          reject(new Error(`worker exited before configuring (code ${code})`))
        }
        child.once('exit', onExit)
        child.once('message', (message) => {
          clearTimeout(timer)
          child.removeListener('exit', onExit)
          if (message?.type === 'configured') resolve()
          else {
            const error = new Error(`worker configure failed: ${String(message?.message || message?.type || 'unknown').slice(0, 200)}`)
            if (message?.code === 'DRAFT_RECOGNIZER_START_FAILED') error.code = message.code
            reject(error)
          }
        })
        child.postMessage({ type: 'configure', ...config })
      })
    } catch (error) {
      /* 配置失败也要等待旧世代退出；否则下一次 start 或应用退出可能与
         尚在释放 sherpa/ONNX 原生资源的旧进程重叠。原始配置错误优先。 */
      try {
        await this.shutdown()
      } catch (cleanupError) {
        if (cleanupError instanceof Error && cleanupError.cause === undefined) {
          try { cleanupError.cause = error } catch { /* immutable error */ }
        }
        throw cleanupError
      }
      throw error
    }
  }

  /** 把 MessagePortMain 转移给 worker（PCM 直通端）。 */
  attachPort (port) {
    if (!this.child) throw new Error('worker is not running')
    this.child.postMessage({ type: 'pcm-port' }, [port])
  }

  attachCloudPort (port) {
    if (!this.child) throw new Error('worker is not running')
    this.child.postMessage({ type: 'cloud-port' }, [port])
  }

  attachFallbackPort (port) {
    if (!this.child) throw new Error('worker is not running')
    this.child.postMessage({ type: 'fallback-port' }, [port])
  }

  /** 把精修 MessagePortMain 转移给 worker（B3：与 refine worker 直连）。 */
  attachRefinePort (port) {
    if (!this.child) throw new Error('worker is not running')
    this.child.postMessage({ type: 'refine-port' }, [port])
  }

  disableRefinement () {
    if (!this.child) return false
    try {
      this.child.postMessage({ type: 'disable-refinement' })
      return true
    } catch {
      return false
    }
  }

  requestStats () {
    if (this.child) this.child.postMessage({ type: 'report' })
  }

  /**
   * v1 暂停语义透传：worker 先 flush 当前段（final 经有序的 parentPort 先于
   * ack 到达并在 listening 相位被接受），再回 ack——await ack 保证 coordinator
   * 发布 paused 快照时定稿已交付，不会被 paused 相位拒收。
   * 死 worker 时抛错，让 coordinator 的迁移失败路径接管（不静默"成功"）。
   */
  pause () {
    return this.transact('pause', 'paused')
  }

  resume () {
    return this.transact('resume', 'resumed')
  }

  transact (type, ack, timeoutMs = 2000) {
    const child = this.child
    if (!child) return Promise.reject(new Error(`worker is not running (${type})`))
    return new Promise((resolve, reject) => {
      const onMessage = (message) => {
        if (message?.type === ack) { cleanup(); resolve() }
      }
      const onExit = (code) => { cleanup(); reject(new Error(`worker exited during ${type} (code ${code})`)) }
      const timer = setTimeout(() => { cleanup(); reject(new Error(`worker ${type} timed out`)) }, timeoutMs)
      const cleanup = () => {
        clearTimeout(timer)
        child.removeListener('message', onMessage)
        child.removeListener('exit', onExit)
      }
      child.on('message', onMessage)
      child.once('exit', onExit)
      child.postMessage({ type })
    })
  }

  /** stop 收尾的确定性信号：worker 处理完 'end'（flush 完毕）会上报
      endReceived=true 的 stats；等它（带上限）而不是猜一个 sleep。 */
  waitForEnd (timeoutMs = 800) {
    if (this.lastStats?.endReceived) return Promise.resolve(true)
    const child = this.child
    if (!child) return Promise.resolve(false)
    return new Promise((resolve) => {
      const onMessage = (message) => {
        if (message?.type === 'stats' && message.stats?.endReceived) { cleanup(); resolve(true) }
      }
      const onExit = () => { cleanup(); resolve(false) }
      const timer = setTimeout(() => { cleanup(); resolve(false) }, timeoutMs)
      const cleanup = () => {
        clearTimeout(timer)
        child.removeListener('message', onMessage)
        child.removeListener('exit', onExit)
      }
      child.on('message', onMessage)
      child.once('exit', onExit)
    })
  }

  waitForChildExit (child, timeoutMs) {
    const record = this.childExit?.child === child ? this.childExit : null
    if (!record) return Promise.resolve(this.exited?.code ?? null)
    return waitWithTimeout(record.promise, positiveTimeout(timeoutMs), 'realtime worker exit timed out')
  }

  async terminateChildAndWait (child, timeoutMs = DEFAULT_FORCE_KILL_TIMEOUT_MS) {
    const record = this.childExit?.child === child ? this.childExit : null
    if (!record) return this.exited?.code ?? null
    if (this.terminationChild !== child) {
      try {
        child.kill()
        this.terminationChild = child
      } catch { /* a later join may retry an unissued termination */ }
    }
    return this.waitForChildExit(child, timeoutMs)
  }

  waitForExactExit () {
    return this.childExit?.promise || Promise.resolve(this.exited?.code ?? null)
  }

  shutdown (timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS, forceKillTimeoutMs = DEFAULT_FORCE_KILL_TIMEOUT_MS) {
    if (this.shutdownPromise) return this.shutdownPromise
    this.disposed = true
    this.shutdownPromise = this.shutdownGeneration(
      positiveTimeout(timeoutMs),
      positiveTimeout(forceKillTimeoutMs)
    )
    return this.shutdownPromise
  }

  async shutdownGeneration (timeoutMs, forceKillTimeoutMs) {
    const child = this.child
    if (!child) {
      this.clearListeners()
      return Object.freeze({ graceful: true, reason: null, exitCode: this.exited?.code ?? null })
    }
    let reason = null
    let exitCode = null
    try {
      child.postMessage({ type: 'shutdown' })
      exitCode = await this.waitForChildExit(child, timeoutMs)
      if (exitCode !== 0) reason = 'WORKER_EXITED'
    } catch (error) {
      reason = /timed out/i.test(String(error?.message || ''))
        ? 'SHUTDOWN_TIMEOUT'
        : 'SHUTDOWN_REQUEST_FAILED'
    }
    if (reason && this.child === child) {
      try {
        /* Route every escalation through the shared termination promise so an
           application timeout cannot issue a second kill against this exact
           native generation while graceful shutdown is still unwinding. */
        exitCode = await this.terminateAndWait(forceKillTimeoutMs)
      } catch {
        reason = 'TERMINATION_TIMEOUT'
      }
    }
    if (reason === 'TERMINATION_TIMEOUT') {
      this.clearListeners()
      const error = new Error('realtime worker termination timed out')
      error.code = 'UTILITY_TERMINATION_TIMEOUT'
      throw error
    }
    this.clearListeners()
    return Object.freeze({ graceful: reason === null, reason, exitCode })
  }

  terminateAndWait (timeoutMs = DEFAULT_FORCE_KILL_TIMEOUT_MS) {
    if (this.terminatePromise) return this.terminatePromise
    this.disposed = true
    const timeout = positiveTimeout(timeoutMs)
    const promise = (async () => {
      const child = this.child
      const exitCode = child ? await this.terminateChildAndWait(child, timeout) : (this.exited?.code ?? null)
      this.clearListeners()
      return exitCode
    })()
    this.terminatePromise = promise
    promise.then(
      () => { if (this.terminatePromise === promise) this.terminatePromise = null },
      () => { if (this.terminatePromise === promise) this.terminatePromise = null }
    )
    return promise
  }

  clearListeners () {
    this.captionListeners.clear()
    this.statsListeners.clear()
    this.controlListeners.clear()
    this.exitListeners.clear()
    this.captionTimings.clear()
  }

  dispose () {
    return this.shutdown()
  }
}

module.exports = {
  DEFAULT_FORCE_KILL_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  RealtimeWorkerHost,
  SERVICE_NAME,
  UTILITY_CLOCK_ID,
  WORKER_PATH,
  sanitizeCaptionTiming
}
