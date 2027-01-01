'use strict'

const DEVICE_KINDS = Object.freeze(['loopback', 'mic'])
const AUDIO_ERRORS = Object.freeze({
  AUDIO_NATIVE_UNAVAILABLE: '音频采集模块暂不可用，请检查应用安装。',
  AUDIO_PERMISSION_DENIED: '无法访问音频设备，请检查 Windows 隐私设置。',
  AUDIO_DEVICE_NOT_FOUND: '所选音频设备不可用，请重新选择或跟随系统默认设备。',
  AUDIO_DEVICE_BUSY: '音频设备正被占用，请关闭占用该设备的应用或选择其他设备。',
  AUDIO_DEVICE_DISCONNECTED: '音频设备已断开或禁用，请重新连接或选择其他设备。',
  AUDIO_CAPTURE_FAILED: '音频采集已中断，请检查音频设备。',
  AUDIO_ENUMERATION_FAILED: '无法读取音频设备，请刷新设备列表。',
  AUDIO_TARGET_UNSUPPORTED: '当前不支持此采集目标。',
  AUDIO_TARGET_INVALID: '音频设备选择无效。'
})

const AUDIO_SILENCE_NOTICE = Object.freeze({
  code: 'AUDIO_SILENT',
  message: '未检测到声音，请检查所选音频设备或音量。',
  nextAction: 'open-settings'
})

/* loopback 是纯数字混音回采（静默底噪约 1 LSB ≈ 3e-5），Windows 低系统音量（2%–5%）下
   正常人声常落到 0.0003–0.0015 RMS；mic 是物理模拟前级，保留更高门限以识别未说话/误选设备。 */
const AUDIO_ACTIVITY_THRESHOLDS = Object.freeze({
  loopback: Object.freeze({ rms: 0.00025, peak: 0.0008 }),
  mic: Object.freeze({ rms: 0.0015, peak: 0.004 })
})

function hasAudioActivity (sourceId, rms, peak) {
  const threshold = AUDIO_ACTIVITY_THRESHOLDS[sourceId] || AUDIO_ACTIVITY_THRESHOLDS.mic
  const safeRms = Number.isFinite(rms) ? rms : 0
  const safePeak = Number.isFinite(peak) ? peak : 0
  return safeRms >= threshold.rms || safePeak >= threshold.peak
}

function isEndpointId (value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 2048 && !/[\u0000-\u001f]/u.test(value)
}

function endpointPreference (value = null) {
  if (value !== null && !isEndpointId(value)) throw audioError('AUDIO_TARGET_INVALID')
  return value
}

function assertDeviceSelection (value) {
  if (!value || !DEVICE_KINDS.includes(value.kind) || !Object.hasOwn(value, 'endpointId') ||
      Object.keys(value).some(key => key !== 'kind' && key !== 'endpointId')) throw audioError('AUDIO_TARGET_INVALID')
  return { kind: value.kind, endpointId: endpointPreference(value.endpointId) }
}

function captureTarget (kind, endpointId = null) {
  const selection = assertDeviceSelection({ kind, endpointId })
  return endpointId === null ? { mode: 'default-endpoint', kind } : { mode: 'endpoint', ...selection }
}

function captureTargetsForSources (sourceIds, preferences = {}) {
  if (!Array.isArray(sourceIds) || sourceIds.length === 0) throw audioError('AUDIO_TARGET_INVALID')
  return sourceIds.map((kind) => {
    if (kind === 'loopback') return captureTarget('loopback', preferences.loopbackDeviceId ?? null)
    if (kind === 'mic') return captureTarget('mic', preferences.micDeviceId ?? null)
    throw audioError('AUDIO_TARGET_INVALID')
  })
}

/**
 * Endpoint targets shipped in this batch. A future process-loopback branch
 * can carry kind:'loopback', targetPid and includeProcessTree in this envelope.
 */
function assertCaptureTarget (value) {
  if (value?.mode === 'process-loopback') throw audioError('AUDIO_TARGET_UNSUPPORTED')
  if (value?.mode === 'default-endpoint' && !Object.hasOwn(value, 'endpointId') &&
      Object.keys(value).length === 2) return captureTarget(value.kind)
  if (value?.mode === 'endpoint' && isEndpointId(value.endpointId) &&
      Object.keys(value).length === 3) return captureTarget(value.kind, value.endpointId)
  throw audioError('AUDIO_TARGET_INVALID')
}

function assertCaptureTargets (targets) {
  if (!Array.isArray(targets) || targets.length === 0 || targets.length > DEVICE_KINDS.length) {
    throw audioError('AUDIO_TARGET_INVALID')
  }
  const seen = new Set()
  return targets.map((target) => {
    const valid = assertCaptureTarget(target)
    if (seen.has(valid.kind)) throw audioError('AUDIO_TARGET_INVALID')
    seen.add(valid.kind)
    return valid
  })
}

function assertAudioDeviceSelectRequest (value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw audioError('AUDIO_TARGET_INVALID')
  for (const key of Object.keys(value)) {
    if (key !== 'kind' && key !== 'endpointId' && key !== 'expectedSessionId') {
      throw audioError('AUDIO_TARGET_INVALID')
    }
  }
  const { kind, endpointId } = assertDeviceSelection({
    kind: value.kind,
    endpointId: Object.hasOwn(value, 'endpointId') ? value.endpointId : null
  })
  const expectedSessionId = value.expectedSessionId ?? null
  if (expectedSessionId !== null && (typeof expectedSessionId !== 'string' || expectedSessionId.length === 0)) {
    throw audioError('AUDIO_TARGET_INVALID')
  }
  return { kind, endpointId, expectedSessionId }
}

function audioFault (code) {
  if (!Object.hasOwn(AUDIO_ERRORS, code)) return null
  return { scope: 'audio', code, message: AUDIO_ERRORS[code], recoverable: true, nextAction: 'open-settings' }
}

function audioError (code) {
  const fault = audioFault(code) || audioFault('AUDIO_CAPTURE_FAILED')
  return Object.assign(new Error(fault.code), { code: fault.code })
}

module.exports = {
  AUDIO_ACTIVITY_THRESHOLDS,
  AUDIO_ERRORS,
  AUDIO_SILENCE_NOTICE,
  DEVICE_KINDS,
  assertAudioDeviceSelectRequest,
  assertCaptureTarget,
  assertCaptureTargets,
  assertDeviceSelection,
  audioError,
  audioFault,
  captureTarget,
  captureTargetsForSources,
  endpointPreference,
  hasAudioActivity,
  isEndpointId
}
