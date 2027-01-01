'use strict'

require('./dom-bootstrap')

const assert = require('node:assert/strict')
const path = require('node:path')
const test = require('node:test')
const React = require('react')
const { act } = React
const { createRoot } = require('react-dom/client')
const { JSDOM } = require('jsdom')
const { loadRendererModule } = require('./load-renderer-module')

const root = path.resolve(__dirname, '..', '..')

async function loadSettingsView () {
  const filename = path.join(root, 'src', 'settings', 'settings-view.tsx')
  const exports = await loadRendererModule(filename)
  return exports.SettingsView
}

function deferred () {
  let resolve
  let reject
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise })
  return { promise, reject, resolve }
}

async function flush (delay = 0) {
  await act(async () => {
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
  })
}

function click (element) { element.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) }

async function createHarness (overrides = {}) {
  const SettingsView = await loadSettingsView()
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

  const authority = {
    theme: 'dark', systemDark: true, fontSize: 30, opacity: 0.86, toolbarOpacity: 0.82,
    barColor: null, radius: 10, latency: 160, loopback: true, mic: false,
    refinementEnabled: false, onboardingCompleted: true,
    showSpeakerLabels: true,
    captionLockShortcutEnabled: true, captionLockShortcut: ['Control', 'Alt', 'KeyL'], captionLockShortcutStatus: 'active',
    toggleCaptureShortcutEnabled: true, toggleCaptureShortcut: 'CommandOrControl+Alt+S',
    toggleCaptionVisibilityShortcutEnabled: true, toggleCaptionVisibilityShortcut: 'CommandOrControl+Alt+H',
    closeToTray: false,
    ...overrides
  }
  const configRequests = []
  const presetRequests = []
  const recordingRequests = []
  let navigateCb = null
  dom.window.ManualWindowDrag = {
    bindManualWindowDrag: () => ({ end () {} }),
    isInteractiveDragEvent: () => false
  }
  dom.window.shell = {
    closeSettings () {}, dragStart () {}, dragEnd () {},
    onConfig: () => () => {},
    onSnapshot: () => () => {},
    onModelStatus: () => () => {},
    onNavigate: (cb) => { navigateCb = cb; return () => { navigateCb = null } },
    onCaption: () => () => {},
    onCaptionState: () => () => {},
    onSummaryUpdated: () => () => {},
    onAudioDevicesChanged: () => () => {},
    onAudioProbe: () => () => {},
    onAudioLevel: () => () => {},
    getConfig: async () => structuredClone(authority),
    getSnapshot: async () => ({ revision: 1, sessionId: null, capabilities: { availableProfiles: ['fast'], limitations: [] } }),
    getModelStatus: async () => ({
      schemaVersion: 1,
      core: { state: 'missing', progress: 0, downloadedBytes: 0, totalBytes: 1, error: null },
      refinement: { state: 'missing', progress: 0, downloadedBytes: 0, totalBytes: 1, error: null },
      resources: [], canInstall: true, canInstallRefinement: true, canCancelInstall: false
    }),
    getAudioDevices: async () => ({
      ok: true,
      value: { devices: [], selectedKind: 'loopback', selected: { loopback: null, mic: null }, supportsProcessLoopback: false }
    }),
    getRecognitionSettings: async () => ({
      ok: true,
      value: { revision: 1, strategy: 'local-only', appKey: '', modelLabel: '', cloudDisclosureAccepted: false, credential: { present: false } }
    }),
    listSessions: async () => ({ ok: true, value: { items: [], nextCursor: null } }),
    getLiveMeetingState: async () => ({ ok: true, value: { activeSession: null, captionState: null, summary: null } }),
    listGlossaryTerms: async () => ({ ok: true, value: { items: [] } }),
    getLlmState: async () => ({
      ok: true,
      value: { schemaVersion: 1, activeProfileId: null, profiles: [], preferences: { autoSummarizeOnStop: true, autoRefreshMinutes: 0, useGlossary: true } }
    }),
    getMcpState: async () => ({
      ok: true,
      value: { enabled: false, running: false, port: 47890, url: 'http://127.0.0.1:47890/mcp', hasToken: false, maskedToken: '', lastError: null, tools: [] }
    }),
    setConfig (patch) { const request = deferred(); configRequests.push({ patch, request }); return request.promise },
    setCaptionLockShortcutRecording: async (request) => { recordingRequests.push(request); return { ok: true } },
    selectPreset (preset) { const request = deferred(); presetRequests.push({ preset, request }); return request.promise },
    installModelResources: async () => ({ ok: false }),
    installRefinementModel: async () => ({ ok: false }),
    cancelModelInstall: async () => ({ ok: false }),
    setRefinementPreference: async () => ({ ok: false })
  }

  const reactRoot = createRoot(dom.window.document.getElementById('root'))
  await act(async () => reactRoot.render(React.createElement(SettingsView)))
  await flush()
  return {
    authority, configRequests, dom, presetRequests, recordingRequests,
    async navigate (target) {
      await act(async () => navigateCb?.(target))
      await flush()
    },
    async dispose () {
      await act(async () => reactRoot.unmount())
      dom.window.close()
      for (const [key, value] of Object.entries(previous)) value === undefined ? delete global[key] : (global[key] = value)
      delete global.IS_REACT_ACT_ENVIRONMENT
    }
  }
}

