'use strict'

const {
  WINDOW_LAYOUT,
  dragBoundsAt,
  toolbarDockBoundsFor
} = require('./window-layout-contract')
const { toolbarWindowViewportBounds } = require('./toolbar-dock-invariant')

const DRAG_ROLES = Object.freeze(['caption', 'toolbar'])
const RESIZE_EDGES = Object.freeze(['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'])

function isUsableWindow (win) {
  return !!(win && typeof win.isDestroyed === 'function' && !win.isDestroyed() && !win.isMinimized?.())
}

function sameBounds (left, right) {
  return left.x === right.x && left.y === right.y &&
    left.width === right.width && left.height === right.height
}

function clamp (value, min, max) {
  return Math.min(max, Math.max(min, Math.round(value)))
}

class ManualWindowInteractionController {
  constructor ({
    getCursorScreenPoint,
    getCaptionWindow,
    getToolbarWindow,
    getLocked,
    getCaptionLimits,
    getCaptionBounds = (win) => win.getContentBounds(),
    beginNativeGesture = () => null,
    onInteractionStarting = () => {},
    dock,
    setToolbarBounds,
    onCaptionResizeEnd = () => {},
    onGeometrySettled = () => {},
    onInteractionEnded = () => {},
    onObservation = () => {},
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    /* Windows 的默认定时器精度是 15.6ms，8ms 兑现不了：一半的 tick 空转，
       只会把抖动放大。对齐一帧比"要得更勤"更顺。 */
    tickIntervalMs = 16
  }) {
    if (typeof getCursorScreenPoint !== 'function' ||
        typeof getCaptionWindow !== 'function' ||
        typeof getToolbarWindow !== 'function' ||
        typeof getLocked !== 'function' ||
        typeof getCaptionLimits !== 'function' ||
        typeof dock !== 'function' ||
        typeof setToolbarBounds !== 'function' ||
        typeof onGeometrySettled !== 'function' ||
        typeof onInteractionEnded !== 'function' ||
        typeof onObservation !== 'function' ||
        typeof setTimer !== 'function' ||
        typeof clearTimer !== 'function' ||
        !Number.isSafeInteger(tickIntervalMs) || tickIntervalMs <= 0) {
      throw new TypeError('manual window interaction dependencies are invalid')
    }
    this.getCursorScreenPoint = getCursorScreenPoint
    this.getCaptionWindow = getCaptionWindow
    this.getToolbarWindow = getToolbarWindow
    this.getLocked = getLocked
    this.getCaptionLimits = getCaptionLimits
    this.getCaptionBounds = getCaptionBounds
    this.beginNativeGesture = beginNativeGesture
    this.onInteractionStarting = onInteractionStarting
    this.dock = dock
    this.setToolbarBounds = setToolbarBounds
    this.onCaptionResizeEnd = onCaptionResizeEnd
    this.onGeometrySettled = onGeometrySettled
    this.onInteractionEnded = onInteractionEnded
    this.onObservation = onObservation
    this.setTimer = setTimer
    this.clearTimer = clearTimer
    this.tickIntervalMs = tickIntervalMs
    this.dragState = null
    this.resizeState = null
  }

  observe (value) {
    try { this.onObservation(Object.freeze({ ...value })) } catch { /* evidence must not alter interaction */ }
  }

  settleGeometry (roles) {
    try { this.onGeometrySettled(Object.freeze([...roles])) } catch { /* hit refresh cannot break gesture cleanup */ }
  }

  finishInteraction (value) {
    try { this.onInteractionEnded(Object.freeze({ ...value })) } catch { /* invariant re-arm cannot break cleanup */ }
  }

  moveWindow (win, bounds, isToolbar) {
    if (isToolbar) {
      /* Submit the fixed content viewport with every toolbar translation. */
      const viewportBounds = {
        x: bounds.x,
        y: bounds.y,
        width: WINDOW_LAYOUT.toolbarViewportWidth,
        height: WINDOW_LAYOUT.toolbarViewportHeight
      }
      if (this.setToolbarBounds(viewportBounds) !== true) {
        throw new Error('toolbar geometry writer rejected bounds')
      }
      return
    }
    win.setBounds(bounds)
  }

  /**
   * 拖动期间字幕窗尺寸不变，而 toolbarDockBoundsFor 只是字幕 bounds 的一次平移，
   * 所以工具条相对字幕的偏移在整场拖动里是常量。量一次、每帧直接加，就能省掉
   * 每帧的 dock()：那里面有两次 getBounds 和一次重新求解停靠位置。
   * 结果与逐帧 dock() 逐像素相同（平移量都是整数，Math.round 是恒等）。
   * 取不到工具条时留空，dragTick 退回 dock()，行为不变只是慢。
   */
  companionFor (redock, start) {
    if (!redock) return { companion: null, companionOffset: null }
    const companion = this.getToolbarWindow()
    if (!isUsableWindow(companion)) return { companion: null, companionOffset: null }
    const docked = toolbarDockBoundsFor(start)
    return {
      companion,
      companionOffset: { x: docked.x - start.x, y: docked.y - start.y }
    }
  }

