'use strict'

const FOREGROUND_ROLES = Object.freeze(['settings', 'history', 'agent'])

function isUsableWindow (win) {
  return !!(win && typeof win.isDestroyed === 'function' && !win.isDestroyed())
}

function isWindowFocusedAndVisible (win) {
  if (!isUsableWindow(win)) return false
  if (typeof win.isMinimized === 'function' && win.isMinimized()) return false
  if (typeof win.isVisible === 'function' && !win.isVisible()) return false
  return typeof win.isFocused === 'function' && win.isFocused() === true
}

class WindowLayerController {
  constructor ({
    getCaptionWindow,
    getToolbarWindow,
    placeOverlaysBehind = () => false,
    restoreOverlaysTopmost = () => false,
    scheduleDemote = (callback) => setImmediate(callback),
    cancelDemote = (handle) => clearImmediate(handle),
    observeWindowSizeMove = null,
    onActiveRoleChanged = () => {},
    onSizeMoveChanged = () => {},
    onFault = () => {}
  }) {
    this.getCaptionWindow = getCaptionWindow
    this.getToolbarWindow = getToolbarWindow
    this.placeOverlaysBehind = placeOverlaysBehind
    this.restoreOverlaysTopmost = restoreOverlaysTopmost
    this.scheduleDemote = scheduleDemote
    this.cancelDemote = cancelDemote
    this.pendingDemoteHandle = null
    this.onActiveRoleChanged = onActiveRoleChanged
    this.observeWindowSizeMove = observeWindowSizeMove
    this.onSizeMoveChanged = onSizeMoveChanged
    this.onFault = onFault
    this.active = null
    this.bound = new WeakSet()
    this.boundWindows = new Map()
    this.activeSizeMoveWindows = new Set()
    this.disposed = false
  }

  reportFault (role, code) {
    try { this.onFault({ role, code }) } catch { /* diagnostics cannot break window control */ }
  }

  notifySizeMove () {
    try { this.onSizeMoveChanged(this.isAuxiliarySizeMoveActive()) } catch { /* diagnostics cannot break window control */ }
  }

  isAuxiliarySizeMoveActive () {
    return this.activeSizeMoveWindows.size > 0
  }

  cleanupBoundWindow (win) {
    const entry = this.boundWindows.get(win)
    if (!entry) return
    this.boundWindows.delete(win)
    const wasActive = this.activeSizeMoveWindows.delete(win)
    if (wasActive) this.notifySizeMove()
    try { entry.disposeSizeMove?.() } catch { /* window already destroyed */ }
  }

  findOtherFocusedAuxiliaryWindow (excludedWin) {
    for (const [candidate, entry] of this.boundWindows.entries()) {
      if (candidate === excludedWin) continue
      if (isWindowFocusedAndVisible(candidate)) return { win: candidate, role: entry.role }
    }
    return null
  }

  bindForegroundWindow (win, role) {
    if (!FOREGROUND_ROLES.includes(role) || !win || typeof win.on !== 'function') {
      throw new TypeError('foreground window role is invalid')
    }
    if (this.bound.has(win)) return
    this.bound.add(win)

    let disposeSizeMove = null
    if (typeof this.observeWindowSizeMove === 'function' && typeof win.getNativeWindowHandle === 'function') {
      try {
        disposeSizeMove = this.observeWindowSizeMove(win, (active) => {
          if (this.disposed || !this.boundWindows.has(win)) return
          const changed = active
            ? !this.activeSizeMoveWindows.has(win)
            : this.activeSizeMoveWindows.has(win)
          if (active) this.activeSizeMoveWindows.add(win)
          else this.activeSizeMoveWindows.delete(win)
          if (changed) this.notifySizeMove()
        })
      } catch {
        disposeSizeMove = null
      }
    }

    this.boundWindows.set(win, { role, disposeSizeMove })

    win.on('focus', () => this.promote(win, role))
    win.on('blur', () => this.demoteIfActive(win, role))
    win.on('minimize', () => this.demoteIfActive(win, role))
    win.on('closed', () => {
      this.cleanupBoundWindow(win)
      this.demoteIfActive(win, role)
    })
    if (win.webContents && typeof win.webContents.on === 'function') {
      win.webContents.on('destroyed', () => {
        this.cleanupBoundWindow(win)
        this.demoteIfActive(win, role)
      })
    }
  }