async function openSettingsSection (section) {
  await act(async () => click(document.querySelector('[data-rail="settings"]')))
  await flush()
  if (section && section !== 'display') {
    await act(async () => click(document.querySelector(`.nav-item[data-pane="${section}"]`)))
    await flush()
  }
}

test('SEM-F23/J18: appearance previews immediately, failed persistence restores authority, and speaker toggle persists', async (t) => {
  const harness = await createHarness(); t.after(() => harness.dispose())
  await openSettingsSection('display')

  const light = document.querySelector('[data-seg="theme"] [data-val="light"]')
  await act(async () => click(light))
  await flush()
  assert.equal(document.documentElement.dataset.theme, 'light')
  assert.equal(light.classList.contains('on'), true)
  assert.equal(harness.configRequests.length, 0, 'preview must not wait on persistence')

  await flush(140)
  assert.equal(harness.configRequests.length, 1)
  assert.deepEqual(harness.configRequests[0].patch, { theme: 'light' })
  await act(async () => harness.configRequests[0].request.resolve({ ok: false, message: '设置未保存' }))
  await flush()
  assert.equal(document.documentElement.dataset.theme, 'dark')
  assert.equal(document.querySelector('[data-seg="theme"] [data-val="dark"]').classList.contains('on'), true)
  assert.equal(document.getElementById('settingsStatus').textContent, '设置未保存')

  const speakerToggle = document.getElementById('showSpeakerLabelsToggle')
  assert.equal(speakerToggle.checked, true)
  await act(async () => click(speakerToggle))
  assert.deepEqual(harness.configRequests[1].patch, { showSpeakerLabels: false })
  await act(async () => harness.configRequests[1].request.resolve({ ok: true }))
  await flush()
  assert.equal(speakerToggle.checked, false)
})

test('SEM-F23/J18: source command exposes pending feedback and rolls back after an authoritative rejection', async (t) => {
  const harness = await createHarness(); t.after(() => harness.dispose())
  await openSettingsSection('audio')
  await act(async () => click(document.querySelector('[data-source="mic"]')))
  await flush()
  assert.equal(harness.presetRequests.length, 1)
  assert.equal(harness.presetRequests[0].preset, 'dictation')
  assert.equal(document.getElementById('settingsStatus').textContent, '正在切换监听模式…')
  assert.equal(document.querySelector('[data-source="mic"]').disabled, true)
  assert.equal(document.querySelector('[data-source="loopback"]').disabled, true)

  await act(async () => harness.presetRequests[0].request.resolve({ ok: false, message: '监听模式未保存' }))
  await flush()
  assert.equal(document.getElementById('settingsStatus').textContent, '监听模式未保存')
  assert.equal(document.querySelector('[data-source="loopback"]').getAttribute('aria-checked'), 'true')
  assert.equal(document.querySelector('[data-source="mic"]').getAttribute('aria-checked'), 'false')
  assert.equal(document.querySelector('[data-source="mic"]').disabled, false)
})

