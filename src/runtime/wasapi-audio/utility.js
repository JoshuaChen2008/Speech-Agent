'use strict'

const { CaptureStream } = require('./capture-stream')
const { audioError, audioFault } = require('../../contracts/audio-devices')

function serve (parent, loadNative) {
  let native
  let catalogTimer
  let capture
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

  function stop (flush = false) {
    clearInterval(mediaTimer)
    clearTimeout(probeEnd)
    mediaTimer = null
    probeEnd = null
    if (!capture) return { metrics }
    const active = capture
    capture = null
    metrics = active.stop({ flush })
    return { metrics }
  }

  function mediaTick () {
    try {
      capture.tick()
      if (capture.flow && capture.sequence % 10 === 0 && capture.sequence !== capture.reportedSequence) {
        capture.reportedSequence = capture.sequence
        parent.postMessage({ type: 'metrics', sources: capture.metrics() })
      }
    } catch (error) {
      const sessionId = capture?.sessionId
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
          }, 300)
          catalogTimer.unref?.()
        }
      } else if (type === 'start' || type === 'probe') {
        if (capture) throw audioError('AUDIO_DEVICE_BUSY')
        const port = type === 'start' && ports?.[0]
        if (type === 'start' && !port) throw audioError('AUDIO_CAPTURE_FAILED')
        metrics = undefined
        capture = new CaptureStream({ ...args, native: addon(), port, notify: event => parent.postMessage(event) })
        mediaTimer = setInterval(mediaTick, 10)
        if (type === 'probe') probeEnd = setTimeout(() => {
          stop()
          parent.postMessage({ type: 'probe-ended', sessionId: args.sessionId })
        }, 5000)
        value = type === 'start' ? { [capture.sourceId]: { endpointIdSha256: capture.endpointIdSha256 } } : null
      } else if (type === 'replace-port') {
        capture.replacePort(ports?.[0])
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
