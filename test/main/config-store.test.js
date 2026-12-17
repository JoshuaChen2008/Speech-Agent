'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')

const {
  CONFIG_SCHEMA_VERSION,
  DEFAULT_CONFIG,
  ConfigStore,
  migrateConfig,
  validateConfigPatch
} = require('../../src/main/services/config-store')
const { publicConfigPayload } = require('../../src/main/config-public-projection')
const {
  DEV_MODEL_ENV,
  DEV_MODEL_VALUE,
  resolveRuntimeOptions
} = require('../../src/main/runtime-options')

function makeStore (t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'live-subtitle-config-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return {
    file: path.join(directory, 'config.json'),
    store: new ConfigStore(path.join(directory, 'config.json'))
  }
}

test('SEM-F22/J17-SHORTCUT: preference persists independently, retains disabled right Alt and owns its arrays', (t) => {
  const { file, store } = makeStore(t); store.load()
  const keys = ['AltRight']; store.update({ captionLockShortcut: keys, captionLockShortcutEnabled: false }); keys.push('KeyK')
  const snapshot = store.get(); snapshot.captionLockShortcut.push('KeyL')
  assert.deepEqual(store.get().captionLockShortcut, ['AltRight'])
  const reopened = new ConfigStore(file).load()
  assert.equal(reopened.captionLockShortcutEnabled, false); assert.deepEqual(reopened.captionLockShortcut, ['AltRight'])
})

test('SEM-F22/SEM-T04/J17-SHORTCUT: legacy defaults and corrupt explicit shortcuts do not affect other preferences', () => {
  const legacy = migrateConfig({ schemaVersion: 1, fontSize: 38 })
  assert.equal(legacy.captionLockShortcutEnabled, true); assert.deepEqual(legacy.captionLockShortcut, ['Control', 'Alt', 'KeyL'])
  for (const value of [[], ['Unknown'], 'AltRight']) {
    const result = migrateConfig({ ...DEFAULT_CONFIG, fontSize: 38, captionLockShortcut: value })
    assert.equal(result.captionLockShortcutEnabled, false); assert.equal(result.fontSize, 38)
  }
  assert.throws(() => validateConfigPatch({ captionLockShortcut: ['MetaLeft'] })); assert.throws(() => validateConfigPatch({ captionLockShortcutEnabled: 'false' }))
})

test('fresh config requires an explicit Gate 0D preset', (t) => {
  const { store } = makeStore(t)
  assert.deepEqual(store.load(), DEFAULT_CONFIG)
  assert.equal(store.get().onboardingCompleted, false)
  assert.equal(store.get().onboardingPreset, null)
  assert.equal(store.get().mic, false)
  assert.equal(store.get().loopback, false)
  assert.equal(store.get().refinementEnabled, false)
  assert.equal(store.get().closeToTray, false)
  assert.equal(store.get().showSpeakerLabels, true)
})

test('meeting and dictation presets select concrete, non-hidden sources', (t) => {
  const { store } = makeStore(t)
  store.load()

  assert.deepEqual(
    store.applyPreset('meeting'),
    { ...DEFAULT_CONFIG, onboardingCompleted: true, onboardingPreset: 'meeting', loopback: true }
  )
  assert.deepEqual(
    store.applyPreset('dictation'),
    { ...DEFAULT_CONFIG, onboardingCompleted: true, onboardingPreset: 'dictation', mic: true }
  )
  assert.throws(() => store.applyPreset('automatic'), /unknown onboarding preset/)
})

test('config updates reject unknown keys, invalid window bounds, and inconsistent onboarding', (t) => {
  const { store } = makeStore(t)
  store.load()

  for (const patch of [
    { arbitrary: true },
    { schemaVersion: CONFIG_SCHEMA_VERSION },
    { agentEnabled: true },
    { providerId: 'deepseek' },
    { summaryUseMemory: false }
  ]) {
    assert.throws(() => validateConfigPatch(patch), /not allowed/)
  }
  assert.throws(() => store.update({ captionWidth: 'wide' }), /invalid value/)
  assert.throws(() => store.update({ captionHeight: Number.NaN }), /invalid value/)
  assert.throws(() => store.update({ onboardingCompleted: true }), /inconsistent/)
  store.applyPreset('meeting')
  assert.throws(() => store.update({ mic: true }), /exactly one/)
  assert.throws(() => store.update({ loopback: false }), /exactly one/)
  assert.throws(() => store.update({ onboardingPreset: 'dictation' }), /exactly one/)
  assert.equal(store.get().onboardingPreset, 'meeting')
  assert.equal(store.get().mic, false)
  assert.equal(store.get().loopback, true)
})

