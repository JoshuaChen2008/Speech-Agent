'use strict'

const { captionNativeHitAt, toolbarNativeHitAt } = require('./window-layout-contract')

const DEFAULT_POLL_INTERVAL_MS = 16
const IDLE_POLL_MULTIPLIER = 4

function isUsableWindow (win) {
  return !!(win && typeof win.isDestroyed === 'function' && !win.isDestroyed() &&
    typeof win.isVisible === 'function' && win.isVisible() &&
    typeof win.isMinimized === 'function' && !win.isMinimized() &&
    typeof win.getBounds === 'function')
}

function isInteractionState (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === 2 && Number.isSafeInteger(value.generation) &&
    value.generation > 0 && (value.phase === 'suspend' || value.phase === 'resume')
}

class CaptionNativeHitController {
  constructor ({
    applyNativeHit,
    applyToolbarNativeHit = null,
    nativeHitIsCurrent = () => true,
    clearTimer = clearTimeout,
    getCaptionWindow,
    getCursorScreenPoint,
    getInteractionState,
    getLocked,
    getToolbarOverlap,
    getToolbarWindow = () => null,
    getToolbarViewportRect = () => null,
    isPointOccluded = () => false,
    isAuxiliaryWindowActive = () => false,
    isGestureActive,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    setTimer = setTimeout
  }) {
    for (const dependency of [
      applyNativeHit, clearTimer, getCaptionWindow, getCursorScreenPoint,
      getInteractionState, getLocked, getToolbarOverlap, isGestureActive, setTimer
    ]) {
      if (typeof dependency !== 'function') {
        throw new TypeError('caption native hit controller dependencies are invalid')
      }
    }
    if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new TypeError('caption native hit poll interval is invalid')
    }
    this.applyNativeHit = applyNativeHit
    this.applyToolbarNativeHit = applyToolbarNativeHit
    this.nativeHitIsCurrent = nativeHitIsCurrent
    this.clearTimer = clearTimer
    this.getCaptionWindow = getCaptionWindow
    this.getCursorScreenPoint = getCursorScreenPoint
    this.getInteractionState = getInteractionState
    this.getLocked = getLocked
    this.getToolbarOverlap = getToolbarOverlap
    this.getToolbarWindow = getToolbarWindow
    this.getToolbarViewportRect = getToolbarViewportRect
    this.isPointOccluded = isPointOccluded
    this.isAuxiliaryWindowActive = isAuxiliaryWindowActive
    this.isGestureActive = isGestureActive
    this.pollIntervalMs = pollIntervalMs
    this.setTimer = setTimer
    this.running = false
    this.paused = false
    this.timer = null
    this.lastGeneration = null
    this.lastPhase = null
    this.lastSolid = { caption: null, toolbar: null }
    this.nearOverlay = false
  }

  sampledSolid (role, pointer, win, other) {
    try {
      if (!isUsableWindow(win) || !pointer) return false
      const bounds = win.getContentBounds?.() ?? win.getBounds()
      const margin = 48
      const near = pointer.x >= bounds.x - margin && pointer.x < bounds.x + bounds.width + margin &&
        pointer.y >= bounds.y - margin && pointer.y < bounds.y + bounds.height + margin
      if (!near) return false
      this.nearOverlay = true
      if (role === 'caption' && this.isAuxiliaryWindowActive()) return false
      const solid = role === 'caption'
        ? captionNativeHitAt({ captionBounds: bounds, toolbarOverlapRect: this.getToolbarOverlap()?.rect, pointer, locked: this.getLocked() })
        : toolbarNativeHitAt({ toolbarBounds: bounds, toolbarViewportRect: this.getToolbarViewportRect(), pointer })
      // The pointer and rectangles can stay still while another window moves above them.
      return solid && !this.isPointOccluded(win, other)
    } catch {
      return false
    }
  }

  applySample (role, generation, solid, apply) {
    if (this.lastSolid[role] === solid && this.nativeHitIsCurrent(role, solid)) return
    try {
      if (apply({ generation, solid }) === true) this.lastSolid[role] = solid
    } catch { /* retry on the next tick */ }
  }

  evaluate () {
    let state = null
    try { state = this.getInteractionState() } catch { return }
    if (!isInteractionState(state)) return
    if (state.generation !== this.lastGeneration || state.phase !== this.lastPhase) {
      this.lastGeneration = state.generation
      this.lastPhase = state.phase
      this.lastSolid = { caption: null, toolbar: null }
    }
    if (state.phase !== 'resume' || this.paused) return
    try {
      if (this.isGestureActive()) return
    } catch {
      return
    }

    let pointer = null
    try { pointer = this.getCursorScreenPoint() } catch { /* keep the overlays click-through */ }
    const caption = this.getCaptionWindow()
    const toolbar = this.getToolbarWindow()
    this.applySample('caption', state.generation, this.sampledSolid('caption', pointer, caption, toolbar), this.applyNativeHit)
    if (this.applyToolbarNativeHit) {
      this.applySample('toolbar', state.generation, this.sampledSolid('toolbar', pointer, toolbar, caption), this.applyToolbarNativeHit)
    }
  }

  runTick () {
    if (!this.running || this.paused) return
    this.nearOverlay = false
    this.evaluate()
    if (!this.running || this.paused) return
    this.timer = this.setTimer(() => {
      this.timer = null
      this.runTick()
    }, this.pollIntervalMs * (this.nearOverlay ? 1 : IDLE_POLL_MULTIPLIER))
  }

  setPaused (paused) {
    const next = paused === true
    if (next === this.paused) return false
    this.paused = next
    if (this.paused) {
      if (this.timer !== null) {
        this.clearTimer(this.timer)
        this.timer = null
      }
      return true
    }
    if (this.running && this.timer === null) {
      this.runTick()
    }
    return true
  }

  start () {
    if (this.running) return false
    this.running = true
    if (!this.paused) this.runTick()
    return true
  }

  stop () {
    if (!this.running) return false
    this.running = false
    if (this.timer !== null) this.clearTimer(this.timer)
    this.timer = null
    this.lastGeneration = null
    this.lastPhase = null
    this.lastSolid = { caption: null, toolbar: null }
    return true
  }

  isRunning () { return this.running }
  isPaused () { return this.paused }
}

module.exports = {
  CaptionNativeHitController,
  DEFAULT_POLL_INTERVAL_MS
}
