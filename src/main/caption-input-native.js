'use strict'

const fs = require('node:fs')
const path = require('node:path')

const ADDON_RELATIVE_PATH = path.join('src', 'native', 'caption-input', 'caption_input_native.node')
const PRODUCTION_API = Object.freeze(['attach', 'isAttached', 'detach'])
const DIAGNOSTIC_API = Object.freeze([
  'getStats',
  'normalizeMouseActivate',
  'inspectWindow',
  'probeMouseActivate'
])
const EDGE_MASKS = Object.freeze({ n: 1, s: 2, e: 4, w: 8 })

function encodeEdgeMask (edge) {
  if (typeof edge !== 'string' || edge.length === 0 || edge.length > 2) {
    throw new TypeError('overlay resize edge is invalid')
  }
  let mask = 0
  for (const ch of edge) {
    const bit = EDGE_MASKS[ch]
    if (!bit || (mask & bit) !== 0) throw new TypeError('overlay resize edge is invalid')
    mask |= bit
  }
  if ((mask & 3) === 3 || (mask & 12) === 12) throw new TypeError('overlay resize edge is invalid')
  return mask
}

function isUsableNativeWindow (win) {
  return !!(win && typeof win.isDestroyed === 'function' && !win.isDestroyed() &&
    typeof win.getNativeWindowHandle === 'function')
}

function addonPath ({ isPackaged = false, resourcesPath = process.resourcesPath, projectRoot = null } = {}) {
  if (isPackaged) return path.join(resourcesPath, 'app.asar.unpacked', ADDON_RELATIVE_PATH)
  const root = projectRoot || path.resolve(__dirname, '..', '..')
  return path.join(root, ADDON_RELATIVE_PATH)
}

function validateProductionAddon (addon) {
  if (!addon || typeof addon !== 'object' ||
      PRODUCTION_API.some((name) => typeof addon[name] !== 'function')) {
    throw new TypeError('caption input native addon API is invalid')
  }
  return addon
}

function validateDiagnosticAddon (addon) {
  validateProductionAddon(addon)
  if (DIAGNOSTIC_API.some((name) => typeof addon[name] !== 'function')) {
    throw new TypeError('caption input native diagnostic API is invalid')
  }
  return addon
}

function validateAddon (addon) {
  return validateProductionAddon(addon)
}

function loadCaptionInputNative ({
  platform = process.platform,
  isPackaged = false,
  resourcesPath = process.resourcesPath,
  projectRoot = null,
  requireAddon = require
} = {}) {
  if (platform !== 'win32') return null
  const target = addonPath({ isPackaged, resourcesPath, projectRoot })
  if (!fs.existsSync(target)) {
    const error = new Error('caption input native addon is unavailable')
    error.code = 'CAPTION_NATIVE_INPUT_UNAVAILABLE'
    throw error
  }
  try {
    return validateProductionAddon(requireAddon(target))
  } catch (error) {
    if (error && error.code === 'CAPTION_NATIVE_INPUT_UNAVAILABLE') throw error
    const wrapped = new Error('caption input native addon failed to load')
    wrapped.code = 'CAPTION_NATIVE_INPUT_LOAD_FAILED'
    wrapped.cause = error
    throw wrapped
  }
}

function makeBinding (addon, handle, raw) {
  return Object.freeze({
    isAttached: () => addon.isAttached(raw) === true,
    dispose: () => addon.detach(raw),
    matches: (candidate) => Buffer.isBuffer(candidate) && candidate.equals(handle)
  })
}

function createBinding (addon, hwnd, { correct = true } = {}) {
  validateProductionAddon(addon)
  if (!Buffer.isBuffer(hwnd) || hwnd.length === 0) {
    throw new TypeError('caption native HWND handle is invalid')
  }
  if (typeof correct !== 'boolean') throw new TypeError('caption native correction mode is invalid')
  const handle = Buffer.from(hwnd)
  const raw = addon.attach(handle, correct)
  return makeBinding(addon, handle, raw)
}

function createDiagnosticBinding (addon, hwnd, options = {}) {
  validateDiagnosticAddon(addon)
  if (!Buffer.isBuffer(hwnd) || hwnd.length === 0) {
    throw new TypeError('caption native HWND handle is invalid')
  }
  const correct = options.correct === undefined ? true : options.correct
  if (typeof correct !== 'boolean') throw new TypeError('caption native correction mode is invalid')
  const handle = Buffer.from(hwnd)
  const raw = addon.attach(handle, correct)
  const binding = makeBinding(addon, handle, raw)
  return Object.freeze({
    ...binding,
    inspect: () => addon.inspectWindow(handle),
    stats: () => addon.getStats(raw),
    probeMouseActivate: (hitTest, mouseMessage) =>
      addon.probeMouseActivate(raw, hitTest, mouseMessage)
  })
}