test('persisted config is atomically replaceable and reloadable', (t) => {
  const { file, store } = makeStore(t)
  store.load()
  store.applyPreset('meeting')
  store.update({ opacity: 0.5, captionWidth: 1200 })

  const reloaded = new ConfigStore(file)
  assert.deepEqual(reloaded.load(), store.get())
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).schemaVersion, CONFIG_SCHEMA_VERSION)
  assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), ['config.json'])
})

test('Phase 1 config migration: existing config.json with legacy agent/memory keys loads cleanly and strips obsolete keys', (t) => {
  const { file, store } = makeStore(t)
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: CONFIG_SCHEMA_VERSION,
    onboardingCompleted: true,
    onboardingPreset: 'meeting',
    fontSize: 38,
    refinementEnabled: true,
    mic: false,
    loopback: true,
    agentEnabled: true,
    automaticProcessingSince: 20,
    memoryEnabled: true,
    memoryProcessingSince: 10,
    cloudDisclosureAccepted: true,
    agentSettingsRevision: 7,
    summaryUseMemory: true,
    windowGeometryRevision: 1
  }))
  const loaded = store.load()
  assert.equal(loaded.fontSize, 38)
  assert.equal(loaded.refinementEnabled, true)
  assert.equal(loaded.onboardingCompleted, true)
  assert.equal(loaded.onboardingPreset, 'meeting')
  assert.equal(loaded.loopback, true)
  assert.equal(loaded.mic, false)
  for (const key of [
    'agentEnabled',
    'automaticProcessingSince',
    'memoryEnabled',
    'memoryProcessingSince',
    'cloudDisclosureAccepted',
    'agentSettingsRevision',
    'summaryUseMemory'
  ]) {
    assert.equal(Object.hasOwn(loaded, key), false, `loaded config must strip legacy key ${key}`)
  }
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(Object.hasOwn(persisted, 'agentEnabled'), false)
  assert.equal(Object.hasOwn(persisted, 'summaryUseMemory'), false)
})

test('SEM-F22 / J19 normalizes the unmarked mixed-DPI risk geometry exactly once', (t) => {
  const { file, store } = makeStore(t)
  fs.writeFileSync(file, JSON.stringify({
    ...DEFAULT_CONFIG,
    captionWidth: 1373,
    captionHeight: 168
  }))

  const loaded = store.load()
  assert.equal(loaded.captionWidth, DEFAULT_CONFIG.captionWidth)
  assert.equal(loaded.captionHeight, DEFAULT_CONFIG.captionHeight)
  assert.equal(Object.hasOwn(loaded, 'windowGeometryRevision'), false)

  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(persisted.captionWidth, DEFAULT_CONFIG.captionWidth)
  assert.equal(persisted.captionHeight, DEFAULT_CONFIG.captionHeight)
  assert.equal(persisted.windowGeometryRevision, 1)
})

test('SEM-F22 / J19 preserves non-risk legacy geometry while recording its revision', (t) => {
  const { file, store } = makeStore(t)
  fs.writeFileSync(file, JSON.stringify({
    ...DEFAULT_CONFIG,
    captionWidth: 1373,
    captionHeight: 190
  }))

  assert.equal(store.load().captionWidth, 1373)
  assert.equal(store.get().captionHeight, 190)
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(persisted.captionWidth, 1373)
  assert.equal(persisted.captionHeight, 190)
  assert.equal(persisted.windowGeometryRevision, 1)
})

