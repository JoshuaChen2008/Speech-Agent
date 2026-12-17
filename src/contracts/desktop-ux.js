'use strict'

const {
  assertCaptionLockShortcut,
  canonicalShortcut,
  modifierGroup,
  shortcutAccelerator
} = require('./caption-lock-shortcut')

const DEFAULT_DESKTOP_UX_CONFIG = Object.freeze({
  closeToTray: false,
  toggleCaptureShortcutEnabled: true,
  toggleCaptureShortcut: 'CommandOrControl+Alt+S',
  toggleCaptionVisibilityShortcutEnabled: true,
  toggleCaptionVisibilityShortcut: 'CommandOrControl+Alt+H'
})

const DESKTOP_SHORTCUT_MODIFIERS = Object.freeze([
  'CommandOrControl',
  'Alt',
  'Shift',
  'Super'
])

const MODIFIER_ALIASES = Object.freeze({
  commandorcontrol: 'CommandOrControl',
  cmdorctrl: 'CommandOrControl',
  control: 'CommandOrControl',
  ctrl: 'CommandOrControl',
  controlleft: 'CommandOrControl',
  controlright: 'CommandOrControl',
  command: 'Super',
  cmd: 'Super',
  meta: 'Super',
  super: 'Super',
  alt: 'Alt',
  altleft: 'Alt',
  altright: 'Alt',
  option: 'Alt',
  shift: 'Shift',
  shiftleft: 'Shift',
  shiftright: 'Shift'
})

const KEY_ALIASES = {
  space: 'Space',
  ' ': 'Space',
  enter: 'Enter',
  return: 'Enter',
  tab: 'Tab',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  ins: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  arrowleft: 'Left',
  left: 'Left',
  arrowright: 'Right',
  right: 'Right',
  arrowup: 'Up',
  up: 'Up',
  arrowdown: 'Down',
  down: 'Down'
}

for (let i = 0; i < 26; i++) {
  const ch = String.fromCharCode(65 + i)
  KEY_ALIASES[ch.toLowerCase()] = ch
  KEY_ALIASES[`key${ch.toLowerCase()}`] = ch
}
for (let i = 0; i <= 9; i++) {
  KEY_ALIASES[String(i)] = String(i)
  KEY_ALIASES[`digit${i}`] = String(i)
}
for (let i = 1; i <= 24; i++) {
  KEY_ALIASES[`f${i}`] = `F${i}`
}
Object.freeze(KEY_ALIASES)

const MODIFIER_ORDER = Object.freeze({
  CommandOrControl: 0,
  Alt: 1,
  Shift: 2,
  Super: 3
})

const DESKTOP_UX_ERROR_CODES = Object.freeze({
  INVALID_INPUT: 'DESKTOP_UX_INVALID_INPUT',
  INVALID_SHORTCUT: 'DESKTOP_SHORTCUT_INVALID',
  SHORTCUT_CONFLICT: 'DESKTOP_SHORTCUT_CONFLICT'
})

function failUx (code, message) {
  const error = new TypeError(message)
  error.code = code
  return error
}

