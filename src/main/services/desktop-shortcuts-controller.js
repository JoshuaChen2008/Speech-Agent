'use strict'

const {
  DEFAULT_DESKTOP_UX_CONFIG,
  DESKTOP_UX_ERROR_CODES,
  assertDesktopShortcutAccelerator,
  assertNoDesktopShortcutCollisions
} = require('../../contracts/desktop-ux')

class DesktopShortcutError extends Error {
  constructor (code, message) {
    super(message)
    this.name = 'DesktopShortcutError'
    this.code = code
  }
}

function readDesiredBindings (config = {}) {
  const captureEnabled = config.toggleCaptureShortcutEnabled !== false
  const captureRaw = config.toggleCaptureShortcut ?? DEFAULT_DESKTOP_UX_CONFIG.toggleCaptureShortcut
  const visibilityEnabled = config.toggleCaptionVisibilityShortcutEnabled !== false
  const visibilityRaw = config.toggleCaptionVisibilityShortcut ?? DEFAULT_DESKTOP_UX_CONFIG.toggleCaptionVisibilityShortcut

  if (typeof captureEnabled !== 'boolean' || typeof visibilityEnabled !== 'boolean') {
    throw new DesktopShortcutError(DESKTOP_UX_ERROR_CODES.INVALID_INPUT, '快捷键开关参数无效。')
  }

  let captureAccelerator = null
  let visibilityAccelerator = null
  if (captureEnabled) {
    captureAccelerator = assertDesktopShortcutAccelerator(captureRaw)
  }
  if (visibilityEnabled) {
    visibilityAccelerator = assertDesktopShortcutAccelerator(visibilityRaw)
  }

  assertNoDesktopShortcutCollisions({
    captionLockShortcutEnabled: config.captionLockShortcutEnabled,
    captionLockShortcut: config.captionLockShortcut,
    toggleCaptureShortcutEnabled: captureEnabled,
    toggleCaptureShortcut: captureEnabled ? captureAccelerator : undefined,
    toggleCaptionVisibilityShortcutEnabled: visibilityEnabled,
    toggleCaptionVisibilityShortcut: visibilityEnabled ? visibilityAccelerator : undefined
  })

  return {
    toggleCapture: { enabled: captureEnabled, accelerator: captureAccelerator },
    toggleCaptionVisibility: { enabled: visibilityEnabled, accelerator: visibilityAccelerator }
  }
}

class DesktopShortcutsController {
  constructor ({
    globalShortcut,
    onToggleCapture = () => {},
    onToggleCaptionVisibility = () => {},
    onStatusChanged = () => {}
  } = {}) {
    if (!globalShortcut || typeof globalShortcut.register !== 'function' || typeof globalShortcut.unregister !== 'function') {
      throw new TypeError('globalShortcut with register/unregister is required')
    }
    this.globalShortcut = globalShortcut
    this.onToggleCapture = typeof onToggleCapture === 'function' ? onToggleCapture : () => {}
    this.onToggleCaptionVisibility = typeof onToggleCaptionVisibility === 'function' ? onToggleCaptionVisibility : () => {}
    this.onStatusChanged = typeof onStatusChanged === 'function' ? onStatusChanged : () => {}

    this.suspended = false
    this.bindings = {
      toggleCapture: null,
      toggleCaptionVisibility: null
    }
    this.status = {
      toggleCapture: { status: 'disabled', accelerator: null },
      toggleCaptionVisibility: { status: 'disabled', accelerator: null }
    }
  }

  getStatus () {
    return {
      toggleCapture: { ...this.status.toggleCapture },
      toggleCaptionVisibility: { ...this.status.toggleCaptionVisibility }
    }
  }

  callbackFor (slot) {
    return slot === 'toggleCapture' ? this.onToggleCapture : this.onToggleCaptionVisibility
  }

  registerBinding (slot, accelerator) {
    const token = { slot, accelerator, callback: this.callbackFor(slot) }
    let registered = false
    try {
      registered = this.globalShortcut.register(accelerator, () => {
        if (this.suspended || this.bindings[slot] !== token) return
        token.callback()
      }) === true
    } catch {
      registered = false
    }
    if (!registered) return null
    return token
  }

  unregisterBinding (binding) {
    if (!binding?.accelerator) return
    try {
      this.globalShortcut.unregister(binding.accelerator)
    } catch {}
  }

  emitStatus () {
    try {
      this.onStatusChanged(this.getStatus())
    } catch {}
  }

