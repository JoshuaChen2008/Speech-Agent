'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const zlib = require('node:zlib')

const {
  FALLBACK_TRAY_ICON_DATA_URL,
  FALLBACK_TRAY_LIVE_ICON_DATA_URL,
  TrayController
} = require('../../src/main/services/tray-controller')
const {
  getAppIconPaths,
  resolveIconAssetPath,
  resolveWindowIconPath,
  toUnpackedAsarPath
} = require('../../src/main/app-icons')

function assertValidPngDataUrl (dataUrl) {
  assert.match(dataUrl, /^data:image\/png;base64,/)
  const buf = Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ''), 'base64')
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'valid PNG signature')
  const idatChunks = []
  let offset = 8
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset)
    const type = buf.toString('ascii', offset + 4, offset + 8)
    if (type === 'IDAT') {
      idatChunks.push(buf.subarray(offset + 8, offset + 8 + length))
    }
    offset += 12 + length
    if (type === 'IEND') break
  }
  assert.ok(idatChunks.length > 0, 'PNG contains IDAT chunk')
  const inflated = zlib.inflateSync(Buffer.concat(idatChunks))
  assert.ok(inflated.length > 0, 'PNG IDAT stream decompresses cleanly')
}

test('TrayController builds dynamic context menu, reflects live state, and wires click actions', () => {
  const events = []
  let createdTray = null
  let builtTemplate = null

  class FakeTray {
    constructor (icon) {
      this.icon = icon
      this.imageUpdates = []
      this.listeners = new Map()
      this.menu = null
      this.tooltip = ''
      this.destroyed = false
      createdTray = this
    }
    on (name, fn) {
      this.listeners.set(name, fn)
    }
    setImage (icon) {
      this.icon = icon
      this.imageUpdates.push(icon)
    }
    setContextMenu (menu) {
      this.menu = menu
    }
    setToolTip (text) {
      this.tooltip = text
    }
    emit (name) {
      this.listeners.get(name)?.()
    }
    destroy () {
      this.destroyed = true
    }
  }

  const FakeMenu = {
    buildFromTemplate (template) {
      builtTemplate = template
      return { template }
    }
  }

  const FakeNativeImage = {
    createFromDataURL (url) {
      return { kind: 'data-url', url }
    }
  }

  const controller = new TrayController({
    Tray: FakeTray,
    Menu: FakeMenu,
    nativeImage: FakeNativeImage,
    onToggleCapture: () => events.push('toggle-capture'),
    onToggleCaptionVisibility: () => events.push('toggle-visibility'),
    onOpenLiveTranscript: () => events.push('open-live'),
    onOpenSettings: () => events.push('open-settings'),
    onRestoreWindows: () => events.push('restore'),
    onQuit: () => events.push('quit')
  })

  controller.initialize()
  assert.ok(createdTray)
  assert.equal(createdTray.icon.kind, 'data-url')
  assert.equal(createdTray.icon.url, FALLBACK_TRAY_ICON_DATA_URL)
  assert.equal(createdTray.imageUpdates.length, 0)
  assert.deepEqual(
    builtTemplate.map((item) => item.label || item.type),
    ['开始字幕', '隐藏字幕条', '打开实时字幕记录', '会议记录与设置', 'separator', '退出 Speech-Agent']
  )

  // Non-capturing state update should not swap tray icon
  controller.updateState({ captionVisible: false })
  assert.equal(createdTray.imageUpdates.length, 0)

  // Update state -> capturing=true switches tray icon to live red-dot variant
  controller.updateState({ capturing: true, captionVisible: false })
  assert.equal(createdTray.imageUpdates.length, 1)
  assert.equal(createdTray.icon.url, FALLBACK_TRAY_LIVE_ICON_DATA_URL)
  assert.deepEqual(
    builtTemplate.map((item) => item.label || item.type),
    ['暂停字幕', '显示字幕条', '打开实时字幕记录', '会议记录与设置', 'separator', '退出 Speech-Agent']
  )
  assert.match(createdTray.tooltip, /正在识别字幕/)

  // Repeated capturing=true update does not redundantly call setImage
  controller.updateState({ capturing: true, captionVisible: true })
  assert.equal(createdTray.imageUpdates.length, 1)

  // Returning to capturing=false restores idle tray icon
  controller.updateState({ capturing: false })
  assert.equal(createdTray.imageUpdates.length, 2)
  assert.equal(createdTray.icon.url, FALLBACK_TRAY_ICON_DATA_URL)

  // Trigger menu clicks & tray icon click
  builtTemplate[0].click()
  builtTemplate[1].click()
  builtTemplate[2].click()
  builtTemplate[3].click()
  builtTemplate[5].click()
  createdTray.emit('click')
  assert.deepEqual(events, ['toggle-capture', 'toggle-visibility', 'open-live', 'open-settings', 'quit', 'restore'])

  controller.dispose()
  assert.equal(createdTray.destroyed, true)
  // Idempotent dispose and safe no-op after dispose
  controller.dispose()
  controller.updateState({ capturing: false })
})