function isPlainObject (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeRegularKeyToken (rawToken) {
  if (typeof rawToken !== 'string') return null
  const trimmed = rawToken.trim().toLowerCase()
  return Object.hasOwn(KEY_ALIASES, trimmed) ? KEY_ALIASES[trimmed] : null
}

function canonicalShortcutAccelerator (input) {
  let rawTokens
  if (Array.isArray(input)) {
    try {
      assertCaptionLockShortcut(input)
    } catch {
      throw failUx(DESKTOP_UX_ERROR_CODES.INVALID_SHORTCUT, 'Desktop shortcut array is invalid')
    }
    const accel = shortcutAccelerator(input)
    if (!accel) {
      throw failUx(DESKTOP_UX_ERROR_CODES.INVALID_SHORTCUT, 'Global shortcut requires a non-modifier primary key')
    }
    rawTokens = accel.split('+')
  } else if (typeof input === 'string') {
    if (/[\x00-\x1f\x7f]/.test(input)) {
      throw failUx(DESKTOP_UX_ERROR_CODES.INVALID_SHORTCUT, 'Desktop shortcut string contains control characters')
    }
    const trimmed = input.trim()
    if (trimmed.length === 0 || trimmed.length > 80 || /\s/.test(trimmed)) {
      throw failUx(DESKTOP_UX_ERROR_CODES.INVALID_SHORTCUT, 'Desktop shortcut string is malformed')
    }
    rawTokens = trimmed.split('+')
  } else {
    throw failUx(DESKTOP_UX_ERROR_CODES.INVALID_SHORTCUT, 'Desktop shortcut must be a string or key array')
  }

  if (rawTokens.length < 1 || rawTokens.length > 4 || rawTokens.some((t) => t.length === 0)) {
    throw failUx(DESKTOP_UX_ERROR_CODES.INVALID_SHORTCUT, 'Desktop shortcut must have 1 to 4 tokens')
  }

  const modifiers = []
  const modifierSet = new Set()
  const regularKeys = []

  for (const token of rawTokens) {
    const lower = token.trim().toLowerCase()
    const mod = Object.hasOwn(MODIFIER_ALIASES, lower) ? MODIFIER_ALIASES[lower] : null
    if (mod) {
      if (modifierSet.has(mod)) {
        throw failUx(DESKTOP_UX_ERROR_CODES.INVALID_SHORTCUT, 'Desktop shortcut cannot repeat modifier keys')
      }
      modifierSet.add(mod)
      modifiers.push(mod)
      continue
    }
    const key = normalizeRegularKeyToken(token)
    if (!key) {
      throw failUx(DESKTOP_UX_ERROR_CODES.INVALID_SHORTCUT, `Unsupported shortcut key token: ${token}`)
    }
    regularKeys.push(key)
  }

  if (regularKeys.length !== 1) {
    throw failUx(DESKTOP_UX_ERROR_CODES.INVALID_SHORTCUT, 'Global shortcut must include exactly one primary key')
  }

  const primaryKey = regularKeys[0]
  if (primaryKey === 'F12' ||
      (modifierSet.has('CommandOrControl') && modifierSet.has('Alt') && primaryKey === 'Delete') ||
      (modifierSet.has('Alt') && (primaryKey === 'Tab' || primaryKey === 'F4'))) {
    throw failUx(DESKTOP_UX_ERROR_CODES.INVALID_SHORTCUT, 'Desktop shortcut uses a reserved system combination')
  }

  modifiers.sort((a, b) => MODIFIER_ORDER[a] - MODIFIER_ORDER[b])
  return [...modifiers, primaryKey].join('+')
}

function assertDesktopShortcutAccelerator (value) {
  return canonicalShortcutAccelerator(value)
}

function isDesktopShortcutAccelerator (value) {
  try {
    canonicalShortcutAccelerator(value)
    return true
  } catch {
    return false
  }
}

function shortcutCollisionKey (shortcutOrArray) {
  if (Array.isArray(shortcutOrArray)) {
    try {
      assertCaptionLockShortcut(shortcutOrArray)
      const accel = shortcutAccelerator(shortcutOrArray)
      if (!accel) return null
      return canonicalShortcutAccelerator(accel)
    } catch {
      return null
    }
  }
  if (typeof shortcutOrArray === 'string') {
    try {
      return canonicalShortcutAccelerator(shortcutOrArray)
    } catch {
      return null
    }
  }
  return null
}

function shortcutDisplayLabel (accelerator) {
  try {
    const canonical = canonicalShortcutAccelerator(accelerator)
    return canonical
      .split('+')
      .map((part) => {
        if (part === 'CommandOrControl') return 'Ctrl'
        if (part === 'Super') return 'Win'
        if (part === 'Space') return '空格'
        if (part === 'Left') return '←'
        if (part === 'Right') return '→'
        if (part === 'Up') return '↑'
        if (part === 'Down') return '↓'
        return part
      })
      .join('+')
  } catch {
    return ''
  }
}

function findDesktopShortcutConflicts (config = {}) {
  const entries = []
  if (config.captionLockShortcutEnabled !== false && config.captionLockShortcut !== undefined) {
    const key = shortcutCollisionKey(config.captionLockShortcut)
    if (key) entries.push({ name: 'captionLockShortcut', key })
  }
  if (config.toggleCaptureShortcutEnabled !== false && config.toggleCaptureShortcut !== undefined) {
    const key = shortcutCollisionKey(config.toggleCaptureShortcut)
    if (key) entries.push({ name: 'toggleCaptureShortcut', key })
  }
  if (config.toggleCaptionVisibilityShortcutEnabled !== false && config.toggleCaptionVisibilityShortcut !== undefined) {
    const key = shortcutCollisionKey(config.toggleCaptionVisibilityShortcut)
    if (key) entries.push({ name: 'toggleCaptionVisibilityShortcut', key })
  }

  const byKey = new Map()
  const conflicts = []
  for (const entry of entries) {
    const prior = byKey.get(entry.key)
    if (prior) {
      conflicts.push({ key: entry.key, shortcuts: [prior, entry.name] })
    } else {
      byKey.set(entry.key, entry.name)
    }
  }
  return { ok: conflicts.length === 0, conflicts }
}

function assertNoDesktopShortcutCollisions (config = {}) {
  const result = findDesktopShortcutConflicts(config)
  if (!result.ok) {
    const first = result.conflicts[0]
    throw failUx(
      DESKTOP_UX_ERROR_CODES.SHORTCUT_CONFLICT,
      `Global shortcuts conflict (${first.shortcuts.join(' & ')} both use ${first.key})`
    )
  }
  return true
}

const DESKTOP_UX_FIELD_RULES = Object.freeze({
  closeToTray: (value) => typeof value === 'boolean',
  toggleCaptureShortcutEnabled: (value) => typeof value === 'boolean',
  toggleCaptureShortcut: isDesktopShortcutAccelerator,
  toggleCaptionVisibilityShortcutEnabled: (value) => typeof value === 'boolean',
  toggleCaptionVisibilityShortcut: isDesktopShortcutAccelerator
})

const DESKTOP_UX_CONFIG_KEYS = Object.freeze(Object.keys(DEFAULT_DESKTOP_UX_CONFIG))

function assertDesktopUxPatch (patch) {
  if (!isPlainObject(patch)) {
    throw failUx(DESKTOP_UX_ERROR_CODES.INVALID_INPUT, 'Desktop UX config patch must be an object')
  }
  const normalized = {}
  for (const key of Reflect.ownKeys(patch)) {
    if (typeof key !== 'string' || !DESKTOP_UX_CONFIG_KEYS.includes(key)) {
      throw failUx(DESKTOP_UX_ERROR_CODES.INVALID_INPUT, `Unsupported desktop UX config key: ${String(key)}`)
    }
    const value = patch[key]
    if (!DESKTOP_UX_FIELD_RULES[key](value)) {
      throw failUx(
        key.endsWith('Shortcut') ? DESKTOP_UX_ERROR_CODES.INVALID_SHORTCUT : DESKTOP_UX_ERROR_CODES.INVALID_INPUT,
        `Invalid value for ${key}`
      )
    }
    normalized[key] = key.endsWith('Shortcut') ? canonicalShortcutAccelerator(value) : value
  }
  return normalized
}

module.exports = {
  DEFAULT_DESKTOP_UX_CONFIG,
  DESKTOP_SHORTCUT_MODIFIERS,
  DESKTOP_UX_CONFIG_KEYS,
  DESKTOP_UX_ERROR_CODES,
  DESKTOP_UX_FIELD_RULES,
  assertCaptionLockShortcut,
  assertDesktopShortcutAccelerator,
  assertDesktopUxPatch,
  assertNoDesktopShortcutCollisions,
  canonicalShortcut,
  canonicalShortcutAccelerator,
  findDesktopShortcutConflicts,
  isDesktopShortcutAccelerator,
  modifierGroup,
  shortcutCollisionKey,
  shortcutDisplayLabel
}
