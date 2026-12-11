'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {
  createOverlayGesture,
  encodeEdgeMask,
  isAuxiliarySizeMoveActive,
  observeAuxiliarySizeMove,
  placeOverlaysBehind,
  ADDON_RELATIVE_PATH,
  addonPath,
  createBinding,
  createDiagnosticBinding,
  loadCaptionInputNative,
  validateAddon,
  validateDiagnosticAddon,
  validateProductionAddon
} = require('../../src/main/caption-input-native')

test('caption native addon path uses the unpacked packaged location', () => {
  assert.equal(
    addonPath({ isPackaged: true, resourcesPath: 'C:\\resources' }),
    path.join('C:\\resources', 'app.asar.unpacked', ADDON_RELATIVE_PATH)
  )
})

test('caption native loader fails closed when the Windows addon is absent', () => {
  assert.throws(
    () => loadCaptionInputNative({ platform: 'win32', projectRoot: path.join('Z:', 'missing') }),
    (error) => error.code === 'CAPTION_NATIVE_INPUT_UNAVAILABLE'
  )
})

test('caption native loader skips the Windows addon off platform', () => {
  assert.equal(loadCaptionInputNative({ platform: 'linux' }), null)
})

test('caption native production binding excludes diagnostic operations', () => {
  const calls = []
  const addon = {
    attach: (hwnd, correct) => { calls.push(['attach', hwnd, correct]); return 'binding' },
    isAttached: (raw) => raw === 'binding',
    detach: (raw) => { calls.push(['detach', raw]) },
    getStats: () => ({ correctedCount: 0 }),
    normalizeMouseActivate: () => 3,
    inspectWindow: (hwnd) => ({ sameProcess: true, sameThread: true, hwnd })
  }
  const binding = createBinding(addon, Buffer.alloc(8), { correct: false })
  assert.equal(binding.isAttached(), true)
  assert.equal(calls[0][2], false)
  assert.equal('inspect' in binding, false)
  assert.equal('stats' in binding, false)
  assert.equal('probeMouseActivate' in binding, false)
  binding.dispose()
  assert.deepEqual(calls.map(([name]) => name), ['attach', 'detach'])
  assert.throws(() => validateAddon({}), /API is invalid/)
  const productionOnly = {
    attach: () => 'binding',
    isAttached: () => true,
    detach: () => {}
  }
  assert.equal(validateProductionAddon(productionOnly), productionOnly)
  assert.throws(() => validateDiagnosticAddon(productionOnly), /diagnostic API is invalid/)
  const productionBinding = createBinding(productionOnly, Buffer.alloc(8))
  assert.equal('inspect' in productionBinding, false)
  productionBinding.dispose()
})

test('caption native diagnostic binding is explicit and retains the same production lifecycle', () => {
  const calls = []
  const addon = {
    attach: (hwnd) => { calls.push(['attach', hwnd]); return `binding-${calls.length}` },
    isAttached: () => true,
    detach: (raw) => { calls.push(['detach', raw]) },
    getStats: () => ({ correctedCount: 0 }),
    normalizeMouseActivate: () => 3,
    inspectWindow: () => ({ sameProcess: true, sameThread: true }),
    probeMouseActivate: () => 3
  }
  const binding = createDiagnosticBinding(addon, Buffer.alloc(8))
  assert.equal(binding.inspect().sameThread, true)
  assert.equal(binding.stats().correctedCount, 0)
  assert.equal(binding.probeMouseActivate(1, 513), 3)
  binding.dispose()
  assert.deepEqual(calls.map(([name]) => name), ['attach', 'detach'])
})

test('caption native addon normalizes only the swallowed client left-button activation', () => {
  if (process.platform !== 'win32') return
  const addon = loadCaptionInputNative({ platform: 'win32', projectRoot: path.resolve(__dirname, '../..') })
  assert.throws(() => addon.attach(Buffer.alloc(4)), /invalid HWND/)
  assert.throws(() => addon.inspectWindow(Buffer.alloc(4)), /invalid HWND/)
  assert.equal(addon.normalizeMouseActivate(4, 1, 513), 3)
  assert.equal(addon.normalizeMouseActivate(4, 1, 514), 4)
  assert.equal(addon.normalizeMouseActivate(4, 2, 513), 4)
  assert.equal(addon.normalizeMouseActivate(3, 1, 513), 3)
})

