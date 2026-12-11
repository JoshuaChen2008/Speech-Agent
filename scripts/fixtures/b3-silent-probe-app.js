'use strict'

// Hidden-window real-HWND silent probe for Batch 3 (P0-1, P0-2, P0-3, P0-4).
// All BrowserWindows stay show: false and skipTaskbar: true; zero visible UI or modal dialogs.

const { app, BrowserWindow, dialog } = require('electron')
const assert = require('node:assert/strict')
const {
  isAuxiliarySizeMoveActive,
  loadCaptionInputNative,
  observeAuxiliarySizeMove,
  placeOverlaysBehind
} = require('../../src/main/caption-input-native')
const { WindowLayerController } = require('../../src/main/window-layer-controller')
const { CaptionNativeHitController } = require('../../src/main/caption-native-hit-controller')
const { ToolbarLayoutState } = require('../../src/main/window-layout-contract')

const probeData = process.env.SPEECH_AGENT_B3_FIXTURE_DATA
if (process.env.SPEECH_AGENT_HEADLESS_TEST !== '1' || !probeData) {
  app.exit(64)
  return
}
app.setPath('userData', probeData)
app.commandLine.appendSwitch('disable-gpu')

for (const method of ['showMessageBox', 'showMessageBoxSync', 'showErrorBox', 'showOpenDialog', 'showSaveDialog']) {
  if (typeof dialog[method] === 'function') {
    dialog[method] = () => { process.exit(2) }
  }
}

function waitFor (predicate, timeoutMs = 4000, label = 'condition') {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const check = () => {
      try {
        const result = predicate()
        if (result) { resolve(result); return }
      } catch (err) {
        reject(err); return
      }
      if (Date.now() - started >= timeoutMs) {
        reject(new Error(`timeout waiting for ${label}`))
        return
      }
      setTimeout(check, 10)
    }
    check()
  })
}

function runProbeGesture (addon, sourceHwnd, companionHwnd, options) {
  return new Promise((resolve, reject) => {
    const events = []
    const timer = setTimeout(() => reject(new Error(`gesture probe timeout: ${options.mode}`)), 5000)
    const ok = addon.beginOverlayGestureProbe(sourceHwnd, companionHwnd, options, (event) => {
      events.push(event)
      if (event?.type === 'end') {
        clearTimeout(timer)
        resolve({ event, events, ticks: addon.getOverlayProbeTicks() })
      }
    })
    if (!ok) {
      clearTimeout(timer)
      reject(new Error(`failed to start probe: ${options.mode}`))
    }
  })
}

