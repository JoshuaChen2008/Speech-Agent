'use strict'

const { createHash } = require('node:crypto')
const { performance } = require('node:perf_hooks')
const { FrameFlow } = require('../audio-host/frame-flow')
const { assertCaptureTarget, audioError } = require('../../contracts/audio-devices')

const FRAME_MS = 100
const FRAME_SAMPLES = 1600
const MAX_PENDING_SAMPLES = 4 * FRAME_SAMPLES
const METER_FRAMES = 3

class CaptureStream {
  constructor ({ native, target, sessionId, maxQueueMs, port, transport = null, notify, now = () => performance.now() }) {
    this.native = native
    this.sessionId = sessionId
    this.sourceId = assertCaptureTarget(target).kind
    this.notify = notify
    this.now = now
    this.pending = new Float32Array(MAX_PENDING_SAMPLES)
    this.pendingCount = 0
    this.discardedSamples = 0
    this.sequence = 0
    this.meterFrames = 0
    this.squareSum = 0
    this.peak = 0
    this.port = null
    this.transport = transport
    this.flow = (port || transport) ? new FrameFlow({ maxQueueMs, send: frame => this.sendFrame(frame) }) : null
    this.endpointIdSha256 = createHash('sha256').update(native.startCapture(target)).digest('hex')
    this.frameDeadline = this.now() + FRAME_MS
    try {
      if (port && !transport) this.replacePort(port)
    } catch (error) {
      this.stop()
      throw error
    }
  }

  sendFrame (frame) {
    if (this.transport) this.transport.send(frame)
    else this.port?.postMessage(frame)
  }

  handleCredits (data) {
    if (!this.flow || data?.type !== 'credits' || data.sourceId !== this.sourceId ||
        !Number.isInteger(data.count) || data.count < 1 || data.count > 4096) return
    this.flow.acknowledge(data.consumed)
    this.flow.grantCredits(data.count)
  }

  markPortReplaced () {
    this.flow?.markPortReplaced()
  }

  replacePort (port) {
    if (!this.flow || !port) throw audioError('AUDIO_CAPTURE_FAILED')
    if (this.port) {
      this.port.close()
      this.markPortReplaced()
    }
    this.port = port
    port.on('message', (event) => {
      const data = event?.type === undefined && event?.data ? event.data : event
      if (this.port !== port) return
      this.handleCredits(data)
    })
    port.start()
    port.postMessage({ type: 'ready', sessionId: this.sessionId, sourceIds: [this.sourceId] })
  }

  tick () {
    const samples = this.native.readCapture(this.sourceId)
    const overflow = Math.max(0, this.pendingCount + samples.length - this.pending.length)
    const dropPending = Math.min(this.pendingCount, overflow)
    this.discardedSamples += overflow
    this.pending.copyWithin(0, dropPending, this.pendingCount)
    this.pendingCount -= dropPending
    const kept = samples.subarray(overflow - dropPending)
    this.pending.set(kept, this.pendingCount)
    this.pendingCount += kept.length

    const now = this.now()
    if (now < this.frameDeadline) return
    const missed = Math.floor((now - this.frameDeadline) / FRAME_MS)
    // A stalled utility must not replay a burst of old audio after it resumes.
    this.sequence += missed
    this.frameDeadline += (missed + 1) * FRAME_MS
    this.emitFrame()
  }

  emitFrame () {
    const count = Math.min(FRAME_SAMPLES, this.pendingCount)
    const samples = new Float32Array(FRAME_SAMPLES)
    samples.set(this.pending.subarray(0, count))
    this.pending.copyWithin(0, count, this.pendingCount)
    this.pendingCount -= count
    const sequence = this.sequence++
    this.flow?.handleFrame({
      type: 'frame',
      sessionId: this.sessionId,
      sourceId: this.sourceId,
      sequence,
      timestampSeconds: sequence / 10,
      sampleCount: FRAME_SAMPLES,
      samples
    })
    for (const sample of samples) {
      this.squareSum += sample * sample
      this.peak = Math.max(this.peak, Math.abs(sample))
    }
    if (++this.meterFrames < METER_FRAMES) return
    this.notify({
      type: 'level',
      sessionId: this.sessionId,
      sourceId: this.sourceId,
      rms: Math.min(1, Math.sqrt(this.squareSum / (FRAME_SAMPLES * METER_FRAMES))),
      peak: Math.min(1, this.peak)
    })
    this.meterFrames = 0
    this.squareSum = 0
    this.peak = 0
  }

  metrics () {
    return {
      [this.sourceId]: {
        endpointIdSha256: this.endpointIdSha256,
        discardedSamples: this.discardedSamples,
        ...this.flow?.metrics()
      }
    }
  }

  stop ({ flush = false, emitEnd = true } = {}) {
    this.native.stopCapture(this.sourceId)
    try {
      if (flush && this.pendingCount > 0 && this.flow) this.emitFrame()
      this.flow?.discardQueued()
      if (emitEnd) this.port?.postMessage({ type: 'end', sessionId: this.sessionId, metrics: this.metrics() })
    } finally {
      this.port?.close()
      this.port = null
      this.pending.fill(0)
      this.pendingCount = 0
    }
    return this.metrics()
  }
}

module.exports = { CaptureStream }