test('SEM-F22/J17 T1/T5: compiled native overlay rejects invalid HWNDs and uses exact DeferWindowPos flags by path', () => {
  const nativeSource = fs.readFileSync(path.resolve(__dirname, '../../native/caption-input/caption_input_native.cc'), 'utf8')
  assert.match(nativeSource, /kTranslationFlags = SWP_NOSIZE \| SWP_NOZORDER \| SWP_NOACTIVATE;/)
  assert.match(nativeSource, /kResizeFlags = SWP_NOZORDER \| SWP_NOACTIVATE;/)
  assert.match(nativeSource, /kStackFlags = SWP_NOMOVE \| SWP_NOSIZE \| SWP_NOACTIVATE;/)
  const calls = nativeSource.match(/\bDeferWindowPos\(batch, .*?\);/g) || []
  const translationCalls = calls.filter((call) => /, 0, 0, kTranslationFlags\);$/.test(call))
  const resizeSourceCalls = calls.filter((call) => /DeferWindowPos\(batch, gesture\.source, nullptr, left_px, top_px, w_px, h_px, kResizeFlags\);$/.test(call))
  const stackCalls = calls.filter((call) => /, 0, 0, kStackFlags\);$/.test(call))
  assert.equal(translationCalls.length, 5)
  assert.equal(resizeSourceCalls.length, 1)
  assert.equal(stackCalls.length, 4)
  assert.doesNotMatch(nativeSource, /SWP_SHOWWINDOW/)
  const pacedTick = nativeSource.match(/void handle_self_paced_tick\(\) \{([\s\S]*?)\n\}/)?.[1]
  assert.match(pacedTick, /~PendingTick\(\) \{[^}]*tick_pending\.store\(false, std::memory_order_release\);[^}]*\}[\s\S]*pending\{gesture\.pacer\};[\s\S]*apply_drag_tick/)
  assert.equal(pacedTick.match(/tick_pending\.store/g)?.length, 1)
  assert.equal(stackCalls.filter((call) => call.includes('HWND_TOPMOST')).length, 2)
  assert.equal(calls.length, translationCalls.length + resizeSourceCalls.length + stackCalls.length)
  assert.equal(encodeEdgeMask('nw'), 9)
  assert.equal(encodeEdgeMask('se'), 6)
  assert.throws(() => encodeEdgeMask('ns'), /edge is invalid/)
  assert.throws(() => encodeEdgeMask(''), /edge is invalid/)
  if (process.platform !== 'win32') return
  const addon = loadCaptionInputNative()
  const invalidHandle = Buffer.alloc(process.arch === 'ia32' ? 4 : 8)
  invalidHandle[0] = 1
  assert.throws(() => addon.beginOverlayGesture(invalidHandle, null, 0, 0), /overlay HWNDs/)
  assert.throws(() => addon.beginOverlayResize(invalidHandle, null, 6, 920, 190, 480, 1600, 140, 420, () => {}), /valid HWNDs/)
  assert.throws(() => addon.placeOverlaysBehind(invalidHandle, null, null), /valid process HWNDs/)
  assert.throws(() => addon.observeAuxiliarySizeMove(invalidHandle, () => {}), /valid HWND/)
  assert.equal(addon.overlayGestureActive(), false)
  assert.equal(addon.auxiliarySizeMoveActive(), false)
  assert.equal(addon.tickOverlayDrag(), -1)
})

test('SEM-F22/J17 T5: overlay HWND boundary distinguishes paired and locked toolbar movement', () => {
  const caption = { getNativeWindowHandle: () => Buffer.from([1]) }
  const toolbar = { getNativeWindowHandle: () => Buffer.from([2]) }
  const calls = []
  const addon = {
    beginOverlayGesture (...args) { calls.push(args); return true },
    overlayGestureActive: () => false,
    tickOverlayDrag: () => -1,
    endOverlayGesture: () => { calls.push('disposed') }
  }
  const group = createOverlayGesture(addon, caption, toolbar, { x: 310, y: 14 })
  assert.equal(group.move(), -1)
  group.dispose()
  const single = createOverlayGesture(addon, toolbar, null, null)
  assert.equal(single.active(), false)
  single.dispose()
  assert.deepEqual(calls, [
    [Buffer.from([1]), Buffer.from([2]), 310, 14], 'disposed',
    [Buffer.from([2]), null, 0, 0], 'disposed'
  ])
})


test('SEM-F22/J17: self-paced drag, resize, S1 stacking and size-move wrappers fail closed and forward events', () => {
  const caption = { isDestroyed: () => false, getNativeWindowHandle: () => Buffer.from([1]) }
  const toolbar = { isDestroyed: () => false, getNativeWindowHandle: () => Buffer.from([2]) }
  const settings = { isDestroyed: () => false, getNativeWindowHandle: () => Buffer.from([3]) }
  const events = []
  let active = true
  let disposedSizeMove = 0
  const addon = {
    beginOverlayGesture (...args) { events.push(['drag', args.length]); return true },
    beginOverlayResize (...args) { events.push(['resize', args[2], args[3], args[4]]); return true },
    overlayGestureActive: () => active,
    tickOverlayDrag: () => 0,
    endOverlayGesture: () => { active = false; return { ok: true, moved: true, width: 980, height: 220 } },
    placeOverlaysBehind: (aux, tb, cap) => { events.push(['stack', aux[0], tb[0], cap[0]]); return true },
    observeAuxiliarySizeMove: (hwnd, cb) => { events.push(['obs', hwnd[0]]); cb(true); return true },
    unobserveAuxiliarySizeMove: () => { disposedSizeMove += 1 },
    auxiliarySizeMoveActive: () => true
  }
  const seen = []
  const drag = createOverlayGesture(addon, caption, toolbar, { x: 310, y: 14 }, { mode: 'drag', onEvent: e => seen.push(e) })
  assert.equal(drag.selfPaced, true)
  assert.deepEqual(drag.dispose(), { ok: true, moved: true, width: 980, height: 220 })
  const resize = createOverlayGesture(addon, caption, toolbar, null, {
    mode: 'resize', edge: 'se', startBounds: { width: 920, height: 190 }, limits: { minW: 480, maxW: 1600, minH: 140, maxH: 420 }, onEvent: e => seen.push(e)
  })
  assert.equal(resize.selfPaced, true)
  resize.dispose()
  assert.equal(placeOverlaysBehind(addon, settings, toolbar, caption), true)
  assert.equal(isAuxiliarySizeMoveActive(addon), true)
  const stopObs = observeAuxiliarySizeMove(addon, settings, (flag) => seen.push({ sizeMove: flag }))
  stopObs()
  assert.equal(disposedSizeMove, 1)
  assert.deepEqual(events, [['drag', 5], ['resize', 6, 920, 190], ['stack', 3, 2, 1], ['obs', 3]])
  assert.deepEqual(seen, [{ sizeMove: true }])
})
