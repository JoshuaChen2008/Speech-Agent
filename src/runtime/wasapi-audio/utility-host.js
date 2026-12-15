'use strict'

const path = require('node:path')
const { audioError, captureTarget } = require('../../contracts/audio-devices')

class WasapiUtilityHost {
  constructor ({ electron, env, onFatalError = () => {} }) {
    this.electron = electron
    this.env = env
    this.onFatalError = onFatalError
    this.listeners = new Set()
    this.requests = new Map()
    this.nextId = 0
    this.exited = Promise.resolve()
  }

  startChild () {
    const child = this.electron.utilityProcess.fork(path.join(__dirname, 'utility.js'), [], {
      env: this.env,
      serviceName: 'Speech Agent audio capture',
      stdio: 'ignore'
    })
    this.child = child
    this.exited = new Promise(resolve => {
      child.once('exit', (code) => {
        this.child = null
        for (const pending of this.requests.values()) pending.reject(audioError('AUDIO_NATIVE_UNAVAILABLE'))
        this.requests.clear()
        if (!this.closing) {
          if (code !== 0) this.onFatalError()
          this.emit({ type: 'fault', code: 'AUDIO_NATIVE_UNAVAILABLE' })
        }
        resolve()
      })
    })
    child.on('error', () => {
      this.onFatalError()
      if (!this.closing) this.emit({ type: 'fault', code: 'AUDIO_NATIVE_UNAVAILABLE' })
    })
    child.on('message', message => {
      if (message.id === undefined) return this.emit(message)
      const pending = this.requests.get(message.id)
      if (!pending) return
      if (message.code) pending.reject(audioError(message.code))
      else pending.resolve(message.value)
    })
    return child
  }

  onControl (listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  emit (message) {
    for (const listener of this.listeners) listener(message)
  }

  request (type, args, ports = []) {
    if (this.closing || this.requests.size >= 16) return Promise.reject(audioError('AUDIO_CAPTURE_FAILED'))
    return new Promise((resolve, reject) => {
      const id = ++this.nextId
      const settle = (callback, value) => {
        clearTimeout(timer)
        this.requests.delete(id)
        callback(value)
      }
      const timer = setTimeout(() => {
        // A timed-out native call could still start sampling. Retire that
        // exact process before another capture can reuse this host.
        this.dispose()
        settle(reject, audioError('AUDIO_NATIVE_UNAVAILABLE'))
      }, 3000)
      this.requests.set(id, { resolve: value => settle(resolve, value), reject: error => settle(reject, error) })
      try {
        (this.child || this.startChild()).postMessage({ id, type, args }, ports)
      } catch {
        settle(reject, audioError('AUDIO_NATIVE_UNAVAILABLE'))
      }
    })
  }

  startCapture ({ sessionId, sourceIds, target, targets, maxQueueMs, port }) {
    const resolvedTargets = Array.isArray(targets) && targets.length > 0
      ? targets
      : (target ? [target] : (Array.isArray(sourceIds) ? sourceIds.map(id => captureTarget(id)) : []))
    return this.request('start', {
      sessionId,
      target: resolvedTargets[0],
      targets: resolvedTargets,
      maxQueueMs
    }, [port])
  }

  stopCapture () {
    return this.child && !this.closing ? this.request('stop', { flush: true }) : this.exited
  }

  replacePort (port) {
    void this.request('replace-port', null, [port]).catch(error => this.emit({ type: 'fault', code: error.code }))
  }

  dispose () {
    if (this.closing) return this.exited
    this.closing = true
    this.listeners.clear()
    const child = this.child
    if (!child) return this.exited
    try { child.postMessage({ type: 'close' }) } catch { /* force below */ }
    const timer = setTimeout(() => { if (this.child === child) child.kill() }, 1000)
    return this.exited.finally(() => clearTimeout(timer))
  }
}

module.exports = { WasapiUtilityHost }