test('M3 workspace renders 4-item Navigation Rail, mounts only active destination/sub-tab, and routes deep-links', async (t) => {
  const harness = await createHarness(); t.after(() => harness.dispose())
  const railIds = [...document.querySelectorAll('.m3-rail-item')].map((item) => item.dataset.rail)
  const railLabels = [...document.querySelectorAll('.m3-rail-item .m3-rail-label')].map((item) => item.textContent)
  assert.deepEqual(railIds, ['meetings', 'glossary', 'ai-mcp', 'settings'])
  assert.deepEqual(railLabels, ['会议记录', '术语表', 'AI 与 MCP', '设置'])

  // Conditional mounting: only meetings is mounted initially
  assert.ok(document.querySelector('[data-pane="meetings"]'))
  assert.equal(document.querySelector('[data-pane="glossary"]'), null)
  assert.equal(document.querySelector('[data-pane="llm"]'), null)
  assert.equal(document.querySelector('[data-pane="display"]'), null)
  assert.equal(document.querySelector('[data-rail="agentContext"]'), null)
  assert.equal(document.querySelector('[data-rail="agentModel"]'), null)

  // Deep-link into AI & MCP -> mcp sub-tab mounts only MCP
  await harness.navigate({ pane: 'ai-mcp', tab: 'mcp' })
  assert.ok(document.querySelector('[data-pane="mcp"]'))
  assert.equal(document.querySelector('[data-pane="llm"]'), null)

  await act(async () => click(document.querySelector('[data-aimcp-tab="llm"]')))
  await flush()
  assert.ok(document.querySelector('[data-pane="llm"]'))
  assert.equal(document.querySelector('[data-pane="mcp"]'), null)

  // Deep-link into legacy 'audio' and verify all 6 settings tabs
  await harness.navigate('audio')
  assert.ok(document.querySelector('[data-pane="audio"]'))
  const sectionIds = [...document.querySelectorAll('.nav-item')].map((item) => item.dataset.pane)
  assert.deepEqual(sectionIds, ['display', 'audio', 'asr', 'resources', 'shortcuts', 'about'])
})

function shortcutKey (code, type, extra = {}) {
  document.getElementById('captionShortcutInput').dispatchEvent(new window.KeyboardEvent(type, { bubbles: true, cancelable: true, code, key: code === 'Escape' ? 'Escape' : code, ...extra }))
}
async function openShortcutRecorder () {
  await openSettingsSection('shortcuts')
  await act(async () => click(document.getElementById('captionShortcutRecord')))
  await flush()
}

test('SEM-F22/F23/J17-SHORTCUT: right Alt and AltGr record a draft, then save explicitly and return keyboard focus', async (t) => {
  const h = await createHarness(); t.after(() => h.dispose()); await openShortcutRecorder()
  assert.equal(document.activeElement.id, 'captionShortcutInput')
  await act(async () => {
    shortcutKey('ControlLeft', 'keydown'); shortcutKey('AltRight', 'keydown', { ctrlKey: true, altKey: true })
    assert.equal(document.getElementById('captionShortcutSave').disabled, true)
    shortcutKey('AltRight', 'keyup'); shortcutKey('ControlLeft', 'keyup')
  })
  await flush()
  assert.equal(document.getElementById('captionShortcutInput').value, '右 Alt')
  assert.equal(document.getElementById('captionShortcutSave').disabled, false)
  assert.equal(h.configRequests.length, 0)
  await act(async () => { shortcutKey('AltRight', 'keydown', { ctrlKey: true, altKey: true }); shortcutKey('AltRight', 'keyup') })
  await flush()
  assert.equal(document.getElementById('captionShortcutInput').value, '右 Alt')
  await act(async () => click(document.getElementById('captionShortcutSave')))
  assert.deepEqual(h.configRequests[0].patch, { captionLockShortcut: ['AltRight'] })
  await act(async () => { Object.assign(h.authority, h.configRequests[0].patch); h.configRequests[0].request.resolve({ ok: true }) })
  await flush()
  assert.equal(document.getElementById('captionShortcutInput'), null)
  assert.equal(document.getElementById('captionShortcutCurrent').textContent, '右 Alt')
  assert.equal(document.activeElement.id, 'captionShortcutRecord')
  assert.deepEqual(h.recordingRequests.map(r => r.recording), [true, false])
})

