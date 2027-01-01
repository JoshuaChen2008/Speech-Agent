'use strict'

const CLOUD_PROVIDERS = Object.freeze(['dashscope', 'nls'])
const DASHSCOPE_REGION = 'cn-beijing'
const DEFAULT_DASHSCOPE_MODEL = 'paraformer-realtime-v2'
const DASHSCOPE_MODEL_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const DASHSCOPE_PROTOCOLS = Object.freeze(['auto', 'inference', 'realtime'])
const DASHSCOPE_WIRE_PROTOCOLS = Object.freeze(['inference', 'realtime'])
const DASHSCOPE_INFERENCE_ENDPOINT = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference'
const DASHSCOPE_REALTIME_ENDPOINT = 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime'

// UI quick-pick presets only — NEVER used as a closed-set allowlist.
const DASHSCOPE_MODEL_PRESETS = Object.freeze([
  Object.freeze({
    id: 'paraformer-realtime-v2',
    label: 'paraformer-realtime-v2',
    summary: '中英双语通用 · /api-ws/v1/inference',
    protocol: 'inference'
  }),
  Object.freeze({
    id: 'fun-asr-realtime',
    label: 'fun-asr-realtime',
    summary: 'Fun-ASR 端到端多语种 · /api-ws/v1/inference',
    protocol: 'inference'
  }),
  Object.freeze({
    id: 'qwen-audio-3.1-asr-flash-streaming',
    label: 'qwen-audio-3.1-asr-flash-streaming',
    summary: 'Qwen-Audio 3.1 流式识别 · /api-ws/v1/inference',
    protocol: 'inference'
  }),
  Object.freeze({
    id: 'qwen3-asr-flash-realtime',
    label: 'qwen3-asr-flash-realtime',
    summary: 'Qwen3-ASR 实时事件流 · /api-ws/v1/realtime',
    protocol: 'realtime'
  })
])

const DASHSCOPE_MODELS = Object.freeze(DASHSCOPE_MODEL_PRESETS.map(preset => preset.id))
const DASHSCOPE_VOCABULARY_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/

const NLS_PARAMETERS = Object.freeze({
  format: 'pcm', sample_rate: 16000, enable_intermediate_result: true,
  enable_punctuation_prediction: true, enable_inverse_text_normalization: false,
  enable_words: false, disfluency: false, enable_semantic_sentence_detection: false,
  max_sentence_silence: 800
})

function isValidDashScopeModel (model) {
  return typeof model === 'string' && DASHSCOPE_MODEL_PATTERN.test(model)
}

function resolveDashScopeProtocol (model, protocol = 'auto') {
  if (!DASHSCOPE_PROTOCOLS.includes(protocol)) throw new TypeError('Invalid DashScope protocol')
  if (protocol !== 'auto') return protocol
  if (typeof model !== 'string') return 'inference'
  const lower = model.toLowerCase()
  // Qwen Realtime ASR models (e.g. qwen3-asr-flash-realtime, qwen3.1-asr-realtime)
  // use DashScope's OpenAI-compatible /api-ws/v1/realtime?model=... endpoint.
  if (/^qwen.*realtime/.test(lower)) return 'realtime'
  return 'inference'
}

function dashscopeEndpointFor (model, protocol = 'auto') {
  const wireProtocol = resolveDashScopeProtocol(model, protocol)
  if (wireProtocol === 'realtime') {
    const safeModel = isValidDashScopeModel(model) ? encodeURIComponent(model) : ''
    return safeModel ? `${DASHSCOPE_REALTIME_ENDPOINT}?model=${safeModel}` : DASHSCOPE_REALTIME_ENDPOINT
  }
  return DASHSCOPE_INFERENCE_ENDPOINT
}

function dashscopeParametersFor (model, vocabularyId = '', protocol = 'auto') {
  if (!isValidDashScopeModel(model)) throw new TypeError('Invalid DashScope model')
  if (typeof vocabularyId !== 'string' || (vocabularyId !== '' && !DASHSCOPE_VOCABULARY_ID_PATTERN.test(vocabularyId))) {
    throw new TypeError('Invalid DashScope vocabulary id')
  }
  const wireProtocol = resolveDashScopeProtocol(model, protocol)
  if (wireProtocol === 'realtime') {
    return Object.freeze({
      protocol: 'realtime',
      input_audio_format: 'pcm',
      sample_rate: 16000,
      turn_detection_type: 'server_vad'
    })
  }
  const forcedInference = resolveDashScopeProtocol(model, 'auto') !== 'inference'
  if (model === 'paraformer-realtime-v2') {
    return Object.freeze({
      format: 'pcm',
      sample_rate: 16000,
      language_hints: Object.freeze(['zh', 'en']),
      punctuation_prediction_enabled: true,
      inverse_text_normalization_enabled: true,
      semantic_punctuation_enabled: true,
      disfluency_removal_enabled: false,
      heartbeat: true,
      ...(vocabularyId ? { vocabulary_id: vocabularyId } : {})
    })
  }
  return Object.freeze({
    ...(forcedInference ? { protocol: 'inference' } : {}),
    format: 'pcm',
    sample_rate: 16000,
    heartbeat: true,
    ...(vocabularyId ? { vocabulary_id: vocabularyId } : {})
  })
}

