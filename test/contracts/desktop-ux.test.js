'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')

const {
  DEFAULT_DESKTOP_UX_CONFIG,
  DESKTOP_UX_ERROR_CODES,
  assertDesktopShortcutAccelerator,
  assertDesktopUxPatch,
  assertNoDesktopShortcutCollisions,
  canonicalShortcutAccelerator,
  findDesktopShortcutConflicts,
  isDesktopShortcutAccelerator,
  shortcutCollisionKey,
  shortcutDisplayLabel
} = require('../../src/contracts/desktop-ux')

test('DEFAULT_DESKTOP_UX_CONFIG exposes expected defaults and frozen shape', () => {
  assert.equal(Object.isFrozen(DEFAULT_DESKTOP_UX_CONFIG), true)
  assert.deepEqual(DEFAULT_DESKTOP_UX_CONFIG, {
    closeToTray: false,
    toggleCaptureShortcutEnabled: true,
    toggleCaptureShortcut: 'CommandOrControl+Alt+S',
    toggleCaptionVisibilityShortcutEnabled: true,
    toggleCaptionVisibilityShortcut: 'CommandOrControl+Alt+H'
  })
})

test('canonicalShortcutAccelerator normalizes strings/arrays and rejects invalid or reserved chords', () => {
  assert.equal(canonicalShortcutAccelerator('ctrl+alt+s'), 'CommandOrControl+Alt+S')
  assert.equal(canonicalShortcutAccelerator('Alt+Shift+F9'), 'Alt+Shift+F9')
  assert.equal(canonicalShortcutAccelerator('F8'), 'F8')
  assert.equal(canonicalShortcutAccelerator(['Alt', 'Control', 'KeyH']), 'CommandOrControl+Alt+H')
  assert.equal(shortcutDisplayLabel('CommandOrControl+Alt+S'), 'Ctrl+Alt+S')
  assert.equal(isDesktopShortcutAccelerator('CommandOrControl+Alt+S'), true)
  assert.equal(isDesktopShortcutAccelerator('bad+key'), false)

  for (const invalid of [
    '',
    '   ',
    null,
    123,
    'CommandOrControl+Alt', // pure modifier cannot be registered via globalShortcut
    'CommandOrControl+Ctrl+S', // duplicate modifier
    'CommandOrControl+S+H', // multiple regular keys
    'CommandOrControl+Alt+S\n', // trailing control char
    'F12', // reserved
    'CommandOrControl+Alt+Delete', // reserved
    'Alt+Tab', // reserved
    'Alt+F4', // reserved
    ['AltRight'] // pure modifier array
  ]) {
    assert.throws(() => assertDesktopShortcutAccelerator(invalid), {
      code: DESKTOP_UX_ERROR_CODES.INVALID_SHORTCUT
    })
  }
})

test('assertNoDesktopShortcutCollisions detects collisions across all 3 enabled global shortcuts including Control vs CommandOrControl', () => {
  assert.equal(
    assertNoDesktopShortcutCollisions({
      captionLockShortcutEnabled: true,
      captionLockShortcut: ['Control', 'Alt', 'KeyL'],
      toggleCaptureShortcutEnabled: true,
      toggleCaptureShortcut: 'CommandOrControl+Alt+S',
      toggleCaptionVisibilityShortcutEnabled: true,
      toggleCaptionVisibilityShortcut: 'CommandOrControl+Alt+H'
    }),
    true
  )

  // Collision between captionLockShortcut (Control+Alt+L) and toggleCaptureShortcut (CommandOrControl+Alt+L)
  assert.equal(shortcutCollisionKey(['Control', 'Alt', 'KeyL']), 'CommandOrControl+Alt+L')
  assert.equal(shortcutCollisionKey('CommandOrControl+Alt+L'), 'CommandOrControl+Alt+L')

  const lockConflict = findDesktopShortcutConflicts({
    captionLockShortcutEnabled: true,
    captionLockShortcut: ['Control', 'Alt', 'KeyL'],
    toggleCaptureShortcutEnabled: true,
    toggleCaptureShortcut: 'ctrl+alt+l',
    toggleCaptionVisibilityShortcutEnabled: true,
    toggleCaptionVisibilityShortcut: 'CommandOrControl+Alt+H'
  })
  assert.equal(lockConflict.ok, false)
  assert.deepEqual(lockConflict.conflicts[0].shortcuts, ['captionLockShortcut', 'toggleCaptureShortcut'])

  assert.throws(
    () => assertNoDesktopShortcutCollisions({
      captionLockShortcutEnabled: true,
      captionLockShortcut: ['Control', 'Alt', 'KeyL'],
      toggleCaptureShortcutEnabled: true,
      toggleCaptureShortcut: 'CommandOrControl+Alt+L'
    }),
    { code: DESKTOP_UX_ERROR_CODES.SHORTCUT_CONFLICT }
  )

  // Collision between the 2 desktop shortcuts
  assert.throws(
    () => assertNoDesktopShortcutCollisions({
      toggleCaptureShortcutEnabled: true,
      toggleCaptureShortcut: 'CommandOrControl+Alt+S',
      toggleCaptionVisibilityShortcutEnabled: true,
      toggleCaptionVisibilityShortcut: 'Ctrl+Alt+s'
    }),
    { code: DESKTOP_UX_ERROR_CODES.SHORTCUT_CONFLICT }
  )

  // Disabled shortcut does not conflict
  assert.equal(
    assertNoDesktopShortcutCollisions({
      captionLockShortcutEnabled: true,
      captionLockShortcut: ['Control', 'Alt', 'KeyL'],
      toggleCaptureShortcutEnabled: false,
      toggleCaptureShortcut: 'CommandOrControl+Alt+L',
      toggleCaptionVisibilityShortcutEnabled: true,
      toggleCaptionVisibilityShortcut: 'CommandOrControl+Alt+H'
    }),
    true
  )
})

test('assertDesktopUxPatch validates and canonicalizes config patches strictly', () => {
  const clean = assertDesktopUxPatch({
    closeToTray: false,
    toggleCaptureShortcut: 'ctrl+shift+s',
    toggleCaptionVisibilityShortcutEnabled: false
  })
  assert.deepEqual(clean, {
    closeToTray: false,
    toggleCaptureShortcut: 'CommandOrControl+Shift+S',
    toggleCaptionVisibilityShortcutEnabled: false
  })

  assert.throws(() => assertDesktopUxPatch(null), { code: DESKTOP_UX_ERROR_CODES.INVALID_INPUT })
  assert.throws(() => assertDesktopUxPatch({ extra: true }), { code: DESKTOP_UX_ERROR_CODES.INVALID_INPUT })
  assert.throws(() => assertDesktopUxPatch({ closeToTray: 'yes' }), { code: DESKTOP_UX_ERROR_CODES.INVALID_INPUT })
  assert.throws(() => assertDesktopUxPatch({ toggleCaptureShortcut: 'Alt+F4' }), {
    code: DESKTOP_UX_ERROR_CODES.INVALID_SHORTCUT
  })
})
