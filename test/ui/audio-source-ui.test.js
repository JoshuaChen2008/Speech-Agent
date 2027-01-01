'use strict'

require('./dom-bootstrap')

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const React = require('react')
const { act } = React
const { createRoot } = require('react-dom/client')
const { JSDOM } = require('jsdom')
const { loadRendererModule } = require('./load-renderer-module')
const { transpileRenderer } = require('./transpile-renderer')

const root = path.resolve(__dirname, '..', '..')
const { buildRuntimeView } = require(path.join(root, 'src', 'ui', 'shared', 'runtime-view.js'))
const { AUDIO_SILENCE_NOTICE, AUDIO_ERRORS } = require(path.join(root, 'src', 'contracts', 'audio-devices.js'))
const { assertRuntimeSnapshot } = require(path.join(root, 'src', 'contracts', 'runtime-snapshot.js'))
const { NLS_PARAMETERS } = require(path.join(root, 'src', 'contracts', 'recognition.js'))
const { WINDOW_LAYOUT } = require(path.join(root, 'src', 'main', 'window-layout-contract.js'))

function makeSnapshot (overrides = {}) {
  const base = {
    schemaVersion: 1,
    revision: 1,
    sessionId: null,
    phase: 'idle',
    capabilities: {
      schemaVersion: 1,
      canStart: true,
      canPause: false,
      canResume: false,
      canStop: false,
      canRetry: false,
      canRefine: false,
      canTranslate: false,
      availableProfiles: ['fast'],
      availableSourceIds: ['loopback'],
      translationTargets: [],
      limitations: []
    },
    sources: [
      { id: 'mic', label: '麦克风', state: 'unavailable', level: 0 },
      { id: 'loopback', label: '系统音频', state: 'inactive', level: 0 }
    ],
    model: { state: 'ready', profile: 'fast', progress: 1 },
    lastError: null
  }
  const merged = {
    ...base,
    ...overrides,
    capabilities: { ...base.capabilities, ...(overrides.capabilities || {}) },
    model: { ...base.model, ...(overrides.model || {}) }
  }
  if (overrides.sources) merged.sources = overrides.sources
  return assertRuntimeSnapshot(merged)
}

function makeListeningSnapshot (extra = {}) {
  return makeSnapshot({
    revision: 4,
    sessionId: 'sess-42',
    phase: 'listening',
    capabilities: {
      canStart: false,
      canPause: true,
      canResume: false,
      canStop: true,
      canRetry: false,
      availableSourceIds: ['loopback']
    },
    sources: [
      { id: 'mic', label: '麦克风', state: 'unavailable', level: 0 },
      { id: 'loopback', label: '系统音频', state: 'active', level: extra.level ?? 0.25 }
    ],
    ...extra
  })
}

test('SEM-F01/F02/F06/J1-DEVICE: runtime-view exposes audioNotice with strict priority and nextAction fallback', () => {
  const quietListening = makeListeningSnapshot({ level: 0.18 })
  const quietView = buildRuntimeView(quietListening)
  assert.equal(quietView.status.emphasis, 'quiet')
  assert.equal(quietView.status.tone, 'live')
  assert.equal(quietView.status.message, '')
  assert.equal(quietView.nextAction, null)
  assert.equal(quietView.audioNotice, null)

  const silentListening = makeListeningSnapshot({ level: 0, audioNotice: { ...AUDIO_SILENCE_NOTICE } })
  const silentView = buildRuntimeView(silentListening)
  assert.equal(silentView.status.emphasis, 'attention')
  assert.equal(silentView.status.tone, 'warn')
  assert.equal(silentView.status.message, AUDIO_SILENCE_NOTICE.message)
  assert.match(silentView.status.ariaLabel, /监听中/)
  assert.match(silentView.status.ariaLabel, /未检测到声音/)
  assert.deepEqual(silentView.nextAction, {
    action: 'open-settings',
    icon: 'settings',
    label: '打开设置',
    message: AUDIO_SILENCE_NOTICE.message
  })

  // Cloud fallback alert takes priority over audioNotice in status.message while preserving ariaLabel and nextAction
  const cloudFallbackSilent = makeListeningSnapshot({
    level: 0,
    audioNotice: { ...AUDIO_SILENCE_NOTICE },
    recognition: {
      resultStatus: 'known',
      binding: {
        strategy: 'cloud-primary',
        provider: 'nls',
        region: 'cn-shanghai',
        configRevision: 1,
        projectRef: 'a'.repeat(64),
        modelLabel: 'demo',
        parameters: { ...NLS_PARAMETERS }
      },
      actualProvider: 'nls',
      fallbackCode: null,
      fallbackAtMs: null,
      faultCode: null,
      faultAtMs: null
    },
    recognitionProgress: {
      sessionId: 'sess-42',
      phase: 'loading'
    }
  })
  const fallbackView = buildRuntimeView(cloudFallbackSilent)
  assert.equal(fallbackView.status.emphasis, 'attention')
  assert.equal(fallbackView.status.tone, 'live')
  assert.match(fallbackView.status.message, /正在加载本地模型/)
  assert.match(fallbackView.status.ariaLabel, /未检测到声音/)
  assert.equal(fallbackView.nextAction?.action, 'open-settings')

  // Higher-priority lastError nextAction wins in error phase
  const audioErrorSnap = makeSnapshot({
    revision: 8,
    sessionId: 'sess-42',
    phase: 'error',
    capabilities: {
      canStart: false,
      canStop: true,
      canRetry: true,
      availableSourceIds: ['loopback']
    },
    sources: [
      { id: 'mic', label: '麦克风', state: 'unavailable', level: 0 },
      { id: 'loopback', label: '系统音频', state: 'error', level: 0 }
    ],
    lastError: {
      scope: 'audio',
      code: 'AUDIO_DEVICE_DISCONNECTED',
      message: AUDIO_ERRORS.AUDIO_DEVICE_DISCONNECTED,
      recoverable: true,
      nextAction: 'open-settings'
    }
  })
  const errorView = buildRuntimeView(audioErrorSnap)
  assert.equal(errorView.status.tone, 'danger')
  assert.equal(errorView.status.message, AUDIO_ERRORS.AUDIO_DEVICE_DISCONNECTED)
  assert.equal(errorView.nextAction?.action, 'open-settings')
})

