'use strict'

const fs = require('node:fs')

const FALLBACK_TRAY_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAMAAABEpIrGAAAAVFBMVEU5PEM6PUQ6PUQ6PUQ6PUQ6PUQpKzAiJCYbHB4vMTYcHSA/QEK6urv19fVERUby8vL////MzMz6+vre39+lpaaZmZrl5eWKo8uox/lPe8Zel/VQfcjHYqgBAAAABXRSTlMCM5vbw8vS2lEAAADmSURBVDjLtZPbAoIgDEARwqHJnIhZ+f//mXmJ1bTLQ+dNOLAxN6VGMm2swOhMLWibgxNAbvW8fyhKt0lZHKbzhdulGO/ILDt/rLyvkN1hM6Vztl/TSM2MXCvD8qtoomKZGmVZSD8Lni3ZJ4EWyv8ITcOF+9eLEAhSkkBBCC1heiZSK4RIXSpUR1EISAEdzqVGTyhfEem0rOLpcQEXoKHQIQB2nhrYqgPE9ZkRdgqFsQ2hjbj7Lzb4WujPgv43wZWCNYSBdymMLZea9nJ9MLCmTW0/SOHe9mxwXuPPg/N59D4P7/vxvwHMeSYyv7L/wgAAAABJRU5ErkJggg=='

const FALLBACK_TRAY_LIVE_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAMAAABEpIrGAAAAY1BMVEU1Nz46PUQ6PUQzNTsxMzkbHB4hIyYbHB46PUQ6PUQqKzAiJCYbHB4vMTYcHSA8IiKrNy7oQzXeQTQ/QEK6urv6+vpERUb////MzMze39+lpaaZmZrl5eWKo8uox/lQfchel/XdsjtZAAAACXRSTlMCM5vN+9+aRds7MY2sAAABDUlEQVQ4y5WT63qDIAxAFWsnJt46kyi2697/KYcXKhPst51fSg5J4CNJYklVpo9c8utHsqF0CRgjX5WsqsNY03Zd2+BsqCqyt7l1lluT2/ra2//ZE/VsP9puobUpVOnFSSxkjW4Dr0nm9dfLQu8JeaK9yrQK5JW4/BJko341ifpEcMc8Fxy7MAy+MP8dBBLYm4S50YMwCu/HZBkDwci0X9QkJhB4DvB61UzCgWBT3LdVvr8S+AIMQhMD8EQyQERAMO6YBjAm2NxmJBoNI54IEf4sPL4CHv8TsA5wJTJ41wIU3qN9fr94urVSec8+ItQ69QfnWB+xUqejt2yosnfDC6VWbrxTVQTjrwuVzrEfvvI4nL/WGp8AAAAASUVORK5CYII='

class TrayController {
  constructor ({
    Tray,
    Menu,
    nativeImage,
    iconPath = null,
    capturingIconPath = null,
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
    this.capturingIconPath = typeof capturingIconPath === 'string' && capturingIconPath.trim()
      ? capturingIconPath.trim()
      : null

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
    this._cachedIcons = { idle: null, live: null }
    this._appliedIconCapturing = null
  }

  _loadIconFromPath (filePath) {
    if (!filePath || !fs.existsSync(filePath)) return null
    if (this.nativeImage && typeof this.nativeImage.createFromPath === 'function') {
      const img = this.nativeImage.createFromPath(filePath)
      if (!img || typeof img.isEmpty !== 'function' || !img.isEmpty()) {
        return img
      }
      return null
    }
    return filePath
  }

  resolveIcon (capturing = this.state.capturing) {
    const isLive = capturing === true
    const cacheKey = isLive ? 'live' : 'idle'
    if (this._cachedIcons[cacheKey] !== null) {
      return this._cachedIcons[cacheKey]
    }

    let resolved = null
    if (isLive) {
      resolved = this._loadIconFromPath(this.capturingIconPath)
      if (resolved === null && this.iconPath) {
        resolved = this._loadIconFromPath(this.iconPath)
      }
    } else {
      resolved = this._loadIconFromPath(this.iconPath)
    }

    if (resolved === null) {
      if (this.nativeImage && typeof this.nativeImage.createFromDataURL === 'function') {
        resolved = this.nativeImage.createFromDataURL(
          isLive ? FALLBACK_TRAY_LIVE_ICON_DATA_URL : FALLBACK_TRAY_ICON_DATA_URL
        )
      } else if (this.nativeImage && typeof this.nativeImage.createEmpty === 'function') {
        resolved = this.nativeImage.createEmpty()
      } else {
        resolved = ''
      }
    }

    this._cachedIcons[cacheKey] = resolved
    return resolved
  }

  initialize () {
    if (this.disposed || this.tray) return this.tray
    const icon = this.resolveIcon(this.state.capturing)
    const tray = new this.Tray(icon)
    this.tray = tray
    this._appliedIconCapturing = this.state.capturing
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
    if (this._appliedIconCapturing !== this.state.capturing && typeof this.tray.setImage === 'function') {
      this.tray.setImage(this.resolveIcon(this.state.capturing))
      this._appliedIconCapturing = this.state.capturing
    }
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
    this._cachedIcons = { idle: null, live: null }
    this._appliedIconCapturing = null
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
  FALLBACK_TRAY_LIVE_ICON_DATA_URL,
  TrayController
}
