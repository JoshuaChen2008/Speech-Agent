'use strict'

// @ts-check

/* 产品监听模式的唯一语义来源。支持 mic / loopback 单路模式与 dual 双路模式。 */

const AUDIO_SOURCE_IDS = Object.freeze(['mic', 'loopback'])
const ONBOARDING_PRESETS = Object.freeze(['meeting', 'dictation', 'dual'])
const SOURCE_BY_PRESET = Object.freeze({
  meeting: 'loopback',
  dictation: 'mic',
  dual: 'dual'
})

function sourceFlagsForPreset (preset) {
  if (!ONBOARDING_PRESETS.includes(preset)) {
    throw new TypeError(`unknown onboarding preset: ${String(preset)}`)
  }
  if (preset === 'dual') return { mic: true, loopback: true }
  const sourceId = SOURCE_BY_PRESET[preset]
  return { mic: sourceId === 'mic', loopback: sourceId === 'loopback' }
}

function assertListeningConfiguration (configuration, label = 'configuration') {
  if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration)) {
    throw new TypeError(`${label} is required`)
  }
  if (typeof configuration.onboardingCompleted !== 'boolean') {
    throw new TypeError(`${label}.onboardingCompleted must be a boolean`)
  }
  if (configuration.onboardingPreset !== null &&
      !ONBOARDING_PRESETS.includes(configuration.onboardingPreset)) {
    throw new TypeError(`${label}.onboardingPreset is invalid`)
  }
  if (typeof configuration.mic !== 'boolean' || typeof configuration.loopback !== 'boolean') {
    throw new TypeError(`${label} capture flags must be booleans`)
  }

  if (!configuration.onboardingCompleted) {
    if (configuration.onboardingPreset !== null || configuration.mic || configuration.loopback) {
      throw new TypeError(`${label} must select no source before onboarding`)
    }
  } else {
    if (configuration.onboardingPreset === null) {
      throw new TypeError(`${label} onboarding fields are inconsistent`)
    }
    const expected = sourceFlagsForPreset(configuration.onboardingPreset)
    if (configuration.mic !== expected.mic || configuration.loopback !== expected.loopback) {
      throw new TypeError(
        configuration.onboardingPreset === 'dual'
          ? `${label} must select both sources matching its preset`
          : `${label} must select exactly one source matching its preset`
      )
    }
  }

  return configuration
}

function selectedSourceIds (configuration) {
  assertListeningConfiguration(configuration)
  if (!configuration.onboardingCompleted) return []
  if (configuration.onboardingPreset === 'dual') return ['loopback', 'mic']
  return [SOURCE_BY_PRESET[configuration.onboardingPreset]]
}

function assertSourceIds (sourceIds, label = 'sourceIds') {
  if (!Array.isArray(sourceIds) || sourceIds.length === 0 || sourceIds.length > AUDIO_SOURCE_IDS.length) {
    throw new TypeError(`${label} must contain 1 or 2 unique sourceIds`)
  }
  const seen = new Set()
  for (const sourceId of sourceIds) {
    if (!AUDIO_SOURCE_IDS.includes(sourceId)) {
      throw new TypeError(`unknown sourceId: ${String(sourceId)}`)
    }
    if (seen.has(sourceId)) {
      throw new TypeError(`${label} must not contain duplicate sourceId: ${sourceId}`)
    }
    seen.add(sourceId)
  }
  return sourceIds
}

function assertSingleSourceIds (sourceIds, label = 'sourceIds') {
  if (!Array.isArray(sourceIds) || sourceIds.length !== 1) {
    throw new TypeError(`${label} must contain exactly one sourceId`)
  }
  if (!AUDIO_SOURCE_IDS.includes(sourceIds[0])) {
    throw new TypeError(`unknown sourceId: ${String(sourceIds[0])}`)
  }
  return sourceIds
}

module.exports = {
  AUDIO_SOURCE_IDS,
  ONBOARDING_PRESETS,
  SOURCE_BY_PRESET,
  assertListeningConfiguration,
  assertSingleSourceIds,
  assertSourceIds,
  selectedSourceIds,
  sourceFlagsForPreset
}