test('SEM-F01/F02/J1-DEVICE/J2-DEVICE: runtime-view derives audioSource across phases and toolbar.ts has zero phase branches', () => {
  const idleView = buildRuntimeView(makeSnapshot())
  assert.equal(idleView.audioSource.id, 'loopback')
  assert.equal(idleView.audioSource.label, '系统音频')
  assert.equal(idleView.audioSource.icon, 'speaker')
  assert.equal(idleView.audioSource.showLevel, false)
  assert.equal(idleView.audioSource.level, 0)
  assert.equal(idleView.audioSource.canSwitchSourceDirectly, true)
  assert.equal(idleView.audioSource.canStopToSwitch, false)
  assert.equal(idleView.audioSource.canInteract, true)
  assert.equal(idleView.audioSource.switchDisabledReason, null)

  const listeningView = buildRuntimeView(makeListeningSnapshot({
    capabilities: { canStart: false, canPause: true, canStop: true, availableSourceIds: ['mic'] },
    sources: [
      { id: 'mic', label: '麦克风', state: 'active', level: 0.42 },
      { id: 'loopback', label: '系统音频', state: 'unavailable', level: 0 }
    ]
  }))
  assert.equal(listeningView.audioSource.id, 'mic')
  assert.equal(listeningView.audioSource.icon, 'mic')
  assert.equal(listeningView.audioSource.showLevel, true)
  assert.equal(listeningView.audioSource.level, 0.42)
  assert.equal(listeningView.audioSource.canSwitchSourceDirectly, false)
  assert.equal(listeningView.audioSource.canStopToSwitch, true)
  assert.equal(listeningView.audioSource.canInteract, true)

  const pausedView = buildRuntimeView(makeSnapshot({
    revision: 5,
    sessionId: 'sess-42',
    phase: 'paused',
    capabilities: { canStart: false, canResume: true, canStop: true, availableSourceIds: ['loopback'] },
    sources: [
      { id: 'mic', label: '麦克风', state: 'unavailable', level: 0 },
      { id: 'loopback', label: '系统音频', state: 'paused', level: 0 }
    ]
  }))
  assert.equal(pausedView.audioSource.showLevel, false)
  assert.equal(pausedView.audioSource.canSwitchSourceDirectly, false)
  assert.equal(pausedView.audioSource.canStopToSwitch, true)
  assert.equal(pausedView.audioSource.canInteract, true)

  for (const [phase, sourceState] of [['starting', 'starting'], ['stopping', 'inactive'], ['recovering', 'recovering']]) {
    const view = buildRuntimeView(makeSnapshot({
      revision: 6,
      sessionId: 'sess-42',
      phase,
      capabilities: { canStart: false, canStop: false, availableSourceIds: ['loopback'] },
      sources: [
        { id: 'mic', label: '麦克风', state: 'unavailable', level: 0 },
        { id: 'loopback', label: '系统音频', state: sourceState, level: 0 }
      ]
    }))
    assert.equal(view.audioSource.canSwitchSourceDirectly, false, `${phase} cannot switch directly`)
    assert.equal(view.audioSource.canStopToSwitch, false, `${phase} cannot stop to switch`)
    assert.equal(view.audioSource.canInteract, false, `${phase} disables source interaction`)
    assert.ok(view.audioSource.switchDisabledReason, `${phase} exposes disabled reason`)
  }

  const toolbarSource = fs.readFileSync(path.join(root, 'src', 'toolbar', 'toolbar.ts'), 'utf8')
  assert.doesNotMatch(toolbarSource, /\b(?:snapshot|view)\.phase\b/, 'toolbar.ts must never branch on runtime snapshot phase')
  assert.match(toolbarSource, /'open-settings':\s*\(\)\s*=>\s*bridge\.action\('open-settings'\)/)
  assert.match(toolbarSource, /'open-audio-settings':\s*\(\)\s*=>\s*\{[\s\S]*bridge\.action\('open-audio-settings'\)/)
})

// ---------------------------------------------------------------------------
// SettingsView Audio Source Pane UI Tests
// ---------------------------------------------------------------------------
async function flushReact (delay = 0) {
  await act(async () => {
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
  })
}

async function createSettingsHarness ({ initialCatalog, catalog: catalogOverride, initialSnapshot, config: configOverride } = {}) {
  const effectiveInitialCatalog = initialCatalog ?? catalogOverride
  const { SettingsView } = await loadRendererModule(path.join(root, 'src', 'settings', 'settings-view.tsx'))
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://settings.test/' })
  const globalKeys = ['window', 'document', 'HTMLElement', 'Event', 'MouseEvent']
  const previous = Object.fromEntries(globalKeys.map((key) => [key, global[key]]))
  Object.assign(global, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent
  })
  global.IS_REACT_ACT_ENVIRONMENT = true

  const callbacks = {}
  const calls = {
    getAudioDevices: 0,
    refreshAudioDevices: 0,
    selectAudioDevice: [],
    startAudioProbe: [],
    stopAudioProbe: 0
  }
  let catalog = effectiveInitialCatalog || {
    devices: [
      { endpointId: 'lb-1', kind: 'loopback', label: '主扬声器', isDefault: true, isCommunicationsDefault: true },
      { endpointId: 'lb-2', kind: 'loopback', label: 'VB-Cable Output', isDefault: false, isCommunicationsDefault: false },
      { endpointId: 'mic-1', kind: 'mic', label: 'USB 会议麦克风', isDefault: true, isCommunicationsDefault: true }
    ],
    selectedKind: 'loopback',
    selected: { loopback: null, mic: null },
    supportsProcessLoopback: false
  }
  let selectResult = { ok: true }
  let probeCounter = 0

  dom.window.shell = {
    closeSettings () {},
    onConfig: (cb) => { callbacks.config = cb; return () => {} },
    onSnapshot: (cb) => { callbacks.snapshot = cb; return () => {} },
    onAudioLevel: (cb) => { callbacks.audioLevel = cb; return () => {} },
    onModelStatus: (cb) => { callbacks.models = cb; return () => {} },
    onNavigate: (cb) => { callbacks.navigate = cb; return () => {} },
    getConfig: async () => ({
      theme: 'dark', systemDark: true, fontSize: 30, opacity: 0.86, toolbarOpacity: 0.82,
      barColor: null, radius: 10, latency: 160, loopback: true, mic: false,
      refinementEnabled: false, onboardingCompleted: true,
      captionLockShortcutEnabled: true, captionLockShortcut: ['Control', 'Alt', 'KeyL'], captionLockShortcutStatus: 'active',
      ...(configOverride || {})
    }),
    getSnapshot: async () => initialSnapshot || makeSnapshot(),
    getModelStatus: async () => ({
      schemaVersion: 1,
      core: { state: 'ready', progress: 1, downloadedBytes: 1, totalBytes: 1, error: null },
      refinement: { state: 'missing', progress: 0, downloadedBytes: 0, totalBytes: 1, error: null },
      resources: [], canInstall: false, canInstallRefinement: true, canCancelInstall: false
    }),
    setConfig: async () => ({ ok: true }),
    selectPreset: async () => ({ ok: true }),
    installModelResources: async () => ({ ok: false }),
    installRefinementModel: async () => ({ ok: false }),
    cancelModelInstall: async () => ({ ok: false }),
    setRefinementPreference: async () => ({ ok: false }),
    getAudioDevices: async () => { calls.getAudioDevices += 1; return { ok: true, value: structuredClone(catalog) } },
    refreshAudioDevices: async () => { calls.refreshAudioDevices += 1; return { ok: true, value: structuredClone(catalog) } },
    selectAudioDevice: async (request) => {
      calls.selectAudioDevice.push(request)
      if (selectResult.ok) {
        catalog = {
          ...catalog,
          selectedKind: request.kind,
          selected: { ...catalog.selected, [request.kind]: request.endpointId }
        }
      }
      return selectResult
    },
    onAudioDevicesChanged: (cb) => { callbacks.audioDevices = cb; return () => {} },
    startAudioProbe: async (request) => {
      calls.startAudioProbe.push(request)
      probeCounter += 1
      return { ok: true, value: { probeId: `probe-${probeCounter}` } }
    },
    stopAudioProbe: async () => { calls.stopAudioProbe += 1; return { ok: true } },
    onAudioProbe: (cb) => { callbacks.audioProbe = cb; return () => {} }
  }

  const reactRoot = createRoot(dom.window.document.getElementById('root'))
  await act(async () => reactRoot.render(React.createElement(SettingsView)))
  await flushReact()

  return {
    callbacks,
    calls,
    dom,
    setCatalog (next) { catalog = next },
    setSelectResult (next) { selectResult = next },
    async dispose () {
      await act(async () => reactRoot.unmount())
      dom.window.close()
      for (const [key, value] of Object.entries(previous)) value === undefined ? delete global[key] : (global[key] = value)
      delete global.IS_REACT_ACT_ENVIRONMENT
    }
  }
}