test('SEM-F22/SEM-T04/J17-SHORTCUT: saving rejection retains the current shortcut and the editable draft', async (t) => {
  const h = await createHarness(); t.after(() => h.dispose()); await openShortcutRecorder()
  await act(async () => {
    shortcutKey('ControlRight', 'keydown'); shortcutKey('KeyK', 'keydown'); shortcutKey('KeyK', 'keyup'); shortcutKey('ControlRight', 'keyup')
  })
  await act(async () => click(document.getElementById('captionShortcutSave')))
  await act(async () => h.configRequests[0].request.resolve({ ok: false, message: '设置未保存' })); await flush()
  assert.equal(document.getElementById('captionShortcutCurrent').textContent, 'Ctrl+Alt+L')
  assert.equal(document.getElementById('captionShortcutInput').value, '右 Ctrl+K')
  assert.equal(document.getElementById('captionShortcutError').textContent, '设置未保存')
  await act(async () => click(document.getElementById('captionShortcutCancel'))); await flush()
  assert.equal(document.getElementById('captionShortcutInput'), null)
  assert.equal(h.recordingRequests.at(-1).recording, false)
})

test('SEM-F22/SEM-T04/J17-SHORTCUT: Escape, blur, navigation and a late recording reply restore the shortcut without saving', async (t) => {
  const h = await createHarness(); t.after(() => h.dispose()); await openShortcutRecorder()
  await act(async () => shortcutKey('Escape', 'keydown')); await flush()
  assert.equal(document.activeElement.id, 'captionShortcutRecord')
  await act(async () => click(document.getElementById('captionShortcutRecord'))); await flush()
  await act(async () => window.dispatchEvent(new window.Event('blur'))); await flush()
  assert.equal(document.getElementById('captionShortcutInput'), null)
  await act(async () => click(document.getElementById('captionShortcutRecord'))); await flush()
  await act(async () => click(document.querySelector('.nav-item[data-pane="display"]'))); await flush()
  assert.equal(h.recordingRequests.at(-1).recording, false)
  await act(async () => click(document.querySelector('.nav-item[data-pane="shortcuts"]'))); await flush()
  const reply = deferred()
  window.shell.setCaptionLockShortcutRecording = request => request.recording ? reply.promise : Promise.resolve({ ok: true })
  await act(async () => click(document.getElementById('captionShortcutRecord')))
  await act(async () => window.dispatchEvent(new window.Event('blur')))
  await act(async () => reply.resolve({ ok: true })); await flush()
  assert.equal(document.getElementById('captionShortcutInput'), null)
  assert.equal(h.configRequests.length, 0)
})

test('SEM-F22/J17-SHORTCUT: disabling retains the recorded key; restoring defaults explicitly re-enables Ctrl+Alt+L', async (t) => {
  const h = await createHarness({ captionLockShortcut: ['AltRight'] }); t.after(() => h.dispose())
  await openSettingsSection('shortcuts')
  await act(async () => click(document.getElementById('captionShortcutEnabled')))
  assert.deepEqual(h.configRequests[0].patch, { captionLockShortcutEnabled: false })
  await act(async () => { h.authority.captionLockShortcutEnabled = false; h.configRequests[0].request.resolve({ ok: true }) }); await flush()
  assert.equal(document.getElementById('captionShortcutEnabled').checked, false)
  assert.equal(document.getElementById('captionShortcutCurrent').textContent, '右 Alt')
  await act(async () => click(document.getElementById('captionShortcutReset')))
  assert.deepEqual(h.configRequests[1].patch, { captionLockShortcut: ['Control', 'Alt', 'KeyL'], captionLockShortcutEnabled: true })
  await act(async () => { Object.assign(h.authority, h.configRequests[1].patch); h.configRequests[1].request.resolve({ ok: true }) }); await flush()
  assert.equal(document.getElementById('captionShortcutEnabled').checked, true)
  assert.equal(document.getElementById('captionShortcutCurrent').textContent, 'Ctrl+Alt+L')
})