function createOverlayGesture (addon, source, companion, offset, options = null) {
  if (typeof source?.getNativeWindowHandle !== 'function') return null
  if (!addon?.beginOverlayGesture) throw new Error('native overlay gesture unavailable')
  const mode = options?.mode === 'resize' ? 'resize' : 'drag'
  const onEvent = typeof options?.onEvent === 'function' ? options.onEvent : null
  let disposed = false
  const forwardEvent = onEvent
    ? (event) => {
        if (!disposed) onEvent(event)
      }
    : null

  if (mode === 'resize') {
    if (typeof addon.beginOverlayResize !== 'function') return null
    const startBounds = options?.startBounds
    const limits = options?.limits
    const edgeMask = encodeEdgeMask(options?.edge)
    if (!startBounds || !limits || !forwardEvent) {
      throw new TypeError('overlay resize options are invalid')
    }
    const started = addon.beginOverlayResize(
      source.getNativeWindowHandle(),
      companion?.getNativeWindowHandle() ?? null,
      edgeMask,
      Math.round(startBounds.width),
      Math.round(startBounds.height),
      Math.round(limits.minW),
      Math.round(limits.maxW),
      Math.round(limits.minH),
      Math.round(limits.maxH),
      forwardEvent
    )
    if (!started) return false
    return {
      selfPaced: true,
      active: () => addon.overlayGestureActive(),
      move: () => 0,
      dispose: () => {
        disposed = true
        return addon.endOverlayGesture()
      }
    }
  }

  const started = forwardEvent
    ? addon.beginOverlayGesture(
        source.getNativeWindowHandle(),
        companion?.getNativeWindowHandle() ?? null,
        offset?.x ?? 0,
        offset?.y ?? 0,
        forwardEvent
      )
    : addon.beginOverlayGesture(
        source.getNativeWindowHandle(),
        companion?.getNativeWindowHandle() ?? null,
        offset?.x ?? 0,
        offset?.y ?? 0
      )
  if (!started) return false
  return {
    ...(forwardEvent ? { selfPaced: true } : {}),
    active: () => addon.overlayGestureActive(),
    move: () => addon.tickOverlayDrag(),
    dispose: () => {
      disposed = true
      return addon.endOverlayGesture()
    }
  }
}

function placeOverlaysBehind (addon, focusedAuxWin, toolbarWin, captionWin) {
  if (typeof addon?.placeOverlaysBehind !== 'function' || !isUsableNativeWindow(focusedAuxWin)) {
    return false
  }
  const tbHandle = isUsableNativeWindow(toolbarWin) ? toolbarWin.getNativeWindowHandle() : null
  const capHandle = isUsableNativeWindow(captionWin) ? captionWin.getNativeWindowHandle() : null
  if (!tbHandle && !capHandle) return false
  return addon.placeOverlaysBehind(focusedAuxWin.getNativeWindowHandle(), tbHandle, capHandle) === true
}

function isOverlayGestureActive (addon) {
  return addon?.overlayGestureActive?.() === true
}

function restoreOverlaysTopmost (addon, toolbar, caption) {
  if (typeof addon?.restoreOverlaysTopmost !== 'function' ||
      !isUsableNativeWindow(toolbar) || !isUsableNativeWindow(caption)) return false
  return addon.restoreOverlaysTopmost(toolbar.getNativeWindowHandle(), caption.getNativeWindowHandle()) === true
}

function isOverlayPointOccluded (addon, target, ignoredOverlay) {
  if (typeof addon?.isOverlayPointOccluded !== 'function' || !isUsableNativeWindow(target)) return false
  const ignoredHandle = isUsableNativeWindow(ignoredOverlay) ? ignoredOverlay.getNativeWindowHandle() : null
  try {
    return addon.isOverlayPointOccluded(target.getNativeWindowHandle(), ignoredHandle) === true
  } catch {
    return true
  }
}

function observeAuxiliarySizeMove (addon, win, onStateChanged) {
  if (typeof addon?.observeAuxiliarySizeMove !== 'function' ||
      !isUsableNativeWindow(win) ||
      typeof onStateChanged !== 'function') {
    return () => {}
  }
  const hwnd = win.getNativeWindowHandle()
  let disposed = false
  const ok = addon.observeAuxiliarySizeMove(hwnd, (active) => {
    if (!disposed) onStateChanged(active === true)
  })
  if (!ok) return () => {}
  return () => {
    if (disposed) return
    disposed = true
    try { addon.unobserveAuxiliarySizeMove?.(hwnd) } catch { /* window already destroyed */ }
  }
}

function isAuxiliarySizeMoveActive (addon) {
  return addon?.auxiliarySizeMoveActive?.() === true
}

function observeShortcutKeys (addon, onEdge) {
  if (addon?.observeShortcutKeys(onEdge) !== true) throw new Error('native shortcut observation unavailable')
  return () => addon.unobserveShortcutKeys()
}

module.exports = {
  createOverlayGesture,
  encodeEdgeMask,
  isAuxiliarySizeMoveActive,
  isOverlayGestureActive,
  isOverlayPointOccluded,
  restoreOverlaysTopmost,
  observeAuxiliarySizeMove,
  observeShortcutKeys,
  placeOverlaysBehind,
  ADDON_RELATIVE_PATH,
  addonPath,
  createBinding,
  createDiagnosticBinding,
  loadCaptionInputNative,
  validateAddon,
  validateDiagnosticAddon,
  validateProductionAddon
}
