'use strict'

const { isEndpointId } = require('../../contracts/audio-devices')

// @ts-check

const fs = require('node:fs')
const path = require('node:path')
const { DEFAULT_CAPTION_LOCK_SHORTCUT, canonicalShortcut, isCaptionLockShortcut } = require('../../contracts/caption-lock-shortcut')
const {
  ONBOARDING_PRESETS,
  assertListeningConfiguration,
  sourceFlagsForPreset
} = require('../../contracts')

const CONFIG_SCHEMA_VERSION = 2
const LEGACY_CONFIG_SCHEMA_VERSION = 1
const WINDOW_GEOMETRY_REVISION = 1

const AGENT_CONFIG_KEYS = Object.freeze([
  'agentEnabled',
  'automaticProcessingSince',
  'memoryEnabled',
  'memoryProcessingSince',
  'cloudDisclosureAccepted',
  'agentSettingsRevision',
  'summaryUseMemory'
])

const AGENT_SETTINGS_UPDATE_KEYS = Object.freeze([
  'expectedRevision',
  'agentEnabled',
  'memoryEnabled',
  'cloudDisclosureAccepted'
])

const SUMMARY_SETTINGS_UPDATE_KEYS = Object.freeze(['expectedRevision', 'summaryUseMemory'])

const DEFAULT_CONFIG = Object.freeze({
  schemaVersion: CONFIG_SCHEMA_VERSION,
  onboardingCompleted: false,
  onboardingPreset: null,
  fontSize: 30,
  opacity: 0.86,
  toolbarOpacity: 0.82,
  barColor: null,
  // null = 跟随 tokens.css 的默认白（与主题无关，见 tokens.css §3）
  captionTextColor: null,
  radius: 10,
  captionWidth: 920,
  captionHeight: 190,
  theme: 'auto',
  captionLockShortcutEnabled: true,
  captionLockShortcut: DEFAULT_CAPTION_LOCK_SHORTCUT,
  bilingual: true,
  maxLines: 4,
  // Global, source-independent choice read once when a future session starts.
  refinementEnabled: false,
  // Agent settings are product facts. Provider configuration and credentials
  // deliberately do not belong to this persisted config.
  agentEnabled: false,
  automaticProcessingSince: null,
  memoryEnabled: true,
  memoryProcessingSince: null,
  cloudDisclosureAccepted: false,
  agentSettingsRevision: 0,
  // Summary memory reference is independent from automatic memory processing.
  // Missing values in existing v2 configs migrate to the safe product default.
  summaryUseMemory: true,
  // Gate 0D: fresh installs select neither source until the user chooses a preset.
  loopbackDeviceId: null,
  micDeviceId: null,
  mic: false,
  loopback: false,
  latency: 480
})

const FIELD_RULES = Object.freeze({
  schemaVersion: (value) => Number.isInteger(value) && value === CONFIG_SCHEMA_VERSION,
  onboardingCompleted: (value) => typeof value === 'boolean',
  onboardingPreset: (value) => value === null || ONBOARDING_PRESETS.includes(value),
  fontSize: (value) => [24, 30, 38].includes(value),
  opacity: (value) => isFiniteRange(value, 0, 1),
  toolbarOpacity: (value) => isFiniteRange(value, 0, 1),
  barColor: (value) => value === null || (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)),
  captionTextColor: (value) => value === null || (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)),
  radius: (value) => isIntegerRange(value, 6, 16),
  captionWidth: (value) => isIntegerRange(value, 480, 1600),
  captionHeight: (value) => isIntegerRange(value, 140, 420),
  theme: (value) => ['light', 'auto', 'dark'].includes(value),
  captionLockShortcutEnabled: (value) => typeof value === 'boolean',
  captionLockShortcut: isCaptionLockShortcut,
  bilingual: (value) => typeof value === 'boolean',
  maxLines: (value) => isIntegerRange(value, 1, 6),
  refinementEnabled: (value) => typeof value === 'boolean',
  agentEnabled: (value) => typeof value === 'boolean',
  automaticProcessingSince: isOptionalTimestamp,
  memoryEnabled: (value) => typeof value === 'boolean',
  memoryProcessingSince: isOptionalTimestamp,
  cloudDisclosureAccepted: (value) => typeof value === 'boolean',
  agentSettingsRevision: (value) => Number.isSafeInteger(value) && value >= 0,
  summaryUseMemory: (value) => typeof value === 'boolean',
  loopbackDeviceId: (value) => value === null || isEndpointId(value),
  micDeviceId: (value) => value === null || isEndpointId(value),
  mic: (value) => typeof value === 'boolean',
  loopback: (value) => typeof value === 'boolean',
  latency: (value) => [160, 480, 960].includes(value)
})

