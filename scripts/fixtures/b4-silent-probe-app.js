'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')

if (process.argv.includes('--preload-count')) {
  const Module = require('node:module')
  const load = Module._load
  const before = new Set(Object.keys(require.cache))
  let bridgeExposures = 0
  Module._load = function (specifier, ...args) {
    if (specifier === 'electron') {
      return { contextBridge: { exposeInMainWorld: () => bridgeExposures++ }, ipcRenderer: { on () {}, send () {} } }
    }
    return load.call(this, specifier, ...args)
  }
  try {
    require('../../src/preload/settings')
  } finally {
    Module._load = load
  }
  const modules = Object.keys(require.cache).filter(file => !before.has(file))
  assert.equal(bridgeExposures, 1)
  process.stdout.write(JSON.stringify({
    modules: modules.length,
    yaml: modules.filter(file => /[\\/]yaml[\\/]dist[\\/]/.test(file)).length
  }) + '\n')
} else {
  runElectronProbe()
}

function runElectronProbe () {
  const { app, BrowserWindow, dialog, ipcMain } = require('electron')
  const { installHeadlessTestMode, isHeadlessTest } = require('../../src/main/headless-test-mode')
  const userData = process.env.SPEECH_AGENT_B4_FIXTURE_DATA
  if (!isHeadlessTest() || !userData || !path.isAbsolute(userData)) {
    app.exit(64)
    return
  }
  app.setPath('userData', userData)
  installHeadlessTestMode(app, dialog)

  const CHANNELS = require('../../src/main/ipc/channels')
  const { ConfigStore, ONBOARDING_PRESETS } = require('../../src/main/services/config-store')
  const { ApplicationWindowLifecycleController } = require('../../src/main/application-window-lifecycle-controller')
  const store = new ConfigStore(path.join(userData, 'config.json'))
  store.load()
  store.applyPreset(ONBOARDING_PRESETS[0])

  const windows = new Set()
  const ready = new Set()
  let presentations = 0
  let actualForwardTrue = 0
  let audioDeviceRequests = 0
  let openStarted = null
  let warmOpenMs = null
  let settingsOpenCount = 0
  let hideCalls = 0
  let settings = null
  const closeCleanup = { shortcut: 0, modelTests: 0, audioProbe: 0, gestures: 0 }
  let stage = 'startup'
  let stats = null
  const fail = error => {
    require('node:fs').writeSync(2, JSON.stringify({ code: 'b4-silent-probe-failed', stage, assertion: error?.code === 'ERR_ASSERTION' }) + '\n')
    app.exit(1)
  }
  app.on('browser-window-created', (_event, win) => {
    windows.add(win)
    win.once('ready-to-show', () => ready.add(win))
    if (win.isVisible() || win.isFocused()) presentations++
    win.on('show', () => presentations++)
    win.on('focus', () => { if (win.isFocused()) presentations++ })
  })

  const originalIgnore = BrowserWindow.prototype.setIgnoreMouseEvents
  BrowserWindow.prototype.setIgnoreMouseEvents = function (...args) {
    if (args[1]?.forward === true) actualForwardTrue++
    return originalIgnore.apply(this, args)
  }
  const originalHandle = ipcMain.handle
  ipcMain.handle = function (channel, handler) {
    return originalHandle.call(this, channel, channel === CHANNELS.AUDIO_DEVICES_GET
      ? (event, ...args) => {
        if (event.sender.getURL().includes('/settings/')) audioDeviceRequests++
        return handler(event, ...args)
      }
      : handler)
  }
  ipcMain.prependListener(CHANNELS.TOOLBAR_ACTION, (_event, action) => {
    if (action === 'settings') openStarted = performance.now()
  })

  // Observe the real cleanup methods without replacing their behavior.
  function countCall (object, method, key, predicate = () => true) {
    const original = object[method]
    object[method] = function (...args) {
      if (predicate(...args)) closeCleanup[key]++
      return original.apply(this, args)
    }
  }
  const { CaptionLockShortcutController } = require('../../src/main/caption-lock-shortcut-controller')
  const { ManualWindowInteractionController } = require('../../src/main/manual-window-interaction-controller')
  const { AudioDeviceService } = require('../../src/main/audio-device-service')
  countCall(CaptionLockShortcutController.prototype, 'setRecording', 'shortcut', value => value === false)
  countCall(ManualWindowInteractionController.prototype, 'stopAll', 'gestures')
  countCall(AudioDeviceService.prototype, 'stopProbe', 'audioProbe')
  const { ModelAccessRuntime } = require('../../src/agent/model-access/runtime')
  countCall(ModelAccessRuntime.prototype, 'cancelAllModelTests', 'modelTests')

  const originalShowAuxiliary = ApplicationWindowLifecycleController.prototype.showAuxiliaryWindow
  ApplicationWindowLifecycleController.prototype.showAuxiliaryWindow = function (win, role) {
    const result = originalShowAuxiliary.call(this, win, role)
    if (role === 'settings') {
      if (settings) assert.equal(win, settings)
      settingsOpenCount++
      if (openStarted !== null) warmOpenMs = +(performance.now() - openStarted).toFixed(3)
    }
    return result
  }

  const findWindow = (role) => [...windows].find(win =>
    !win.isDestroyed() && win.webContents.getURL().replaceAll('\\', '/').includes('/' + role + '/'))
  require('./load-product-main')()
  app.whenReady().then(async () => {
    stage = 'prewarm'
    const toolbar = await waitFor(() => findWindow('toolbar'))
    settings = await waitFor(() => findWindow('settings'))
    stage = 'prewarm-ready'
    await waitFor(() => ready.has(settings))
    stage = 'prewarm-render'
    await waitFor(() => settings.webContents.executeJavaScript(
      "Boolean(document.querySelector('[data-pane=display][aria-current=page]'))"
    ))
    stage = 'prewarm-unpresented'
    assert.equal(settingsOpenCount, 0)
    assert.equal(settings.isVisible(), false)
    stage = 'prewarm-no-audio'
    assert.equal(audioDeviceRequests, 0)
    const originalHide = settings.hide.bind(settings)
    settings.hide = () => { hideCalls++; return originalHide() }

    stage = 'settings-open'
    await toolbar.webContents.executeJavaScript("window.shell.action('settings')")
    await waitFor(() => settingsOpenCount === 1)
    const firstOpenMs = warmOpenMs
    assert.ok(firstOpenMs >= 0 && firstOpenMs < 15)
    stage = 'settings-close'
    const beforeClose = { ...closeCleanup }
    await settings.webContents.executeJavaScript("document.getElementById('close').click()")
    await waitFor(() => hideCalls === 1)
    for (const key of Object.keys(beforeClose)) assert.ok(closeCleanup[key] > beforeClose[key])
    assert.equal(settings.isDestroyed(), false)
    assert.equal(settings.isVisible(), false)
    await toolbar.webContents.executeJavaScript("window.shell.action('settings')")
    await waitFor(() => settingsOpenCount === 2)
    settings.close()
    assert.equal(hideCalls, 2)
    assert.equal(findWindow('settings'), settings)

    stage = 'settings-pane'
    await toolbar.webContents.executeJavaScript("window.shell.action('open-audio-settings')")
    await waitFor(() => settings.webContents.executeJavaScript(
      "Boolean(document.querySelector('[data-pane=audio][aria-current=page]'))"
    ))
    await waitFor(() => audioDeviceRequests > 0)
    settings.close()
    const completedWarmWindow = settings
    settings.destroy()
    settings = null
    stage = 'settings-cold-pane'
    await toolbar.webContents.executeJavaScript("window.shell.action('open-audio-settings')")
    settings = await waitFor(() => findWindow('settings'))
    await waitFor(() => ready.has(settings) && settings.webContents.executeJavaScript(
      "Boolean(document.querySelector('[data-pane=audio][aria-current=page]'))"
    ))
    assert.notEqual(settings, completedWarmWindow)

    stats = process.platform === 'win32' ? await probeWin32(BrowserWindow, label => { stage = label }) : {}
    stage = 'quit'
    app.once('will-quit', () => {
      try {
        stage = 'quit-destroyed'
        assert.equal(settings.isDestroyed(), true)
        stage = 'quit-no-forward'
        assert.equal(actualForwardTrue, 0)
        stage = 'quit-no-presentation'
        assert.equal(presentations, 0)
        require('node:fs').writeSync(1, JSON.stringify({
          status: 'pass', firstOpenMs, hiddenCloses: hideCalls,
          presentations, actualForwardTrue, closeCleanupVerified: true, coldPaneNavigated: true,
          quitDestroyedSettings: true, ...stats
        }) + '\n')
      } catch (error) { fail(error) }
    })
    app.quit()
  }).catch(fail)
}