  dragTick () {
    const state = this.dragState
    if (!state) return
    if (!isUsableWindow(state.win) || this.getLocked() !== state.targetIsToolbar) {
      this.stopDrag(null, true)
      return
    }
    try {
      if (state.native) {
        const movement = state.native.move()
        if (movement < 0) {
          this.stopDrag(null, true)
          return
        }
        if (movement > 0) this.markMoved(state, 'drag')
      } else {
        const point = this.getCursorScreenPoint()
        const nextBounds = dragBoundsAt(state.start, state.origin, point)
        if (!sameBounds(nextBounds, state.lastBounds)) {
          this.moveWindow(state.win, nextBounds, state.targetIsToolbar)
          state.lastBounds = nextBounds
          if (state.companion && isUsableWindow(state.companion)) {
            this.moveWindow(state.companion, {
              x: nextBounds.x + state.companionOffset.x,
              y: nextBounds.y + state.companionOffset.y
            }, true)
          } else if (state.redock) {
            this.dock({ restoreStack: false })
          }
          this.markMoved(state, 'drag')
        }
      }
    } catch {
      this.stopDrag(null, true)
      return
    }
    if (this.dragState === state) {
      state.timer = this.setTimer(() => this.dragTick(), this.tickIntervalMs)
    }
  }

  startDrag ({ role, win, senderId }) {
    if (!DRAG_ROLES.includes(role) || !isUsableWindow(win)) return false
    /* 嵌入态由字幕卡负责移动组合。即使过期 renderer 绕过 CSS 发出工具条
       意图，也必须在停止当前手势之前拒绝，不能让它取消正在进行的字幕拖动。 */
    if (role === 'toolbar' && (!this.getLocked() || win !== this.getToolbarWindow())) return false
    if (role === 'caption' && (this.getLocked() || win !== this.getCaptionWindow())) return false

    this.stopAll()

    const targetIsToolbar = role === 'toolbar'
    const redock = !targetIsToolbar
    const origin = this.getCursorScreenPoint()
    const start = targetIsToolbar
      ? toolbarWindowViewportBounds(win)
      : this.getCaptionBounds(win)
    const companion = this.companionFor(redock, start)
    if (redock && !companion.companion && typeof win.getNativeWindowHandle === 'function') return false
    let dragStateRef = null
    const native = this.openNativeGesture(win, companion.companion, companion.companionOffset, {
      mode: 'drag',
      onEvent: (event) => {
        const current = this.dragState
        if (!current || current !== dragStateRef) return
        if (event?.type === 'move') {
          this.markMoved(current, 'drag')
        } else if (event?.type === 'end') {
          if (event.moved) this.markMoved(current, 'drag')
          this.stopDrag(null, true)
        }
      }
    })
    if (native === false) return false

    this.onInteractionStarting()
    const state = {
      senderId,
      win,
      origin,
      start,
      lastBounds: start,
      targetIsToolbar,
      redock,
      role,
      native,
      moved: false,
      timer: null,
      ...companion
    }
    dragStateRef = state
    this.dragState = state
    this.observe({ kind: 'drag-start', role })
    if (native?.selfPaced === true) {
      return true
    }
    this.dragTick()
    return true
  }

  openNativeGesture (win, companion = null, offset = null, options = null) {
    try { return this.beginNativeGesture(win, companion, offset, options) } catch { return false }
  }

  markMoved (state, kind) {
    if (state.moved) return
    state.moved = true
    this.observe({ kind: `${kind}-move`, role: state.role })
  }

  stopDrag (senderId, force = false) {
    const state = this.dragState
    if (!state || (!force && state.senderId !== senderId)) return false
    this.dragState = null
    if (state.timer !== null) this.clearTimer(state.timer)
    const nativeSummary = state.native?.dispose()
    if (nativeSummary && typeof nativeSummary === 'object' && nativeSummary.moved) {
      this.markMoved(state, 'drag')
    }
    this.observe({ kind: 'drag-end', role: state.role, moved: state.moved })
    this.finishInteraction({ kind: 'drag', role: state.role, redock: state.redock, moved: state.moved })
    if (state.moved || state.native) this.settleGeometry(['caption', 'toolbar'])
    return true
  }

