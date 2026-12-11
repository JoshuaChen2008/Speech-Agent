'use strict'

const { captionNativeHitAt } = require('./window-layout-contract')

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
    clearTimer = clearTimeout,
    getCaptionWindow,
    getCursorScreenPoint,
    getInteractionState,
    getLocked,
    getToolbarOverlap,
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
    this.clearTimer = clearTimer
    this.getCaptionWindow = getCaptionWindow
    this.getCursorScreenPoint = getCursorScreenPoint
    this.getInteractionState = getInteractionState
    this.getLocked = getLocked
    this.getToolbarOverlap = getToolbarOverlap
    this.isGestureActive = isGestureActive
    this.pollIntervalMs = pollIntervalMs
    this.setTimer = setTimer
    this.running = false
    this.paused = false
    this.timer = null
    this.lastGeneration = null
    this.lastPhase = null
    this.lastSolid = null
    this.sample = null
    this.nearCaption = false
  }

  sampledSolid () {
    this.nearCaption = false
    try {
      const locked = this.getLocked()
      if (typeof locked !== 'boolean' || locked) return false
      const win = this.getCaptionWindow()
      if (!isUsableWindow(win)) return false
      const overlap = this.getToolbarOverlap()
      if (!overlap || typeof overlap !== 'object') return false
      const bounds = win.getBounds()
      const pointer = this.getCursorScreenPoint()
      const margin = 48
      this.nearCaption = pointer.x >= bounds.x - margin && pointer.x < bounds.x + bounds.width + margin &&
        pointer.y >= bounds.y - margin && pointer.y < bounds.y + bounds.height + margin
      if (!this.nearCaption) { this.sample = null; return false }
      const { x, y, width, height } = bounds
      const { top, right, width: overlapWidth, height: overlapHeight } = overlap.rect
      const values = [win, x, y, width, height, top, right, overlapWidth, overlapHeight, pointer.x, pointer.y]
      if (this.sample?.values.every((value, index) => value === values[index])) return this.sample.solid
      const solid = captionNativeHitAt({ captionBounds: bounds, toolbarOverlapRect: overlap.rect, pointer, locked })
      this.sample = { values, solid }
      return solid
    } catch {
      /* Missing pointer/window/layout data must preserve pass-through. */
      return false
    }
  }

  evaluate () {
    let state = null
    try { state = this.getInteractionState() } catch { return }
    if (!isInteractionState(state)) return
    if (state.generation !== this.lastGeneration || state.phase !== this.lastPhase) {
      this.lastGeneration = state.generation
      this.lastPhase = state.phase
      this.lastSolid = null
    }
    if (state.phase !== 'resume' || this.paused) return
    try {
      if (this.isGestureActive()) return
    } catch {
      return
    }

    const solid = this.sampledSolid()
    if (solid === this.lastSolid) return
    let applied = false
    try { applied = this.applyNativeHit({ generation: state.generation, solid }) === true } catch { /* fail closed below */ }
    if (applied) this.lastSolid = solid
  }

  runTick () {
    if (!this.running || this.paused) return
    this.nearCaption = false
    this.evaluate()
    if (!this.running || this.paused) return
    this.timer = this.setTimer(() => {
      this.timer = null
      this.runTick()
    }, this.pollIntervalMs * (this.nearCaption ? 1 : IDLE_POLL_MULTIPLIER))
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
    this.lastSolid = null
    this.sample = null
    return true
  }

  isRunning () { return this.running }
  isPaused () { return this.paused }
}

module.exports = {
  CaptionNativeHitController,
  DEFAULT_POLL_INTERVAL_MS
}
