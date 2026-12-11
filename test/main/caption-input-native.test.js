'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {
  createOverlayGesture,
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

test('SEM-F22/J17 T1/T5: compiled native overlay rejects invalid HWNDs and never requests a resize', () => {
  const nativeSource = fs.readFileSync(path.resolve(__dirname, '../../native/caption-input/caption_input_native.cc'), 'utf8')
  assert.match(nativeSource, /kTranslationFlags = SWP_NOSIZE \| SWP_NOZORDER \| SWP_NOACTIVATE;/)
  const calls = nativeSource.match(/\bDeferWindowPos\(batch, .*?\);/g)
  assert.equal(calls.length, 3)
  for (const call of calls) assert.match(call, /, 0, 0, kTranslationFlags\);$/)
  if (process.platform !== 'win32') return
  const addon = loadCaptionInputNative()
  const invalidHandle = Buffer.alloc(process.arch === 'ia32' ? 4 : 8)
  invalidHandle[0] = 1
  assert.throws(() => addon.beginOverlayGesture(invalidHandle, null, 0, 0), /overlay HWNDs/)
  assert.equal(addon.overlayGestureActive(), false)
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
