'use strict'

const CLOUD_PROVIDERS = Object.freeze(['dashscope', 'nls'])
const DASHSCOPE_REGION = 'cn-beijing'
const DASHSCOPE_MODELS = Object.freeze(['paraformer-realtime-v2', 'fun-asr-realtime'])
const DASHSCOPE_VOCABULARY_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/

const NLS_PARAMETERS = Object.freeze({
  format: 'pcm', sample_rate: 16000, enable_intermediate_result: true,
  enable_punctuation_prediction: true, enable_inverse_text_normalization: false,
  enable_words: false, disfluency: false, enable_semantic_sentence_detection: false,
  max_sentence_silence: 800
})

function dashscopeParametersFor (model, vocabularyId = '') {
  if (!DASHSCOPE_MODELS.includes(model)) throw new TypeError('Invalid DashScope model')
  if (typeof vocabularyId !== 'string' || (vocabularyId !== '' && !DASHSCOPE_VOCABULARY_ID_PATTERN.test(vocabularyId))) {
    throw new TypeError('Invalid DashScope vocabulary id')
  }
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
      if (value.region !== DASHSCOPE_REGION || value.projectRef !== null || !DASHSCOPE_MODELS.includes(value.modelLabel)) {
        throw new TypeError('Invalid cloud recognition binding')
      }
      if (!value.parameters || typeof value.parameters !== 'object' || Array.isArray(value.parameters)) {
        throw new TypeError('Invalid recognition parameters')
      }
      let vocabularyId = ''
      if (Object.hasOwn(value.parameters, 'vocabulary_id')) {
        if (typeof value.parameters.vocabulary_id !== 'string' || !DASHSCOPE_VOCABULARY_ID_PATTERN.test(value.parameters.vocabulary_id)) {
          throw new TypeError('Invalid recognition parameters')
        }
        vocabularyId = value.parameters.vocabulary_id
      }
      let expected = dashscopeParametersFor(value.modelLabel, vocabularyId)
      // Early Fun-ASR records carried a Paraformer-only option. Accept that
      // exact snapshot on read without enabling it for new sessions.
      if (historical && value.modelLabel === 'fun-asr-realtime' && value.parameters.semantic_punctuation_enabled === true) {
        expected = { ...expected, semantic_punctuation_enabled: true }
      }
      exact(value.parameters, Object.keys(expected))
      if (Object.keys(expected).some(key => !sameParameterValue(value.parameters[key], expected[key]))) {
        throw new TypeError('Invalid recognition parameters')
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
  DASHSCOPE_MODELS,
  DASHSCOPE_REGION,
  DASHSCOPE_VOCABULARY_ID_PATTERN,
  NLS_PARAMETERS,
  RECOGNITION_ERROR_CODES,
  dashscopeParametersFor,
  assertRecognitionBinding,
  assertRecognitionStatus,
  assertRecognitionMetadata,
  assertRecognitionProgress,
  unknownRecognition
}