async function main () {
  const addon = loadCaptionInputNative({
    platform: process.platform,
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath
  })
  const created = []
  const hidden = (opts) => {
    const w = new BrowserWindow({
      ...opts,
      show: false,
      skipTaskbar: true,
      webPreferences: { sandbox: false, contextIsolation: true, nodeIntegration: false }
    })
    created.push(w)
    return w
  }

  let hitController = null
  let layerController = null
  try {
    const caption = hidden({
      x: 120, y: 120, width: 920, height: 190,
      frame: false, transparent: true, resizable: false, focusable: false, alwaysOnTop: true
    })
    const toolbar = hidden({
      x: 416, y: 144, width: 600, height: 72,
      useContentSize: true, frame: false, transparent: true, resizable: false, alwaysOnTop: true
    })
    const settings = hidden({
      width: 880, height: 620,
      titleBarStyle: 'hidden', backgroundMaterial: 'none', backgroundColor: '#202020',
      resizable: false, maximizable: false, alwaysOnTop: false
    })
    const history = hidden({
      width: 1060, height: 720, minWidth: 780, minHeight: 520,
      titleBarStyle: 'hidden', backgroundMaterial: 'none', backgroundColor: '#202020',
      resizable: true, maximizable: true, minimizable: true, alwaysOnTop: false
    })
    const agent = hidden({
      width: 720, height: 640, minWidth: 520, minHeight: 420,
      titleBarStyle: 'hidden', backgroundMaterial: 'none', backgroundColor: '#202020',
      resizable: true, maximizable: true, minimizable: true, alwaysOnTop: false
    })

    await Promise.all(created.map(w => w.loadURL('about:blank')))

    const capHwnd = caption.getNativeWindowHandle()
    const tbHwnd = toolbar.getNativeWindowHandle()
    const settingsHwnd = settings.getNativeWindowHandle()
    const historyHwnd = history.getNativeWindowHandle()
    const agentHwnd = agent.getNativeWindowHandle()

    // 1. P0-1 DwmFlush drag & resize + 0px bloat
    const capBefore = addon.inspectWindow(capHwnd).rect
    const tbBefore = addon.inspectWindow(tbHwnd).rect
    const dragResult = await runProbeGesture(addon, capHwnd, tbHwnd, {
      mode: 'drag', ticks: 26, stepX: 2, stepY: 1, offsetX: 296, offsetY: 24
    })
    assert.equal(dragResult.ticks, 26)
    assert.equal(dragResult.event.moved, true)
    assert.ok(dragResult.events.some(e => e.type === 'move'))
    const capAfterDrag = addon.inspectWindow(capHwnd).rect
    const tbAfterDrag = addon.inspectWindow(tbHwnd).rect
    assert.ok(capAfterDrag.left > capBefore.left && capAfterDrag.top > capBefore.top)
    assert.ok(tbAfterDrag.left > tbBefore.left && tbAfterDrag.top > tbBefore.top)
    assert.equal(capAfterDrag.width, capBefore.width)
    assert.equal(capAfterDrag.height, capBefore.height)
    assert.equal(tbAfterDrag.width, tbBefore.width)
    assert.equal(tbAfterDrag.height, tbBefore.height)

    const resizeResult = await runProbeGesture(addon, capHwnd, tbHwnd, {
      mode: 'resize', ticks: 26, stepX: 2, stepY: 1, edgeMask: 6,
      startW: 920, startH: 190, minW: 480, maxW: 1600, minH: 140, maxH: 420
    })
    assert.equal(resizeResult.ticks, 26)
    assert.equal(resizeResult.event.moved, true)
    assert.ok(resizeResult.event.width > 920 && resizeResult.event.height > 190)
    const capAfterResize = addon.inspectWindow(capHwnd).rect
    const tbAfterResize = addon.inspectWindow(tbHwnd).rect
    assert.ok(capAfterResize.width > capAfterDrag.width && capAfterResize.height > capAfterDrag.height)
    assert.equal(tbAfterResize.width, tbAfterDrag.width, 'toolbar width must not bloat during caption resize')
    assert.equal(tbAfterResize.height, tbAfterDrag.height, 'toolbar height must not bloat during caption resize')

    // 2. P0-2 backgroundMaterial: 'none' -> DWMSBT_NONE (1) & topmostStyle: false
    for (const [role, hwnd] of [['settings', settingsHwnd], ['history', historyHwnd], ['agent', agentHwnd]]) {
      const info = addon.inspectWindow(hwnd)
      assert.equal(info.dwmBackdrop, 1, `${role} dwmBackdrop must be DWMSBT_NONE (1)`)
      assert.equal(info.topmostStyle, false, `${role} topmostStyle must be false`)
    }

    // 3. P0-3 S1 Z-order (settings > toolbar > caption) & restore to screen-saver
    // Ensure overlays start topmost as in production.
    caption.setAlwaysOnTop(true, 'screen-saver')
    toolbar.setAlwaysOnTop(true, 'screen-saver')
    assert.equal(addon.inspectWindow(caption.getNativeWindowHandle()).topmostStyle, true)
    assert.equal(addon.inspectWindow(toolbar.getNativeWindowHandle()).topmostStyle, true)

    let pollChecks = 0
    const layoutState = new ToolbarLayoutState()
    layerController = new WindowLayerController({
      getCaptionWindow: () => caption,
      getToolbarWindow: () => toolbar,
      placeOverlaysBehind: (aux, tb, cap) => placeOverlaysBehind(addon, aux, tb, cap),
      observeWindowSizeMove: (win, onStateChanged) => observeAuxiliarySizeMove(addon, win, onStateChanged),
      onSizeMoveChanged: (active) => hitController?.setPaused(active)
    })
    hitController = new CaptionNativeHitController({
      applyNativeHit: () => true,
      getCaptionWindow: () => { pollChecks += 1; return caption },
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      getInteractionState: () => ({ generation: 1, phase: 'resume' }),
      getLocked: () => false,
      getToolbarOverlap: () => layoutState.getOverlap(),
      isGestureActive: () => layerController.isAuxiliarySizeMoveActive() || isAuxiliarySizeMoveActive(addon),
      pollIntervalMs: 10
    })

    layerController.bindForegroundWindow(settings, 'settings')
    layerController.bindForegroundWindow(history, 'history')
    layerController.bindForegroundWindow(agent, 'agent')

    settings.emit('focus')
    assert.equal(layerController.getActiveRole(), 'settings')
    assert.equal(addon.inspectWindow(settingsHwnd).topmostStyle, false)
    assert.equal(addon.inspectWindow(tbHwnd).topmostStyle, false)
    assert.equal(addon.inspectWindow(capHwnd).topmostStyle, false)
    assert.equal(addon.isWindowAbove(settingsHwnd, tbHwnd), true, 'settings must be above toolbar')
    assert.equal(addon.isWindowAbove(tbHwnd, capHwnd), true, 'toolbar must be above caption')

    settings.emit('blur')
    await new Promise(setImmediate)
    assert.equal(layerController.getActiveRole(), null)
    assert.equal(addon.inspectWindow(settingsHwnd).topmostStyle, false)
    assert.equal(addon.inspectWindow(tbHwnd).topmostStyle, true)
    assert.equal(addon.inspectWindow(capHwnd).topmostStyle, true)

    // 4. P0-4 WM_ENTERSIZEMOVE ~ WM_EXITSIZEMOVE pauses hit polling, destroy clears active bit
    hitController.start()
    await waitFor(() => pollChecks >= 2, 2000, 'initial hit poll ticks')
    addon.probeSendWindowMessage(settingsHwnd, 0x0231) // WM_ENTERSIZEMOVE
    assert.equal(addon.auxiliarySizeMoveActive(), true)
    await waitFor(() => hitController.isPaused() === true, 2000, 'hitController paused')
    const pausedBaseline = pollChecks
    await new Promise(resolve => setTimeout(resolve, 90))
    assert.equal(pollChecks, pausedBaseline, 'hitController must execute 0 polls while auxiliary size-move is active')

    addon.probeSendWindowMessage(settingsHwnd, 0x0232) // WM_EXITSIZEMOVE
    assert.equal(addon.auxiliarySizeMoveActive(), false)
    await waitFor(() => hitController.isPaused() === false, 2000, 'hitController resumed')
    await waitFor(() => pollChecks > pausedBaseline, 2000, 'hit polling resumed after WM_EXITSIZEMOVE')

    // Destroy mid-sizemove must clear native & controller active state
    addon.probeSendWindowMessage(settingsHwnd, 0x0231)
    assert.equal(addon.auxiliarySizeMoveActive(), true)
    await waitFor(() => hitController.isPaused() === true, 2000, 'hitController paused before destroy')
    settings.destroy()
    await waitFor(() => !addon.auxiliarySizeMoveActive() && hitController.isPaused() === false, 2000, 'destroy cleanup')

    process.stdout.write(JSON.stringify({
      ok: true,
      dragTicks: dragResult.ticks,
      resizeTicks: resizeResult.ticks,
      dragZeroBloat: true,
      resizeToolbarZeroBloat: true,
      backdropNoneCount: 3,
      s1ZOrderVerified: true,
      sizeMovePauseAndDestroyCleared: true
    }) + '\n', () => app.exit(0))
  } catch (err) {
    process.stderr.write(String(err && err.stack ? err.stack : err) + '\n', () => app.exit(1))
  } finally {
    try { hitController?.stop() } catch {}
    try { layerController?.dispose() } catch {}
    for (const w of created) {
      try { if (!w.isDestroyed()) w.destroy() } catch {}
    }
  }
}

app.whenReady().then(main)
