'use strict'

const crypto = require('node:crypto')
const { performance } = require('node:perf_hooks')
const {
  DASHSCOPE_INFERENCE_ENDPOINT,
  DASHSCOPE_REALTIME_ENDPOINT,
  DASHSCOPE_WIRE_PROTOCOLS,
  dashscopeEndpointFor,
  dashscopeParametersFor,
  isValidDashScopeModel,
  resolveDashScopeProtocol
} = require('../../contracts/recognition')

const ENDPOINT = DASHSCOPE_INFERENCE_ENDPOINT
const REALTIME_ENDPOINT = DASHSCOPE_REALTIME_ENDPOINT

const BENIGN_REALTIME_PREFIXES = Object.freeze([
  'session.',
  'input_audio_buffer.',
  'conversation.item.',
  'response.',
  'rate_limits.'
])

function failure (code) {
  return Object.assign(new Error(code), { code })
}

function deferred () {
  let resolve, reject
  const promise = new Promise((a, b) => { resolve = a; reject = b })
  promise.catch(() => {})
  return { promise, resolve, reject }
}

function classifyDashScopeError (...parts) {
  const detail = parts.map(part => String(part || '')).join(' ').toLowerCase()
  if (/invalid.?api.?key|invalidapikey|unauthorized|\b401\b/.test(detail)) {
    return 'DASHSCOPE_AUTH_FAILED'
  }
  if (/invalid.?model|model.?not.?found|unsupported.?model|modelnotfound|no.?such.?model|invalidparameter.*model|invalid_value.*model|\bmodel\b.*(not exist|invalid|unsupported|denied|not.?support)/.test(detail)) {
    return 'DASHSCOPE_MODEL_INVALID'
  }
  if (/auth|forbidden|\b403\b|access.?denied/.test(detail)) {
    return 'DASHSCOPE_AUTH_FAILED'
  }
  if (/quota|throttl|rate.?limit|\b429\b|arrears|insufficient/.test(detail)) {
    return 'DASHSCOPE_QUOTA_EXCEEDED'
  }
  return 'DASHSCOPE_SERVICE_FAILED'
}

