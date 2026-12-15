'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')

const { DEFAULT_DESKTOP_UX_CONFIG, DESKTOP_UX_ERROR_CODES } = require('../../src/contracts/desktop-ux')
const { DesktopShortcutError, DesktopShortcutsController } = require('../../src/main/services/desktop-shortcuts-controller')

function createMockGlobalShortcut () {
  const registered = new Map()
  const denied = new Set()
  return {
    registered,
    denied,
    register (accelerator, callback) {
      if (denied.has(accelerator) || registered.has(accelerator)) return false
      registered.set(accelerator, callback)
      return true
    },
    unregister (accelerator) {
      registered.delete(accelerator)
    },
    trigger (accelerator) {
      registered.get(accelerator)?.()
    }
  }
}

test('DesktopShortcutsController registers both global shortcuts and fires callbacks', () => {
  const gs = createMockGlobalShortcut()
  let captureCount = 0
  let visibilityCount = 0
  const statusEvents = []

  const controller = new DesktopShortcutsController({
    globalShortcut: gs,
    onToggleCapture: () => { captureCount += 1 },
    onToggleCaptionVisibility: () => { visibilityCount += 1 },
    onStatusChanged: (status) => statusEvents.push(status)
  })

  const status = controller.initialize({
    ...DEFAULT_DESKTOP_UX_CONFIG,
    captionLockShortcutEnabled: true,
    captionLockShortcut: ['Control', 'Alt', 'KeyL']
  })

  assert.equal(status.toggleCapture.status, 'active')
  assert.equal(status.toggleCapture.accelerator, 'CommandOrControl+Alt+S')
  assert.equal(status.toggleCaptionVisibility.status, 'active')
  assert.equal(status.toggleCaptionVisibility.accelerator, 'CommandOrControl+Alt+H')

  gs.trigger('CommandOrControl+Alt+S')
  gs.trigger('CommandOrControl+Alt+H')
  assert.equal(captureCount, 1)
  assert.equal(visibilityCount, 1)

  // Suspending unregisters live shortcuts and resumes cleanly afterward
  controller.setSuspended(true)
  assert.equal(gs.registered.size, 0)
  assert.equal(controller.getStatus().toggleCapture.status, 'suspended')

  controller.setSuspended(false)
  assert.equal(gs.registered.size, 2)
  gs.trigger('CommandOrControl+Alt+S')
  assert.equal(captureCount, 2)

  controller.dispose()
  assert.equal(gs.registered.size, 0)
  assert.equal(controller.getStatus().toggleCapture.status, 'disabled')
})

test('DesktopShortcutsController reports conflict without losing working shortcuts or corrupting persistence', () => {
  const gs = createMockGlobalShortcut()
  const controller = new DesktopShortcutsController({ globalShortcut: gs })

  controller.initialize({
    ...DEFAULT_DESKTOP_UX_CONFIG,
    captionLockShortcutEnabled: true,
    captionLockShortcut: ['Control', 'Alt', 'KeyL']
  })

  // Colliding with captionLockShortcut (Control+Alt+L) throws and keeps previous registrations
  let persisted = 0
  assert.throws(
    () => controller.update({
      ...DEFAULT_DESKTOP_UX_CONFIG,
      captionLockShortcutEnabled: true,
      captionLockShortcut: ['Control', 'Alt', 'KeyL'],
      toggleCaptureShortcut: 'CommandOrControl+Alt+L'
    }, () => { persisted += 1 }),
    (err) => err instanceof DesktopShortcutError && err.code === DESKTOP_UX_ERROR_CODES.SHORTCUT_CONFLICT
  )
  assert.equal(persisted, 0)
  assert.equal(gs.registered.has('CommandOrControl+Alt+S'), true)

  // OS registration denial rolls back newly registered binding and preserves previous binding
  gs.denied.add('F8')
  assert.throws(
    () => controller.update({
      ...DEFAULT_DESKTOP_UX_CONFIG,
      toggleCaptureShortcut: 'F8'
    }, () => { persisted += 1 }),
    { code: DESKTOP_UX_ERROR_CODES.SHORTCUT_CONFLICT }
  )
  assert.equal(persisted, 0)
  assert.equal(gs.registered.has('CommandOrControl+Alt+S'), true)

  // Failed persist rolls back newly registered F9 and keeps CommandOrControl+Alt+S active
  assert.throws(
    () => controller.update({
      ...DEFAULT_DESKTOP_UX_CONFIG,
      toggleCaptureShortcut: 'F9'
    }, () => { throw new Error('disk write failed') }),
    { message: 'disk write failed' }
  )
  assert.equal(gs.registered.has('F9'), false)
  assert.equal(gs.registered.has('CommandOrControl+Alt+S'), true)

  // Successful update replaces old accelerator and supports disabling
  controller.update({
    ...DEFAULT_DESKTOP_UX_CONFIG,
    toggleCaptureShortcut: 'F9',
    toggleCaptionVisibilityShortcutEnabled: false
  }, () => { persisted += 1 })
  assert.equal(persisted, 1)
  assert.equal(gs.registered.has('F9'), true)
  assert.equal(gs.registered.has('CommandOrControl+Alt+S'), false)
  assert.equal(gs.registered.has('CommandOrControl+Alt+H'), false)
  assert.equal(controller.getStatus().toggleCaptionVisibility.status, 'disabled')

  controller.dispose()
})

test('DesktopShortcutsController startup handles OS conflict on one shortcut without crashing', () => {
  const gs = createMockGlobalShortcut()
  gs.denied.add('CommandOrControl+Alt+S')

  const controller = new DesktopShortcutsController({ globalShortcut: gs })
  const status = controller.initialize(DEFAULT_DESKTOP_UX_CONFIG)

  assert.equal(status.toggleCapture.status, 'conflict')
  assert.equal(status.toggleCaptionVisibility.status, 'active')
  assert.equal(gs.registered.has('CommandOrControl+Alt+H'), true)
  controller.dispose()
})