const CONFIG_PATCH_KEYS = Object.freeze(
  Object.keys(DEFAULT_CONFIG).filter((key) => key !== 'schemaVersion' && !AGENT_CONFIG_KEYS.includes(key))
)

const SUBTITLE_CONFIG_KEYS = CONFIG_PATCH_KEYS

function isFiniteRange (value, min, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

function isIntegerRange (value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max
}

function isOptionalTimestamp (value) {
  return value === null || (Number.isSafeInteger(value) && value >= 0)
}

function cloneConfig (value) {
  return { ...value, captionLockShortcut: [...value.captionLockShortcut] }
}

function assertRecord (value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`)
  }
}

function assertExactKeys (value, keys, label) {
  assertRecord(value, label)
  const actual = Reflect.ownKeys(value)
  const expected = [...keys].sort()
  if (actual.some((key) => typeof key !== 'string')) {
    throw new TypeError(`${label} must contain exactly ${expected.join(', ')}`)
  }
  actual.sort()
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new TypeError(`${label} must contain exactly ${expected.join(', ')}`)
  }
}

function assertField (key, value, label = 'config') {
  const rule = FIELD_RULES[key]
  if (!rule) throw new TypeError(`${label}.${key} is not allowed`)
  if (!rule(value)) throw new TypeError(`${label}.${key} has an invalid value`)
}

/** Validate a renderer/application patch without silently accepting unknown keys. */
function validateConfigPatch (patch, label = 'config patch') {
  assertRecord(patch, label)
  for (const key of Reflect.ownKeys(patch)) {
    if (typeof key !== 'string') throw new TypeError(`${label} contains a non-string key`)
    if (!CONFIG_PATCH_KEYS.includes(key)) throw new TypeError(`${label}.${key} is not allowed`)
    assertField(key, patch[key], label)
  }
  return patch
}

function hasValidAgentSettings (input) {
  const coreKeys = AGENT_CONFIG_KEYS.filter((key) => key !== 'summaryUseMemory')
  if (input.schemaVersion !== CONFIG_SCHEMA_VERSION ||
      !coreKeys.every((key) => Object.hasOwn(input, key)) ||
      !coreKeys.every((key) => FIELD_RULES[key](input[key]))) {
    return false
  }
  return (input.automaticProcessingSince !== null) === input.agentEnabled &&
    (input.memoryProcessingSince !== null) === (input.agentEnabled && input.memoryEnabled)
}

/**
 * Load legacy flat configs field-by-field. Invalid and unknown persisted values
 * fail closed to the current default instead of poisoning BrowserWindow options.
 */
function migrateConfig (input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return cloneConfig(DEFAULT_CONFIG)
  }

  const migrated = cloneConfig(DEFAULT_CONFIG)
  for (const key of SUBTITLE_CONFIG_KEYS) {
    if (!Object.hasOwn(input, key)) continue
    const value = input[key]
    if (FIELD_RULES[key](value)) migrated[key] = value
  }
  if ((Object.hasOwn(input, 'captionLockShortcut') && !isCaptionLockShortcut(input.captionLockShortcut)) ||
      (Object.hasOwn(input, 'captionLockShortcutEnabled') && typeof input.captionLockShortcutEnabled !== 'boolean')) {
    migrated.captionLockShortcutEnabled = false
  }
  migrated.captionLockShortcut = canonicalShortcut(migrated.captionLockShortcut)

  // The unmarked 1373 x 168 pair is the one persisted shape known to trigger
  // a mixed-DPI Win32/Electron content-size feedback loop. Normalize it once;
  // the private revision marker makes the same dimensions a valid explicit
  // user choice after migration.
  if (input.windowGeometryRevision !== WINDOW_GEOMETRY_REVISION &&
      migrated.captionWidth === 1373 && migrated.captionHeight === 168) {
    migrated.captionWidth = DEFAULT_CONFIG.captionWidth
    migrated.captionHeight = DEFAULT_CONFIG.captionHeight
  }

  if (hasValidAgentSettings(input)) {
    for (const key of AGENT_CONFIG_KEYS) {
      if (key === 'summaryUseMemory') continue
      migrated[key] = input[key]
    }
  }
  if (Object.hasOwn(input, 'summaryUseMemory') && FIELD_RULES.summaryUseMemory(input.summaryUseMemory)) {
    migrated.summaryUseMemory = input.summaryUseMemory
  }

  // Only a supported versioned, internally consistent completed choice may
  // retain capture sources. Unversioned, incomplete, and partially corrupted
  // configs fail closed: the user must choose again before a source is enabled.
  const hasCompletedPreset =
    [LEGACY_CONFIG_SCHEMA_VERSION, CONFIG_SCHEMA_VERSION].includes(input.schemaVersion) &&
    migrated.onboardingCompleted === true &&
    ONBOARDING_PRESETS.includes(migrated.onboardingPreset)
  if (!hasCompletedPreset) {
    migrated.onboardingCompleted = false
    migrated.onboardingPreset = null
    migrated.mic = false
    migrated.loopback = false
  } else {
    /* preset 是持久化选择的权威表达。旧版本允许两个独立开关，加载时将
       当前 schema 的有效 preset 归一化成单路 XOR，避免脏配置继续双路。 */
    Object.assign(migrated, sourceFlagsForPreset(migrated.onboardingPreset))
  }

  return migrated
}

class ConfigStoreError extends Error {
  constructor (code) {
    super(code)
    this.name = 'ConfigStoreError'
    this.code = code
  }
}

class ConfigStore {
  constructor (filePath, options = {}) {
    if (typeof filePath !== 'string' || filePath.length === 0) {
      throw new TypeError('filePath must be a non-empty string')
    }
    this.filePath = filePath
    this.fs = options.fs || fs
    this.now = options.now || Date.now
    if (typeof this.now !== 'function') throw new TypeError('options.now must be a function')
    this.state = cloneConfig(DEFAULT_CONFIG)
    this.windowGeometryRevision = WINDOW_GEOMETRY_REVISION
  }

  load () {
    let parsed
    try {
      parsed = JSON.parse(this.fs.readFileSync(this.filePath, 'utf8'))
    } catch {
      this.state = cloneConfig(DEFAULT_CONFIG)
      return this.get()
    }
    this.state = migrateConfig(parsed)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) &&
        (parsed.schemaVersion === LEGACY_CONFIG_SCHEMA_VERSION ||
         parsed.windowGeometryRevision !== WINDOW_GEOMETRY_REVISION ||
         !Object.hasOwn(parsed, 'summaryUseMemory') ||
         !FIELD_RULES.summaryUseMemory(parsed.summaryUseMemory))) {
      try {
        this.persist(this.state)
      } catch {
        // A migration write failure must not prevent the independent subtitle
        // system from using the validated in-memory configuration. The next
        // explicit update retries the same atomic replacement path.
      }
    }
    return this.get()
  }

  get () {
    return cloneConfig(this.state)
  }

  update (patch) {
    validateConfigPatch(patch)
    const next = cloneConfig({ ...this.state, ...patch, schemaVersion: CONFIG_SCHEMA_VERSION })
    next.captionLockShortcut = canonicalShortcut(next.captionLockShortcut)
    assertListeningConfiguration(next, 'config patch')
    this.persist(next)
    this.state = next
    return this.get()
  }

  updateAgentSettings (request) {
    const label = 'agent settings update'
    assertExactKeys(request, AGENT_SETTINGS_UPDATE_KEYS, label)
    if (!Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 0) {
      throw new TypeError(`${label}.expectedRevision has an invalid value`)
    }
    for (const key of ['agentEnabled', 'memoryEnabled', 'cloudDisclosureAccepted']) {
      if (typeof request[key] !== 'boolean') throw new TypeError(`${label}.${key} has an invalid value`)
    }
    if (request.expectedRevision !== this.state.agentSettingsRevision) {
      throw new ConfigStoreError('SETTINGS_REVISION_CONFLICT')
    }

    const nextRevision = this.state.agentSettingsRevision + 1
    if (!Number.isSafeInteger(nextRevision)) {
      throw new RangeError('agent settings revision cannot be incremented safely')
    }
    const wasAgentEffective = this.state.agentEnabled
    const willAgentBeEffective = request.agentEnabled
    const wasMemoryEffective = this.state.agentEnabled && this.state.memoryEnabled
    const willMemoryBeEffective = request.agentEnabled && request.memoryEnabled
    const needsBoundary = (!wasAgentEffective && willAgentBeEffective) ||
      (!wasMemoryEffective && willMemoryBeEffective)
    let boundary = null
    if (needsBoundary) {
      boundary = this.now()
      if (!Number.isSafeInteger(boundary) || boundary < 0) {
        throw new TypeError('options.now must return a non-negative safe integer')
      }
    }

    const next = {
      ...this.state,
      schemaVersion: CONFIG_SCHEMA_VERSION,
      agentEnabled: request.agentEnabled,
      automaticProcessingSince: willAgentBeEffective
        ? (wasAgentEffective ? this.state.automaticProcessingSince : boundary)
        : null,
      memoryEnabled: request.memoryEnabled,
      memoryProcessingSince: willMemoryBeEffective
        ? (wasMemoryEffective ? this.state.memoryProcessingSince : boundary)
        : null,
      cloudDisclosureAccepted: request.cloudDisclosureAccepted,
      agentSettingsRevision: nextRevision
    }
    if (!hasValidAgentSettings(next)) throw new TypeError('normalized Agent settings are invalid')
    this.persist(next)
    this.state = next
    return this.get()
  }

  updateSummaryUseMemory (request) {
    const label = 'session summary settings update'
    assertExactKeys(request, SUMMARY_SETTINGS_UPDATE_KEYS, label)
    if (!Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 0) {
      throw new TypeError(`${label}.expectedRevision has an invalid value`)
    }
    if (typeof request.summaryUseMemory !== 'boolean') {
      throw new TypeError(`${label}.summaryUseMemory has an invalid value`)
    }
    if (request.expectedRevision !== this.state.agentSettingsRevision) {
      throw new ConfigStoreError('SETTINGS_REVISION_CONFLICT')
    }
    const nextRevision = this.state.agentSettingsRevision + 1
    if (!Number.isSafeInteger(nextRevision)) {
      throw new RangeError('agent settings revision cannot be incremented safely')
    }
    const next = {
      ...this.state,
      schemaVersion: CONFIG_SCHEMA_VERSION,
      summaryUseMemory: request.summaryUseMemory,
      agentSettingsRevision: nextRevision
    }
    if (!hasValidAgentSettings(next)) throw new TypeError('normalized Agent settings are invalid')
    this.persist(next)
    this.state = next
    return this.get()
  }

  applyPreset (preset) {
    if (!ONBOARDING_PRESETS.includes(preset)) {
      throw new TypeError(`unknown onboarding preset: ${String(preset)}`)
    }
    return this.update({
      onboardingCompleted: true,
      onboardingPreset: preset,
      ...sourceFlagsForPreset(preset)
    })
  }

  /**
   * Enabling refinement is deliberately separate from downloading its model.
   * A missing or invalid resource never causes a network request here and the
   * persisted preference remains false until the caller has proved readiness.
   */
  setRefinementPreference (enabled, refinementReady) {
    if (typeof enabled !== 'boolean') throw new TypeError('refinement preference must be a boolean')
    if (enabled && refinementReady !== true) {
      if (this.state.refinementEnabled) this.update({ refinementEnabled: false })
      return Object.freeze({
        accepted: false,
        reason: 'REFINEMENT_MODEL_NOT_READY',
        value: this.get()
      })
    }
    return Object.freeze({
      accepted: true,
      reason: null,
      value: this.update({ refinementEnabled: enabled })
    })
  }

  /** Apply the one allowed automatic correction: app startup readiness audit. */
  reconcileRefinementReadiness (refinementReady) {
    if (typeof refinementReady !== 'boolean') throw new TypeError('refinement readiness must be a boolean')
    if (refinementReady || !this.state.refinementEnabled) {
      return Object.freeze({ changed: false, value: this.get() })
    }
    return Object.freeze({ changed: true, value: this.update({ refinementEnabled: false }) })
  }

  persist (value) {
    const directory = path.dirname(this.filePath)
    const temporary = `${this.filePath}.${process.pid}.${Date.now()}.tmp`
    this.fs.mkdirSync(directory, { recursive: true })
    try {
      this.fs.writeFileSync(temporary, JSON.stringify({
        ...value,
        windowGeometryRevision: this.windowGeometryRevision
      }, null, 2), 'utf8')
      this.fs.renameSync(temporary, this.filePath)
    } catch (error) {
      try { this.fs.rmSync(temporary, { force: true }) } catch { /* best effort */ }
      throw error
    }
  }
}

module.exports = {
  CONFIG_SCHEMA_VERSION,
  DEFAULT_CONFIG,
  ONBOARDING_PRESETS,
  SUMMARY_SETTINGS_UPDATE_KEYS,
  ConfigStoreError,
  ConfigStore,
  migrateConfig,
  validateConfigPatch
}
