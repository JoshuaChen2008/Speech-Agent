'use strict'

const { CaptureStream } = require('./capture-stream')
const { assertCaptureTarget, audioError, audioFault } = require('../../contracts/audio-devices')

function normalizeTargets (args) {
  const rawTargets = Array.isArray(args?.targets) && args.targets.length > 0
    ? args.targets
    : (args?.target ? [args.target] : [])
  if (rawTargets.length === 0 || rawTargets.length > 2) throw audioError('AUDIO_TARGET_INVALID')
  const seen = new Set()
  const targets = []
  for (const raw of rawTargets) {
    let valid
    try {
      valid = assertCaptureTarget(raw)
    } catch {
      throw audioError('AUDIO_TARGET_INVALID')
    }
    if (seen.has(valid.kind)) throw audioError('AUDIO_TARGET_INVALID')
    seen.add(valid.kind)
    targets.push(valid)
  }
  return targets
}

function serve (parent, loadNative) {
  let native
  let catalogTimer
  let captures = null
  let activePort = null
  let activeSessionId = null
  let mediaTimer
  let probeEnd
  let metrics

  function addon () {
    if (native) return native
    try {
      native = loadNative()
      if (typeof native?.enumerateDevices === 'function') return native
    } catch { /* loader failures are projected to a fixed code */ }
    native = null
    throw audioError('AUDIO_NATIVE_UNAVAILABLE')
  }

  function collectedMetrics () {
    const merged = {}
    if (!captures) return merged
    for (const stream of captures.values()) Object.assign(merged, stream.metrics())
    return merged
  }

  function attachSharedPort (port) {
    if (!captures || captures.size === 0 || !port) throw audioError('AUDIO_CAPTURE_FAILED')
    if (activePort) {
      try { activePort.close() } catch { /* already closed */ }
      for (const stream of captures.values()) stream.markPortReplaced()
    }
    activePort = port
    port.on('message', (event) => {
      const data = event?.type === undefined && event?.data ? event.data : event
      if (activePort !== port || !captures) return
      for (const stream of captures.values()) stream.handleCredits(data)
    })
    port.start()
    port.postMessage({ type: 'ready', sessionId: activeSessionId, sourceIds: Array.from(captures.keys()) })
  }

  function stop (flush = false) {
    clearInterval(mediaTimer)
    clearTimeout(probeEnd)
    mediaTimer = null
    probeEnd = null
    if (!captures || captures.size === 0) return { metrics }
    const active = captures
    const port = activePort
    const sessionId = activeSessionId
    captures = null
    activePort = null
    activeSessionId = null
    const merged = {}
    try {
      for (const stream of active.values()) {
        Object.assign(merged, stream.stop({ flush, emitEnd: false }))
      }
      metrics = merged
      port?.postMessage({ type: 'end', sessionId, metrics })
    } finally {
      try { port?.close() } catch { /* already closed */ }
    }
    return { metrics }
  }

  function mediaTick () {
    try {
      let shouldReportMetrics = false
      for (const stream of captures.values()) {
        stream.tick()
        if (stream.flow && stream.sequence % 10 === 0 && stream.sequence !== stream.reportedSequence) {
          stream.reportedSequence = stream.sequence
          shouldReportMetrics = true
        }
      }
      if (shouldReportMetrics) {
        parent.postMessage({ type: 'metrics', sources: collectedMetrics() })
      }
    } catch (error) {
      const sessionId = activeSessionId
      try { stop() } catch { /* fault still reaches the parent */ }
      parent.postMessage({ type: 'fault', sessionId, code: audioError(error.code).code })
    }
  }

  function dispose () {
    stop()
    clearInterval(catalogTimer)
    catalogTimer = null
  }

  const onMessage = ({ data, ports }) => {
    const { id, type, args } = data
    try {
      let value
      if (type === 'list') {
        value = { devices: addon().enumerateDevices(), supportsProcessLoopback: false }
        if (!catalogTimer) {
          catalogTimer = setInterval(() => {
            if (native.takeDeviceChange()) parent.postMessage({ type: 'devices-changed' })
          }, 1000)
          catalogTimer.unref?.()
        }
      } else if (type === 'start' || type === 'probe') {
        if (captures) throw audioError('AUDIO_DEVICE_BUSY')
        const targets = normalizeTargets(args)
        const port = type === 'start' && ports?.[0]
        if (type === 'start' && !port) throw audioError('AUDIO_CAPTURE_FAILED')
        metrics = undefined
        activeSessionId = args?.sessionId
        const nextCaptures = new Map()
        try {
          for (const target of targets) {
            const stream = new CaptureStream({
              ...args,
              target,
              native: addon(),
              transport: type === 'start' ? { send: frame => activePort?.postMessage(frame) } : null,
              notify: event => parent.postMessage(event)
            })
            nextCaptures.set(stream.sourceId, stream)
          }
          captures = nextCaptures
          if (type === 'start') attachSharedPort(port)
        } catch (error) {
          for (const stream of nextCaptures.values()) {
            try { stream.stop({ flush: false, emitEnd: false }) } catch { /* rollback partial start */ }
          }
          captures = null
          activePort = null
          activeSessionId = null
          throw error
        }
        mediaTimer = setInterval(mediaTick, 20)
        if (type === 'probe') probeEnd = setTimeout(() => {
          stop()
          parent.postMessage({ type: 'probe-ended', sessionId: args.sessionId })
        }, 5000)
        if (type === 'start') {
          value = {}
          for (const stream of captures.values()) {
            value[stream.sourceId] = { endpointIdSha256: stream.endpointIdSha256 }
          }
        } else {
          value = null
        }
      } else if (type === 'replace-port') {
        attachSharedPort(ports?.[0])
      } else if (type === 'stop') {
        value = stop(args?.flush === true)
      } else if (type === 'close') {
        dispose()
        return process.exit(0)
      } else {
        throw audioError('AUDIO_CAPTURE_FAILED')
      }
      parent.postMessage({ id, value })
    } catch (error) {
      for (const port of ports || []) port.close()
      parent.postMessage({ id, code: audioFault(error.code)?.code || 'AUDIO_CAPTURE_FAILED' })
    }
  }

  parent.on('message', onMessage)
  return () => {
    parent.off?.('message', onMessage)
    parent.removeListener?.('message', onMessage)
    dispose()
  }
}

if (process.parentPort) serve(process.parentPort, () => require('../../native/wasapi-audio/wasapi_audio_native.node'))
module.exports = { serve }