test('M3 shortcuts and exit pane defaults to direct exit (closeToTray=false) and switches cleanly via radio cards', async (t) => {
  const h = await createHarness(); t.after(() => h.dispose())
  await openSettingsSection('shortcuts')

  assert.equal(document.getElementById('captureShortcutCurrent').textContent, 'Ctrl+Alt+S')
  assert.equal(document.getElementById('visibilityShortcutCurrent').textContent, 'Ctrl+Alt+H')
  assert.equal(document.getElementById('closeBehaviorExit').checked, true)
  assert.equal(document.getElementById('closeBehaviorTray').checked, false)

  // Start recording toggleCapture hotkey
  await act(async () => click(document.getElementById('captureShortcutRecord')))
  await flush()
  const input = document.getElementById('desktopShortcutInput')
  assert.ok(input)

  // Pressing Ctrl+Alt+L collides with lock shortcut and rejects draft
  await act(async () => input.dispatchEvent(new window.KeyboardEvent('keydown', {
    bubbles: true, cancelable: true, code: 'KeyL', key: 'l', ctrlKey: true, altKey: true
  })))
  await flush()
  assert.match(document.getElementById('desktopShortcutError').textContent, /冲突/)
  assert.equal(document.getElementById('desktopShortcutSave').disabled, true)

  // Pressing Ctrl+Shift+M succeeds and saves cleanly
  await act(async () => input.dispatchEvent(new window.KeyboardEvent('keydown', {
    bubbles: true, cancelable: true, code: 'KeyM', key: 'm', ctrlKey: true, shiftKey: true
  })))
  await flush()
  assert.equal(document.getElementById('desktopShortcutSave').disabled, false)
  await act(async () => click(document.getElementById('desktopShortcutSave')))
  assert.deepEqual(h.configRequests[0].patch, {
    toggleCaptureShortcut: 'CommandOrControl+Shift+M',
    toggleCaptureShortcutEnabled: true
  })
  await act(async () => {
    Object.assign(h.authority, h.configRequests[0].patch)
    h.configRequests[0].request.resolve({ ok: true })
  })
  await flush()
  assert.equal(document.getElementById('captureShortcutCurrent').textContent, 'Ctrl+Shift+M')

  // Switching radio card to tray persists { closeToTray: true }
  await act(async () => click(document.getElementById('closeBehaviorTray')))
  assert.deepEqual(h.configRequests[1].patch, { closeToTray: true })
  await act(async () => {
    Object.assign(h.authority, h.configRequests[1].patch)
    h.configRequests[1].request.resolve({ ok: true })
  })
  await flush()
  assert.equal(document.getElementById('closeBehaviorTray').checked, true)
  assert.equal(document.getElementById('closeBehaviorExit').checked, false)
})

test('M3 titlebar ASR status card displays active local/cloud model beside Logo, exposes full ONNX details, and navigates to ASR pane', async (t) => {
  const harness = await createHarness({ refinementEnabled: true })
  t.after(() => harness.dispose())

  const card = document.getElementById('titlebarAsrCard')
  assert.ok(card, 'titlebar ASR card must render beside the top-left Logo')
  assert.equal(card.dataset.mode, 'warning')
  assert.match(card.textContent, /本地 ONNX/)
  assert.match(card.textContent, /x-asr-160ms/)
  assert.match(card.textContent, /未下载/)

  await act(async () => click(card))
  await flush()
  assert.ok(document.querySelector('section[data-pane="asr"]'))
  assert.match(document.body.textContent, /sherpa-onnx-x-asr-160ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05/)
  assert.match(document.body.textContent, /silero_vad\.onnx/)
  assert.match(document.body.textContent, /sherpa-onnx-x-asr-zipformer-transducer-zh-en-punct-int8-2026-06-03/)

  await openSettingsSection('resources')
  assert.match(document.body.textContent, /sherpa-onnx-x-asr-160ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05/)
  assert.match(document.body.textContent, /silero_vad\.onnx/)
})