  stackOverlaysBehind (win, role) {
    const caption = this.getCaptionWindow?.()
    const toolbar = this.getToolbarWindow?.()
    let placed = false
    try {
      placed = this.placeOverlaysBehind(win, toolbar, caption) === true
    } catch {
      placed = false
    }
    if (placed) return
    this.moveTop(caption, 'caption')
    this.moveTop(toolbar, 'toolbar')
    this.moveTop(win, role)
  }

  cancelPendingDemote () {
    if (this.pendingDemoteHandle === null) return
    this.cancelDemote(this.pendingDemoteHandle)
    this.pendingDemoteHandle = null
  }

  restoreOverlaysToTopmost (faultRole = null, faultCode = null) {
    const caption = this.getCaptionWindow?.()
    const toolbar = this.getToolbarWindow?.()
    let restored = false
    try { restored = this.restoreOverlaysTopmost(toolbar, caption) === true } catch { /* use Electron fallback */ }
    let failed = false
    if (!restored && isUsableWindow(caption)) {
      try { caption.setAlwaysOnTop(true, 'screen-saver') } catch { failed = true }
    }
    if (!restored && isUsableWindow(toolbar)) {
      try { toolbar.setAlwaysOnTop(true, 'screen-saver') } catch { failed = true }
    }
    if (faultRole && faultCode) {
      this.reportFault(faultRole, faultCode)
    } else if (failed && faultRole) {
      this.reportFault(faultRole, 'demote-failed')
    }
  }

  promote (win, role) {
    if (this.disposed || !isUsableWindow(win) || win.isMinimized?.()) return
    this.cancelPendingDemote()
    const caption = this.getCaptionWindow?.()
    const toolbar = this.getToolbarWindow?.()

    try {
      if (isUsableWindow(caption)) caption.setAlwaysOnTop(false)
      if (isUsableWindow(toolbar)) toolbar.setAlwaysOnTop(false)
    } catch {
      this.active = null
      this.restoreOverlaysToTopmost(role, 'promote-failed')
      this.onActiveRoleChanged(null)
      return
    }
    this.active = { win, role }
    this.stackOverlaysBehind(win, role)
    this.onActiveRoleChanged(role)
  }

  demoteIfActive (win, role) {
    if (this.disposed || !this.active || this.active.win !== win) return
    const nextFocused = this.findOtherFocusedAuxiliaryWindow(win)
    if (nextFocused) {
      this.promote(nextFocused.win, nextFocused.role)
      return
    }
    this.active = null
    this.cancelPendingDemote()
    this.pendingDemoteHandle = this.scheduleDemote(() => {
      this.pendingDemoteHandle = null
      if (this.disposed || this.active || this.findOtherFocusedAuxiliaryWindow(null)) return
      this.restoreOverlaysToTopmost(role, null)
      this.onActiveRoleChanged(null)
    })
  }

  moveTop (win, role) {
    if (!isUsableWindow(win)) return
    try { win.moveTop() } catch { this.reportFault(role, 'restack-failed') }
  }

  restoreWindowStack () {
    if (this.disposed) return
    this.cancelPendingDemote()
    if (this.active && isUsableWindow(this.active.win) && !this.active.win.isMinimized?.()) {
      const caption = this.getCaptionWindow?.()
      const toolbar = this.getToolbarWindow?.()
      try {
        if (isUsableWindow(caption)) caption.setAlwaysOnTop(false)
        if (isUsableWindow(toolbar)) toolbar.setAlwaysOnTop(false)
      } catch {
        this.reportFault(this.active.role, 'restack-failed')
      }
      this.stackOverlaysBehind(this.active.win, this.active.role)
      return
    }
    this.active = null
    this.restoreOverlaysToTopmost(null, null)
  }

  getActiveRole () {
    return isUsableWindow(this.active?.win) ? this.active.role : null
  }

  dispose () {
    if (this.disposed) return
    this.cancelPendingDemote()
    this.active = null
    this.disposed = true
    for (const win of [...this.boundWindows.keys()]) {
      this.cleanupBoundWindow(win)
    }
  }
}

module.exports = { WindowLayerController }