  initialize (config = {}) {
    let desired
    try {
      desired = readDesiredBindings(config)
    } catch {
      this.dispose()
      this.status = {
        toggleCapture: { status: 'unavailable', accelerator: null },
        toggleCaptionVisibility: { status: 'unavailable', accelerator: null }
      }
      this.emitStatus()
      return this.getStatus()
    }

    const nextBindings = { toggleCapture: null, toggleCaptionVisibility: null }
    const nextStatus = {
      toggleCapture: { status: 'disabled', accelerator: null },
      toggleCaptionVisibility: { status: 'disabled', accelerator: null }
    }

    for (const slot of ['toggleCapture', 'toggleCaptionVisibility']) {
      const target = desired[slot]
      if (!target.enabled || !target.accelerator) continue
      const existing = this.bindings[slot]
      if (existing && existing.accelerator === target.accelerator) {
        nextBindings[slot] = existing
        nextStatus[slot] = { status: 'active', accelerator: target.accelerator }
        continue
      }
      const created = this.registerBinding(slot, target.accelerator)
      if (created) {
        nextBindings[slot] = created
        nextStatus[slot] = { status: 'active', accelerator: target.accelerator }
      } else {
        nextStatus[slot] = { status: 'conflict', accelerator: target.accelerator }
      }
    }

    for (const slot of ['toggleCapture', 'toggleCaptionVisibility']) {
      if (this.bindings[slot] && this.bindings[slot] !== nextBindings[slot]) {
        this.unregisterBinding(this.bindings[slot])
      }
    }

    this.bindings = nextBindings
    this.status = nextStatus
    this.emitStatus()
    return this.getStatus()
  }

  update (config, persist = () => {}) {
    if (typeof persist !== 'function') {
      throw new TypeError('persist callback must be a function')
    }

    let desired
    try {
      desired = readDesiredBindings(config)
    } catch (error) {
      if (error?.code === DESKTOP_UX_ERROR_CODES.SHORTCUT_CONFLICT) {
        throw new DesktopShortcutError(DESKTOP_UX_ERROR_CODES.SHORTCUT_CONFLICT, '全局快捷键与现有快捷键冲突，请更换组合键。')
      }
      throw new DesktopShortcutError(DESKTOP_UX_ERROR_CODES.INVALID_SHORTCUT, '快捷键格式无效，请选择包含主键的组合键。')
    }

    const preparedBindings = { toggleCapture: null, toggleCaptionVisibility: null }
    const newlyRegistered = []
    const nextStatus = {
      toggleCapture: { status: 'disabled', accelerator: null },
      toggleCaptionVisibility: { status: 'disabled', accelerator: null }
    }

    try {
      for (const slot of ['toggleCapture', 'toggleCaptionVisibility']) {
        const target = desired[slot]
        if (!target.enabled || !target.accelerator) continue

        const current = this.bindings[slot]
        if (current && current.accelerator === target.accelerator) {
          preparedBindings[slot] = current
          nextStatus[slot] = { status: this.suspended ? 'suspended' : 'active', accelerator: target.accelerator }
          continue
        }

        if (this.suspended) {
          preparedBindings[slot] = { slot, accelerator: target.accelerator, callback: this.callbackFor(slot), deferred: true }
          nextStatus[slot] = { status: 'suspended', accelerator: target.accelerator }
          continue
        }

        const created = this.registerBinding(slot, target.accelerator)
        if (!created) {
          throw new DesktopShortcutError(
            DESKTOP_UX_ERROR_CODES.SHORTCUT_CONFLICT,
            `快捷键 ${target.accelerator} 已被系统或其他应用占用，请更换组合键。`
          )
        }
        newlyRegistered.push(created)
        preparedBindings[slot] = created
        nextStatus[slot] = { status: 'active', accelerator: target.accelerator }
      }

      persist()
    } catch (error) {
      for (const binding of newlyRegistered) {
        this.unregisterBinding(binding)
      }
      throw error
    }

    for (const slot of ['toggleCapture', 'toggleCaptionVisibility']) {
      const old = this.bindings[slot]
      if (old && old !== preparedBindings[slot] && !old.deferred) {
        this.unregisterBinding(old)
      }
    }

    this.bindings = preparedBindings
    this.status = nextStatus
    this.emitStatus()
    return this.getStatus()
  }

  setSuspended (suspended) {
    if (typeof suspended !== 'boolean') {
      throw new TypeError('suspended must be a boolean')
    }
    if (this.suspended === suspended) return this.getStatus()
    this.suspended = suspended

    if (suspended) {
      for (const slot of ['toggleCapture', 'toggleCaptionVisibility']) {
        const binding = this.bindings[slot]
        if (binding && !binding.deferred) {
          this.unregisterBinding(binding)
          this.bindings[slot] = { ...binding, deferred: true }
          this.status[slot] = { status: 'suspended', accelerator: binding.accelerator }
        }
      }
    } else {
      for (const slot of ['toggleCapture', 'toggleCaptionVisibility']) {
        const binding = this.bindings[slot]
        if (!binding) continue
        const registered = this.registerBinding(slot, binding.accelerator)
        if (registered) {
          this.bindings[slot] = registered
          this.status[slot] = { status: 'active', accelerator: binding.accelerator }
        } else {
          this.bindings[slot] = null
          this.status[slot] = { status: 'conflict', accelerator: binding.accelerator }
        }
      }
    }

    this.emitStatus()
    return this.getStatus()
  }

  dispose () {
    for (const slot of ['toggleCapture', 'toggleCaptionVisibility']) {
      const binding = this.bindings[slot]
      if (binding && !binding.deferred) {
        this.unregisterBinding(binding)
      }
      this.bindings[slot] = null
      this.status[slot] = { status: 'disabled', accelerator: null }
    }
    this.suspended = false
    this.emitStatus()
  }
}

module.exports = {
  DesktopShortcutError,
  DesktopShortcutsController
}