test('M3 titlebar ASR status card reflects cloud DashScope model and live fallback status accurately', async (t) => {
  const SettingsView = await loadSettingsView()
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://settings.test/' })
  const globalKeys = ['window', 'document', 'HTMLElement', 'Event', 'MouseEvent']
  const previous = Object.fromEntries(globalKeys.map((key) => [key, global[key]]))
  Object.assign(global, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true
  })

  let pushSnapshot = null
  dom.window.shell = {
    closeSettings () {}, dragStart () {}, dragEnd () {},
    onConfig: () => () => {},
    onSnapshot: (cb) => { pushSnapshot = cb; return () => { pushSnapshot = null } },
    onModelStatus: () => () => {},
    onNavigate: () => () => {},
    onCaption: () => () => {},
    onCaptionState: () => () => {},
    onSummaryUpdated: () => () => {},
    onAudioDevicesChanged: () => () => {},
    onAudioProbe: () => () => {},
    onAudioLevel: () => () => {},
    getConfig: async () => ({
      theme: 'dark', systemDark: true, fontSize: 30, opacity: 0.86, toolbarOpacity: 0.82,
      barColor: null, radius: 10, latency: 160, loopback: true, mic: false,
      refinementEnabled: false, onboardingCompleted: true, showSpeakerLabels: true,
      captionLockShortcutEnabled: true, captionLockShortcut: ['Control', 'Alt', 'KeyL'],
      toggleCaptureShortcutEnabled: true, toggleCaptureShortcut: 'CommandOrControl+Alt+S',
      toggleCaptionVisibilityShortcutEnabled: true, toggleCaptionVisibilityShortcut: 'CommandOrControl+Alt+H',
      closeToTray: false
    }),
    getSnapshot: async () => ({ revision: 1, sessionId: null, capabilities: { availableProfiles: ['fast'], limitations: [] } }),
    getModelStatus: async () => ({
      schemaVersion: 1,
      core: { state: 'ready', progress: 1, downloadedBytes: 1, totalBytes: 1, error: null },
      refinement: { state: 'missing', progress: 0, downloadedBytes: 0, totalBytes: 1, error: null },
      resources: [], canInstall: false, canInstallRefinement: true, canCancelInstall: false
    }),
    getRecognitionSettings: async () => ({
      ok: true,
      value: {
        revision: 3,
        strategy: 'cloud-primary',
        cloudProvider: 'dashscope',
        appKey: '',
        modelLabel: '',
        dashscopeModel: 'qwen3-asr-flash-realtime',
        dashscopeProtocol: 'auto',
        dashscopeVocabularyId: '',
        cloudDisclosureAccepted: true,
        region: 'cn-beijing',
        credential: { present: false, scope: 'absent' },
        dashscopeCredential: { present: true, scope: 'persistent' },
        loadError: null
      }
    }),
    listSessions: async () => ({ ok: true, value: { items: [], nextCursor: null } }),
    getLiveMeetingState: async () => ({ ok: true, value: { activeSession: null, captionState: null, summary: null } })
  }

  const reactRoot = createRoot(dom.window.document.getElementById('root'))
  t.after(async () => {
    await act(async () => reactRoot.unmount())
    dom.window.close()
    for (const [key, value] of Object.entries(previous)) value === undefined ? delete global[key] : (global[key] = value)
    delete global.IS_REACT_ACT_ENVIRONMENT
  })

  await act(async () => reactRoot.render(React.createElement(SettingsView)))
  await flush()

  const card = document.getElementById('titlebarAsrCard')
  assert.equal(card.dataset.mode, 'cloud')
  assert.equal(card.dataset.live, 'false')
  assert.match(card.textContent, /云端 · 百炼/)
  assert.match(card.textContent, /qwen3-asr-flash-realtime/)

  await act(async () => pushSnapshot({
    revision: 2,
    sessionId: 'sess-live-1',
    capabilities: { availableProfiles: ['fast'], limitations: [] },
    recognition: {
      resultStatus: 'known',
      binding: {
        strategy: 'cloud-primary',
        provider: 'dashscope',
        region: 'cn-beijing',
        configRevision: 3,
        projectRef: null,
        modelLabel: 'qwen3-asr-flash-realtime',
        parameters: { protocol: 'realtime', input_audio_format: 'pcm', sample_rate: 16000, turn_detection_type: 'server_vad' }
      },
      actualProvider: 'dashscope',
      fallbackCode: null,
      fallbackAtMs: null,
      faultCode: null,
      faultAtMs: null
    }
  }))
  await flush()
  assert.equal(card.dataset.mode, 'cloud')
  assert.equal(card.dataset.live, 'true')
  assert.match(card.textContent, /运行中/)

  await act(async () => pushSnapshot({
    revision: 3,
    sessionId: 'sess-live-1',
    phase: 'listening',
    capabilities: { availableProfiles: ['fast'], limitations: [], canRefine: true },
    recognition: {
      resultStatus: 'known',
      binding: {
        strategy: 'cloud-primary',
        provider: 'dashscope',
        region: 'cn-beijing',
        configRevision: 3,
        projectRef: null,
        modelLabel: 'qwen3-asr-flash-realtime',
        parameters: { protocol: 'realtime', input_audio_format: 'pcm', sample_rate: 16000, turn_detection_type: 'server_vad' }
      },
      actualProvider: 'local',
      fallbackCode: 'DASHSCOPE_CONNECTION_CLOSED',
      fallbackAtMs: 500,
      faultCode: null,
      faultAtMs: null
    }
  }))
  await flush()
  assert.equal(card.dataset.mode, 'fallback')
  assert.match(card.textContent, /本地 · 已降级/)
  assert.match(card.textContent, /x-asr-160ms/)

  // Paused and error phases must NOT falsely claim '运行中'
  await act(async () => pushSnapshot({
    revision: 4,
    sessionId: 'sess-live-2',
    phase: 'paused',
    capabilities: { availableProfiles: ['fast'], limitations: [], canRefine: true },
    recognition: {
      resultStatus: 'known',
      binding: {
        strategy: 'local-only',
        provider: 'local',
        region: null,
        configRevision: 3,
        projectRef: null,
        modelLabel: '',
        parameters: null
      },
      actualProvider: 'local',
      fallbackCode: null,
      fallbackAtMs: null,
      faultCode: null,
      faultAtMs: null
    }
  }))
  await flush()
  assert.equal(card.dataset.mode, 'local')
  assert.equal(card.dataset.live, 'false')
  assert.match(card.textContent, /已暂停/)
  assert.doesNotMatch(card.textContent, /运行中/)

  await act(async () => pushSnapshot({
    revision: 5,
    sessionId: 'sess-live-2',
    phase: 'error',
    capabilities: { availableProfiles: ['fast'], limitations: [], canRefine: true },
    recognition: {
      resultStatus: 'known',
      binding: {
        strategy: 'local-only',
        provider: 'local',
        region: null,
        configRevision: 3,
        projectRef: null,
        modelLabel: '',
        parameters: null
      },
      actualProvider: 'local',
      fallbackCode: null,
      fallbackAtMs: null,
      faultCode: null,
      faultAtMs: null
    }
  }))
  await flush()
  assert.equal(card.dataset.mode, 'warning')
  assert.equal(card.dataset.live, 'false')
  assert.match(card.textContent, /会话异常/)
})

