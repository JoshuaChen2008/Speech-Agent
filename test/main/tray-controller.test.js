'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')

const { TrayController } = require('../../src/main/services/tray-controller')

test('TrayController builds dynamic context menu, reflects live state, and wires click actions', () => {
  const events = []
  let createdTray = null
  let builtTemplate = null

  class FakeTray {
    constructor (icon) {
      this.icon = icon
      this.listeners = new Map()
      this.menu = null
      this.tooltip = ''
      this.destroyed = false
      createdTray = this
    }
    on (name, fn) {
      this.listeners.set(name, fn)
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
  assert.deepEqual(
    builtTemplate.map((item) => item.label || item.type),
    ['开始字幕', '隐藏字幕条', '打开实时字幕记录', '会议记录与设置', 'separator', '退出 Speech-Agent']
  )

  // Update state -> capturing=true, captionVisible=false
  controller.updateState({ capturing: true, captionVisible: false })
  assert.deepEqual(
    builtTemplate.map((item) => item.label || item.type),
    ['暂停字幕', '显示字幕条', '打开实时字幕记录', '会议记录与设置', 'separator', '退出 Speech-Agent']
  )
  assert.match(createdTray.tooltip, /正在识别字幕/)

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