class DashScopeRealtimeProvider {
  constructor ({
    apiKey,
    model,
    parameters,
    onResult = () => {},
    onFault = () => {},
    WebSocket = require('ws'),
    timeoutMs = 10000,
    heartbeatMs = 10000,
    now = () => performance.now(),
    setTimer = setTimeout,
    clearTimer = clearTimeout
  } = {}) {
    if (typeof apiKey !== 'string' || !/^[!-~]{1,1024}$/.test(apiKey)) {
      throw failure('DASHSCOPE_CONFIGURATION_REQUIRED')
    }
    if (!isValidDashScopeModel(model)) {
      throw failure('DASHSCOPE_MODEL_INVALID')
    }
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
      throw failure('DASHSCOPE_CONFIGURATION_REQUIRED')
    }
    if (parameters.protocol !== undefined && !DASHSCOPE_WIRE_PROTOCOLS.includes(parameters.protocol)) {
      throw failure('DASHSCOPE_CONFIGURATION_REQUIRED')
    }
    const wireProtocol = parameters.protocol || resolveDashScopeProtocol(model, 'auto')
    // Rebuild the allowlisted wire payload, including for restored bindings.
    try {
      parameters = dashscopeParametersFor(
        model,
        wireProtocol === 'inference' ? (parameters.vocabulary_id ?? '') : '',
        wireProtocol
      )
    } catch {
      throw failure('DASHSCOPE_CONFIGURATION_REQUIRED')
    }
    const wireParameters = wireProtocol === 'inference'
      ? Object.freeze(Object.fromEntries(Object.entries(parameters).filter(([key]) => key !== 'protocol')))
      : parameters
    Object.assign(this, {
      apiKey,
      model,
      wireProtocol,
      parameters,
      wireParameters,
      onResult,
      onFault,
      WebSocket,
      timeoutMs,
      heartbeatMs,
      now,
      setTimer,
      clearTimer
    })
    this.taskId = crypto.randomUUID().replaceAll('-', '')
    this.eventCounter = 0
    this.state = 'idle'
    this.outstanding = 0
    this.nextSendAt = null
    this.earliestSendAt = null
    this.tail = Promise.resolve()
    this.writes = new Set()
    this.sentSamples = 0
    this.lastCommittedMs = 0
    this.activeSentence = null
    this.localSentenceIndex = 1
    this.stopSent = false
    this.realtimeItems = new Map()
    this.completedItems = new Map()
    this.queuedPartialItemIds = []
    this.unscopedSpeechStartMs = null
    this.unscopedSpeechEndMs = null
    this.lastCompletedItemId = null
  }

  nextEventId () {
    this.eventCounter += 1
    return `evt_${this.taskId.slice(0, 12)}_${this.eventCounter}`
  }

  startHeartbeat () {
    this.misses = 0
    this.heartbeat = setInterval(() => {
      if (!['active', 'finishing'].includes(this.state)) return
      if (this.misses >= 2) {
        this.fail('DASHSCOPE_HEARTBEAT_TIMEOUT')
        return
      }
      this.misses++
      try { this.socket.ping() } catch { this.fail('DASHSCOPE_CONNECTION_FAILED') }
    }, this.heartbeatMs)
  }

  open ({ signal } = {}) {
    if (this.state !== 'idle') return Promise.reject(failure('DASHSCOPE_CONNECTION_FAILED'))
    this.state = 'opening'
    this.started = deferred()
    if (signal?.aborted) {
      this.fail('DASHSCOPE_CANCELLED')
      return this.started.promise
    }
    this.signal = signal
    this.onAbort = () => this.fail('DASHSCOPE_CANCELLED')
    signal?.addEventListener('abort', this.onAbort, { once: true })
    this.deadline = setTimeout(() => this.fail('DASHSCOPE_START_TIMEOUT'), this.timeoutMs)
    try {
      const apiKey = this.apiKey
      this.apiKey = null
      const url = dashscopeEndpointFor(this.model, this.wireProtocol)
      const headers = this.wireProtocol === 'realtime'
        ? { Authorization: `Bearer ${apiKey}`, 'OpenAI-Beta': 'realtime=v1' }
        : { Authorization: `Bearer ${apiKey}` }
      this.socket = new this.WebSocket(url, {
        headers,
        followRedirects: false,
        maxPayload: 65536,
        perMessageDeflate: false,
        handshakeTimeout: this.timeoutMs
      })
      this.socket.on('open', () => {
        if (this.state !== 'opening') return
        if (this.wireProtocol === 'realtime') {
          this.sendJson({
            event_id: this.nextEventId(),
            type: 'session.update',
            session: {
              modalities: ['text'],
              input_audio_format: this.parameters.input_audio_format,
              sample_rate: this.parameters.sample_rate,
              input_audio_transcription: {},
              turn_detection: {
                type: this.parameters.turn_detection_type,
                threshold: 0.0,
                silence_duration_ms: 400
              }
            }
          })
        } else {
          this.sendJson({
            header: { action: 'run-task', task_id: this.taskId, streaming: 'duplex' },
            payload: {
              task_group: 'audio',
              task: 'asr',
              function: 'recognition',
              model: this.model,
              input: {},
              parameters: this.wireParameters
            }
          })
        }
      })
      this.socket.on('message', (data, binary) => this.receive(data, binary))
      this.socket.on('error', () => this.fail('DASHSCOPE_CONNECTION_FAILED'))
      this.socket.on('close', () => {
        if (!['closed', 'failed'].includes(this.state)) this.fail('DASHSCOPE_CONNECTION_CLOSED')
      })
      this.socket.on('unexpected-response', (request, response) => {
        const status = response?.statusCode
        response?.resume?.()
        request?.destroy?.()
        if (status === 401 || status === 403) this.fail('DASHSCOPE_AUTH_FAILED')
        else if (status === 404 || (status === 400 && this.wireProtocol === 'realtime')) this.fail('DASHSCOPE_MODEL_INVALID')
        else if (status === 400) this.fail('DASHSCOPE_SERVICE_FAILED')
        else if (status === 429) this.fail('DASHSCOPE_QUOTA_EXCEEDED')
        else this.fail('DASHSCOPE_CONNECTION_FAILED')
      })
      this.socket.on('pong', () => { this.misses = 0 })
    } catch {
      this.apiKey = null
      this.fail('DASHSCOPE_CONNECTION_FAILED')
    }
    return this.started.promise
  }

  sendJson (payload) {
    try {
      this.socket.send(JSON.stringify(payload), error => {
        if (error) this.fail('DASHSCOPE_CONNECTION_FAILED')
      })
    } catch {
      this.fail('DASHSCOPE_CONNECTION_FAILED')
    }
  }

  receive (data, binary) {
    if (['closed', 'failed'].includes(this.state)) return
    try {
      if (binary || Buffer.byteLength(data) > 65536) throw new Error()
      const message = JSON.parse(data.toString())
      if (this.wireProtocol === 'realtime') {
        this.receiveRealtime(message)
      } else {
        this.receiveInference(message)
      }
    } catch {
      this.fail('DASHSCOPE_INVALID_RESPONSE')
    }
  }

  receiveInference (message) {
    const h = message?.header
    if (!h || h.task_id !== this.taskId || typeof h.event !== 'string') throw new Error()
    if (h.event === 'task-started') {
      if (this.state !== 'opening') throw new Error()
      clearTimeout(this.deadline)
      this.state = 'active'
      this.started.resolve()
      this.startHeartbeat()
      return
    }
    if (h.event === 'task-finished') {
      if (this.state !== 'finishing' || !this.stopSent) throw new Error()
      this.state = 'closed'
      this.cleanup()
      this.completed.resolve()
      this.socket.close()
      return
    }
    if (h.event === 'task-failed') {
      this.fail(classifyDashScopeError(h.error_code, h.error_message))
      return
    }
    if (h.event !== 'result-generated' || !['active', 'finishing'].includes(this.state)) throw new Error()
    const sentence = message.payload?.output?.sentence
    if (sentence == null) return
    if (typeof sentence !== 'object' || Array.isArray(sentence)) throw new Error()
    if (sentence.heartbeat === true) return
    if (sentence.sentence_end !== undefined && typeof sentence.sentence_end !== 'boolean') throw new Error()

    let index
    if (sentence.sentence_id !== undefined) {
      if (!Number.isSafeInteger(sentence.sentence_id) || sentence.sentence_id < 0) throw new Error()
      // Paraformer may omit IDs. Streams that supply them can start at
      // zero or one. Keep one numbering convention for the entire task.
      this.indexOffset ??= sentence.sentence_id === 0 ? 1 : 0
      index = sentence.sentence_id + this.indexOffset
      if (!Number.isSafeInteger(index) || index < 1) throw new Error()
    } else {
      index = this.activeSentence?.index ?? this.localSentenceIndex
    }

    if (sentence.text !== undefined && (typeof sentence.text !== 'string' || sentence.text.length > 32768)) {
      throw new Error()
    }
    const text = typeof sentence.text === 'string' ? sentence.text : ''

    const final = sentence.sentence_end === true
    if (!final && !text.trim()) return
    if (!final && index < this.localSentenceIndex) return
    const words = Array.isArray(sentence.words) ? sentence.words : null
    let beginMs = null
    const rawBegin = sentence.begin_time !== undefined && sentence.begin_time !== null
      ? sentence.begin_time
      : sentence.start_time
    if (rawBegin !== undefined && rawBegin !== null) {
      if (!Number.isSafeInteger(rawBegin) || rawBegin < 0) throw new Error()
      beginMs = rawBegin
    } else if (words) {
      const firstWord = words.find(w => Number.isSafeInteger(w?.begin_time) && w.begin_time >= 0)
      if (firstWord) beginMs = firstWord.begin_time
    }

    let endMs = null
    if (sentence.end_time !== undefined && sentence.end_time !== null) {
      if (!Number.isSafeInteger(sentence.end_time) || sentence.end_time < 0) throw new Error()
      endMs = sentence.end_time
    } else if (words) {
      for (const w of words) {
        if (Number.isSafeInteger(w?.end_time) && w.end_time >= 0) {
          endMs = endMs === null ? w.end_time : Math.max(endMs, w.end_time)
        }
      }
    }

    const sentMs = Math.floor(this.sentSamples / 16)
    if (final) {
      // Only an observed sentence/word boundary can advance the replay cut.
      if (endMs === null || endMs > sentMs || sentence.text === undefined) throw new Error()
      const digest = crypto.createHash('sha256').update(text).digest('hex')
      // Never let a retransmission reset the next active sentence.
      if (index < this.localSentenceIndex) {
        if (index === this.localSentenceIndex - 1 && digest !== this.lastFinalDigest) throw new Error()
        return
      }
      if (sentence.sentence_id === undefined && endMs === this.lastCommittedMs && digest === this.lastFinalDigest) return
      if (this.activeSentence && this.activeSentence.index !== index) throw new Error()
      const start = beginMs ?? this.activeSentence?.beginMs
      if (endMs < this.lastCommittedMs || start == null || start > endMs) throw new Error()
      const startMs = Math.max(this.lastCommittedMs, start)
      if (!this.activeSentence) {
        this.onResult({ kind: 'begin', index, beginMs: startMs, timeMs: startMs, text: '' })
      }
      this.onResult({ kind: 'final', index, beginMs: startMs, timeMs: endMs, text })
      this.lastCommittedMs = endMs
      this.lastFinalDigest = digest
      this.localSentenceIndex = index + 1
      this.activeSentence = null
      return
    }

    if (this.activeSentence && this.activeSentence.index !== index) throw new Error()
    // Provisional word times can shift by a frame. Never expose unsent
    // samples or use a partial timestamp as a committed boundary.
    if ((beginMs !== null && beginMs > sentMs) || (endMs !== null && endMs > sentMs + 100)) throw new Error()
    if (!this.activeSentence) {
      const startMs = Math.max(this.lastCommittedMs, beginMs ?? 0)
      this.activeSentence = { index, beginMs: startMs, lastTimeMs: startMs }
      this.onResult({ kind: 'begin', index, beginMs: startMs, timeMs: startMs, text: '' })
    }
    const active = this.activeSentence
    if (endMs !== null) active.lastTimeMs = Math.max(active.lastTimeMs, Math.min(endMs, sentMs))
    this.onResult({ kind: 'partial', index, beginMs: active.beginMs, timeMs: endMs === null ? null : active.lastTimeMs, text })
  }

  recordRealtimeItem (itemId, patch) {
    if (!itemId) return
    const existing = this.realtimeItems.get(itemId) || {}
    this.realtimeItems.set(itemId, { ...existing, ...patch })
    while (this.realtimeItems.size > 64) {
      const oldestKey = this.realtimeItems.keys().next().value
      this.realtimeItems.delete(oldestKey)
    }
  }

  recordCompletedItem (itemId, digest) {
    if (!itemId) return
    this.completedItems.set(itemId, digest)
    while (this.completedItems.size > 64) {
      const oldestKey = this.completedItems.keys().next().value
      this.completedItems.delete(oldestKey)
    }
  }

  removeQueuedPartial (itemId) {
    if (!itemId || this.queuedPartialItemIds.length === 0) return
    const index = this.queuedPartialItemIds.indexOf(itemId)
    if (index !== -1) this.queuedPartialItemIds.splice(index, 1)
  }

  promoteQueuedPartial (sentMs) {
    if (this.state !== 'active' || this.activeSentence) return
    while (this.queuedPartialItemIds.length > 0) {
      const nextItemId = this.queuedPartialItemIds.shift()
      if (!nextItemId || this.completedItems.has(nextItemId)) continue
      const nextItem = this.realtimeItems.get(nextItemId)
      if (!nextItem || typeof nextItem.pendingText !== 'string' || !nextItem.pendingText.trim()) continue
      const text = nextItem.pendingText
      delete nextItem.pendingText
      const rawStart = nextItem.startMs ?? this.lastCommittedMs
      const startMs = Math.max(this.lastCommittedMs, Math.min(rawStart, sentMs))
      const index = this.localSentenceIndex
      this.activeSentence = { index, itemId: nextItemId, beginMs: startMs, lastTimeMs: startMs }
      this.onResult({ kind: 'begin', index, beginMs: startMs, timeMs: startMs, text: '' })
      this.onResult({ kind: 'partial', index, beginMs: startMs, timeMs: null, text })
      return
    }
  }

  receiveRealtime (message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error()
    const type = message.type
    if (typeof type !== 'string' || type.length === 0 || type.length > 128) throw new Error()

    if (type === 'error' || type === 'conversation.item.input_audio_transcription.failed') {
      const err = message.error && typeof message.error === 'object' ? message.error : {}
      this.fail(classifyDashScopeError(err.code, err.type, err.param, err.message, message.code, message.message))
      return
    }

    if (type === 'session.created') {
      if (!['opening', 'active', 'finishing'].includes(this.state)) throw new Error()
      return
    }

    if (type === 'session.updated') {
      if (this.state === 'opening') {
        clearTimeout(this.deadline)
        this.state = 'active'
        this.started.resolve()
        this.startHeartbeat()
        return
      }
      if (!['active', 'finishing'].includes(this.state)) throw new Error()
      return
    }

    if (type === 'session.finished') {
      if (this.state !== 'finishing' || !this.stopSent) throw new Error()
      this.state = 'closed'
      this.cleanup()
      this.completed.resolve()
      this.socket.close()
      return
    }

    if (!['active', 'finishing'].includes(this.state)) throw new Error()

    const sentMs = Math.floor(this.sentSamples / 16)
    const itemId = message.item_id === undefined || message.item_id === null ? null : message.item_id
    if (itemId !== null && (typeof itemId !== 'string' || itemId.length === 0 || itemId.length > 160)) {
      throw new Error()
    }

    if (type === 'input_audio_buffer.speech_started') {
      if (message.audio_start_ms !== undefined && message.audio_start_ms !== null) {
        if (!Number.isSafeInteger(message.audio_start_ms) || message.audio_start_ms < 0 || message.audio_start_ms > sentMs + 100) {
          throw new Error()
        }
        const startMs = Math.max(this.lastCommittedMs, Math.min(message.audio_start_ms, sentMs))
        if (itemId !== null) this.recordRealtimeItem(itemId, { startMs })
        else this.unscopedSpeechStartMs = startMs
      }
      return
    }

    if (type === 'input_audio_buffer.speech_stopped') {
      if (message.audio_end_ms !== undefined && message.audio_end_ms !== null) {
        if (!Number.isSafeInteger(message.audio_end_ms) || message.audio_end_ms < 0 || message.audio_end_ms > sentMs + 100) {
          throw new Error()
        }
        const endMs = Math.max(this.lastCommittedMs, Math.min(message.audio_end_ms, sentMs))
        if (itemId !== null) this.recordRealtimeItem(itemId, { endMs })
        else this.unscopedSpeechEndMs = endMs
      }
      return
    }

    if (type === 'conversation.item.input_audio_transcription.text') {
      if (message.text !== undefined && (typeof message.text !== 'string' || message.text.length > 32768)) throw new Error()
      if (message.stash !== undefined && (typeof message.stash !== 'string' || message.stash.length > 32768)) throw new Error()
      const combined = `${typeof message.text === 'string' ? message.text : ''}${typeof message.stash === 'string' ? message.stash : ''}`
      if (combined.length > 32768) throw new Error()
      if (!combined.trim()) return
      if (itemId && this.completedItems.has(itemId)) return
      if (this.activeSentence && this.activeSentence.itemId && itemId && this.activeSentence.itemId !== itemId) {
        // Under server_vad, the next utterance can emit provisional text before
        // the prior utterance finishes finalization. Queue its latest preview
        // and promote it as soon as the active utterance completes.
        this.recordRealtimeItem(itemId, { pendingText: combined })
        if (!this.queuedPartialItemIds.includes(itemId)) {
          this.queuedPartialItemIds.push(itemId)
          while (this.queuedPartialItemIds.length > 64) this.queuedPartialItemIds.shift()
        }
        return
      }
      if (!this.activeSentence) {
        const item = itemId ? this.realtimeItems.get(itemId) : null
        const rawStart = item?.startMs ?? this.unscopedSpeechStartMs ?? this.lastCommittedMs
        const startMs = Math.max(this.lastCommittedMs, Math.min(rawStart, sentMs))
        const index = this.localSentenceIndex
        this.activeSentence = { index, itemId, beginMs: startMs, lastTimeMs: startMs }
        this.onResult({ kind: 'begin', index, beginMs: startMs, timeMs: startMs, text: '' })
      } else if (!this.activeSentence.itemId && itemId) {
        this.activeSentence.itemId = itemId
      }
      this.onResult({
        kind: 'partial',
        index: this.activeSentence.index,
        beginMs: this.activeSentence.beginMs,
        timeMs: null,
        text: combined
      })
      return
    }

    if (type === 'conversation.item.input_audio_transcription.completed') {
      if (typeof message.transcript !== 'string' || message.transcript.length > 32768) throw new Error()
      const transcript = message.transcript
      const digest = crypto.createHash('sha256').update(transcript).digest('hex')
      if (itemId && this.completedItems.has(itemId)) {
        if (this.completedItems.get(itemId) !== digest) throw new Error()
        return
      }
      if (this.activeSentence && this.activeSentence.itemId && itemId && this.activeSentence.itemId !== itemId) {
        throw new Error()
      }
      const item = itemId ? this.realtimeItems.get(itemId) : null
      if (itemId) {
        this.realtimeItems.delete(itemId)
        this.removeQueuedPartial(itemId)
      }
      const index = this.activeSentence?.index ?? this.localSentenceIndex
      const rawStart = item?.startMs ?? this.activeSentence?.beginMs ?? this.unscopedSpeechStartMs ?? this.lastCommittedMs
      const startMs = Math.max(this.lastCommittedMs, Math.min(rawStart, sentMs))
      let fallbackEndMs = sentMs
      if (item?.endMs == null && this.unscopedSpeechEndMs == null) {
        for (const pending of this.realtimeItems.values()) {
          if (Number.isSafeInteger(pending?.startMs) && pending.startMs >= startMs) {
            fallbackEndMs = Math.min(fallbackEndMs, pending.startMs)
          }
        }
      }
      const rawEnd = item?.endMs ?? this.unscopedSpeechEndMs ?? fallbackEndMs
      const endMs = Math.max(startMs, Math.min(rawEnd, sentMs))
      if (!this.activeSentence) {
        this.onResult({ kind: 'begin', index, beginMs: startMs, timeMs: startMs, text: '' })
      }
      this.onResult({ kind: 'final', index, beginMs: startMs, timeMs: endMs, text: transcript })
      this.lastCommittedMs = endMs
      this.lastFinalDigest = digest
      this.lastCompletedItemId = itemId
      this.recordCompletedItem(itemId, digest)
      this.localSentenceIndex = index + 1
      this.activeSentence = null
      if (item?.startMs == null) this.unscopedSpeechStartMs = null
      if (item?.endMs == null) this.unscopedSpeechEndMs = null
      this.promoteQueuedPartial(sentMs)
      return
    }

    if (BENIGN_REALTIME_PREFIXES.some(prefix => type.startsWith(prefix))) {
      return
    }
    throw new Error()
  }

  writeAudio (audio) {
    if (this.state !== 'active') return Promise.reject(failure('DASHSCOPE_CONNECTION_CLOSED'))
    if (!(audio instanceof Uint8Array) || audio.byteLength === 0 || audio.byteLength > 3200 || audio.byteLength % 2 !== 0) {
      return Promise.reject(failure('DASHSCOPE_INVALID_AUDIO'))
    }
    const wireBytes = this.wireProtocol === 'realtime'
      ? (Math.ceil(audio.byteLength / 3) * 4 + 128)
      : audio.byteLength
    if (Math.max(this.outstanding, this.socket.bufferedAmount || 0) + wireBytes > 64000) {
      this.fail('DASHSCOPE_BUFFER_EXCEEDED')
      return Promise.reject(failure('DASHSCOPE_BUFFER_EXCEEDED'))
    }
    const copy = Buffer.from(audio)
    this.outstanding += wireBytes
    const done = deferred()
    const item = { done, copy, timer: null }
    this.writes.add(item)
    const send = async () => {
      if (!['active', 'finishing'].includes(this.state)) throw failure('DASHSCOPE_CONNECTION_CLOSED')
      const sendDeadline = Math.max(this.nextSendAt ?? this.now(), this.earliestSendAt ?? 0)
      const waitMs = Math.max(0, sendDeadline - this.now())
      if (waitMs) await new Promise(resolve => { item.wake = resolve; item.timer = this.setTimer(resolve, waitMs) })
      if (!['active', 'finishing'].includes(this.state)) throw failure('DASHSCOPE_CONNECTION_CLOSED')
      const frameDurationMs = copy.length / 32
      const sentAt = this.now()
      this.sentSamples += copy.length / 2
      await new Promise((resolve, reject) => {
        item.rejectSend = reject
        try {
          if (this.wireProtocol === 'realtime') {
            const payload = JSON.stringify({
              event_id: this.nextEventId(),
              type: 'input_audio_buffer.append',
              audio: copy.toString('base64')
            })
            this.socket.send(payload, error => error ? reject(failure('DASHSCOPE_CONNECTION_FAILED')) : resolve())
          } else {
            this.socket.send(copy, { binary: true }, error => error ? reject(failure('DASHSCOPE_CONNECTION_FAILED')) : resolve())
          }
        } catch {
          reject(failure('DASHSCOPE_CONNECTION_FAILED'))
        }
      })
      // Keep audio-time debt across delayed callbacks, but drain it at no
      // more than 1.25x real time. Idle input never accumulates burst credit.
      this.nextSendAt = (this.nextSendAt ?? sentAt) + frameDurationMs
      this.earliestSendAt = sentAt + frameDurationMs * 0.8
    }
    this.tail = this.tail
      .then(send)
      .then(
        () => done.resolve(),
        error => {
          done.reject(error)
          this.fail(error?.code || 'DASHSCOPE_CONNECTION_FAILED')
        }
      )
      .finally(() => {
        this.outstanding -= wireBytes
        copy.fill(0)
        this.writes.delete(item)
      })
    return done.promise
  }

  finishInput ({ signal } = {}) {
    if (this.completed) return this.completed.promise
    if (this.state !== 'active') return Promise.reject(failure('DASHSCOPE_CONNECTION_CLOSED'))
    this.completed = deferred()
    this.state = 'finishing'
    this.finishSignal = signal
    this.finishAbort = () => this.fail('DASHSCOPE_CANCELLED')
    signal?.addEventListener('abort', this.finishAbort, { once: true })
    if (signal?.aborted) {
      this.fail('DASHSCOPE_CANCELLED')
      return this.completed.promise
    }
    this.deadline = setTimeout(() => this.fail('DASHSCOPE_STOP_TIMEOUT'), this.timeoutMs)
    this.tail.then(() => {
      if (this.state === 'finishing') {
        this.stopSent = true
        if (this.wireProtocol === 'realtime') {
          this.sendJson({
            event_id: this.nextEventId(),
            type: 'session.finish'
          })
        } else {
          this.sendJson({
            header: { action: 'finish-task', task_id: this.taskId, streaming: 'duplex' },
            payload: { input: {} }
          })
        }
      }
    }).catch(() => this.fail('DASHSCOPE_CONNECTION_FAILED'))
    return this.completed.promise
  }

  cleanup () {
    clearTimeout(this.deadline)
    clearInterval(this.heartbeat)
    this.heartbeat = null
    this.deadline = null
    this.signal?.removeEventListener('abort', this.onAbort)
    this.finishSignal?.removeEventListener('abort', this.finishAbort)
    this.apiKey = null
  }

  fail (code) {
    if (['closed', 'failed'].includes(this.state)) return
    const previous = this.state
    this.state = 'failed'
    this.cleanup()
    const error = failure(code)
    this.started?.reject(error)
    this.completed?.reject(error)
    for (const item of this.writes) {
      this.clearTimer(item.timer)
      item.wake?.()
      item.rejectSend?.(error)
      item.done.reject(error)
    }
    try { this.socket?.terminate() } catch {}
    if (previous === 'active') {
      try { this.onFault(error) } catch { /* observer cannot break write cleanup */ }
    }
  }

  abort () {
    this.fail('DASHSCOPE_CANCELLED')
  }
}

module.exports = { DashScopeRealtimeProvider, ENDPOINT, REALTIME_ENDPOINT }