function domClick (el) { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) }

async function openSettingsCategory (pane) {
  const railSettings = document.querySelector('[data-rail="settings"]')
  if (railSettings) {
    await act(async () => domClick(railSettings))
    await flushReact()
  }
  const navBtn = document.querySelector(`.nav-item[data-pane="${pane}"]`)
  if (navBtn) {
    await act(async () => domClick(navBtn))
    await flushReact()
  }
}

test('SEM-F01/F02/F14/J1-DEVICE: settings audio pane lists devices, selects, refreshes, handles missing saved device, and hides process-loopback', async (t) => {
  const h = await createSettingsHarness()
  t.after(() => h.dispose())

  await openSettingsCategory('audio')

  const select = document.getElementById('audioDeviceSelect')
  assert.ok(select)
  const optionLabels = [...select.options].map((opt) => opt.textContent)
  assert.deepEqual(optionLabels, [
    '跟随系统默认（主扬声器）',
    '主扬声器（系统默认）',
    'VB-Cable Output'
  ])
  assert.equal(select.title, '跟随系统默认（主扬声器）')
  assert.equal(optionLabels.some((label) => label.includes('USB 会议麦克风')), false, 'mic devices stay isolated from loopback list')
  assert.doesNotMatch(document.querySelector('[data-pane="audio"]').textContent, /按进程|进程抓声|PID/i,
    'supportsProcessLoopback=false must not render fake per-process capture controls')

  // Select explicit device
  await act(async () => {
    select.value = 'lb-2'
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  await flushReact()
  assert.deepEqual(h.calls.selectAudioDevice, [{ kind: 'loopback', endpointId: 'lb-2' }])

  // Manual refresh
  await act(async () => domClick(document.getElementById('audioDeviceRefresh')))
  await flushReact()
  assert.equal(h.calls.refreshAudioDevices, 1)
  assert.match(document.getElementById('audioDeviceStatus').textContent, /2 个活跃播放设备/)

  // Hot-plug removes saved lb-2 -> fail-closed warning + reset button
  const unpluggedCatalog = {
    devices: [
      { endpointId: 'lb-1', kind: 'loopback', label: '主扬声器', isDefault: true, isCommunicationsDefault: true }
    ],
    selectedKind: 'loopback',
    selected: { loopback: 'lb-2', mic: null },
    supportsProcessLoopback: false
  }
  h.setCatalog(unpluggedCatalog)
  await act(async () => h.callbacks.audioDevices(unpluggedCatalog))
  await flushReact()

  assert.equal(select.getAttribute('aria-invalid'), 'true')
  const alertBox = document.getElementById('audioDeviceMissingAlert')
  assert.ok(alertBox)
  assert.match(alertBox.textContent, /原设备已断开或不可用/)
  assert.equal(document.getElementById('audioProbeToggle').disabled, true)

  // Reset back to follow system default
  await act(async () => domClick(document.getElementById('audioDeviceResetDefault')))
  await flushReact()
  assert.deepEqual(h.calls.selectAudioDevice.at(-1), { kind: 'loopback', endpointId: null })
  assert.equal(document.getElementById('audioDeviceMissingAlert'), null)
})

test('SEM-F01/F02/F14/J2-DEVICE: settings audio pane runs idle probe meter, surfaces errors, stops on leave/session, and locks controls during session', async (t) => {
  const h = await createSettingsHarness()
  t.after(() => h.dispose())

  await openSettingsCategory('audio')

  const probeBtn = document.getElementById('audioProbeToggle')
  assert.equal(probeBtn.textContent, '试音检测')
  await act(async () => domClick(probeBtn))
  await flushReact()
  assert.deepEqual(h.calls.startAudioProbe, [{ kind: 'loopback', endpointId: null }])
  assert.equal(probeBtn.textContent, '停止试音')

  // Active probe level updates meter
  await act(async () => {
    h.callbacks.audioProbe({ probeId: 'probe-1', kind: 'loopback', state: 'active', rms: 0.25, peak: 0.5, error: null })
  })
  await flushReact()
  const meter = document.getElementById('audioLevelMeter')
  assert.ok(Number(meter.getAttribute('aria-valuenow')) > 0)
  assert.match(document.getElementById('audioLevelMeterFill').style.transform, /scaleX\(0\.[1-9]/)
  assert.match(document.getElementById('audioMeterState').textContent, /已检测到声音/)

  // Probe error displays error.message clearly
  await act(async () => {
    h.callbacks.audioProbe({
      probeId: 'probe-1',
      kind: 'loopback',
      state: 'error',
      rms: 0,
      peak: 0,
      error: {
        scope: 'audio',
        code: 'AUDIO_DEVICE_BUSY',
        message: AUDIO_ERRORS.AUDIO_DEVICE_BUSY,
        recoverable: true,
        nextAction: 'open-settings'
      }
    })
  })
  await flushReact()
  assert.equal(probeBtn.textContent, '试音检测')
  assert.equal(document.getElementById('audioProbeError').textContent, AUDIO_ERRORS.AUDIO_DEVICE_BUSY)

  // Leaving audio pane stops an active probe
  await act(async () => domClick(probeBtn))
  await flushReact()
  assert.equal(h.calls.stopAudioProbe, 0)
  await openSettingsCategory('display')
  assert.equal(h.calls.stopAudioProbe, 1)

  // Return to audio pane, start probe, then active session stops probe, locks controls, and displays live session level
  await openSettingsCategory('audio')
  await act(async () => domClick(document.getElementById('audioProbeToggle')))
  await flushReact()
  await act(async () => h.callbacks.snapshot(makeListeningSnapshot({ level: 0.36 })))
  await flushReact()

  assert.equal(h.calls.stopAudioProbe, 2)
  assert.equal(document.getElementById('audioDeviceSelect').disabled, true)
  assert.equal(document.getElementById('audioProbeToggle').disabled, true)
  assert.equal(document.querySelector('[data-source="mic"]').disabled, true)
  assert.match(document.getElementById('audioSessionLockNote').textContent, /请先停止当前会话后再切换音频来源或设备/)
  assert.equal(document.getElementById('audioLevelMeter').dataset.live, 'on')
  assert.ok(Number(document.getElementById('audioLevelMeter').getAttribute('aria-valuenow')) > 0)
})

// ---------------------------------------------------------------------------
// Toolbar Audio Source Capsule & Dual-state Inline Switcher Tests
// ---------------------------------------------------------------------------
class FakeClassList {
  constructor () { this.values = new Set() }
  add (...values) { values.forEach((v) => this.values.add(v)) }
  remove (...values) { values.forEach((v) => this.values.delete(v)) }
  toggle (value, force) {
    if (force === true) this.values.add(value)
    else if (force === false) this.values.delete(value)
    else if (this.values.has(value)) this.values.delete(value)
    else this.values.add(value)
  }
  contains (value) { return this.values.has(value) }
}

class FakeElement {
  constructor (tagName = 'div', ownerDocument = null) {
    this.tagName = tagName.toUpperCase()
    this.ownerDocument = ownerDocument
    this.children = []
    this.parent = null
    this.dataset = {}
    this.attributes = new Map()
    this.listeners = new Map()
    this.classList = new FakeClassList()
    this.disabled = false
    this.style = {}
    this.title = ''
    this._textContent = ''
    this._innerHTML = ''
    this.rect = { x: 184, y: 16, width: 400, height: 40, left: 184, top: 16, right: 584, bottom: 56 }
  }
  get parentNode () { return this.parent }
  set className (value) { this.classList.values = new Set(String(value).split(/\s+/).filter(Boolean)) }
  get className () { return [...this.classList.values].join(' ') }
  set textContent (value) {
    this._textContent = String(value)
    if (value === '') {
      for (const child of this.children) this._clearFocusIfContained(child)
      this.children = []
    }
  }
  get textContent () { return this._textContent }
  set innerHTML (value) {
    this._innerHTML = String(value)
    const svg = new FakeElement('svg', this.ownerDocument)
    svg.parent = this
    this.children = [svg]
  }
  get innerHTML () { return this._innerHTML }
  get firstChild () { return this.children[0] || null }
  _clearFocusIfContained (node) {
    const active = this.ownerDocument?.activeElement
    if (!active) return
    let cur = active
    while (cur) {
      if (cur === node) { this.ownerDocument.activeElement = null; return }
      cur = cur.parent
    }
  }
  focus () { if (this.ownerDocument) this.ownerDocument.activeElement = this }
  appendChild (child) {
    if (child.parent && child.parent !== this) child.parent.removeChild(child)
    const existing = this.children.indexOf(child)
    if (existing >= 0) this.children.splice(existing, 1)
    this.children.push(child)
    child.parent = this
    return child
  }
  insertBefore (child, reference) {
    if (child.parent && child.parent !== this) child.parent.removeChild(child)
    const existing = this.children.indexOf(child)
    if (existing >= 0) this.children.splice(existing, 1)
    if (reference) {
      const index = this.children.indexOf(reference)
      if (index >= 0) {
        this.children.splice(index, 0, child)
        child.parent = this
        return child
      }
    }
    this.children.push(child)
    child.parent = this
    return child
  }
  removeChild (child) {
    const index = this.children.indexOf(child)
    if (index >= 0) {
      this._clearFocusIfContained(child)
      this.children.splice(index, 1)
      child.parent = null
    }
    return child
  }
  replaceChild (nextChild, prevChild) {
    const index = this.children.indexOf(prevChild)
    if (index >= 0) {
      this._clearFocusIfContained(prevChild)
      this.children[index] = nextChild
      prevChild.parent = null
      nextChild.parent = this
    }
    return prevChild
  }
  setAttribute (name, value) { this.attributes.set(name, String(value)) }
  removeAttribute (name) { this.attributes.delete(name) }
  getAttribute (name) { return this.attributes.get(name) ?? null }
  addEventListener (name, callback) {
    if (!this.listeners.has(name)) this.listeners.set(name, [])
    this.listeners.get(name).push(callback)
  }
  closest (selector) {
    if (selector === '.act' && this.classList.contains('act')) return this
    if (selector === '.toolbar' && this.classList.contains('toolbar')) return this
    return this.parent?.closest(selector) || null
  }
  querySelector (selector) {
    if (selector.startsWith('.')) {
      const className = selector.slice(1)
      const queue = [...this.children]
      while (queue.length > 0) {
        const node = queue.shift()
        if (node.classList.contains(className)) return node
        queue.push(...node.children)
      }
    }
    return null
  }
  getBoundingClientRect () { return this.rect }
}

function createToolbarHarness ({ initialCatalog, initialSnapshot, selectAudioDevice, selectPreset } = {}) {
  const documentListeners = new Map()
  const elements = new Map()
  const document = {
    activeElement: null,
    documentElement: null,
    getElementById: (id) => elements.get(id) || null,
    createElement: (tagName) => new FakeElement(tagName, document),
    addEventListener (name, callback) {
      if (!documentListeners.has(name)) documentListeners.set(name, [])
      documentListeners.get(name).push(callback)
    },
    dispatch (name, event = {}) {
      for (const callback of documentListeners.get(name) || []) callback(event)
    }
  }
  document.documentElement = new FakeElement('html', document)
  for (const id of ['wrap', 'toolbar', 'grip', 'status', 'audioSource', 'commands', 'windowControls']) {
    elements.set(id, new FakeElement('div', document))
  }
  elements.get('wrap').dataset.locked = 'off'
  elements.get('toolbar').classList.add('toolbar')

  const callbacks = {}
  const actions = []
  const selectCalls = []
  const presetCalls = []
  const layoutReports = []
  const iconMarkupCalls = []

  const catalog = initialCatalog || {
    devices: [
      { endpointId: 'lb-1', kind: 'loopback', label: '主扬声器 (Realtek Audio)', isDefault: true, isCommunicationsDefault: true },
      { endpointId: 'mic-usb', kind: 'mic', label: 'Blue Yeti (USB Audio)', isDefault: false, isCommunicationsDefault: false }
    ],
    selectedKind: 'loopback',
    selected: { loopback: null, mic: 'mic-usb' },
    supportsProcessLoopback: false
  }

  const shell = {
    mouseThrough () {},
    dragStart () {},
    dragEnd () {},
    lockToggle () {},
    action: (name) => actions.push(name),
    onInteractionSync: (cb) => { callbacks.interaction = cb },
    onLock: (cb) => { callbacks.lock = cb },
    onConfig: (cb) => { callbacks.config = cb },
    onSnapshot: (cb) => { callbacks.snapshot = cb },
    onAudioLevel: (cb) => { callbacks.audioLevel = cb },
    onRefinementNotice: (cb) => { callbacks.notice = cb },
    onAudioDevicesChanged: (cb) => { callbacks.audioDevices = cb },
    getAudioDevices: async () => ({ ok: true, value: structuredClone(catalog) }),
    refreshAudioDevices: async () => ({ ok: true, value: structuredClone(catalog) }),
    selectAudioDevice: async (request) => {
      selectCalls.push(structuredClone(request))
      if (selectAudioDevice) return selectAudioDevice(request)
      return { ok: true }
    },
    ...(selectPreset
      ? {
          selectPreset: async (request) => {
            presetCalls.push(structuredClone(request))
            return selectPreset(request)
          }
        }
      : {}),
    getToolbarLayoutContext: async () => ({ generation: 3 }),
    reportToolbarLayout: (report) => layoutReports.push(structuredClone(report)),
    getLock: async () => false,
    getConfig: async () => ({}),
    getSnapshot: async () => initialSnapshot || makeSnapshot(),
    getRefinementNotice: async () => null,
    command: async () => ({ ok: true })
  }

  const windowObj = {
    shell,
    Icons: {
      installSprite () {},
      iconMarkup: (name) => {
        iconMarkupCalls.push(name)
        return `<svg data-icon="${name}"></svg>`
      }
    },
    RuntimeView: { buildRuntimeView },
    Appearance: { applyAppearance () {} },
    FIXTURES: { runtime: { unavailable: makeSnapshot({ phase: 'unavailable', capabilities: { canStart: false }, model: { state: 'missing', profile: null, progress: null } }) } },
    ManualWindowDrag: { bindManualWindowDrag: () => ({ cancel () {}, end () {}, isDragging () { return false } }) },
    addEventListener () {}
  }

  vm.runInNewContext(transpileRenderer(path.join(root, 'src', 'toolbar', 'toolbar.ts')), {
    console,
    setTimeout: () => 1,
    clearTimeout () {},
    document,
    requestAnimationFrame: (cb) => cb(),
    cancelAnimationFrame () {},
    ResizeObserver: class { observe () {} disconnect () {} },
    MutationObserver: class { observe () {} disconnect () {} },
    window: windowObj
  })

  function clickButton (button) {
    assert.ok(button, 'button must exist to click')
    for (const cb of elements.get('toolbar').listeners.get('click') || []) cb({ target: button })
  }

  return { actions, callbacks, clickButton, document, elements, iconMarkupCalls, layoutReports, presetCalls, selectCalls }
}

async function flushMicrotasks () {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

test('SEM-F01/F02/F22/J1-DEVICE/J2-DEVICE: toolbar audio capsule supports idle switch, active stop-and-switch with expectedSessionId, open-settings routing, and zero-reflow level', async () => {
  const h = createToolbarHarness()
  await flushMicrotasks()

  const host = h.elements.get('audioSource')
  const trigger = host.children.find((node) => node.dataset.act === 'audio-source-toggle')
  assert.ok(trigger)
  assert.equal(trigger.querySelector('.audio-source-label'), null, 'compact M3 capsule hides verbose text label')
  assert.match(trigger.title, /系统音频/)
  assert.match(trigger.title, /主扬声器/)
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')

  // Idle: click capsule opens single-row inline chooser
  h.elements.get('toolbar').rect = { x: 240, y: 16, width: 344, height: 40, left: 240, top: 16, right: 584, bottom: 56 }
  h.layoutReports.length = 0
  h.clickButton(trigger)
  assert.equal(h.elements.get('wrap').dataset.sourceOpen, 'on')
  assert.equal(h.layoutReports.length, 1, 'expanding inline audio chooser reports updated contour')

  const openDeviceSettings = host.children.find((node) => node.dataset.act === 'open-audio-settings')
  assert.ok(openDeviceSettings)
  h.clickButton(openDeviceSettings)
  assert.deepEqual(h.actions, ['open-audio-settings'])
  assert.equal(h.elements.get('wrap').dataset.sourceOpen, 'off')

  // Idle switch to mic passes saved mic endpointId and no expectedSessionId
  h.clickButton(host.children[0])
  const micOption = host.children.find((node) => node.dataset.act === 'audio-source-switch-mic')
  assert.ok(micOption)
  h.clickButton(micOption)
  await flushMicrotasks()
  assert.deepEqual(h.selectCalls, [{ kind: 'mic', endpointId: 'mic-usb' }])
  assert.equal(h.elements.get('wrap').dataset.sourceOpen, 'off')

  // Listening state: level updates do not re-parse icons or re-report contour
  h.callbacks.snapshot(makeListeningSnapshot({ level: 0.15 }))
  const liveTrigger = host.children.find((node) => node.dataset.act === 'audio-source-toggle')
  const levelWrap = liveTrigger.querySelector('.audio-source-level')
  const levelFill = liveTrigger.querySelector('.audio-source-level-fill')
  assert.equal(levelWrap.dataset.active, 'on')
  assert.ok(Number(levelFill.dataset.level) >= 1)

  h.iconMarkupCalls.length = 0
  h.layoutReports.length = 0
  h.callbacks.snapshot(makeListeningSnapshot({ revision: 5, level: 0.48 }))
  assert.equal(host.children[0], liveTrigger, 'level updates reuse the capsule button node')
  assert.deepEqual(h.iconMarkupCalls, [], 'level updates do not re-parse SVG icons')
  assert.deepEqual(h.layoutReports, [], 'level updates do not trigger contour reports')
  assert.ok(Number(levelFill.dataset.level) > 3)

  // Listening + audioNotice: shows attention status and routes open-settings CTA to action('open-settings')
  h.callbacks.snapshot(makeListeningSnapshot({ revision: 6, level: 0, audioNotice: { ...AUDIO_SILENCE_NOTICE } }))
  assert.equal(h.elements.get('wrap').dataset.attention, 'on')
  assert.equal(h.elements.get('status').querySelector('.status-message').textContent, AUDIO_SILENCE_NOTICE.message)
  const cta = h.elements.get('commands').children.find((node) => node.dataset.act === 'open-settings')
  assert.ok(cta)
  h.clickButton(cta)
  assert.equal(h.actions.at(-1), 'open-settings')

  // Active session: clicking capsule NEVER switches directly; offers stop-and-switch confirmation
  h.selectCalls.length = 0
  h.clickButton(host.children[0])
  assert.equal(h.selectCalls.length, 0, 'opening active-session source chooser must not switch directly')
  const confirmBtn = host.children.find((node) => node.dataset.act === 'audio-source-stop-switch-mic')
  assert.ok(confirmBtn, 'active session shows inline stop-and-switch confirmation')
  assert.match(confirmBtn.children.find((c) => c.tagName === 'SPAN').textContent, /停止并切到麦克风/)

  // Escape cancels without switching and returns focus to trigger
  h.document.dispatch('keydown', { key: 'Escape', preventDefault () {} })
  assert.equal(h.elements.get('wrap').dataset.sourceOpen, 'off')
  assert.equal(h.selectCalls.length, 0)
  assert.equal(h.document.activeElement, host.children[0])

  // Confirming stop-and-switch sends exact expectedSessionId
  h.clickButton(host.children[0])
  h.clickButton(host.children.find((node) => node.dataset.act === 'audio-source-stop-switch-mic'))
  await flushMicrotasks()
  assert.deepEqual(h.selectCalls, [{ kind: 'mic', endpointId: 'mic-usb', expectedSessionId: 'sess-42' }])

  // Transitional state (starting / stopping / recovering): capsule is disabled with reason
  h.callbacks.snapshot(makeSnapshot({
    revision: 7,
    sessionId: 'sess-43',
    phase: 'starting',
    capabilities: { canStart: false, canStop: false, availableSourceIds: ['loopback'] },
    sources: [
      { id: 'mic', label: '麦克风', state: 'unavailable', level: 0 },
      { id: 'loopback', label: '系统音频', state: 'starting', level: 0 }
    ]
  }))
  const disabledTrigger = host.children[0]
  assert.equal(disabledTrigger.disabled, true)
  assert.match(disabledTrigger.title, /暂不可切换音频来源|正在启动/)
  h.clickButton(disabledTrigger)
  assert.equal(h.elements.get('wrap').dataset.sourceOpen, 'off')
})

test('SEM-F01/SEM-T04/J1-DEVICE: failed toolbar audio switch surfaces error and open-audio-settings escape', async () => {
  const h = createToolbarHarness({
    selectAudioDevice: async () => ({
      ok: false,
      code: 'AUDIO_DEVICE_NOT_FOUND',
      message: AUDIO_ERRORS.AUDIO_DEVICE_NOT_FOUND,
      recoverable: true,
      nextAction: 'open-settings'
    })
  })
  await flushMicrotasks()

  const host = h.elements.get('audioSource')
  h.clickButton(host.children[0])
  h.clickButton(host.children.find((node) => node.dataset.act === 'audio-source-switch-mic'))
  await flushMicrotasks()

  assert.equal(h.elements.get('wrap').dataset.sourceOpen, 'off')
  assert.equal(h.elements.get('wrap').dataset.attention, 'on')
  const status = h.elements.get('status')
  assert.equal(status.querySelector('.status-message').textContent, AUDIO_ERRORS.AUDIO_DEVICE_NOT_FOUND)
  const settingsEscape = status.children.find((node) => node.dataset.act === 'open-audio-settings')
  assert.ok(settingsEscape)
  h.clickButton(settingsEscape)
  assert.deepEqual(h.actions, ['open-audio-settings'])
})

test('SEM-F22/F23/J17: toolbar stays single-row within 568 DIP contour width budget and forbids height-overflow popovers', () => {
  const maxContourWidth = WINDOW_LAYOUT.toolbarViewportWidth - WINDOW_LAYOUT.toolbarMargin * 2
  assert.equal(maxContourWidth, 568)
  assert.equal(WINDOW_LAYOUT.toolbarViewportHeight, 72)

  const toolbarCss = fs.readFileSync(path.join(root, 'src', 'toolbar', 'toolbar.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
  const phasesCss = fs.readFileSync(path.join(root, 'src', 'ui', 'shared', 'phases.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')

  assert.match(phasesCss, /\.bar\s*\{[^}]*flex-wrap:\s*nowrap/s)
  assert.match(phasesCss, /\.bar\s*\{[^}]*max-width:\s*100%/s)
  assert.match(toolbarCss, /\.toolbar\s*\{[^}]*overflow:\s*hidden/s)
  assert.doesNotMatch(toolbarCss, /position:\s*(?:fixed|absolute)(?![\s\S]*inset:\s*0)/,
    'toolbar.css must not introduce floating dropdown popovers outside the 40px single row')

  const capsuleMax = Number(toolbarCss.match(/\.audio-source-trigger\s*\{[^}]*max-width:\s*(\d+)px/s)?.[1])
  const attentionCapsuleMax = Number(toolbarCss.match(/\.wrap\[data-attention="on"\]\s+\.audio-source-trigger\s*\{[^}]*max-width:\s*(\d+)px/s)?.[1])
  const lockedAttentionCapsuleMax = Number(toolbarCss.match(/\.wrap\[data-locked="on"\]\[data-attention="on"\]\s+\.audio-source-trigger\s*\{[^}]*max-width:\s*(\d+)px/s)?.[1])
  const lockedAttentionMsgMax = Number(toolbarCss.match(/\.wrap\[data-locked="on"\]\[data-attention="on"\]\s+\.status-message\s*\{[^}]*max-width:\s*(\d+)px/s)?.[1])
  const compactCapsuleMax = Number(toolbarCss.match(/\.wrap\[data-compact-source="on"\]\s+\.audio-source-trigger\s*\{[^}]*max-width:\s*(\d+)px/s)?.[1])

  assert.ok(capsuleMax > 0 && capsuleMax <= 128)
  assert.ok(attentionCapsuleMax > 0 && attentionCapsuleMax <= 88)
  assert.ok(lockedAttentionCapsuleMax > 0 && lockedAttentionCapsuleMax <= 84)
  assert.ok(lockedAttentionMsgMax > 0 && lockedAttentionMsgMax <= 96)
  assert.equal(compactCapsuleMax, 30)

  // Budget check (worst-case locked toolbar with grip=24, pad=20, 2 seps=22, 6 windowControls=190, gaps=12)
  const fixedLockedBase = 20 + 24 + 22 + 190 + 12
  // 1. Quiet listening (pause+stop=62, status icon=18, full capsule)
  assert.ok(fixedLockedBase + 18 + capsuleMax + 62 <= maxContourWidth, 'quiet locked toolbar fits <= 568 DIP')
  // 2. Listening + audioNotice + open-settings CTA (pause+stop+cta=98, status icon+gap+msg, locked-attention capsule)
  assert.ok(fixedLockedBase + 18 + 7 + lockedAttentionMsgMax + lockedAttentionCapsuleMax + 98 <= maxContourWidth,
    'locked listening + audioNotice + CTA fits <= 568 DIP')
  const refinementNoticeMax = Number(toolbarCss.match(/\.status\.refinement-notice\s*\{[^}]*max-width:\s*(\d+)px/s)?.[1])
  assert.ok(refinementNoticeMax > 0 && refinementNoticeMax <= 240)
  // 3. Refinement notice (idle start=30, compact icon-only capsule=30, refinement status <= 240)
  assert.ok(fixedLockedBase + refinementNoticeMax + compactCapsuleMax + 30 <= maxContourWidth,
    'locked refinement notice + compact source capsule fits <= 568 DIP')
})


test('SEM-F01/F14 P1-5: toolbar onAudioLevel updates only source level leaf without full render or layout report', async () => {
  const initialSnapshot = makeListeningSnapshot({ level: 0 })
  const h = createToolbarHarness({ initialSnapshot })
  await flushMicrotasks()
  const reportsBefore = h.layoutReports.length
  const statusNode = h.elements.get('status')
  const triggerNode = h.elements.get('audioSource').children[0]
  const fillNode = triggerNode.querySelector('.audio-source-level-fill')
  assert.ok(fillNode)
  assert.equal(fillNode.dataset.level, '0')

  h.callbacks.audioLevel({ schemaVersion: 1, sessionId: 'sess-42', sourceId: 'loopback', level: 0.45, peak: 0.7 })
  assert.notEqual(fillNode.dataset.level, '0')
  assert.equal(h.elements.get('audioSource').children[0], triggerNode, 'must mutate leaf node in place without rebuild')
  assert.equal(h.elements.get('status'), statusNode)
  assert.equal(h.layoutReports.length, reportsBefore, 'incremental level must not trigger toolbar layout report')

  // Mismatched sessionId is ignored
  const prevLevel = fillNode.dataset.level
  h.callbacks.audioLevel({ schemaVersion: 1, sessionId: 'other-sess', sourceId: 'loopback', level: 0, peak: 0 })
  assert.equal(fillNode.dataset.level, prevLevel)
})

test('SEM-F01/F14 P1-5: AudioDevicePane performs zero React renders on onAudioLevel when inactive, and updates when active', async (t) => {
  const { AudioDevicePane } = await loadRendererModule(path.join(root, 'src', 'settings', 'audio-device-pane.tsx'))
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://settings.test/' })
  const globalKeys = ['window', 'document', 'HTMLElement', 'Event', 'MouseEvent']
  const previous = Object.fromEntries(globalKeys.map((key) => [key, global[key]]))
  Object.assign(global, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent
  })
  global.IS_REACT_ACT_ENVIRONMENT = true
  t.after(async () => {
    await act(async () => reactRoot.unmount())
    dom.window.close()
    for (const [key, value] of Object.entries(previous)) value === undefined ? delete global[key] : (global[key] = value)
    delete global.IS_REACT_ACT_ENVIRONMENT
  })

  let audioLevelCb = null
  const shell = {
    getAudioDevices: async () => ({
      ok: true,
      value: { devices: [], selectedKind: 'loopback', selected: { loopback: null, mic: null }, supportsProcessLoopback: false }
    }),
    onAudioDevicesChanged: () => () => {},
    onAudioProbe: () => () => {},
    onAudioLevel: (cb) => { audioLevelCb = cb; return () => {} }
  }
  let renders = 0
  function ProbeWrapper ({ activePane }) {
    renders += 1
    return React.createElement(AudioDevicePane, {
      shell,
      activePane,
      selectedKind: 'loopback',
      sessionActive: true,
      runtime: makeListeningSnapshot({ level: 0 }),
      sourcePending: false
    })
  }
  const reactRoot = createRoot(dom.window.document.getElementById('root'))
  await act(async () => reactRoot.render(React.createElement(ProbeWrapper, { activePane: false })))
  await flushReact()
  const rendersInactive = renders

  for (let i = 1; i <= 5; i += 1) {
    await act(async () => audioLevelCb({ schemaVersion: 1, sessionId: 'sess-42', sourceId: 'loopback', level: i * 0.15, peak: i * 0.18 }))
  }
  assert.equal(renders, rendersInactive, 'inactive audio pane must have 0 React re-renders on audio levels')

  await act(async () => reactRoot.render(React.createElement(ProbeWrapper, { activePane: true })))
  await flushReact()
  await act(async () => audioLevelCb({ schemaVersion: 1, sessionId: 'sess-42', sourceId: 'loopback', level: 0.49, peak: 0.7 }))
  await flushReact()
  assert.ok(Number(dom.window.document.getElementById('audioLevelMeter').getAttribute('aria-valuenow')) > 0)
})

test('Phase 2 dual-source toolbar switcher supports 会议双路 preset and independent dual meters', async () => {
  const dualSnapshot = makeSnapshot({
    revision: 12,
    sessionId: 'sess-dual',
    phase: 'listening',
    capabilities: { canStart: false, canPause: true, canStop: true, availableSourceIds: ['loopback', 'mic'] },
    sources: [
      { id: 'loopback', label: '系统音频', state: 'active', level: 0.1 },
      { id: 'mic', label: '麦克风', state: 'active', level: 0.0 }
    ]
  })
  const h = createToolbarHarness({
    initialCatalog: {
      devices: [
        { endpointId: 'lb-1', kind: 'loopback', label: '主扬声器', isDefault: true, isCommunicationsDefault: true },
        { endpointId: 'mic-1', kind: 'mic', label: 'USB 麦克风', isDefault: true, isCommunicationsDefault: false }
      ],
      selectedKind: 'dual',
      selected: { loopback: null, mic: null },
      supportsProcessLoopback: false
    },
    initialSnapshot: makeSnapshot(),
    selectPreset: async () => ({ ok: true })
  })
  await flushMicrotasks()

  // Idle switcher exposes 会议双路 / 系统音频 / 麦克风
  const host = h.elements.get('audioSource')
  h.clickButton(host.children[0])
  const dualOption = host.children.find((node) => node.dataset.act === 'audio-source-switch-dual')
  assert.ok(dualOption)
  h.clickButton(dualOption)
  await flushMicrotasks()
  assert.deepEqual(h.presetCalls, [{ preset: 'dual' }])

  // Active dual session exposes dual bars animating independently
  h.callbacks.snapshot(dualSnapshot)
  const trigger = host.children[0]
  assert.match(trigger.title, /建议佩戴耳机/)
  const levelWrap = trigger.querySelector('.audio-source-level')
  const lbFill = trigger.querySelector('.audio-source-level-fill')
  const micFill = trigger.querySelector('.audio-source-level-fill-secondary')
  assert.equal(levelWrap.dataset.active, 'on')
  assert.equal(levelWrap.dataset.dual, 'on')
  assert.ok(micFill)
  const micBefore = micFill.dataset.level
  h.callbacks.audioLevel({ schemaVersion: 1, sessionId: 'sess-dual', sourceId: 'mic', level: 0.62, peak: 0.8 })
  assert.notEqual(micFill.dataset.level, micBefore)
  h.callbacks.audioLevel({ schemaVersion: 1, sessionId: 'sess-dual', sourceId: 'loopback', level: 0.78, peak: 0.9 })
  assert.ok(Number(lbFill.dataset.level) >= 7)

  // Active dual chooser offers stop-and-switch to loopback or mic
  h.clickButton(trigger)
  const stopToLoopback = host.children.find((node) => node.dataset.act === 'audio-source-stop-switch-loopback')
  const stopToMic = host.children.find((node) => node.dataset.act === 'audio-source-stop-switch-mic')
  assert.ok(stopToLoopback && stopToMic)
  h.clickButton(stopToMic)
  await flushMicrotasks()
  assert.deepEqual(h.presetCalls.at(-1), { preset: 'dictation', expectedSessionId: 'sess-dual' })
})

test('Phase 2 dual-source settings audio pane renders dual pickers, anti-echo guidance, and independent meters', async (t) => {
  const h = await createSettingsHarness({
    config: { loopback: true, mic: true, onboardingPreset: 'dual' },
    catalog: {
      devices: [
        { endpointId: 'lb-1', kind: 'loopback', label: '主扬声器', isDefault: true, isCommunicationsDefault: true },
        { endpointId: 'mic-1', kind: 'mic', label: 'USB 会议麦克风', isDefault: true, isCommunicationsDefault: false }
      ],
      selectedKind: 'dual',
      selected: { loopback: null, mic: 'mic-1' },
      supportsProcessLoopback: false
    }
  })
  t.after(() => h.dispose())

  await openSettingsCategory('audio')

  assert.equal(document.querySelector('[data-source="dual"]').getAttribute('aria-checked'), 'true')
  assert.equal(document.querySelector('[data-source="loopback"]').getAttribute('aria-checked'), 'false')
  assert.equal(document.querySelector('[data-source="mic"]').getAttribute('aria-checked'), 'false')
  assert.match(document.getElementById('audioDualEchoNote').textContent, /佩戴耳机/)
  assert.ok(document.getElementById('audioLoopbackSelect'))
  const micSelect = document.getElementById('audioMicSelect')
  assert.ok(micSelect)
  assert.equal(micSelect.value, 'mic-1')

  // Probe mic channel specifically
  await act(async () => domClick(document.getElementById('audioMicProbeToggle')))
  await flushReact()
  assert.deepEqual(h.calls.startAudioProbe, [{ kind: 'mic', endpointId: 'mic-1' }])
  await act(async () => {
    h.callbacks.audioProbe({ probeId: 'probe-1', kind: 'mic', state: 'active', rms: 0.4, peak: 0.7, error: null })
  })
  await flushReact()
  assert.ok(Number(document.getElementById('audioMicMeter').getAttribute('aria-valuenow')) > 0)
  assert.equal(document.getElementById('audioLoopbackMeter').getAttribute('aria-valuenow'), '0')
})

test('Low-volume loopback updates toolbar and settings meters cleanly and preserves peak across snapshot revisions', async (t) => {
  // 1) Toolbar level bar lights up for low-volume loopback (0.0008) and stays 0 on idle dither (0.00002)
  const hToolbar = createToolbarHarness({
    initialSnapshot: makeListeningSnapshot({ revision: 10, level: 0 })
  })
  await flushMicrotasks()
  const trigger = hToolbar.elements.get('audioSource').children[0]
  const fill = trigger.querySelector('.audio-source-level-fill')
  hToolbar.callbacks.audioLevel({ schemaVersion: 1, sessionId: 'sess-42', sourceId: 'loopback', level: 0.00002, peak: 0.00003 })
  assert.equal(fill.dataset.level, '0')
  hToolbar.callbacks.audioLevel({ schemaVersion: 1, sessionId: 'sess-42', sourceId: 'loopback', level: 0.0008, peak: 0.0025 })
  assert.ok(Number(fill.dataset.level) >= 1, 'low-volume loopback should light at least step 1')

  // 2) AudioDevicePane detects low-volume loopback via rms or peak and preserves peak across snapshot revisions
  const hSettings = await createSettingsHarness({
    config: { loopback: true, mic: false, onboardingPreset: 'meeting' },
    initialSnapshot: makeListeningSnapshot({ revision: 20, level: 0 })
  })
  t.after(() => hSettings.dispose())
  await openSettingsCategory('audio')

  await act(async () => {
    hSettings.callbacks.audioLevel({ schemaVersion: 1, sessionId: 'sess-42', sourceId: 'loopback', level: 0.0001, peak: 0.0012 })
  })
  await flushReact()
  assert.match(document.getElementById('audioMeterState').textContent, /已检测到声音/)

  // A runtime snapshot revision bump with RMS-only level must not clobber livePeak back to 0
  await act(async () => {
    hSettings.callbacks.snapshot(makeListeningSnapshot({ revision: 21, level: 0.0001 }))
  })
  await flushReact()
  assert.match(document.getElementById('audioMeterState').textContent, /已检测到声音/)
})