const RECOGNITION_ERROR_CODES = Object.freeze([
  'NLS_AUTH_FAILED', 'NLS_PROJECT_INVALID', 'NLS_CONNECTION_FAILED', 'NLS_CONNECTION_CLOSED',
  'NLS_SERVICE_FAILED', 'NLS_INVALID_RESPONSE', 'NLS_HEARTBEAT_TIMEOUT', 'NLS_START_TIMEOUT',
  'NLS_STOP_TIMEOUT', 'NLS_INVALID_AUDIO', 'NLS_BUFFER_EXCEEDED', 'NLS_CANCELLED', 'NLS_SEGMENT_TIMEOUT',
  'DASHSCOPE_AUTH_FAILED', 'DASHSCOPE_MODEL_INVALID', 'DASHSCOPE_QUOTA_EXCEEDED',
  'DASHSCOPE_CONNECTION_FAILED', 'DASHSCOPE_CONNECTION_CLOSED', 'DASHSCOPE_SERVICE_FAILED',
  'DASHSCOPE_INVALID_RESPONSE', 'DASHSCOPE_HEARTBEAT_TIMEOUT', 'DASHSCOPE_START_TIMEOUT',
  'DASHSCOPE_STOP_TIMEOUT', 'DASHSCOPE_INVALID_AUDIO', 'DASHSCOPE_BUFFER_EXCEEDED', 'DASHSCOPE_CANCELLED',
  'DASHSCOPE_CONFIGURATION_REQUIRED',
  'RECOGNITION_BUFFER_LIMIT', 'RECOGNITION_AUDIO_GAP', 'RECOGNITION_FALLBACK_FAILED'
])

function exact (value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw new TypeError('Invalid recognition data')
  }
}

function sameParameterValue (actual, expected) {
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length && expected.every((item, index) => actual[index] === item)
  }
  return actual === expected
}

function assertRecognitionBinding (value, historical = false) {
  exact(value, ['strategy', 'provider', 'region', 'configRevision', 'projectRef', 'modelLabel', 'parameters'])
  if (!Number.isSafeInteger(value.configRevision) || value.configRevision < 0 ||
      typeof value.modelLabel !== 'string' || value.modelLabel.length > 160) throw new TypeError('Invalid recognition binding')
  if (value.strategy === 'local-only') {
    if (value.provider !== 'local' || value.region !== null || value.projectRef !== null || value.parameters !== null || value.modelLabel !== '') {
      throw new TypeError('Invalid local recognition binding')
    }
  } else if (value.strategy === 'cloud-primary') {
    if (value.provider === 'nls') {
      if (value.region !== 'cn-shanghai' ||
          typeof value.projectRef !== 'string' || !/^[a-f0-9]{64}$/.test(value.projectRef)) {
        throw new TypeError('Invalid cloud recognition binding')
      }
      exact(value.parameters, Object.keys(NLS_PARAMETERS))
      if (Object.keys(NLS_PARAMETERS).some(key => value.parameters[key] !== NLS_PARAMETERS[key])) {
        throw new TypeError('Invalid recognition parameters')
      }
    } else if (value.provider === 'dashscope') {
      if (value.region !== DASHSCOPE_REGION || value.projectRef !== null || !isValidDashScopeModel(value.modelLabel)) {
        throw new TypeError('Invalid cloud recognition binding')
      }
      if (!value.parameters || typeof value.parameters !== 'object' || Array.isArray(value.parameters)) {
        throw new TypeError('Invalid recognition parameters')
      }
      const explicitProtocol = value.parameters.protocol
      if (explicitProtocol !== undefined && !DASHSCOPE_WIRE_PROTOCOLS.includes(explicitProtocol)) {
        throw new TypeError('Invalid recognition parameters')
      }
      if (explicitProtocol === 'realtime') {
        const expected = dashscopeParametersFor(value.modelLabel, '', 'realtime')
        exact(value.parameters, Object.keys(expected))
        if (Object.keys(expected).some(key => !sameParameterValue(value.parameters[key], expected[key]))) {
          throw new TypeError('Invalid recognition parameters')
        }
      } else {
        let vocabularyId = ''
        if (Object.hasOwn(value.parameters, 'vocabulary_id')) {
          if (typeof value.parameters.vocabulary_id !== 'string' || !DASHSCOPE_VOCABULARY_ID_PATTERN.test(value.parameters.vocabulary_id)) {
            throw new TypeError('Invalid recognition parameters')
          }
          vocabularyId = value.parameters.vocabulary_id
        }
        let expected = dashscopeParametersFor(value.modelLabel, vocabularyId, 'inference')
        // Early Fun-ASR records carried a Paraformer-only option. Accept that
        // exact snapshot on read without enabling it for new sessions.
        if (historical && value.modelLabel === 'fun-asr-realtime' && value.parameters.semantic_punctuation_enabled === true) {
          expected = { ...expected, semantic_punctuation_enabled: true }
        }
        // Historical inference records written before a model family joined
        // auto-realtime detection may omit the internal protocol discriminator.
        if (historical && explicitProtocol === undefined && Object.hasOwn(expected, 'protocol')) {
          const { protocol: _omitted, ...withoutProtocol } = expected
          expected = withoutProtocol
        }
        exact(value.parameters, Object.keys(expected))
        if (Object.keys(expected).some(key => !sameParameterValue(value.parameters[key], expected[key]))) {
          throw new TypeError('Invalid recognition parameters')
        }
      }
    } else {
      throw new TypeError('Invalid cloud recognition binding')
    }
  } else throw new TypeError('Invalid recognition strategy')
  return value
}

