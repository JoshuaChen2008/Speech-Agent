'use strict'

const fs = require('node:fs')
const path = require('node:path')

const ICONS_DIR = path.resolve(__dirname, '..', 'assets', 'icons')

const ICON_FILES = Object.freeze({
  appIcon: 'app-icon.ico',
  appIconPng: 'app-icon.png',
  trayIdle: 'tray-idle.ico',
  trayLive: 'tray-live.ico'
})

function toUnpackedAsarPath (filePath) {
  return filePath.replace(/([\\/])app\.asar([\\/])/i, '$1app.asar.unpacked$2')
}

function resolveIconAssetPath (
  filename,
  {
    iconsDir = ICONS_DIR,
    isPackaged = false,
    existsSync = fs.existsSync
  } = {}
) {
  const candidate = path.join(iconsDir, filename)
  const unpacked = toUnpackedAsarPath(candidate)
  if ((isPackaged || unpacked !== candidate) && unpacked !== candidate && existsSync(unpacked)) {
    return unpacked
  }
  if (existsSync(candidate)) {
    return candidate
  }
  return null
}

function getAppIconPaths (options = {}) {
  return {
    appIcon: resolveIconAssetPath(ICON_FILES.appIcon, options),
    appIconPng: resolveIconAssetPath(ICON_FILES.appIconPng, options),
    trayIdle: resolveIconAssetPath(ICON_FILES.trayIdle, options),
    trayLive: resolveIconAssetPath(ICON_FILES.trayLive, options)
  }
}

function resolveWindowIconPath (options = {}) {
  const icons = getAppIconPaths(options)
  return icons.appIcon || icons.appIconPng || undefined
}

module.exports = {
  ICONS_DIR,
  ICON_FILES,
  toUnpackedAsarPath,
  resolveIconAssetPath,
  getAppIconPaths,
  resolveWindowIconPath
}
