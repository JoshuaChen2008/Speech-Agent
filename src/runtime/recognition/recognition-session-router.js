'use strict'

const { createHash } = require('node:crypto')
const { RECOGNITION_ERROR_CODES } = require('../../contracts/recognition')

class RecognitionSessionRouter {
  constructor ({ sessionId, sourceId, cloudProvider = 'nls', emit, control, status, now = () => 0, sequence = 0 }) {
    Object.assign(this, { sessionId, sourceId, cloudProvider, emit, control, status, now, sequence })
    this.generation = 0
    this.actualProvider = cloudProvider
    this.invalidCode = cloudProvider === 'dashscope' ? 'DASHSCOPE_INVALID_RESPONSE' : 'NLS_INVALID_RESPONSE'
    this.fallbackCode = null
    this.fallbackAtMs = null
    this.faultCode = null
    this.faultAtMs = null
    this.active = null
    this.accepting = false
  }

  openStream (offsetSeconds) {
    this.generation++
    this.offset = offsetSeconds
    this.sentSample = 0
    this.committedSample = 0
    this.lastFinalIndex = 0
    this.lastFinalDigest = null
    this.active = null
    this.accepting = this.actualProvider === this.cloudProvider
    return this.generation
  }

  audio (start, count) {
    if (!this.accepting) return
    if (start !== this.sentSample || !Number.isInteger(count) || count < 1 || count > 1600) throw new Error('RECOGNITION_AUDIO_GAP')
    this.sentSample += count
  }

  result (generation, result) {
    if (!this.accepting || generation !== this.generation) return false
    const { kind, index, timeMs, text } = result
    if (!Number.isSafeInteger(index) || index < 1) {
      throw new Error(this.invalidCode)
    }
    if (index <= this.lastFinalIndex) {
      if (kind === 'final' && index === this.lastFinalIndex && (typeof text !== 'string' || this.lastFinalDigest !== this.digest(text))) {
        throw new Error(this.invalidCode)
      }
      return false
    }
    if (this.active && index !== this.active.index) throw new Error(this.invalidCode)
    if (kind === 'begin') {
      const sample = timeMs * 16
      if (!Number.isSafeInteger(timeMs) || !Number.isInteger(sample) || sample < 0 || sample > this.sentSample ||
          (this.cloudProvider === 'dashscope' && sample < this.committedSample)) {
        throw new Error(this.invalidCode)
      }
      if (!this.active) {
        this.active = {
          index,
          id: `${this.cloudProvider}-${this.sourceId}-${this.generation}-${index}`,
          revision: 0,
          beginMs: timeMs,
          timeMs
        }
        this.control({ type: 'begin', sample })
      }
      return true
    }
    if (kind === 'partial') {
      if (!this.active || typeof text !== 'string') throw new Error(this.invalidCode)
      if (timeMs !== null && timeMs !== undefined) {
        const sample = timeMs * 16
        if (!Number.isSafeInteger(timeMs) || !Number.isInteger(sample) || sample < 0 || sample > this.sentSample ||
            timeMs < this.active.timeMs || this.active.beginMs > timeMs) {
          throw new Error(this.invalidCode)
        }
        this.active.timeMs = timeMs
      }
      if (text) this.publish(kind, text)
      return true
    }
    if (kind === 'final') {
      const sample = timeMs * 16
      if (!Number.isSafeInteger(timeMs) || !Number.isInteger(sample) || sample < 0 || sample > this.sentSample ||
          !Number.isSafeInteger(result.beginMs) || result.beginMs < 0 || result.beginMs > timeMs ||
          (this.cloudProvider === 'dashscope' && result.beginMs * 16 < this.committedSample) ||
          typeof text !== 'string') {
        throw new Error(this.invalidCode)
      }
      if (!this.active) {
        this.active = {
          index,
          id: `${this.cloudProvider}-${this.sourceId}-${this.generation}-${index}`,
          revision: 0,
          beginMs: result.beginMs,
          timeMs
        }
      } else if (this.cloudProvider === 'nls') {
        if (result.beginMs !== this.active.beginMs || timeMs < this.active.timeMs) {
          throw new Error(this.invalidCode)
        }
        this.active.timeMs = timeMs
      } else {
        // Final timing supersedes the provisional word estimates.
        this.active.beginMs = result.beginMs
        this.active.timeMs = timeMs
      }
      if (text.trim()) this.publish(kind, text)
      else this.clearPartial()
      this.committedSample = Math.max(this.committedSample, sample)
      this.lastFinalIndex = index
      this.lastFinalDigest = this.digest(text)
      this.active = null
      this.control({ type: 'commit', sample: this.committedSample })
      return true
    }
    throw new Error(this.invalidCode)
  }

  digest (text) { return createHash('sha256').update(text).digest('hex') }

  publish (kind, text) {
    const segment = this.active
    const event = { schemaVersion: 1, sessionId: this.sessionId, sourceId: this.sourceId,
      segmentId: segment.id, sequence: ++this.sequence, revision: ++segment.revision, kind, text,
      t0: this.offset + segment.beginMs / 1000, t1: this.offset + segment.timeMs / 1000, translation: null }
    if (this.emit(event) === false) throw new Error(this.invalidCode)
  }

  clearPartial () {
    if (this.active?.revision) this.publish('partial', '')
    this.active = null
  }

  fallback (code) {
    if (!this.accepting || this.actualProvider === 'local' || this.pendingFallback) return false
    this.accepting = false
    this.clearPartial()
    this.pendingFallback = this.safeCode(code)
    this.control({ type: 'takeover', sample: this.committedSample })
    return true
  }

  confirmTakeover ({ report = true } = {}) {
    if (!this.pendingFallback) return false
    this.actualProvider = 'local'
    this.fallbackCode = this.pendingFallback
    this.pendingFallback = null
    this.fallbackAtMs = Math.max(0, Math.round(this.now()))
    if (report) this.report()
    return true
  }

  fail (code, { report = true } = {}) {
    this.accepting = false
    this.pendingFallback = null
    // Caption ingress can already be closed by a concurrent stop. An
    // abandoned partial must not prevent the other source being retired.
    try { this.clearPartial() } catch { this.active = null }
    if (this.faultCode === null) {
      this.faultCode = this.safeCode(code)
      this.faultAtMs = Math.max(0, Math.round(this.now()))
    }
    if (report) this.report()
  }

  local (event) {
    if (this.actualProvider !== 'local') return false
    return this.emit({ ...event, segmentId: `local-${this.generation}-${event.segmentId}`,
      sequence: ++this.sequence, t0: event.t0 + this.offset, t1: event.t1 + this.offset })
  }

  safeCode (code) {
    return RECOGNITION_ERROR_CODES.includes(code)
      ? code
      : (this.cloudProvider === 'dashscope' ? 'DASHSCOPE_SERVICE_FAILED' : 'NLS_SERVICE_FAILED')
  }

  report () {
    this.status({ sessionId: this.sessionId, actualProvider: this.actualProvider,
      fallbackCode: this.fallbackCode, fallbackAtMs: this.fallbackAtMs,
      faultCode: this.faultCode, faultAtMs: this.faultAtMs })
  }
}

module.exports = { RecognitionSessionRouter }
