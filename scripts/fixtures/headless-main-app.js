'use strict'

const assert = require('node:assert/strict')
const { writeSync } = require('node:fs')
const { app, BrowserWindow, dialog } = require('electron')
const { installHeadlessTestMode, isHeadlessTest } = require('../../src/main/headless-test-mode')

// The fixture is never permitted to open a visible application.
if (!isHeadlessTest()) app.exit(64)
else run()

function run () {
  const mode = process.env.SPEECH_AGENT_FIXTURE_MODE
  const unexpectedModal = () => {
    writeSync(2, 'unexpected native modal\n')
    app.exit(70)
  }
  if (mode === 'blocked-dialog') dialog.showErrorBox = unexpectedModal
  installHeadlessTestMode(app, dialog)
  if (mode === 'blocked-dialog') {
    dialog.showErrorBox('SYNTHETIC_PRIVATE_ERROR', 'SYNTHETIC_PRIVATE_ERROR')
    return
  }
  app.setPath('userData', process.env.SPEECH_AGENT_FIXTURE_DATA)
  if (mode === 'uncaught') {
    setImmediate(() => { throw new Error('SYNTHETIC_PRIVATE_ERROR') })
    return
  }
  if (mode === 'rejection') {
    void Promise.reject(new Error('SYNTHETIC_PRIVATE_ERROR'))
    return
  }

  // Record a regression without allowing the test itself to open a dialog.
  for (const method of ['showMessageBox', 'showMessageBoxSync', 'showErrorBox']) {
    dialog[method] = unexpectedModal
  }
  if (mode === 'native-failure') {
    const native = require('../../src/main/caption-input-native')
    native.loadCaptionInputNative = () => { throw new Error('SYNTHETIC_PRIVATE_ERROR') }
  }

  let presentations = 0
  app.on('browser-window-created', (_event, win) => {
    if (win.isVisible() || win.isFocused() || win.isAlwaysOnTop()) presentations++
    for (const event of ['show', 'focus']) win.on(event, () => presentations++)
    win.on('always-on-top-changed', (_event, enabled) => { if (enabled) presentations++ })
  })
  if (mode === 'load-failure') {
    const config = require.resolve('../../src/config')
    Object.defineProperty(require.cache, config, {
      get () { throw new Error('SYNTHETIC_PRIVATE_ERROR') }
    })
  }
  require('./load-product-main')()
  if (mode !== 'windows') return
  void app.whenReady().then(async () => {
    const toolbar = await waitFor(() => findWindow('toolbar'))
    await waitFor(() => toolbar.webContents.executeJavaScript('Boolean(window.shell)'))
    for (const action of ['settings', 'history', 'agent']) {
      await toolbar.webContents.executeJavaScript(`window.shell.action('${action}')`)
      const win = await waitFor(() => findWindow(action))
      await waitFor(() => !win.webContents.isLoadingMainFrame())
    }

    assert.equal(BrowserWindow.getAllWindows().length, 5)
    for (const win of BrowserWindow.getAllWindows()) {
      win.show()
      win.showInactive()
      win.focus()
      win.moveTop()
      win.setAlwaysOnTop(true, 'screen-saver')
      assert.equal(win.isVisible(), false)
      assert.equal(win.isFocused(), false)
      assert.equal(win.isAlwaysOnTop(), false)
    }
    assert.equal(presentations, 0)
    process.stdout.write('five-hidden-windows\n')
    app.quit()
  })
}

function findWindow (role) {
  return BrowserWindow.getAllWindows().find(win => win.webContents.getURL().includes(`/${role}/`))
}

async function waitFor (probe) {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    const result = await probe()
    if (result) return result
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('fixture window readiness timeout')
}
