'use strict'

// @ts-check

/* Test-only utility entry. It proves that JS in app.asar can load the sherpa
   addon and the caption input N-API addon from their unpacked locations, plus
   the NLS production dependencies (including their transitive imports). Only
   fixed booleans cross the port; native errors, paths and loader diagnostics
   are never persisted. */

let loaded = false
let apiSurfaceReady = false
try {
  const { loadCaptionInputNative } = require('../src/main/caption-input-native')
  const sherpa = require('sherpa-onnx-node')
  // Loading constructors opens no connection and requires no credentials.
  const WebSocket = require('ws')
  const RPCClient = require('@alicloud/pop-core')
  const recognitionDependenciesReady = typeof WebSocket === 'function' &&
    typeof WebSocket.prototype.send === 'function' &&
    typeof RPCClient === 'function' && typeof RPCClient.prototype.request === 'function'
  const sherpaLoaded = !!sherpa && typeof sherpa === 'object'
  const memoryFile = require('../src/native/memory-file/memory_file_native.node')
  const YAML = require('yaml')
  const memoryReady = ['open', 'read', 'write', 'close', 'remove'].every(name => typeof memoryFile[name] === 'function') && typeof YAML.parseDocument === 'function'
  const wasapiAudio = require('../src/native/wasapi-audio/wasapi_audio_native.node')
  const wasapiLoaded = !!wasapiAudio && typeof wasapiAudio === 'object'
  const wasapiReady = wasapiLoaded &&
    ['enumerateDevices', 'takeDeviceChange', 'startCapture', 'readCapture', 'stopCapture'].every(name => typeof wasapiAudio[name] === 'function') &&
    wasapiAudio.supportsProcessLoopback === false
  const sherpaApiReady = sherpaLoaded &&
    typeof sherpa.OnlineRecognizer === 'function' &&
    typeof sherpa.OfflineRecognizer === 'function' &&
    typeof sherpa.Vad === 'function'
  const captionAddon = loadCaptionInputNative({
    isPackaged: true,
    resourcesPath: process.resourcesPath
  })
  const captionLoaded = !!captionAddon && typeof captionAddon === 'object'
  const captionApiReady = captionLoaded &&
    typeof captionAddon.attach === 'function' &&
    typeof captionAddon.isAttached === 'function' &&
    typeof captionAddon.detach === 'function'
  loaded = sherpaLoaded && captionLoaded && wasapiLoaded
  apiSurfaceReady = sherpaApiReady && captionApiReady && recognitionDependenciesReady && memoryReady && wasapiReady
} catch {
  loaded = false
  apiSurfaceReady = false
}

try {
  process.parentPort.postMessage({
    type: 'packaged-native-load-result',
    loaded,
    apiSurfaceReady
  })
} finally {
  setImmediate(() => process.exit(loaded && apiSurfaceReady ? 0 : 1))
}