test('M3 titlebar ASR card syncs immediately on refinement toggle, live local refinement, core error, and recognition settings load failure', async (t) => {
  const SettingsView = await loadSettingsView()
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://settings.test/' })
  const globalKeys = ['window', 'document', 'HTMLElement', 'Event', 'MouseEvent']
  const previous = Object.fromEntries(globalKeys.map((key) => [key, global[key]]))
  Object.assign(global, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true
  })

  let pushSnapshot = null
  let pushModelStatus = null
  const cfgState = {
    theme: 'dark', systemDark: true, fontSize: 30, opacity: 0.86, toolbarOpacity: 0.82,
    barColor: null, radius: 10, latency: 160, loopback: true, mic: false,
    refinementEnabled: false, onboardingCompleted: true, showSpeakerLabels: true,
    captionLockShortcutEnabled: true, captionLockShortcut: ['Control', 'Alt', 'KeyL'],
    toggleCaptureShortcutEnabled: true, toggleCaptureShortcut: 'CommandOrControl+Alt+S',
    toggleCaptionVisibilityShortcutEnabled: true, toggleCaptionVisibilityShortcut: 'CommandOrControl+Alt+H',
    closeToTray: false
  }
  dom.window.shell = {
    closeSettings () {}, dragStart () {}, dragEnd () {},
    onConfig: () => () => {},
    onSnapshot: (cb) => { pushSnapshot = cb; return () => { pushSnapshot = null } },
    onModelStatus: (cb) => { pushModelStatus = cb; return () => { pushModelStatus = null } },
    onNavigate: () => () => {},
    onCaption: () => () => {},
    onCaptionState: () => () => {},
    onSummaryUpdated: () => () => {},
    onAudioDevicesChanged: () => () => {},
    onAudioProbe: () => () => {},
    onAudioLevel: () => () => {},
    getConfig: async () => structuredClone(cfgState),
    getSnapshot: async () => ({ revision: 1, sessionId: null, phase: 'idle', capabilities: { availableProfiles: ['fast'], limitations: [], canRefine: true } }),
    getModelStatus: async () => ({
      schemaVersion: 1,
      core: { state: 'ready', progress: 1, downloadedBytes: 1, totalBytes: 1, error: null },
      refinement: { state: 'ready', progress: 1, downloadedBytes: 1, totalBytes: 1, error: null },
      resources: [], canInstall: false, canInstallRefinement: false, canCancelInstall: false
    }),
    getRecognitionSettings: async () => ({
      ok: true,
      value: {
        revision: 1, strategy: 'local-only', cloudProvider: 'dashscope', appKey: '', modelLabel: '',
        dashscopeModel: 'paraformer-realtime-v2', dashscopeProtocol: 'auto', dashscopeVocabularyId: '',
        cloudDisclosureAccepted: false, region: 'cn-beijing',
        credential: { present: false, scope: 'absent' },
        dashscopeCredential: { present: false, scope: 'absent' },
        loadError: null
      }
    }),
    setRefinementPreference: async (enabled) => {
      cfgState.refinementEnabled = enabled
      return { ok: true, value: structuredClone(cfgState) }
    },
    listSessions: async () => ({ ok: true, value: { items: [], nextCursor: null } }),
    getLiveMeetingState: async () => ({ ok: true, value: { activeSession: null, captionState: null, summary: null } })
  }

  const reactRoot = createRoot(dom.window.document.getElementById('root'))
  t.after(async () => {
    await act(async () => reactRoot.unmount())
    dom.window.close()
    for (const [key, value] of Object.entries(previous)) value === undefined ? delete global[key] : (global[key] = value)
    delete global.IS_REACT_ACT_ENVIRONMENT
  })

  await act(async () => reactRoot.render(React.createElement(SettingsView)))
  await flush()

  const card = document.getElementById('titlebarAsrCard')
  assert.equal(card.dataset.mode, 'local')
  assert.doesNotMatch(card.textContent, /含精修/)

  // Toggling refinementEnabled immediately updates the titlebar card
  await openSettingsSection('resources')
  await act(async () => click(document.getElementById('refinementPreferenceToggle')))
  await flush()
  assert.match(card.textContent, /含精修/)

  // Live local session with capabilities.canRefine=true reflects '运行中 · 含精修' (not dead runtime.refinement)
  await act(async () => pushSnapshot({
    revision: 2,
    sessionId: 'sess-local-refined',
    phase: 'listening',
    capabilities: { availableProfiles: ['fast'], limitations: [], canRefine: true },
    recognition: {
      resultStatus: 'known',
      binding: { strategy: 'local-only', provider: 'local', region: null, configRevision: 1, projectRef: null, modelLabel: '', parameters: null },
      actualProvider: 'local', fallbackCode: null, fallbackAtMs: null, faultCode: null, faultAtMs: null
    }
  }))
  await flush()
  assert.equal(card.dataset.live, 'true')
  assert.match(card.textContent, /运行中 · 含精修/)

  // Return to idle and push core model error state -> '安装失败'
  await act(async () => pushSnapshot({
    revision: 3, sessionId: null, phase: 'idle',
    capabilities: { availableProfiles: [], limitations: [], canRefine: false }
  }))
  await act(async () => pushModelStatus({
    schemaVersion: 1,
    core: { state: 'error', progress: 0, downloadedBytes: 0, totalBytes: 1, error: { code: 'NETWORK' } },
    refinement: { state: 'missing', progress: 0, downloadedBytes: 0, totalBytes: 1, error: null },
    resources: [], canInstall: true, canInstallRefinement: true, canCancelInstall: false
  }))
  await flush()
  assert.equal(card.dataset.mode, 'warning')
  assert.match(card.textContent, /安装失败/)

  // If RecognitionSettingsPane fails to load settings (e.g. IPC unavailable), titlebar card reflects '识别异常'
  dom.window.shell.getRecognitionSettings = async () => ({ ok: false, code: 'NLS_SETTINGS_UNAVAILABLE' })
  await act(async () => click(card))
  await flush()
  assert.equal(card.dataset.mode, 'warning')
  assert.match(card.textContent, /识别异常/)
})
