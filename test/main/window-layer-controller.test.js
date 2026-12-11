'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')

const root = path.resolve(__dirname, '..', '..')

class FakeEmitter {
  constructor () { this.listeners = new Map() }
  on (name, callback) {
    if (!this.listeners.has(name)) this.listeners.set(name, [])
    this.listeners.get(name).push(callback)
  }
  emit (name, ...args) {
    for (const callback of this.listeners.get(name) || []) callback(...args)
  }
}

class FakeWindow extends FakeEmitter {
  constructor (name, calls) {
    super()
    this.name = name
    this.calls = calls
    this.destroyed = false
    this.focused = false
    this.minimized = false
    this.failMove = false
    this.failPromote = false
    this.failDemote = false
    this.webContents = new FakeEmitter()
  }
  isDestroyed () { return this.destroyed }
  isFocused () { return this.focused }
  isMinimized () { return this.minimized }
  setAlwaysOnTop (on, level) {
    this.calls.push([this.name, 'always-on-top', on, level || null])
    if (on && this.failPromote) throw new Error('promote failed')
    if (!on && this.failDemote) throw new Error('demote failed')
  }
  moveTop () {
    this.calls.push([this.name, 'move-top'])
    if (this.failMove) throw new Error('move failed')
  }
}

function fixture (extra = {}) {
  const { WindowLayerController } = require('../../src/main/window-layer-controller')
  const calls = []
  const faults = []
  const caption = new FakeWindow('caption', calls)
  const toolbar = new FakeWindow('toolbar', calls)
  const settings = new FakeWindow('settings', calls)
  const history = new FakeWindow('history', calls)
  const controller = new WindowLayerController({
    getCaptionWindow: () => caption,
    getToolbarWindow: () => toolbar,
    onFault: (fault) => faults.push(fault),
    ...extra
  })
  controller.bindForegroundWindow(settings, 'settings')
  controller.bindForegroundWindow(history, 'history')
  return { calls, caption, controller, faults, history, settings, toolbar }
}

test('SEM-F22/J17 S1: normal windows never go topmost; focus yields overlays below and blur restores screen-saver', async () => {
  const { calls, controller, history, settings } = fixture()

  settings.emit('focus')
  assert.equal(controller.getActiveRole(), 'settings')
  history.emit('focus')
  assert.equal(controller.getActiveRole(), 'history')
  settings.emit('blur')
  assert.equal(controller.getActiveRole(), 'history')
  history.emit('blur')
  assert.equal(controller.getActiveRole(), null)
  assert.equal(calls.some((call) => call[2] === true), false, 'blur does not reorder in the activation stack')
  await new Promise(setImmediate)

  assert.equal(calls.some(([name, op]) => (name === 'settings' || name === 'history') && op === 'always-on-top'), false)
  assert.deepEqual(calls, [
    ['caption', 'always-on-top', false, null],
    ['toolbar', 'always-on-top', false, null],
    ['caption', 'move-top'],
    ['toolbar', 'move-top'],
    ['settings', 'move-top'],
    ['caption', 'always-on-top', false, null],
    ['toolbar', 'always-on-top', false, null],
    ['caption', 'move-top'],
    ['toolbar', 'move-top'],
    ['history', 'move-top'],
    ['caption', 'always-on-top', true, 'screen-saver'],
    ['toolbar', 'always-on-top', true, 'screen-saver']
  ])
})

test('SEM-F22/J17 S1: placeOverlaysBehind is invoked on focus and restoreWindowStack preserves active > toolbar > caption', () => {
  const placements = []
  const { calls, caption, controller, history, toolbar } = fixture({
    placeOverlaysBehind: (aux, tb, cap) => {
      placements.push([aux.name, tb.name, cap.name])
      return true
    }
  })
  history.emit('focus')
  calls.length = 0

  controller.restoreWindowStack()
  assert.deepEqual(placements, [
    ['history', 'toolbar', 'caption'],
    ['history', 'toolbar', 'caption']
  ])
  assert.deepEqual(calls, [
    ['caption', 'always-on-top', false, null],
    ['toolbar', 'always-on-top', false, null]
  ])

  history.emit('blur')
  calls.length = 0
  controller.restoreWindowStack()
  assert.deepEqual(calls, [
    ['caption', 'always-on-top', true, 'screen-saver'],
    ['toolbar', 'always-on-top', true, 'screen-saver']
  ])
})