test('SEM-F22 / J19 preserves explicitly revised risk geometry without exposing the internal marker', (t) => {
  const { file, store } = makeStore(t)
  fs.writeFileSync(file, JSON.stringify({
    ...DEFAULT_CONFIG,
    captionWidth: 1373,
    captionHeight: 168,
    windowGeometryRevision: 1
  }))

  const loaded = store.load()
  assert.equal(loaded.captionWidth, 1373)
  assert.equal(loaded.captionHeight, 168)
  assert.equal(Object.hasOwn(loaded, 'windowGeometryRevision'), false)
  assert.throws(
    () => store.update({ windowGeometryRevision: 2 }),
    /windowGeometryRevision is not allowed/
  )
})

test('global refinement preference is default-off, requires a ready model to enable, and startup reconciliation closes stale enabled state', (t) => {
  const { file, store } = makeStore(t)
  store.load()

  assert.deepEqual(store.setRefinementPreference(true, false), {
    accepted: false,
    reason: 'REFINEMENT_MODEL_NOT_READY',
    value: { ...DEFAULT_CONFIG }
  })
  assert.equal(store.get().refinementEnabled, false)

  assert.deepEqual(store.setRefinementPreference(true, true), {
    accepted: true,
    reason: null,
    value: { ...DEFAULT_CONFIG, refinementEnabled: true }
  })
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).refinementEnabled, true)

  assert.deepEqual(store.reconcileRefinementReadiness(false), {
    changed: true,
    value: { ...DEFAULT_CONFIG, refinementEnabled: false }
  })
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).refinementEnabled, false)
})

test('legacy migration preserves appearance but closes sources until Gate 0D', () => {
  const migrated = migrateConfig({
    fontSize: 38,
    mic: true,
    loopback: false,
    captionWidth: 'not-a-number',
    injected: 'ignored'
  })
  assert.equal(migrated.fontSize, 38)
  assert.equal(migrated.captionWidth, DEFAULT_CONFIG.captionWidth)
  assert.equal(migrated.mic, false)
  assert.equal(migrated.loopback, false)
  assert.equal(migrated.onboardingCompleted, false)
  assert.equal(migrated.onboardingPreset, null)
  assert.equal(Object.hasOwn(migrated, 'injected'), false)
})

test('current-schema onboarding corruption also fails closed', () => {
  for (const input of [
    {
      schemaVersion: CONFIG_SCHEMA_VERSION,
      onboardingCompleted: true,
      onboardingPreset: null,
      mic: true,
      loopback: true
    },
    {
      schemaVersion: CONFIG_SCHEMA_VERSION,
      onboardingCompleted: false,
      onboardingPreset: null,
      mic: true,
      loopback: false
    },
    {
      schemaVersion: CONFIG_SCHEMA_VERSION,
      onboardingCompleted: false,
      onboardingPreset: 'meeting',
      mic: false,
      loopback: true
    }
  ]) {
    const migrated = migrateConfig(input)
    assert.equal(migrated.onboardingCompleted, false)
    assert.equal(migrated.onboardingPreset, null)
    assert.equal(migrated.mic, false)
    assert.equal(migrated.loopback, false)
  }
})

test('Phase 1 config migration preserves v1 subtitle settings and normalizes preset XOR without legacy agent fields', () => {
  const migratedV1 = migrateConfig({
    schemaVersion: 1,
    onboardingCompleted: true,
    onboardingPreset: 'meeting',
    fontSize: 38,
    refinementEnabled: true,
    mic: true,
    loopback: false,
    agentEnabled: true,
    automaticProcessingSince: 10,
    memoryEnabled: true,
    memoryProcessingSince: 10,
    cloudDisclosureAccepted: true,
    agentSettingsRevision: 4
  })
  assert.equal(migratedV1.fontSize, 38)
  assert.equal(migratedV1.refinementEnabled, true)
  assert.equal(migratedV1.mic, false)
  assert.equal(migratedV1.loopback, true)
  assert.equal(Object.hasOwn(migratedV1, 'agentEnabled'), false)
  assert.equal(Object.hasOwn(migratedV1, 'memoryEnabled'), false)

  const validV2 = migrateConfig({
    schemaVersion: CONFIG_SCHEMA_VERSION,
    onboardingCompleted: true,
    onboardingPreset: 'dictation',
    mic: false,
    loopback: false,
    agentEnabled: true,
    automaticProcessingSince: 20,
    memoryEnabled: false,
    memoryProcessingSince: null,
    cloudDisclosureAccepted: true,
    agentSettingsRevision: 7,
    summaryUseMemory: false
  })
  assert.equal(validV2.mic, true)
  assert.equal(validV2.loopback, false)
  assert.equal(Object.hasOwn(validV2, 'agentEnabled'), false)
  assert.equal(Object.hasOwn(validV2, 'summaryUseMemory'), false)
})

