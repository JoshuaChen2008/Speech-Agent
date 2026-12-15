'use strict'

const fs = require('node:fs')

const FALLBACK_TRAY_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAWUlEQVR42mNgGAWjAAuQ/o+Njf8/NTW14Q8DEwMDQxcDA8N/KA0zAKzYGBgYGJgZmBgaGBgYuBkYGP6DaVQQDAwMDEzMjAwMDMwMDAxMDBQw6QZgK2YAAPtQDw9L4kJ9AAAAAElFTkSuQmCC'

class TrayController {
  constructor ({
    Tray,
    Menu,
    nativeImage,
    iconPath = null,
    onToggleCapture = () => {},
    onToggleCaptionVisibility = () => {},
    onOpenLiveTranscript = () => {},
    onOpenSettings = () => {},
    onRestoreWindows = null,
    onQuit = () => {}
  } = {}) {
    if (typeof Tray !== 'function') {
      throw new TypeError('Tray constructor is required')
    }
    if (!Menu || typeof Menu.buildFromTemplate !== 'function') {
      throw new TypeError('Menu with buildFromTemplate() is required')
    }

    this.Tray = Tray
    this.Menu = Menu
    this.nativeImage = nativeImage || null
    this.iconPath = typeof iconPath === 'string' && iconPath.trim() ? iconPath.trim() : null

    this.onToggleCapture = typeof onToggleCapture === 'function' ? onToggleCapture : () => {}
    this.onToggleCaptionVisibility = typeof onToggleCaptionVisibility === 'function' ? onToggleCaptionVisibility : () => {}
    this.onOpenLiveTranscript = typeof onOpenLiveTranscript === 'function' ? onOpenLiveTranscript : () => {}
    this.onOpenSettings = typeof onOpenSettings === 'function' ? onOpenSettings : () => {}
    this.onRestoreWindows = typeof onRestoreWindows === 'function'
      ? onRestoreWindows
      : () => this.onOpenLiveTranscript()
    this.onQuit = typeof onQuit === 'function' ? onQuit : () => {}

    this.state = {
      capturing: false,
      captionVisible: true,
      canToggleCapture: true
    }
    this.tray = null
    this.disposed = false
  }

  resolveIcon () {
    if (this.iconPath && fs.existsSync(this.iconPath)) {
      if (this.nativeImage && typeof this.nativeImage.createFromPath === 'function') {
        const img = this.nativeImage.createFromPath(this.iconPath)
        if (!img || typeof img.isEmpty !== 'function' || !img.isEmpty()) {
          return img
        }
      } else {
        return this.iconPath
      }
    }
    if (this.nativeImage && typeof this.nativeImage.createFromDataURL === 'function') {
      return this.nativeImage.createFromDataURL(FALLBACK_TRAY_ICON_DATA_URL)
    }
    if (this.nativeImage && typeof this.nativeImage.createEmpty === 'function') {
      return this.nativeImage.createEmpty()
    }
    return ''
  }

  initialize () {
    if (this.disposed || this.tray) return this.tray
    const icon = this.resolveIcon()
    const tray = new this.Tray(icon)
    this.tray = tray
    if (typeof tray.on === 'function') {
      tray.on('click', () => {
        if (!this.disposed) this.onRestoreWindows()
      })
    }
    this.refresh()
    return tray
  }

  getMenuTemplate () {
    return [
      {
        id: 'toggle-capture',
        label: this.state.capturing ? '暂停字幕' : '开始字幕',
        enabled: this.state.canToggleCapture !== false,
        click: () => this.onToggleCapture()
      },
      {
        id: 'toggle-caption-visibility',
        label: this.state.captionVisible ? '隐藏字幕条' : '显示字幕条',
        click: () => this.onToggleCaptionVisibility()
      },
      {
        id: 'open-live-transcript',
        label: '打开实时字幕记录',
        click: () => this.onOpenLiveTranscript()
      },
      {
        id: 'open-settings',
        label: '会议记录与设置',
        click: () => this.onOpenSettings()
      },
      {
        type: 'separator'
      },
      {
        id: 'quit',
        label: '退出 Speech-Agent',
        click: () => this.onQuit()
      }
    ]
  }

  refresh () {
    if (this.disposed || !this.tray) return
    const template = this.getMenuTemplate()
    const menu = this.Menu.buildFromTemplate(template)
    if (typeof this.tray.setContextMenu === 'function') {
      this.tray.setContextMenu(menu)
    }
    if (typeof this.tray.setToolTip === 'function') {
      this.tray.setToolTip(this.state.capturing ? 'Speech-Agent · 正在识别字幕' : 'Speech-Agent · 实时字幕')
    }
  }

  updateState (patch = {}) {
    if (this.disposed || !patch || typeof patch !== 'object') return { ...this.state }
    if (typeof patch.capturing === 'boolean') {
      this.state.capturing = patch.capturing
    }
    if (typeof patch.captionVisible === 'boolean') {
      this.state.captionVisible = patch.captionVisible
    }
    if (typeof patch.canToggleCapture === 'boolean') {
      this.state.canToggleCapture = patch.canToggleCapture
    }
    this.refresh()
    return { ...this.state }
  }

  dispose () {
    if (this.disposed) return
    this.disposed = true
    const tray = this.tray
    this.tray = null
    if (tray && typeof tray.destroy === 'function') {
      try { tray.destroy() } catch {}
    }
  }

  destroy () {
    this.dispose()
  }
}

module.exports = {
  FALLBACK_TRAY_ICON_DATA_URL,
  TrayController
}
