'use strict'

/* Release-candidate package contract. Models, test fixtures, diagnostics and
   workspace artifacts are deliberately absent. Mutable data belongs under
   Electron userData; the packaged application tree remains read-only. */

module.exports = {
  appId: 'com.live-subtitle.desktop',
  productName: 'Live Subtitle',
  artifactName: 'Live-Subtitle-${version}-${arch}.${ext}',
  asar: true,
  npmRebuild: false,
  electronFuses: {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true
  },
  directories: {
    output: '.artifacts/release-package'
  },
  files: [
    'package.json',
    'src/**/*',
    '!src/agent-core/**/*',
    '!src/agent-mvp/**/*',
    '!src/agent-provider/**/*',
    '!src/agent-runtime/**/*'
  ],
  asarUnpack: [
    'node_modules/sherpa-onnx-win-x64/**/*',
    'src/native/caption-input/caption_input_native.node',
    'src/native/wasapi-audio/wasapi_audio_native.node',
    'src/assets/icons/*.ico'
  ],
  win: {
    executableName: 'LiveSubtitle',
    icon: 'src/assets/icons/app-icon.ico',
    requestedExecutionLevel: 'asInvoker',
    target: [{ target: 'nsis', arch: ['x64'] }]
  },
  nsis: {
    oneClick: true,
    perMachine: false,
    runAfterFinish: false,
    deleteAppDataOnUninstall: false,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: 'Live Subtitle',
    packElevateHelper: false
  }
}