function assertRecognitionStatus (value) {
  exact(value, ['sessionId', 'actualProvider', 'fallbackCode', 'fallbackAtMs', 'faultCode', 'faultAtMs'])
  if (typeof value.sessionId !== 'string' || value.sessionId.length < 1 || value.sessionId.length > 160 ||
      !['local', ...CLOUD_PROVIDERS].includes(value.actualProvider)) throw new TypeError('Invalid recognition status')
  for (const prefix of ['fallback', 'fault']) {
    const code = value[`${prefix}Code`]
    const at = value[`${prefix}AtMs`]
    if (code === null ? at !== null : !RECOGNITION_ERROR_CODES.includes(code) || !Number.isSafeInteger(at) || at < 0) {
      throw new TypeError('Invalid recognition failure')
    }
  }
  if (value.fallbackCode !== null && value.actualProvider !== 'local') throw new TypeError('Invalid recognition fallback')
  return value
}

function unknownRecognition () {
  return { resultStatus: 'not_recorded', binding: null, actualProvider: null,
    fallbackCode: null, fallbackAtMs: null, faultCode: null, faultAtMs: null }
}

function assertRecognitionProgress (value) {
  exact(value, ['sessionId', 'phase'])
  if (typeof value.sessionId !== 'string' || value.sessionId.length < 1 || value.sessionId.length > 160 ||
      !['loading', 'replaying', 'local'].includes(value.phase)) throw new TypeError('Invalid local fallback progress')
  return value
}

function assertRecognitionMetadata (value) {
  exact(value, ['resultStatus', 'binding', 'actualProvider', 'fallbackCode', 'fallbackAtMs', 'faultCode', 'faultAtMs'])
  if (value.resultStatus === 'not_recorded') {
    if (Object.keys(value).some(key => key !== 'resultStatus' && value[key] !== null)) throw new TypeError('Invalid unknown recognition')
  } else if (value.resultStatus === 'known') {
    assertRecognitionBinding(value.binding, true)
    const { resultStatus, binding, ...status } = value
    assertRecognitionStatus({ sessionId: 'metadata', ...status })
    if (binding.provider === 'local' && (status.actualProvider !== 'local' || status.fallbackCode !== null)) {
      throw new TypeError('Invalid local recognition status')
    }
    if (CLOUD_PROVIDERS.includes(binding.provider)) {
      if (status.fallbackCode === null && status.actualProvider !== binding.provider) {
        throw new TypeError('Invalid cloud recognition status')
      }
      if (status.fallbackCode !== null && status.actualProvider !== 'local') {
        throw new TypeError('Invalid cloud recognition status')
      }
    }
  } else throw new TypeError('Invalid recognition result status')
  return value
}

module.exports = {
  CLOUD_PROVIDERS,
  DASHSCOPE_INFERENCE_ENDPOINT,
  DASHSCOPE_MODELS,
  DASHSCOPE_MODEL_PATTERN,
  DASHSCOPE_MODEL_PRESETS,
  DASHSCOPE_PROTOCOLS,
  DASHSCOPE_REALTIME_ENDPOINT,
  DASHSCOPE_REGION,
  DASHSCOPE_VOCABULARY_ID_PATTERN,
  DASHSCOPE_WIRE_PROTOCOLS,
  DEFAULT_DASHSCOPE_MODEL,
  NLS_PARAMETERS,
  RECOGNITION_ERROR_CODES,
  dashscopeEndpointFor,
  dashscopeParametersFor,
  isValidDashScopeModel,
  resolveDashScopeProtocol,
  assertRecognitionBinding,
  assertRecognitionStatus,
  assertRecognitionMetadata,
  assertRecognitionProgress,
  unknownRecognition
}