test('Gate 0B fails closed unless the exact development override is present', () => {
  assert.equal(resolveRuntimeOptions({}).modelOverride, null)
  assert.equal(resolveRuntimeOptions({ [DEV_MODEL_ENV]: 'balanced' }).modelOverride, null)

  const enabled = resolveRuntimeOptions({ [DEV_MODEL_ENV]: DEV_MODEL_VALUE })
  assert.deepEqual(enabled.modelOverride, {
    id: DEV_MODEL_VALUE,
    profile: 'balanced',
    developmentOnly: true
  })
  assert.match(enabled.warning, /development only/i)
  assert.equal(resolveRuntimeOptions(
    { [DEV_MODEL_ENV]: DEV_MODEL_VALUE },
    { packaged: true }
  ).modelOverride, null)
})

test('Phase 2 desktop UX config validates closeToTray, global shortcuts, canonicalization, and 3-way collision detection', (t) => {
  const { file, store } = makeStore(t)
  const initial = store.load()
  assert.equal(initial.closeToTray, false)
  assert.equal(initial.toggleCaptureShortcutEnabled, true)
  assert.equal(initial.toggleCaptureShortcut, 'CommandOrControl+Alt+S')
  assert.equal(initial.toggleCaptionVisibilityShortcutEnabled, true)
  assert.equal(initial.toggleCaptionVisibilityShortcut, 'CommandOrControl+Alt+H')

  const updated = store.update({
    closeToTray: true,
    toggleCaptureShortcut: 'ctrl+shift+k',
    toggleCaptionVisibilityShortcutEnabled: false
  })
  assert.equal(updated.closeToTray, true)
  assert.equal(updated.toggleCaptureShortcut, 'CommandOrControl+Shift+K')
  assert.equal(updated.toggleCaptionVisibilityShortcutEnabled, false)

  assert.throws(
    () => store.update({ toggleCaptureShortcut: 'CommandOrControl+Alt+L' }),
    /conflict/i
  )
  assert.throws(
    () => store.update({
      toggleCaptionVisibilityShortcutEnabled: true,
      toggleCaptionVisibilityShortcut: 'Ctrl+Shift+K'
    }),
    /conflict/i
  )

  const reloaded = new ConfigStore(file).load()
  assert.equal(reloaded.closeToTray, true)
  assert.equal(reloaded.toggleCaptureShortcut, 'CommandOrControl+Shift+K')
})

test('Phase 2 dual onboarding preset persists both mic=true and loopback=true across reload', (t) => {
  const { file, store } = makeStore(t)
  store.load()
  const applied = store.applyPreset('dual')
  assert.equal(applied.onboardingCompleted, true)
  assert.equal(applied.onboardingPreset, 'dual')
  assert.equal(applied.mic, true)
  assert.equal(applied.loopback, true)

  const reloaded = new ConfigStore(file).load()
  assert.equal(reloaded.onboardingCompleted, true)
  assert.equal(reloaded.onboardingPreset, 'dual')
  assert.equal(reloaded.mic, true)
  assert.equal(reloaded.loopback, true)
})

test('showSpeakerLabels defaults to true, rejects non-booleans, persists across reload, and projects publicly', (t) => {
  const { file, store } = makeStore(t)
  const initial = store.load()
  assert.equal(initial.showSpeakerLabels, true)
  assert.equal(publicConfigPayload(initial).showSpeakerLabels, true)

  assert.throws(() => store.update({ showSpeakerLabels: 'yes' }), /invalid value/)
  assert.throws(() => validateConfigPatch({ showSpeakerLabels: 1 }), /invalid value/)

  const updated = store.update({ showSpeakerLabels: false })
  assert.equal(updated.showSpeakerLabels, false)
  assert.equal(publicConfigPayload(updated).showSpeakerLabels, false)

  const reloaded = new ConfigStore(file).load()
  assert.equal(reloaded.showSpeakerLabels, false)
})