  resizeTick () {
    const state = this.resizeState
    if (!state) return
    if (!isUsableWindow(state.win) || this.getLocked() || (state.native && !state.native.active())) {
      this.stopResize(null, true)
      return
    }
    const point = this.getCursorScreenPoint()
    const dx = point.x - state.origin.x
    const dy = point.y - state.origin.y
    let width = state.start.width
    let height = state.start.height
    if (state.edge.includes('e')) width = state.start.width + dx
    if (state.edge.includes('w')) width = state.start.width - dx
    if (state.edge.includes('s')) height = state.start.height + dy
    if (state.edge.includes('n')) height = state.start.height - dy
    width = clamp(width, state.limits.minW, state.limits.maxW)
    height = clamp(height, state.limits.minH, state.limits.maxH)
    const nextBounds = {
      x: state.edge.includes('w') ? state.start.x + state.start.width - width : state.start.x,
      y: state.edge.includes('n') ? state.start.y + state.start.height - height : state.start.y,
      width,
      height
    }
    if (!sameBounds(nextBounds, state.lastBounds)) {
      try {
        state.win.setBounds(nextBounds)
        if (this.resizeState !== state) return
        state.lastBounds = nextBounds
        this.markMoved(state, 'resize')
        this.dock({ restoreStack: false, captionBounds: nextBounds })
      } catch {
        this.stopResize(null, true)
        return
      }
    }
    if (this.resizeState === state) {
      state.timer = this.setTimer(() => this.resizeTick(), this.tickIntervalMs)
    }
  }

  startResize ({ win, senderId, edge }) {
    if (this.getLocked() || win !== this.getCaptionWindow() ||
        !isUsableWindow(win) || !RESIZE_EDGES.includes(edge)) return false
    this.stopAll()
    const start = this.getCaptionBounds(win)
    const limits = this.getCaptionLimits(win)
    const { companion } = this.companionFor(true, start)
    if (!companion && typeof win.getNativeWindowHandle === 'function') return false
    let resizeStateRef = null
    const native = this.openNativeGesture(win, companion, null, {
      mode: 'resize',
      edge,
      startBounds: start,
      limits,
      onEvent: (event) => {
        const current = this.resizeState
        if (!current || current !== resizeStateRef) return
        if (event?.type === 'move') {
          if (Number.isFinite(event.width) && Number.isFinite(event.height)) {
            current.lastBounds = { ...current.lastBounds, width: event.width, height: event.height }
          }
          this.markMoved(current, 'resize')
        } else if (event?.type === 'end') {
          if (Number.isFinite(event.width) && Number.isFinite(event.height)) {
            current.lastBounds = { ...current.lastBounds, width: event.width, height: event.height }
          }
          if (event.moved) this.markMoved(current, 'resize')
          this.stopResize(null, true)
        }
      }
    })
    if (native === false) return false
    this.onInteractionStarting()
    const state = {
      senderId,
      win,
      edge,
      role: 'caption',
      native: native?.selfPaced === true ? native : null,
      start,
      lastBounds: start,
      origin: this.getCursorScreenPoint(),
      limits,
      moved: false,
      timer: null
    }
    resizeStateRef = state
    this.resizeState = state
    this.observe({ kind: 'resize-start', role: 'caption' })
    if (state.native?.selfPaced === true) {
      return true
    }
    this.resizeTick()
    return true
  }

  stopResize (senderId, force = false) {
    const state = this.resizeState
    if (!state || (!force && state.senderId !== senderId)) return false
    this.resizeState = null
    if (state.timer !== null) this.clearTimer(state.timer)
    const nativeSummary = state.native?.dispose()
    if (nativeSummary && typeof nativeSummary === 'object') {
      if (Number.isFinite(nativeSummary.width) && Number.isFinite(nativeSummary.height)) {
        state.lastBounds = { ...state.lastBounds, width: nativeSummary.width, height: nativeSummary.height }
      }
      if (nativeSummary.moved) this.markMoved(state, 'resize')
    }
    if (state.moved && isUsableWindow(state.win)) {
      if (state.native && typeof state.win.getBounds === 'function' && typeof state.win.setBounds === 'function') {
        const origin = state.win.getBounds()
        state.win.setBounds({
          x: origin.x,
          y: origin.y,
          width: state.lastBounds.width,
          height: state.lastBounds.height
        })
      }
      this.onCaptionResizeEnd(state.lastBounds)
    }
    this.finishInteraction({ kind: 'resize', role: 'caption', redock: true, moved: state.moved })
    this.observe({ kind: 'resize-end', role: 'caption', moved: state.moved })
    if (state.moved || state.native) this.settleGeometry(['caption', 'toolbar'])
    return true
  }

  stopForSender (senderId) {
    this.stopDrag(senderId)
    this.stopResize(senderId)
  }

  stopAll () {
    this.stopDrag(null, true)
    this.stopResize(null, true)
  }

  isNativeSelfPacedActive () {
    return this.dragState?.native?.selfPaced === true || this.resizeState?.native?.selfPaced === true
  }

  isDragging () { return this.dragState !== null }
  isResizing () { return this.resizeState !== null }
  getActiveSenderId () {
    return this.dragState?.senderId ?? this.resizeState?.senderId ?? null
  }
}

module.exports = {
  ManualWindowInteractionController,
  RESIZE_EDGES,
  sameBounds
}