async function waitFor (predicate) {
  const deadline = Date.now() + 9000
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('b4 probe condition timed out')
}

async function probeWin32 (BrowserWindow, stage) {
  const { CaptionNativeHitController } = require('../../src/main/caption-native-hit-controller')
  const { WindowInteractionGenerationController } = require('../../src/main/window-interaction-generation-controller')
  const { WindowLayerController } = require('../../src/main/window-layer-controller')
  const { ToolbarLayoutState } = require('../../src/main/window-layout-contract')
  const { createOverlayGestureTerminal } = require('../../src/main/overlay-gesture-terminal')
  const { loadCaptionInputNative, restoreOverlaysTopmost, placeOverlaysBehind } = require('../../src/main/caption-input-native')
  const addon = loadCaptionInputNative()
  const windows = Object.create(null)
  // Off-screen test coordinates avoid interference from unrelated desktop windows.
  function hidden (role, opts) {
    const win = new BrowserWindow({ frame: false, ...opts, show: false, skipTaskbar: true, alwaysOnTop: false })
    windows[role] = win
    return win
  }

  stage('native-hit')
  const caption = hidden('caption', { x: -12000, y: -10000, width: 920, height: 190, transparent: true })
  const toolbar = hidden('toolbar', { x: -11704, y: -9976, width: 600, height: 72, transparent: true })
  const settings = hidden('settings', { ...toolbar.getContentBounds() })
  const history = hidden('history', { x: -13000, y: -10000, width: 200, height: 100 })
  const capHwnd = caption.getNativeWindowHandle()
  const tbHwnd = toolbar.getNativeWindowHandle()
  const settingsHwnd = settings.getNativeWindowHandle()
  const historyHwnd = history.getNativeWindowHandle()
  const inspect = (win) => addon.inspectWindow(win.getNativeWindowHandle())
  let restoreCalls = 0
  const layers = new WindowLayerController({
    getCaptionWindow: () => caption, getToolbarWindow: () => toolbar,
    placeOverlaysBehind: (...args) => placeOverlaysBehind(addon, ...args),
    restoreOverlaysTopmost: (...args) => { restoreCalls++; return restoreOverlaysTopmost(addon, ...args) }
  })
  layers.bindForegroundWindow(settings, 'settings')
  layers.bindForegroundWindow(history, 'history')

  let pointer = { x: -14000, y: -14000 }
  let physical = { x: -14000, y: -14000 }
  const winFor = role => windows[role]
  const isOccluded = role => {
    const win = role === 'caption' ? caption : toolbar
    const other = role === 'caption' ? toolbar : caption
    return addon.isOverlayPointOccluded(win.getNativeWindowHandle(), other.getNativeWindowHandle(), physical.x, physical.y, true)
  }
  function pointIn (win, x, y) {
    const bounds = win.getContentBounds()
    const rect = inspect(win).rect
    pointer = { x: bounds.x + x, y: bounds.y + y }
    physical = {
      x: rect.left + Math.round(x * rect.width / bounds.width),
      y: rect.top + Math.round(y * rect.height / bounds.height)
    }
  }
  const layout = new ToolbarLayoutState()
  const generation = new WindowInteractionGenerationController({
    getWindow: winFor,
    getCursorScreenPoint: () => pointer,
    getLocked: () => false,
    sendSync: () => true,
    isMouseThroughSuppressed: (role, ignore) => addon.auxiliarySizeMoveActive() ||
      (!ignore && ((role === 'caption' && layers.getActiveRole() !== null) || isOccluded(role)))
  })
  const samples = (win, role) => ({
    // The production poll requires visibility. Feed the real geometry and HWND
    // through a visibility boundary so the fixture never shows a window.
    role, isVisible: () => true, isDestroyed: () => win.isDestroyed(),
    isMinimized: () => win.isMinimized(), getBounds: () => win.getContentBounds()
  })
  const hit = new CaptionNativeHitController({
    getCaptionWindow: () => samples(caption, 'caption'), getToolbarWindow: () => samples(toolbar, 'toolbar'),
    getCursorScreenPoint: () => pointer, getInteractionState: () => generation.getState(),
    getLocked: () => false, getToolbarOverlap: () => layout.getOverlap(),
    getToolbarViewportRect: () => layout.getViewportRect(), isGestureActive: () => addon.auxiliarySizeMoveActive(),
    isPointOccluded: (win) => isOccluded(win.role),
    isAuxiliaryWindowActive: () => layers.getActiveRole() !== null,
    applyNativeHit: (intent) => generation.applyCaptionNativeHit(intent),
    applyToolbarNativeHit: (intent) => generation.applyToolbarNativeHit(intent),
    nativeHitIsCurrent: (role, solid) => generation.nativeHitIsCurrent(role, solid)
  })

  try {
    assert.equal(restoreOverlaysTopmost(addon, toolbar, caption), true)
    hit.evaluate()
    assert.equal(inspect(toolbar).transparentStyle, true)
    assert.equal(inspect(caption).transparentStyle, true)
    pointIn(toolbar, 40, 30)
    hit.evaluate()
    assert.equal(inspect(toolbar).transparentStyle, false)
    assert.equal(inspect(caption).transparentStyle, true)
    pointIn(caption, 100, 100)
    hit.evaluate()
    assert.equal(inspect(toolbar).transparentStyle, true)
    assert.equal(inspect(caption).transparentStyle, false)
    settings.emit('focus')
    hit.evaluate()
    assert.equal(inspect(caption).transparentStyle, true)
    pointIn(toolbar, 40, 30)
    assert.equal(isOccluded('toolbar'), true)
    hit.evaluate()
    generation.acceptMouseThrough('toolbar', { generation: 1, ignore: false })
    assert.equal(inspect(toolbar).transparentStyle, true)
    settings.setIgnoreMouseEvents(true)
    assert.equal(isOccluded('toolbar'), false)
    hit.evaluate()
    assert.equal(inspect(toolbar).transparentStyle, false)
    settings.setIgnoreMouseEvents(false)

    stage('native-stack')
    settings.emit('blur')
    assert.equal(restoreCalls, 0)
    assert.equal(inspect(toolbar).topmostStyle, false)
    history.emit('focus')
    await new Promise(setImmediate)
    assert.equal(restoreCalls, 0)
    history.emit('blur')
    await new Promise(setImmediate)
    assert.equal(restoreCalls, 1)
    assert.equal(addon.isWindowAbove(tbHwnd, capHwnd), true)
    assert.equal(inspect(toolbar).topmostStyle, true)
    assert.equal(inspect(caption).topmostStyle, true)
    assert.equal(inspect(toolbar).visibleStyle, false)
    assert.equal(inspect(caption).visibleStyle, false)
    const electronTopmostMatches = toolbar.isAlwaysOnTop() && caption.isAlwaysOnTop()

    stage('native-sizemove')
    const settingsStates = []
    const historyStates = []
    assert.equal(addon.observeAuxiliarySizeMove(settingsHwnd, v => settingsStates.push(v)), true)
    assert.equal(addon.observeAuxiliarySizeMove(historyHwnd, v => historyStates.push(v)), true)
    addon.probeSendWindowMessage(settingsHwnd, 0x0231)
    addon.probeSendWindowMessage(historyHwnd, 0x0231)
    addon.probeSendWindowMessage(settingsHwnd, 0x0232)
    assert.equal(addon.auxiliarySizeMoveActive(), true)
    const beforeMoveIgnore = inspect(toolbar).transparentStyle
    generation.acceptMouseThrough('toolbar', { generation: 1, ignore: !beforeMoveIgnore })
    assert.equal(inspect(toolbar).transparentStyle, beforeMoveIgnore)
    history.destroy()
    await waitFor(() => historyStates.length === 2 && settingsStates.length === 2)
    assert.deepEqual(settingsStates, [true, false])
    assert.deepEqual(historyStates, [true, false])
    assert.equal(addon.auxiliarySizeMoveActive(), false)

    stage('native-gestures')
    let stopped = 0
    const terminal = createOverlayGestureTerminal({
      getActiveSenderId: () => caption.webContents.id,
      stopInteractions: () => { stopped++ },
      resetInteractionGeneration: () => true,
      degradeInteractions: () => {},
      isSelfPacedNativeGestureActive: () => addon.overlayGestureActive()
    })
    terminal.bind({ role: 'caption', webContents: caption.webContents })
    const baseline = [inspect(caption).rect, inspect(toolbar).rect]
    let captionWidth = 920
    for (let i = 0; i < 20; i++) {
      const drag = i % 2 === 0
      const step = i % 4 < 2 ? 2 : -2
      const options = drag
        ? { mode: 'drag', ticks: 2, stepX: step, stepY: 0, offsetX: 296, offsetY: 24 }
        : { mode: 'resize', ticks: 2, stepX: step, stepY: 0, edgeMask: 4,
            startW: captionWidth, startH: 190, minW: 480, maxW: 1600, minH: 140, maxH: 420 }
      stage(drag ? 'native-drag-run' : 'native-resize-run')
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('gesture deadline')), 3000)
        assert.equal(addon.beginOverlayGestureProbe(capHwnd, tbHwnd, options, event => {
          if (event.type !== 'end') return
          clearTimeout(timeout)
          if (addon.getOverlayProbeTicks() !== 2 || !event.moved) {
            reject(new Error('gesture ticks or movement incomplete'))
            return
          }
          if (!drag) captionWidth = event.width
          resolve()
        }), true)
        assert.equal(addon.overlayGestureActive(), true)
        caption.webContents.emit('before-mouse-event', {}, { type: 'mouseMove', modifiers: [] })
      })
    }
    stage('native-gesture-terminal')
    assert.equal(stopped, 0)
    stage('native-gesture-dimensions')
    const size = (rect) => [rect.width, rect.height]
    assert.deepEqual(size(inspect(caption).rect), size(baseline[0]))
    assert.deepEqual(size(inspect(toolbar).rect), size(baseline[1]))
    return { nativeOcclusion: true, restoreCalls, electronTopmostMatches, independentSizeMove: true, gestures: 20, dragMoveStops: stopped }
  } finally {
    layers.dispose()
    for (const win of Object.values(windows)) if (!win.isDestroyed()) win.destroy()
  }
}