test('TrayController swaps real idle and live capturing .ico assets without redundant reloads', () => {
  const icons = getAppIconPaths()
  assert.ok(icons.appIcon && fs.existsSync(icons.appIcon), 'app-icon.ico exists')
  assert.ok(icons.appIconPng && fs.existsSync(icons.appIconPng), 'app-icon.png exists')
  assert.ok(icons.trayIdle && fs.existsSync(icons.trayIdle), 'tray-idle.ico exists')
  assert.ok(icons.trayLive && fs.existsSync(icons.trayLive), 'tray-live.ico exists')
  assert.equal(resolveWindowIconPath(), icons.appIcon)

  assertValidPngDataUrl(FALLBACK_TRAY_ICON_DATA_URL)
  assertValidPngDataUrl(FALLBACK_TRAY_LIVE_ICON_DATA_URL)
  assert.notEqual(FALLBACK_TRAY_ICON_DATA_URL, FALLBACK_TRAY_LIVE_ICON_DATA_URL)

  const loadedPaths = []
  let createdTray = null

  class FakeTray {
    constructor (icon) {
      this.icon = icon
      this.setImageCalls = []
      createdTray = this
    }
    setImage (icon) {
      this.icon = icon
      this.setImageCalls.push(icon)
    }
    setContextMenu () {}
    setToolTip () {}
    destroy () {}
  }

  const FakeNativeImage = {
    createFromPath (filePath) {
      loadedPaths.push(filePath)
      return { kind: 'path', filePath, isEmpty: () => false }
    },
    createFromDataURL (url) {
      return { kind: 'data-url', url }
    }
  }

  const controller = new TrayController({
    Tray: FakeTray,
    Menu: { buildFromTemplate: (t) => t },
    nativeImage: FakeNativeImage,
    iconPath: icons.trayIdle,
    capturingIconPath: icons.trayLive
  })

  controller.initialize()
  assert.equal(createdTray.icon.filePath, icons.trayIdle)
  assert.deepEqual(loadedPaths, [icons.trayIdle])

  controller.updateState({ capturing: true })
  assert.equal(createdTray.icon.filePath, icons.trayLive)
  assert.deepEqual(loadedPaths, [icons.trayIdle, icons.trayLive])

  // Toggling back and forth reuses cached NativeImage instances
  controller.updateState({ capturing: false })
  controller.updateState({ capturing: true })
  assert.equal(createdTray.icon.filePath, icons.trayLive)
  assert.deepEqual(loadedPaths, [icons.trayIdle, icons.trayLive])
  assert.equal(createdTray.setImageCalls.length, 3)

  controller.dispose()
})

test('app-icons prefers app.asar.unpacked for packaged builds and electron-builder unpacks .ico icons', () => {
  const asarDir = 'C:\\Program Files\\Live Subtitle\\resources\\app.asar\\src\\assets\\icons'
  const expectedUnpacked = path.join(toUnpackedAsarPath(asarDir), 'tray-idle.ico')
  const resolved = resolveIconAssetPath('tray-idle.ico', {
    iconsDir: asarDir,
    isPackaged: true,
    existsSync: (candidate) => candidate === expectedUnpacked
  })
  assert.equal(resolved, expectedUnpacked)

  const builderConfig = require('../../electron-builder.config.cjs')
  assert.equal(builderConfig.win.icon, 'src/assets/icons/app-icon.ico')
  assert.ok(
    builderConfig.asarUnpack.includes('src/assets/icons/*.ico'),
    'electron-builder unpacks .ico files so Win32 LoadImageW can read multi-size icons'
  )
})
