'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { createTestAwareWindow } = require('../../src/main/headless-test-mode')
const { promptOverlayStartupRecovery } = require('../../src/main/overlay-startup-controller')

const methods = ['show', 'showInactive', 'focus', 'moveTop', 'minimize', 'maximize', 'restore']
class FakeWindow {
  constructor (options) {
    this.options = options
    this.calls = []
    for (const method of methods) this[method] = () => this.calls.push([method])
  }

  setAlwaysOnTop (...args) { this.calls.push(['setAlwaysOnTop', ...args]) }
  setSkipTaskbar (...args) { this.calls.push(['setSkipTaskbar', ...args]) }
}

function setFlag (value) {
  const before = process.env.SPEECH_AGENT_HEADLESS_TEST
  if (value === undefined) delete process.env.SPEECH_AGENT_HEADLESS_TEST
  else process.env.SPEECH_AGENT_HEADLESS_TEST = value
  return () => setFlag(before)
}

test('SEM-T03/J9-CI silent window options and runtime calls prevent native showing and activation', () => {
  const restore = setFlag('1')
  try {
    const options = { show: true, skipTaskbar: false, alwaysOnTop: true, webPreferences: { contextIsolation: true, disableDialogs: false } }
    const win = createTestAwareWindow(FakeWindow, options)
    assert.deepEqual(win.options, {
      show: false, skipTaskbar: true, alwaysOnTop: false,
      webPreferences: { contextIsolation: true, disableDialogs: true }
    })
    assert.equal(options.show, true)
    for (const method of methods) win[method]()
    win.setAlwaysOnTop(true, 'screen-saver')
    assert.deepEqual(win.calls, [])
    win.setAlwaysOnTop(false)
    win.setSkipTaskbar(false)
    assert.deepEqual(win.calls, [['setAlwaysOnTop', false], ['setSkipTaskbar', true]])
  } finally {
    restore()
  }
})

test('SEM-T03/J9-CI silent startup recovery does not call the native dialog', async () => {
  const restore = setFlag('1')
  try {
    const dialog = { showMessageBox () { assert.fail('native recovery dialog was invoked') } }
    assert.equal(await promptOverlayStartupRecovery(dialog, {}, 'overlay-startup-native-input-failed'), 'exit')
  } finally {
    restore()
  }
})

test('SEM-T03/J9-CI normal windows and recovery retain Electron behavior', async () => {
  const restore = setFlag(undefined)
  try {
    const options = { show: true, alwaysOnTop: true }
    const win = createTestAwareWindow(FakeWindow, options)
    assert.equal(win.options, options)
    win.show()
    win.setAlwaysOnTop(true, 'screen-saver')
    assert.deepEqual(win.calls, [['show'], ['setAlwaysOnTop', true, 'screen-saver']])
    let prompts = 0
    const dialog = { async showMessageBox () { prompts++; return { response: 0 } } }
    assert.equal(await promptOverlayStartupRecovery(dialog, win, 'overlay-startup-load-failed'), 'retry')
    assert.equal(prompts, 1)
  } finally {
    restore()
  }
})
