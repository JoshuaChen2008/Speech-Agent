'use strict'

// The lightweight worker owns retention. At most one credited frame is cloned
// into the native worker; it remains retained until consumption is acknowledged.
class LocalAudioSink {
  constructor ({ port, sessionId, sourceIds, fault, ready = () => {} }) {
    Object.assign(this, { port, sourceIds, fault })
    this.creditsBySource = new Map()
    this.pendingBySource = new Map()
    this.readySources = new Set()
    this.ending = null
    this.disposed = false
    this.ready = false
    port.on('message', (event) => {
      const data = event?.type === undefined && event?.data ? event.data : event
      if (this.disposed) return
      if (data?.type === 'credits') {
        if (!sourceIds.includes(data.sourceId) || data.count !== 1 || ![0, 1].includes(data.consumed)) {
          this.fail()
          return
        }
        const credits = this.creditsBySource.get(data.sourceId) || 0
        const alreadyReady = this.readySources.has(data.sourceId)
        const pending = this.pendingBySource.get(data.sourceId)
        if (credits !== 0 || (data.consumed === 0 && alreadyReady) ||
            (data.consumed === 1 && (!alreadyReady || !pending?.sent))) {
          this.fail()
          return
        }
        this.creditsBySource.set(data.sourceId, 1)
        this.readySources.add(data.sourceId)
        if (!this.ready && this.readySources.size === sourceIds.length) {
          this.ready = true
          ready()
        }
        if (data.consumed === 1) {
          this.pendingBySource.delete(data.sourceId)
          pending.resolve()
        }
        this.sendPending(data.sourceId)
      } else if (data?.type === 'end-received' && this.ending) {
        this.ending.resolve()
        this.ending = null
      }
    })
    port.on('close', () => { if (!this.disposed) this.fail() })
    port.start()
    port.postMessage({ type: 'ready', sessionId, sourceIds })
  }

  reanchor () {} // A freshly configured native worker has no preceding frames.

  forSource (sourceId) {
    return {
      reanchor: () => {},
      ingestFrame: frame => this.ingestFrame(frame),
      flush: () => Promise.resolve(),
      dispose: () => {}
    }
  }

  ingestFrame (frame) {
    const sourceId = frame?.sourceId
    if (this.disposed || !this.sourceIds.includes(sourceId) || this.pendingBySource.has(sourceId) || this.ending) {
      return Promise.reject(new Error('local port unavailable'))
    }
    return new Promise((resolve, reject) => {
      this.pendingBySource.set(sourceId, { frame, resolve, reject, sent: false })
      this.sendPending(sourceId)
    })
  }

  sendPending (sourceId) {
    const pending = this.pendingBySource.get(sourceId)
    const credits = this.creditsBySource.get(sourceId) || 0
    if (!pending || pending.sent || credits < 1) return
    this.creditsBySource.set(sourceId, credits - 1)
    pending.sent = true
    try { this.port.postMessage({ type: 'frame', ...pending.frame }) } catch { this.fail() }
  }

  flush () {
    if (this.disposed || this.pendingBySource.size > 0) return Promise.reject(new Error('local port unavailable'))
    return new Promise((resolve, reject) => {
      this.ending = { resolve, reject }
      try { this.port.postMessage({ type: 'end' }) } catch { this.fail() }
    })
  }

  fail () {
    if (this.disposed) return
    this.dispose()
    this.fault('RECOGNITION_FALLBACK_FAILED')
  }

  dispose () {
    this.disposed = true
    for (const pending of this.pendingBySource.values()) pending.reject(new Error('local port closed'))
    this.pendingBySource.clear()
    this.ending?.reject(new Error('local port closed'))
    this.ending = null
    try { this.port.close() } catch {}
  }
}

module.exports = { LocalAudioSink }