test('SEM-F22/J17 S1: close, minimize, renderer destruction, and layer failures clean up idempotently with fixed diagnostics', async () => {
  const { calls, caption, controller, faults, history, settings, toolbar } = fixture()

  settings.emit('focus')
  settings.webContents.emit('destroyed')
  settings.webContents.emit('destroyed')
  await new Promise(setImmediate)
  assert.equal(controller.getActiveRole(), null)
  assert.equal(calls.filter((call) => call[0] === 'caption' && call[2] === true).length, 1)
  assert.equal(calls.filter((call) => call[0] === 'toolbar' && call[2] === true).length, 1)

  history.emit('focus')
  history.minimized = true
  history.emit('minimize')
  assert.equal(controller.getActiveRole(), null)
  history.minimized = false

  caption.failDemote = true
  history.emit('focus')
  assert.equal(controller.getActiveRole(), null)
  assert.deepEqual(faults, [{ role: 'history', code: 'promote-failed' }])
  caption.failDemote = false

  history.emit('focus')
  toolbar.failPromote = true
  history.emit('blur')
  assert.equal(controller.getActiveRole(), null)
  await new Promise(setImmediate)
  assert.deepEqual(faults.at(-1), { role: 'history', code: 'demote-failed' })
  toolbar.failPromote = false

  history.destroyed = true
  history.emit('closed')
  history.emit('blur')
  assert.equal(controller.getActiveRole(), null)
})

test('SEM-F22/J17 S1: switching directly between normal windows avoids topmost flicker on blur', () => {
  const { calls, controller, history, settings } = fixture()
  settings.focused = true
  settings.emit('focus')
  calls.length = 0

  settings.focused = false
  history.focused = true
  settings.emit('blur')
  assert.equal(controller.getActiveRole(), 'history')
  assert.equal(calls.some((call) => call[2] === true), false)
})

test('SEM-F22/J17 and SEM-F24/J19: main routes z-order and app visibility through their controllers', () => {
  const main = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8')

  assert.match(main, /new WindowLayerController\(\{/)
  assert.match(main, /windowLayerController\.bindForegroundWindow\(settingsWin, 'settings'\)/)
  assert.match(main, /windowLayerController\.bindForegroundWindow\(historyWin, 'history'\)/)
  assert.match(main, /function dock \(\{ restoreStack = true, captionBounds = null \} = \{\}\)\s*[\s\S]*toolbarDockInvariantBinding\?\.writeBounds\(nextBounds\)[\s\S]*if \(restoreStack\) windowLayerController\.restoreWindowStack\(\)/)
  assert.match(main, /applicationWindowLifecycleController\.showAuxiliaryWindow\(settingsWin, 'settings'\)/)
  assert.match(main, /applicationWindowLifecycleController\.showAuxiliaryWindow\(historyWin, 'history'\)/)
})

test('SEM-F22/J17 S1: Agent participates in foreground handoff and demotes on blur', async () => {
  const { calls, controller, history } = fixture()
  const agent = new FakeWindow('agent', calls)
  controller.bindForegroundWindow(agent, 'agent')
  history.emit('focus')
  agent.emit('focus')
  assert.equal(controller.getActiveRole(), 'agent')
  assert.equal(calls.some(([name, op]) => name === 'agent' && op === 'always-on-top'), false)
  history.emit('focus')
  agent.emit('blur')
  assert.equal(controller.getActiveRole(), 'history')
  history.emit('blur')
  assert.equal(controller.getActiveRole(), null)
  await new Promise(setImmediate)
  assert.deepEqual(calls.slice(-2), [
    ['caption', 'always-on-top', true, 'screen-saver'],
    ['toolbar', 'always-on-top', true, 'screen-saver']
  ])
})

test('SEM-F22/J17 P0-4: WindowLayerController tracks auxiliary size-move state and cleans up on close', () => {
  const callbacks = new Map()
  const paused = []
  let disposed = 0
  const { controller, settings } = fixture({
    observeWindowSizeMove: (win, cb) => {
      win.getNativeWindowHandle = () => Buffer.from([1])
      callbacks.set(win, cb)
      return () => { disposed += 1 }
    },
    onSizeMoveChanged: (active) => paused.push(active)
  })
  const agent = new FakeWindow('agent', [])
  agent.getNativeWindowHandle = () => Buffer.from([2])
  controller.bindForegroundWindow(agent, 'agent')
  assert.equal(controller.isAuxiliarySizeMoveActive(), false)

  callbacks.get(agent)(true)
  assert.equal(controller.isAuxiliarySizeMoveActive(), true)
  assert.deepEqual(paused, [true])

  agent.emit('closed')
  assert.equal(controller.isAuxiliarySizeMoveActive(), false)
  assert.deepEqual(paused, [true, false])
  assert.equal(disposed, 1)
  assert.ok(settings)
})
