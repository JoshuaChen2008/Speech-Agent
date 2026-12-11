'use strict'

const { writeSync } = require('node:fs')

const installedApps = new WeakSet()
const failureCodes = new Set([
  'application-startup-failed',
  'overlay-startup-native-input-failed',
  'overlay-startup-timeout',
  'overlay-startup-geometry-failed',
  'overlay-startup-load-failed',
  'native-dialog-blocked',
  'uncaught-exception',
  'unhandled-rejection'
])
const nativeDialogs = [
  'showMessageBox', 'showMessageBoxSync', 'showErrorBox',
  'showOpenDialog', 'showOpenDialogSync', 'showSaveDialog',
  'showSaveDialogSync', 'showCertificateTrustDialog'
]

function isHeadlessTest () {
  return process.env.SPEECH_AGENT_HEADLESS_TEST === '1'
}

function createTestAwareWindow (BrowserWindow, options) {
  if (!isHeadlessTest()) return new BrowserWindow(options)
  const win = new BrowserWindow({
    ...options,
    show: false,
    skipTaskbar: true,
    alwaysOnTop: false,
    webPreferences: { ...options.webPreferences, disableDialogs: true }
  })
  for (const method of ['show', 'showInactive', 'focus', 'moveTop', 'minimize', 'maximize', 'restore']) {
    win[method] = () => {}
  }
  const setAlwaysOnTop = win.setAlwaysOnTop?.bind(win)
  win.setAlwaysOnTop = (enabled, ...args) => {
    if (!enabled) setAlwaysOnTop?.(false, ...args)
  }
  const setSkipTaskbar = win.setSkipTaskbar?.bind(win)
  win.setSkipTaskbar = () => setSkipTaskbar?.(true)
  return win
}

function exitHeadlessTest (app, code) {
  if (!isHeadlessTest()) return false
  const diagnostic = failureCodes.has(code) ? code : 'application-startup-failed'
  try {
    // A synchronous write survives immediate Electron shutdown.
    writeSync(2, JSON.stringify({ scope: 'headless-test', code: diagnostic }) + '\n')
  } finally {
    app.exit(1)
  }
  return true
}

function installHeadlessTestMode (app, dialog) {
  // A plain Node contract test may use the real entry with an Electron stub.
  if (!isHeadlessTest() || process.type !== 'browser' || installedApps.has(app)) return
  installedApps.add(app)
  process.prependListener('uncaughtException', () => exitHeadlessTest(app, 'uncaught-exception'))
  process.prependListener('unhandledRejection', () => exitHeadlessTest(app, 'unhandled-rejection'))
  for (const method of nativeDialogs) {
    if (typeof dialog[method] === 'function') {
      dialog[method] = () => exitHeadlessTest(app, 'native-dialog-blocked')
    }
  }
}

module.exports = { createTestAwareWindow, exitHeadlessTest, installHeadlessTestMode, isHeadlessTest }
