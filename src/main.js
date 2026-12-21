'use strict'

const {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  powerMonitor,
  safeStorage,
  screen,
  shell,
  Tray
} = require('electron')
const { createTestAwareWindow, exitHeadlessTest, installHeadlessTestMode, isHeadlessTest } = require('./main/headless-test-mode')
installHeadlessTestMode(app, dialog)
const fs = require('node:fs')
const path = require('node:path')

const APPROVED_MODEL_HELP_URLS = new Set([
  'https://platform.deepseek.com/api_keys',
  'https://platform.openai.com/api-keys',
  'https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key'
])
const config = require('./config')
const CHANNELS = require('./main/ipc/channels')
const {
  assertRendererConfigPatch,
  changesCaptureConfiguration,
  isRoleAllowed
} = require('./main/ipc/access-policy')
const { resolveRuntimeOptions } = require('./main/runtime-options')
const { FakeRuntimeAdapter } = require('./main/session/fake-runtime-adapter')
const { RealtimeRuntimeAdapter } = require('./runtime/realtime-runtime-adapter')
const { WasapiUtilityHost } = require('./runtime/wasapi-audio/utility-host')
const { AudioDeviceService } = require('./main/audio-device-service')
const {
  AUDIO_ERRORS,
  assertAudioDeviceSelectRequest,
  assertDeviceSelection
} = require('./contracts/audio-devices')
const { RecognitionSettings } = require('./main/recognition/recognition-settings')
const { registerRecognitionIpc } = require('./main/ipc/recognition-ipc')
const { CredentialVault } = require('./main/security/credential-vault')
const { createSystemModelFetch } = require('./main/services/system-model-fetch')
const { LlmService } = require('./main/services/llm-service')
const { registerLlmIpc } = require('./main/ipc/llm-ipc')
const { GlossaryService } = require('./main/services/glossary-service')
const { MeetingSummaryService } = require('./main/services/meeting-summary-service')
const { DesktopShortcutsController } = require('./main/services/desktop-shortcuts-controller')
const { TrayController } = require('./main/services/tray-controller')
const { getAppIconPaths, resolveWindowIconPath } = require('./main/app-icons')
const { registerMeetingIpc } = require('./main/ipc/meeting-ipc')
const { SubtitleMcpService } = require('./main/services/subtitle-mcp-service')
const { registerMcpIpc } = require('./main/ipc/mcp-ipc')
const { DESKTOP_UX_ERROR_CODES } = require('./contracts/desktop-ux')
const { speakerForSourceId } = require('./contracts')
let recognitionSettings = null
const { SessionCoordinator, failure, success } = require('./main/session/session-coordinator')
const {
  DEFAULT_MODEL_SHUTDOWN_TIMEOUT_MS,
  ModelManager
} = require('./main/services/model-manager')
const {
  activateApprovedRuntime,
  allowsExternalModelResources,
  createApprovedRuntimeDefinition,
  isExternalArtifactReady
} = require('./main/services/model-runtime')
const {
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  SubtitleApplicationRuntime
} = require('./main/services/subtitle-application-runtime')
const { HistoryService } = require('./main/services/history-service')
const { RefinementFaultLog } = require('./main/services/refinement-fault-log')
const { RefinementNoticeStore } = require('./main/services/refinement-notice')
const { publicConfigPayload } = require('./main/config-public-projection')
const { createMainEvidenceBridge } = require('./main/services/electron-exit-evidence')
const { PowerSessionGuard } = require('./main/services/power-session-guard')
const {
  CAP_LIMITS,
  ToolbarLayoutState,
  WINDOW_LAYOUT,
  toolbarDockBoundsFor
} = require('./main/window-layout-contract')
const { WindowLayerController } = require('./main/window-layer-controller')
const {
  ApplicationWindowLifecycleController,
  WINDOWS_APP_USER_MODEL_ID,
  overlayWindowBehavior
} = require('./main/application-window-lifecycle-controller')
const {
  ManualWindowInteractionController
} = require('./main/manual-window-interaction-controller')
const { createOverlayGestureTerminal } = require('./main/overlay-gesture-terminal')
const {
  bindToolbarDockInvariant,
  toolbarDockInvariantBoundsFor,
  toolbarViewportStateEquivalent,
  toolbarViewportBoundsFor,
  toolbarWindowViewportBounds
} = require('./main/toolbar-dock-invariant')
const {
  WindowInteractionGenerationController
} = require('./main/window-interaction-generation-controller')
const { CaptionNativeHitController } = require('./main/caption-native-hit-controller')
const { CaptionLockShortcutController } = require('./main/caption-lock-shortcut-controller')
const { assertShortcutRecordingRequest, shortcutLabel } = require('./contracts/caption-lock-shortcut')
const {
  createBinding: createCaptionNativeInputBinding,
  isAuxiliarySizeMoveActive,
  isOverlayGestureActive,
  isOverlayPointOccluded,
  restoreOverlaysTopmost,
  loadCaptionInputNative,
  createOverlayGesture,
  observeAuxiliarySizeMove,
  observeShortcutKeys,
  placeOverlaysBehind
} = require('./main/caption-input-native')
const { isInteractionReadyIntent } = require('./contracts/window-interaction')
const { loadRenderer, loadRendererFailClosed } = require('./main/renderer-entry')
const {
  OverlayStartupController,
  promptOverlayStartupRecovery
} = require('./main/overlay-startup-controller')

function sanitizedEnvironment (env = process.env) {
  const clean = { ...env }
  for (const key of Object.keys(clean)) {
    const upper = key.toUpperCase()
    if (upper === 'DEEPSEEK_API_KEY' || upper === 'OPENAI_API_KEY' ||
        upper === 'DASHSCOPE_API_KEY' || upper === 'SILICONFLOW_API_KEY') {
      delete clean[key]
    }
  }
  return clean
}

const exitEvidence = createMainEvidenceBridge()
exitEvidence.markLifecycle('main-started')

const childRuntimeEnvironment = sanitizedEnvironment(process.env)
for (const key of Object.keys(process.env)) {
  if (key.toUpperCase() === 'DEEPSEEK_API_KEY') delete process.env[key]
}

/** @type {SubtitleApplicationRuntime | null} */ let applicationRuntime = null
/** @type {ModelManager | null} */ let modelManager = null

/** @type {BrowserWindow | null} */ let captionWin = null
/** @type {BrowserWindow | null} */ let toolbarWin = null
/** @type {BrowserWindow | null} */ let settingsWin = null
let settingsReadyToShow = false
let settingsPendingShow = false
let settingsPendingPane = null
const M3_LIGHT_SURFACE = '#F8FAFD'
const M3_DARK_SURFACE = '#131314'
const SETTINGS_DEFAULT_WIDTH = 1160
const SETTINGS_DEFAULT_HEIGHT = 740
const SETTINGS_MIN_WIDTH = 860
const SETTINGS_MIN_HEIGHT = 580
const HISTORY_DEFAULT_WIDTH = 460
const HISTORY_DEFAULT_HEIGHT = 560
const HISTORY_MIN_WIDTH = 380
const HISTORY_MIN_HEIGHT = 400
const NON_CRITICAL_SHUTDOWN_TIMEOUT_MS = 2500

function resolveM3WindowBackgroundColor () {
  const theme = config.get()?.theme
  if (theme === 'light') return M3_LIGHT_SURFACE
  if (theme === 'dark') return M3_DARK_SURFACE
  return nativeTheme.shouldUseDarkColors ? M3_DARK_SURFACE : M3_LIGHT_SURFACE
}

function updateAuxiliaryWindowBackgrounds () {
  const bg = resolveM3WindowBackgroundColor()
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.setBackgroundColor?.(bg)
  if (historyWin && !historyWin.isDestroyed()) historyWin.setBackgroundColor?.(bg)
}

function withTimeout (promise, timeoutMs) {
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs)
      timer.unref?.()
    })
  ])
}
/** @type {BrowserWindow | null} */ let historyWin = null
let historyReadyToShow = false
let historyPendingShow = false
/** @type {SessionCoordinator | null} */ let coordinator = null
/** @type {AudioDeviceService | null} */ let audioDeviceService = null
/** @type {HistoryService | null} */ let historyService = null
/** @type {PowerSessionGuard | null} */ let powerSessionGuard = null
/** @type {OverlayStartupController | null} */ let overlayStartupController = null
/** @type {null | { isAttached: Function, dispose: Function, matches: Function }} */ let captionNativeInputBinding = null
/** @type {object | null} */ let captionNativeInputAddon = null
let captionLockShortcutController = null
/** @type {DesktopShortcutsController | null} */ let desktopShortcutsController = null
/** @type {TrayController | null} */ let trayController = null
/** @type {GlossaryService | null} */ let glossaryService = null
/** @type {MeetingSummaryService | null} */ let meetingSummaryService = null
/** @type {RefinementFaultLog | null} */ let refinementFaultLog = null
/** @type {LlmService | null} */ let llmService = null
/** @type {SubtitleMcpService | null} */ let subtitleMcpService = null

let captionVisible = true
let lastTrackedSessionId = null
const sessionStartedAtById = new Map()

let quitBarrierComplete = false
let quitBarrierPromise = null
let quitRequested = false
let refinementPreferenceFallbackNotice = false
let approvedRuntimeActivatedInCoordinator = false
const refinementNoticeStore = new RefinementNoticeStore({
  onListenerError: () => console.error('[refinement.notice] listener failed')
})

const windowRoles = new Map()
let locked = false
let toolbarDockInvariantBinding = null
const toolbarLayoutState = new ToolbarLayoutState()
const windowLayerController = new WindowLayerController({
  getCaptionWindow: () => captionWin,
  getToolbarWindow: () => toolbarWin,
  placeOverlaysBehind: (auxWin, tbWin, capWin) =>
    placeOverlaysBehind(captionNativeInputAddon, auxWin, tbWin, capWin),
  restoreOverlaysTopmost: (tbWin, capWin) =>
    !isHeadlessTest() && restoreOverlaysTopmost(captionNativeInputAddon, tbWin, capWin),
  onActiveRoleChanged: () => {
    if (captionNativeHitController.isRunning()) captionNativeHitController.evaluate()
  },
  observeWindowSizeMove: (win, onStateChanged) =>
    observeAuxiliarySizeMove(captionNativeInputAddon, win, onStateChanged),
  onSizeMoveChanged: (active) => {
    captionNativeHitController?.setPaused(active)
  },
  onFault: ({ role, code }) => console.error(`[window.layer] role=${role} code=${code}`)
})

const CAP_W = 920
const CAP_H = 190
let captionSize = { width: CAP_W, height: CAP_H }

function captionLogicalBounds (win) {
  const { x, y } = win.getBounds()
  return { x, y, ...captionSize }
}
const TB_W = WINDOW_LAYOUT.toolbarViewportWidth
const TB_H = WINDOW_LAYOUT.toolbarViewportHeight
const pendingPointerHitRefreshRoles = new Set()
let pointerHitRefreshScheduled = false
function schedulePointerHitRefresh (roles = ['caption', 'toolbar']) {
  for (const role of roles) pendingPointerHitRefreshRoles.add(role)
  if (pointerHitRefreshScheduled) return
  pointerHitRefreshScheduled = true
  setImmediate(() => {
    pointerHitRefreshScheduled = false
    const pendingRoles = [...pendingPointerHitRefreshRoles]
    pendingPointerHitRefreshRoles.clear()
    if (pendingRoles.length > 0) windowInteractionGenerationController.refreshPointerHits(pendingRoles)
  })
}
const windowInteractionController = new ManualWindowInteractionController({
  getCursorScreenPoint: () => screen.getCursorScreenPoint(),
  getCaptionWindow: () => captionWin,
  getToolbarWindow: () => toolbarWin,
  getLocked: () => locked,
  getCaptionLimits: captionLimits,
  getCaptionBounds: captionLogicalBounds,
  beginNativeGesture: (win, companion, offset, options) =>
    createOverlayGesture(captionNativeInputAddon, win, companion, offset, options),
  onInteractionStarting: () => toolbarDockInvariantBinding?.suspendCorrection(),
  dock,
  setToolbarBounds: (bounds) => toolbarDockInvariantBinding?.writeBounds(bounds) === true,
  onCaptionResizeEnd: persistCaptionBounds,
  onGeometrySettled: schedulePointerHitRefresh,
  onInteractionEnded: () => toolbarDockInvariantBinding?.commitBounds()
})
const windowInteractionGenerationController = new WindowInteractionGenerationController({
  getWindow: (role) => ({
    caption: captionWin,
    toolbar: toolbarWin,
    settings: settingsWin,
    history: historyWin
  })[role] || null,
  getCursorScreenPoint: () => screen.getCursorScreenPoint(),
  getLocked: () => locked,
  isMouseThroughSuppressed: (role, ignore) => {
    if (windowLayerController.isAuxiliarySizeMoveActive() || isAuxiliarySizeMoveActive(captionNativeInputAddon)) return true
    if (ignore) return false
    if (role === 'caption' && windowLayerController.getActiveRole() !== null) return true
    return role === 'caption'
      ? isOverlayPointOccluded(captionNativeInputAddon, captionWin, toolbarWin)
      : isOverlayPointOccluded(captionNativeInputAddon, toolbarWin, captionWin)
  },
  sendSync: (win, value) => {
    if (!win || win.isDestroyed()) return false
    win.webContents.send(CHANNELS.WINDOW_INTERACTION_SYNC, value)
    return true
  },
  onFault: ({ role, code }) => console.error(`[window.interaction] role=${role} code=${code}`)
})
const captionNativeHitController = new CaptionNativeHitController({
  applyNativeHit: (value) => windowInteractionGenerationController.applyCaptionNativeHit(value),
  applyToolbarNativeHit: (value) => windowInteractionGenerationController.applyToolbarNativeHit(value),
  nativeHitIsCurrent: (role, solid) => windowInteractionGenerationController.nativeHitIsCurrent(role, solid),
  getToolbarWindow: () => toolbarWin,
  getToolbarViewportRect: () => toolbarLayoutState.getViewportRect(),
  isPointOccluded: (win, other) => isOverlayPointOccluded(captionNativeInputAddon, win, other),
  isAuxiliaryWindowActive: () => windowLayerController.getActiveRole() !== null,
  getCaptionWindow: () => captionWin,
  getCursorScreenPoint: () => screen.getCursorScreenPoint(),
  getInteractionState: () => windowInteractionGenerationController.getState(),
  getLocked: () => locked,
  getToolbarOverlap: () => toolbarLayoutState.getOverlap(),
  isGestureActive: () => windowInteractionController.isDragging() || windowInteractionController.isResizing() || windowLayerController.isAuxiliarySizeMoveActive() || isAuxiliarySizeMoveActive(captionNativeInputAddon)
})
const overlayGestureTerminal = createOverlayGestureTerminal({
  getActiveSenderId: () => windowInteractionController.getActiveSenderId(),
  isSelfPacedNativeGestureActive: () => windowInteractionController.isNativeSelfPacedActive() || isOverlayGestureActive(captionNativeInputAddon),
  stopInteractions: () => windowInteractionController.stopAll(),
  resetInteractionGeneration: () => {
    if (windowInteractionGenerationController.getState().phase !== 'resume') return true
    try {
      const generation = windowInteractionGenerationController.beginTransaction()
      return windowInteractionGenerationController.resume(generation)
    } catch {
      return false
    }
  },
  degradeInteractions: () => {
    const { generation } = windowInteractionGenerationController.getState()
    windowInteractionGenerationController.degradeForRestoreFailure(generation)
  }
})
const applicationWindowLifecycleController = new ApplicationWindowLifecycleController({
  getCaptionWindow: () => captionWin,
  getToolbarWindow: () => toolbarWin,
  getSettingsWindow: () => settingsWin,
  getHistoryWindow: () => historyWin,
  stopInteractions: () => windowInteractionController.stopAll(),
  beginInteractionTransaction: () => windowInteractionGenerationController.beginTransaction(),
  resumeInteractions: (generation, primaryBounds) => {
    if (toolbarDockInvariantBinding &&
        toolbarDockInvariantBinding.commitBounds(primaryBounds ||
          toolbarDockInvariantBinding.getExpectedBounds()) !== true) return false
    return windowInteractionGenerationController.resume(generation)
  },
  degradeInteractions: (generation) => windowInteractionGenerationController.degradeForRestoreFailure(generation),
  restoreWindowStack: () => windowLayerController.restoreWindowStack(),
  schedulePostRestore: (callback, delayMs) => setTimeout(callback, delayMs),
  cancelPostRestore: (handle) => clearTimeout(handle),
  suspendGeometryCorrections: () => toolbarDockInvariantBinding?.suspendCorrection(),
  setToolbarBounds: (bounds) => toolbarDockInvariantBinding?.writeBounds(bounds) === true,
  getPrimaryRestoreBounds: (primary) => toolbarDockInvariantBinding?.getExpectedBounds() ||
    toolbarViewportBoundsFor(toolbarWindowViewportBounds(primary)),
  onFault: ({ role, code }) => console.error(`[window.lifecycle] role=${role} code=${code}`)
})
const CHILD_SERVICE_LABELS = Object.freeze([
  'Speech Agent audio capture',
  'Speech Agent realtime ASR',
  'Speech Agent cloud audio',
  'Speech Agent offline refinement',
  'Speech Agent subtitle storage'
])
const CHILD_PROCESS_TYPES = Object.freeze([
  'Utility',
  'Zygote',
  'Sandbox helper',
  'GPU',
  'Pepper Plugin',
  'Pepper Plugin Broker',
  'Unknown'
])
const CHILD_PROCESS_REASONS = Object.freeze([
  'clean-exit',
  'abnormal-exit',
  'killed',
  'crashed',
  'oom',
  'launch-failed',
  'integrity-failure',
  'memory-eviction'
])

const runtimeEvidenceOptions = Object.freeze({
  childEnvironment: childRuntimeEnvironment,
  ...(process.platform === 'win32'
    ? {
        hostFactory: () => new WasapiUtilityHost({
          electron: require('electron'),
          env: childRuntimeEnvironment,
          onFatalError: () => exitEvidence.recordUtilityFatal('audio-host')
        })
      }
    : {}),
  registerAudioHostWebContents: (webContents) => exitEvidence.registerWebContents(webContents, 'audio-host'),
  onAudioHostRenderProcessGone: (webContents, details) => exitEvidence.recordRenderProcessGone(webContents, details),
  onAudioHostPreloadError: (webContents) => exitEvidence.recordPreloadError(webContents),
  onAudioHostUnresponsive: (webContents) => exitEvidence.recordUnresponsive(webContents),
  onRealtimeUtilityFatal: () => exitEvidence.recordUtilityFatal('realtime'),
  onRefineUtilityFatal: () => exitEvidence.recordUtilityFatal('refine')
})

function logError (scope, error) {
  if (isHeadlessTest()) {
    console.error(JSON.stringify({ scope, code: 'operation-failed' }))
    return
  }
  const message = error instanceof Error ? error.message : String(error)
  console.error(`[${scope}] ${message}`)
}

function preloadPath (role) {
  return path.join(__dirname, 'preload', `${role}.js`)
}

function payload () {
  return {
    ...publicConfigPayload(config.get()),
    systemDark: nativeTheme.shouldUseDarkColors,
    captionLockShortcutLabel: shortcutLabel(config.get().captionLockShortcut),
    captionLockShortcutStatus: captionLockShortcutController?.status || 'unavailable',
    desktopShortcutsStatus: desktopShortcutsController?.getStatus() || {
      toggleCapture: { status: 'disabled', accelerator: null },
      toggleCaptionVisibility: { status: 'disabled', accelerator: null }
    },
    refinementPreferenceFallback: refinementPreferenceFallbackNotice
  }
}

function send (win, channel, value) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, value)
}

function publishToolbarOverlap (overlap = toolbarLayoutState.getOverlap()) {
  send(captionWin, CHANNELS.CAPTION_LAYOUT_TOOLBAR_OVERLAP, overlap)
}

function invalidateToolbarOverlap () {
  const overlap = toolbarLayoutState.invalidate()
  publishToolbarOverlap(overlap)
  return overlap
}

function broadcastConfig () {
  const value = payload()
  updateAuxiliaryWindowBackgrounds()
  for (const win of [captionWin, toolbarWin, settingsWin, historyWin]) send(win, CHANNELS.CONFIG_CHANGED, value)
}

function diagnosticLabel (value, allowlist) {
  return typeof value === 'string' && allowlist.includes(value) ? value : 'other'
}

function broadcastSnapshot (snapshot) {
  for (const win of [toolbarWin, settingsWin, historyWin, captionWin]) send(win, CHANNELS.RUNTIME_CHANGED, snapshot)
  if (!snapshot || typeof snapshot !== 'object') return
  const nextSessionId = snapshot.sessionId ?? null
  if (lastTrackedSessionId && nextSessionId !== lastTrackedSessionId) {
    const stoppedSessionId = lastTrackedSessionId
    meetingSummaryService?.stopLiveAutoRefresh()
    void meetingSummaryService?.handleSessionStopped(stoppedSessionId)
      .catch((error) => logError('meeting.summary.auto_stop', error))
  }
  if (nextSessionId && nextSessionId !== lastTrackedSessionId) {
    if (!sessionStartedAtById.has(nextSessionId)) sessionStartedAtById.set(nextSessionId, Date.now())
    meetingSummaryService?.startLiveAutoRefresh(nextSessionId)
  }
  lastTrackedSessionId = nextSessionId
  trayController?.updateState({
    capturing: snapshot.phase === 'listening' || snapshot.phase === 'starting' || snapshot.phase === 'recovering',
    captionVisible,
    canToggleCapture: Boolean(snapshot.capabilities?.canStart || snapshot.capabilities?.canPause || snapshot.capabilities?.canResume)
  })
}

function applyDisplayGlossaryToEvent (event) {
  if (!event || typeof event !== 'object') return event
  const speaker = event.speaker || speakerForSourceId(event.sourceId) || undefined
  const corrected = glossaryService && typeof event.text === 'string' && event.text.length > 0
    ? glossaryService.applyToText(event.text)
    : event.text
  if (speaker === event.speaker && corrected === event.text) return event
  return {
    ...event,
    ...(speaker ? { speaker } : {}),
    text: corrected
  }
}

function applyDisplayGlossaryToState (state) {
  if (!state || typeof state !== 'object') return state
  if (!Array.isArray(state.segments)) return state
  return {
    ...state,
    segments: state.segments.map(applyDisplayGlossaryToEvent)
  }
}

async function getLiveMeetingState () {
  const snapshot = coordinator ? coordinator.getSnapshot() : null
  const sessionId = snapshot?.sessionId ?? null
  if (!sessionId) {
    return { activeSession: null, captionState: null, summary: null }
  }
  const liveCaptions = applicationRuntime?.getLiveCaptions?.()
  const rawState = liveCaptions
    ? {
        schemaVersion: liveCaptions.schemaVersion,
        revision: liveCaptions.revision,
        sessionId: liveCaptions.sessionId,
        segments: liveCaptions.segments
      }
    : coordinator.getCaptionState()
  const captionState = applyDisplayGlossaryToState(rawState)
  const activeSources = Array.isArray(snapshot.sources)
    ? snapshot.sources.filter((item) => item && item.state !== 'unavailable')
    : []
  const sourceId = activeSources.length >= 2 ? 'dual' : (activeSources[0]?.id || 'loopback')
  let summary = null
  let title = null
  let tags = []
  if (meetingSummaryService) {
    try {
      const existing = await meetingSummaryService.getSummary(sessionId)
      summary = existing?.summary ?? null
      title = existing?.title ?? null
      tags = Array.isArray(existing?.tags) ? existing.tags : []
    } catch { /* 摘要读取失败不得阻塞实时字幕窗 */ }
  } else if (applicationRuntime?.gateway?.getSessionTranscript) {
    try {
      const transcript = await applicationRuntime.gateway.getSessionTranscript(sessionId)
      summary = transcript?.summary ?? null
      title = transcript?.session?.title ?? null
      tags = Array.isArray(transcript?.session?.tags) ? transcript.session.tags : []
    } catch { /* 摘要读取失败不得阻塞实时字幕窗 */ }
  }
  return {
    activeSession: {
      sessionId,
      sourceId,
      title,
      tags,
      startedAt: sessionStartedAtById.get(sessionId) || Date.now()
    },
    captionState,
    summary,
    title,
    tags
  }
}

function toggleCaptureFromShortcut () {
  if (!coordinator) return
  const snapshot = coordinator.getSnapshot()
  const invoke = (name) => audioDeviceService ? audioDeviceService.command(name) : runRuntimeCommand(name)
  if (snapshot.phase === 'listening' && snapshot.capabilities?.canPause) void invoke('pause').catch(() => {})
  else if (snapshot.phase === 'paused' && snapshot.capabilities?.canResume) void invoke('resume').catch(() => {})
  else if (snapshot.capabilities?.canStart) void invoke('start').catch(() => {})
}

function setCaptionVisible (visible) {
  const next = Boolean(visible)
  captionVisible = next
  if (captionWin && !captionWin.isDestroyed()) {
    if (next) {
      if (typeof captionWin.showInactive === 'function') captionWin.showInactive()
      else captionWin.show()
      if (!toolbarWin || toolbarWin.isDestroyed() || !toolbarWin.isVisible()) {
        applicationWindowLifecycleController.restoreOrShow()
      } else {
        windowLayerController.restoreWindowStack()
        schedulePointerHitRefresh(['caption', 'toolbar'])
      }
    } else {
      windowInteractionController.stopAll()
      captionWin.hide()
      schedulePointerHitRefresh(['toolbar'])
    }
  } else if (next && (!toolbarWin || toolbarWin.isDestroyed() || !toolbarWin.isVisible())) {
    applicationWindowLifecycleController.restoreOrShow()
  }
  trayController?.updateState({ captionVisible: next })
  return next
}

function hideAllToTray () {
  windowInteractionController.stopAll()
  captionVisible = false
  if (captionWin && !captionWin.isDestroyed()) captionWin.hide()
  if (toolbarWin && !toolbarWin.isDestroyed()) toolbarWin.hide()
  if (historyWin && !historyWin.isDestroyed()) historyWin.hide()
  hideSettingsWindow()
  trayController?.updateState({ captionVisible: false })
}

function restoreFromTray () {
  captionVisible = true
  if (captionWin && !captionWin.isDestroyed()) {
    if (typeof captionWin.showInactive === 'function') captionWin.showInactive()
    else captionWin.show()
  }
  applicationWindowLifecycleController.restoreOrShow()
  trayController?.updateState({ captionVisible: true })
}

async function broadcastAudioDevicesChanged () {
  if (!audioDeviceService) return
  if ((!settingsWin || settingsWin.isDestroyed()) && (!toolbarWin || toolbarWin.isDestroyed())) return
  const result = await audioDeviceService.list({ forceRefresh: true })
  if (!result.ok) return
  send(settingsWin, CHANNELS.AUDIO_DEVICES_CHANGED, result.value)
  send(toolbarWin, CHANNELS.AUDIO_DEVICES_CHANGED, result.value)
}

function broadcastModelStatus (status) {
  send(settingsWin, CHANNELS.MODEL_STATUS_CHANGED, status)
}

function broadcastRefinementNotice (notice) {
  send(toolbarWin, CHANNELS.REFINEMENT_NOTICE_CHANGED, notice)
}

refinementNoticeStore.onChanged(broadcastRefinementNotice)

registerRecognitionIpc({ ipcMain, authorize: requireSender, getSettings: () => recognitionSettings })

function cancelSettingsAudioProbe () {
  try { void audioDeviceService?.stopProbe() } catch {}
}

function registerWindowRole (win, role) {
  const senderId = win.webContents.id
  let navigationEpoch = 0
  const unregisterExitEvidence = exitEvidence.registerWebContents(win.webContents, role)
  windowRoles.set(senderId, role)
  overlayGestureTerminal.bind({
    role,
    webContents: win.webContents
  })
  win.webContents.once('destroyed', () => {
    unregisterExitEvidence()
    windowRoles.delete(senderId)
    windowInteractionController.stopForSender(senderId)
    windowInteractionGenerationController.releaseRole(role)
    if (role === 'settings') cancelSettingsAudioProbe()
    if (role === 'toolbar') invalidateToolbarOverlap()
  })
  win.on('blur', () => {
    windowInteractionController.stopForSender(senderId)
  })
  win.on('unresponsive', () => {
    exitEvidence.recordUnresponsive(win.webContents)
    console.error(`[electron.window] role=${role} event=unresponsive`)
  })
  win.webContents.on('render-process-gone', (_event, details) => {
    navigationEpoch += 1
    windowInteractionController.stopForSender(senderId)
    windowInteractionGenerationController.failClosedAfterRendererGone(role)
    if (role === 'settings') cancelSettingsAudioProbe()
    if (role === 'toolbar') invalidateToolbarOverlap()
    exitEvidence.recordRenderProcessGone(win.webContents, details)
    console.error(`[electron.renderer] role=${role} reason=${details.reason} exitCode=${details.exitCode}`)
  })
  win.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (!isMainFrame || isInPlace) return
    navigationEpoch += 1
    windowInteractionController.stopForSender(senderId)
    windowInteractionGenerationController.suspendRoleForReload(role)
    if (role === 'settings') cancelSettingsAudioProbe()
    if (role === 'toolbar') invalidateToolbarOverlap()
  })
  win.webContents.on('preload-error', () => exitEvidence.recordPreloadError(win.webContents))
  win.webContents.on('did-finish-load', () => {
    const replayEpoch = navigationEpoch
    windowInteractionController.stopForSender(senderId)
    setImmediate(() => {
      if (replayEpoch === navigationEpoch && windowRoles.get(senderId) === role && !win.isDestroyed()) {
        windowInteractionGenerationController.replay(role)
      }
    })
  })
  win.webContents.on('did-fail-load', (_event, errorCode, _description, _url, isMainFrame) => {
    if (isMainFrame) console.error(`[electron.load] role=${role} errorCode=${errorCode}`)
  })
}

function hardenContents (win, { openExternalUrls = null } = {}) {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (openExternalUrls instanceof Set && openExternalUrls.has(url) && typeof shell?.openExternal === 'function') {
      void shell.openExternal(url).catch(() => {})
    }
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event) => event.preventDefault())
}

function requireSender (event, channel) {
  const role = windowRoles.get(event.sender.id)
  const win = BrowserWindow.fromWebContents(event.sender)
  const isMainFrame = event.senderFrame && event.senderFrame === event.sender.mainFrame
  if (!win || win.isDestroyed() || !isMainFrame || !isRoleAllowed(channel, role)) {
    throw new Error(`IPC denied for ${role || 'unknown'} on ${channel}`)
  }
  return { role, win, senderId: event.sender.id }
}

function makeOverlay (role, width, height, x, y, focusable = true) {
  const windowIcon = resolveWindowIconPath({ isPackaged: app.isPackaged })
  const win = createTestAwareWindow(BrowserWindow, {
    width,
    height,
    x,
    y,
    ...(windowIcon ? { icon: windowIcon } : {}),
    ...overlayWindowBehavior(role, focusable),
    show: false,
    webPreferences: {
      preload: preloadPath(role),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  })
  registerWindowRole(win, role)
  hardenContents(win)
  if (role === 'caption' || role === 'toolbar') {
    const pinZoom = () => {
      if (!win.isDestroyed()) win.webContents.setZoomFactor(1)
    }
    pinZoom()
    win.webContents.on('did-finish-load', pinZoom)
    win.webContents.on('zoom-changed', (event) => {
      event.preventDefault()
      pinZoom()
    })
  }
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  return win
}

function prepareCaptionNativeInput (win) {
  if (process.platform !== 'win32') return true
  if (!win || win.isDestroyed() || typeof win.getNativeWindowHandle !== 'function') {
    throw new Error('caption native input window is unavailable')
  }
  const hwnd = win.getNativeWindowHandle()
  if (captionNativeInputBinding?.isAttached() === true &&
      typeof captionNativeInputBinding.matches === 'function' &&
      captionNativeInputBinding.matches(hwnd)) return true
  if (captionNativeInputBinding) {
    try { captionNativeInputBinding.dispose() } catch {}
    captionNativeInputBinding = null
  }
  if (!captionNativeInputAddon) {
    captionNativeInputAddon = loadCaptionInputNative({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath
    })
  }
  captionNativeInputBinding = createCaptionNativeInputBinding(
    captionNativeInputAddon,
    hwnd
  )
  if (!captionNativeInputBinding.isAttached()) {
    captionNativeInputBinding.dispose()
    captionNativeInputBinding = null
    throw new Error('caption native input binding is not attached')
  }
  return true
}

function disposeCaptionNativeInput () {
  if (!captionNativeInputBinding) return
  try { captionNativeInputBinding.dispose() } catch {}
  captionNativeInputBinding = null
}

function clamp (value, min, max) {
  return Math.min(max, Math.max(min, Math.round(value)))
}

function captionLimits (win) {
  const display = win && !win.isDestroyed()
    ? screen.getDisplayMatching(win.getBounds())
    : screen.getPrimaryDisplay()
  const area = display.workAreaSize
  return {
    minW: CAP_LIMITS.minW,
    maxW: Math.min(CAP_LIMITS.maxW, area.width),
    minH: CAP_LIMITS.minH,
    maxH: Math.min(CAP_LIMITS.maxH, area.height)
  }
}

function createWindows () {
  const { workAreaSize } = screen.getPrimaryDisplay()
  const saved = config.get()
  const capW = clamp(saved.captionWidth, CAP_LIMITS.minW, Math.min(CAP_LIMITS.maxW, workAreaSize.width))
  const capH = clamp(saved.captionHeight, CAP_LIMITS.minH, Math.min(CAP_LIMITS.maxH, workAreaSize.height))
  const cx = Math.round((workAreaSize.width - capW) / 2)
  const cy = 72

  captionSize = { width: capW, height: capH }
  captionWin = makeOverlay('caption', capW, capH, cx, cy, false)
  const captionPassThroughPrepared = windowInteractionGenerationController.prepareOverlay('caption')
  toolbarWin = makeOverlay('toolbar', TB_W, TB_H, cx, cy, true)
  windowInteractionGenerationController.prepareOverlay('toolbar')
  applicationWindowLifecycleController.bindPrimaryWindow(toolbarWin)
  const createdCaption = captionWin
  const createdToolbar = toolbarWin
  toolbarDockInvariantBinding?.unbind()
  toolbarDockInvariantBinding = bindToolbarDockInvariant({
    toolbar: createdToolbar,
    getDockBounds: (authoritativeBounds) => toolbarDockInvariantBoundsFor({
      captionBounds: captionLogicalBounds(createdCaption),
      toolbarBounds: authoritativeBounds,
      locked
    }),
    setDockBounds: (bounds) => createdToolbar.setContentBounds(bounds),
    onCorrected: () => schedulePointerHitRefresh(['toolbar']),
    onFault: ({ role, code }) => console.error(`[window.dock] role=${role} code=${code}`)
  })

  captionWin.webContents.on('console-message', (details) => console.log('[caption]', details.message))
  toolbarWin.webContents.on('console-message', (details) => console.log('[toolbar]', details.message))
  captionWin.webContents.on('did-finish-load', () => publishToolbarOverlap())

  const restoreWindowStack = () => windowLayerController.restoreWindowStack()
  const settleInitialToolbarGeometry = () => new Promise((resolve) => {
    const startedAt = Date.now()
    const inspect = () => {
      if (createdCaption.isDestroyed() || createdToolbar.isDestroyed() ||
          toolbarDockInvariantBinding === null) {
        resolve(false)
        return
      }
      dock({ restoreStack: false })
      const expected = toolbarDockInvariantBinding.getExpectedBounds()
      if (toolbarViewportStateEquivalent(createdToolbar, expected)) {
        resolve(true)
        return
      }
      if (Date.now() - startedAt >= 1000) {
        resolve(false)
        return
      }
      setTimeout(inspect, 25)
    }
    inspect()
  })
  overlayStartupController?.stop()
  overlayStartupController = new OverlayStartupController({
    loadRole: (role) => loadRenderer(
      role === 'caption' ? createdCaption : createdToolbar,
      role,
      { isPackaged: app.isPackaged }
    ),
    prepareAttempt: () => {
      captionNativeHitController.stop()
      if (!createdCaption.isDestroyed()) createdCaption.hide()
      if (!createdToolbar.isDestroyed()) {
        createdToolbar.setBackgroundColor('#202020')
        windowInteractionGenerationController.setNativeIgnore('toolbar', false)
      }
      return prepareCaptionNativeInput(createdCaption)
    },
    showReachableToolbar: () => {
      if (!createdToolbar.isDestroyed()) createdToolbar.show()
      restoreWindowStack()
    },
    settleGeometry: settleInitialToolbarGeometry,
    activateOverlays: () => {
      if (createdCaption.isDestroyed() || createdToolbar.isDestroyed()) return
      createdToolbar.setBackgroundColor('#00000000')
      if (captionPassThroughPrepared) createdCaption.show()
      createdToolbar.show()
      captionNativeHitController.start()
      schedulePointerHitRefresh()
      restoreWindowStack()
    },
    promptRecovery: (code) => promptOverlayStartupRecovery(dialog, createdToolbar, code),
    exitApplication: (code) => {
      if (!exitHeadlessTest(app, code)) app.quit()
    }
  })
  overlayStartupController.start()

  captionWin.on('closed', () => {
    captionNativeHitController.stop()
    disposeCaptionNativeInput()
    windowInteractionController.stopAll()
    captionWin = null
  })
  toolbarWin.on('close', (event) => {
    if (quitBarrierComplete) return
    event.preventDefault()
    if (!quitRequested && !quitBarrierPromise && !isHeadlessTest() && config.get().closeToTray === true && trayController) {
      hideAllToTray()
    } else {
      app.quit()
    }
  })
  toolbarWin.on('closed', () => {
    overlayStartupController?.stop()
    overlayStartupController = null
    windowInteractionController.stopAll()
    toolbarDockInvariantBinding?.unbind()
    toolbarDockInvariantBinding = null
    toolbarWin = null
  })
}

function dock ({ restoreStack = true, captionBounds = null } = {}) {
  if (!captionWin || captionWin.isDestroyed() || !toolbarWin || toolbarWin.isDestroyed()) return
  const nextBounds = toolbarDockBoundsFor(captionBounds ?? captionLogicalBounds(captionWin))
  toolbarDockInvariantBinding?.writeBounds(nextBounds)
  if (restoreStack) windowLayerController.restoreWindowStack()
}

function normalizeSettingsNavigationTarget (target) {
  if (typeof target === 'string') {
    const trimmed = target.trim()
    return trimmed.length > 0 && trimmed.length <= 64 ? trimmed : null
  }
  if (!target || typeof target !== 'object' || Array.isArray(target)) return null
  if (typeof target.pane !== 'string' || !target.pane.trim() || target.pane.length > 64) return null
  const normalized = { pane: target.pane.trim() }
  if (typeof target.tab === 'string' && target.tab.trim() && target.tab.length <= 64) {
    normalized.tab = target.tab.trim()
  }
  if (typeof target.section === 'string' && target.section.trim() && target.section.length <= 64) {
    normalized.section = target.section.trim()
  }
  if (typeof target.sessionId === 'string' && target.sessionId.trim() && target.sessionId.length <= 160) {
    normalized.sessionId = target.sessionId.trim()
  } else if (target.sessionId === null) {
    normalized.sessionId = null
  }
  return normalized
}

function hideSettingsWindow () {
  settingsPendingShow = false
  settingsPendingPane = null
  stopShortcutRecording()
  cancelSettingsAudioProbe()
  windowInteractionController.stopAll()
  const win = settingsWin
  if (!win || win.isDestroyed()) return
  win.hide()
  send(win, CHANNELS.SETTINGS_HIDDEN, null)
  windowLayerController.demoteIfActive(win, 'settings')
}

function stopShortcutRecording () {
  captionLockShortcutController?.setRecording(false)
  desktopShortcutsController?.setSuspended(false)
}

function openSettingsWindow (initialPane = null) {
  if (quitRequested || quitBarrierPromise || quitBarrierComplete) return
  const normalizedTarget = normalizeSettingsNavigationTarget(initialPane)
  const present = () => {
    if (!settingsPendingShow || quitRequested || !settingsWin || settingsWin.isDestroyed()) return
    const pane = settingsPendingPane
    settingsPendingShow = false
    settingsPendingPane = null
    applicationWindowLifecycleController.showAuxiliaryWindow(settingsWin, 'settings')
    windowLayerController.promote(settingsWin, 'settings')
    settingsWin.moveTop?.()
    if (pane) send(settingsWin, CHANNELS.SETTINGS_NAVIGATE, pane)
  }
  settingsPendingShow = true
  if (normalizedTarget) settingsPendingPane = normalizedTarget
  if (settingsWin && !settingsWin.isDestroyed()) {
    if (!settingsReadyToShow && !settingsWin.webContents.isLoadingMainFrame?.()) {
      settingsReadyToShow = true
    }
    if (settingsReadyToShow) present()
    return
  }
  const windowIcon = resolveWindowIconPath({ isPackaged: app.isPackaged })
  settingsWin = createTestAwareWindow(BrowserWindow, {
    width: SETTINGS_DEFAULT_WIDTH,
    height: SETTINGS_DEFAULT_HEIGHT,
    minWidth: SETTINGS_MIN_WIDTH,
    minHeight: SETTINGS_MIN_HEIGHT,
    title: 'Speech-Agent',
    ...(windowIcon ? { icon: windowIcon } : {}),
    titleBarStyle: 'hidden',
    backgroundMaterial: 'none',
    backgroundColor: resolveM3WindowBackgroundColor(),
    resizable: true,
    maximizable: true,
    skipTaskbar: false,
    show: false,
    webPreferences: {
      preload: preloadPath('settings'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  const createdSettings = settingsWin
  let readyFallbackTimer = null
  const clearReadyFallback = () => {
    clearTimeout(readyFallbackTimer)
    readyFallbackTimer = null
  }
  const markReadyToShow = () => {
    clearReadyFallback()
    if (settingsWin !== createdSettings || createdSettings.isDestroyed() || settingsReadyToShow) return
    settingsReadyToShow = true
    present()
  }
  registerWindowRole(settingsWin, 'settings')
  applicationWindowLifecycleController.bindAuxiliaryWindow(settingsWin, 'settings')
  windowLayerController.bindForegroundWindow(settingsWin, 'settings')
  hardenContents(settingsWin, { openExternalUrls: APPROVED_MODEL_HELP_URLS })
  settingsWin.webContents.on('console-message', (details) => console.log('[settings]', details.message))
  settingsWin.on('blur', stopShortcutRecording)
  settingsWin.webContents.on('did-start-loading', () => {
    stopShortcutRecording()
    cancelSettingsAudioProbe()
  })
  settingsWin.webContents.on('render-process-gone', () => {
    stopShortcutRecording()
    cancelSettingsAudioProbe()
  })
  settingsWin.once('ready-to-show', markReadyToShow)
  settingsWin.webContents.once('did-finish-load', () => {
    if (settingsReadyToShow) return
    if (settingsPendingShow) {
      markReadyToShow()
      return
    }
    readyFallbackTimer = setTimeout(markReadyToShow, 120)
    readyFallbackTimer.unref?.()
  })
  settingsWin.on('close', (event) => {
    if (quitRequested || quitBarrierPromise || quitBarrierComplete) return
    event?.preventDefault?.()
    hideSettingsWindow()
  })
  settingsWin.on('closed', () => {
    clearReadyFallback()
    stopShortcutRecording()
    cancelSettingsAudioProbe()
    windowInteractionController.stopAll()
    settingsWin = null
    settingsReadyToShow = false
    settingsPendingShow = false
    settingsPendingPane = null
  })
  void loadRendererFailClosed(settingsWin, 'settings', { isPackaged: app.isPackaged })
    .catch((error) => logError('renderer.settings.load', error))
}

function openHistoryWindow () {
  if (!historyService || quitRequested || quitBarrierPromise || quitBarrierComplete) return false
  const presentHistory = () => {
    if (!historyPendingShow || quitRequested || !historyWin || historyWin.isDestroyed()) return
    historyPendingShow = false
    applicationWindowLifecycleController.showAuxiliaryWindow(historyWin, 'history')
    windowLayerController.promote(historyWin, 'history')
    historyWin.moveTop?.()
  }
  historyPendingShow = true
  if (historyWin && !historyWin.isDestroyed()) {
    if (!historyReadyToShow && !historyWin.webContents.isLoadingMainFrame?.()) {
      historyReadyToShow = true
    }
    if (historyReadyToShow) presentHistory()
    return true
  }
  historyReadyToShow = false
  const windowIcon = resolveWindowIconPath({ isPackaged: app.isPackaged })
  historyWin = createTestAwareWindow(BrowserWindow, {
    width: HISTORY_DEFAULT_WIDTH,
    height: HISTORY_DEFAULT_HEIGHT,
    minWidth: HISTORY_MIN_WIDTH,
    minHeight: HISTORY_MIN_HEIGHT,
    title: '实时字幕',
    ...(windowIcon ? { icon: windowIcon } : {}),
    titleBarStyle: 'hidden',
    backgroundMaterial: 'none',
    backgroundColor: resolveM3WindowBackgroundColor(),
    resizable: true,
    maximizable: true,
    minimizable: true,
    skipTaskbar: false,
    show: false,
    webPreferences: {
      preload: preloadPath('history'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  const createdHistory = historyWin
  let readyFallbackTimer = null
  const clearReadyFallback = () => {
    clearTimeout(readyFallbackTimer)
    readyFallbackTimer = null
  }
  const markReadyToShow = () => {
    clearReadyFallback()
    if (historyWin !== createdHistory || createdHistory.isDestroyed() || historyReadyToShow) return
    historyReadyToShow = true
    presentHistory()
  }
  registerWindowRole(historyWin, 'history')
  applicationWindowLifecycleController.bindAuxiliaryWindow(historyWin, 'history')
  windowLayerController.bindForegroundWindow(historyWin, 'history')
  hardenContents(historyWin)
  historyWin.webContents.on('console-message', (details) => console.log('[history]', details.message))
  historyWin.once('ready-to-show', markReadyToShow)
  historyWin.webContents.once('did-finish-load', () => {
    if (historyReadyToShow) return
    if (historyPendingShow) {
      markReadyToShow()
      return
    }
    readyFallbackTimer = setTimeout(markReadyToShow, 120)
    readyFallbackTimer.unref?.()
  })
  historyWin.on('closed', () => {
    clearReadyFallback()
    windowInteractionController.stopAll()
    historyWin = null
    historyReadyToShow = false
    historyPendingShow = false
  })
  void loadRendererFailClosed(historyWin, 'history', { isPackaged: app.isPackaged })
    .catch((error) => logError('renderer.history.load', error))
  return true
}

function persistCaptionBounds ({ width, height }) {
  captionSize = { width, height }
  try {
    config.set({ captionWidth: width, captionHeight: height })
    broadcastConfig()
  } catch (error) {
    logError('config.resize', error)
  }
}

function applyLock (on) {
  /* Finish the old lock state's gesture before reading its legal expected
     toolbar position. Its settlement callback must not run after `locked`
     flips and accidentally legitimize a late native read-back. */
  windowInteractionController.stopAll()
  const nextToolbarBounds = on
    ? toolbarDockInvariantBinding?.getExpectedBounds()
    : (captionWin && !captionWin.isDestroyed() ? toolbarDockBoundsFor(captionLogicalBounds(captionWin)) : null)
  locked = on
  toolbarDockInvariantBinding?.commitBounds(nextToolbarBounds || null)
  if (captionWin && !captionWin.isDestroyed()) {
    if (on) windowInteractionGenerationController.prepareOverlay('caption')
    send(captionWin, CHANNELS.LOCK_CHANGED, on)
  }
  send(toolbarWin, CHANNELS.LOCK_CHANGED, on)
  if (!on) {
    dock()
    schedulePointerHitRefresh()
  }
}

function createCoordinator (persistenceSink) {
  const devOptions = resolveRuntimeOptions(process.env, { packaged: app.isPackaged })
  if (devOptions.warning) console.warn(`[runtime] ${devOptions.warning}`)
  /* I2.1 结构模式（显式 dev 开关，默认关闭）：真实采集窗 + realtime worker，
     recognizer 为 null——状态机/背压/恢复全真，但不产任何字幕文本。
     仍需 LIVE_SUBTITLE_DEV_MODEL 才能 start。 */
  const structuralRuntime = !app.isPackaged && process.env.LIVE_SUBTITLE_DEV_RUNTIME === 'structural'
  if (structuralRuntime) {
    console.warn('[runtime] structural runtime enabled: real capture and worker, null recognizer, no captions')
  }
  /* 产品能力只在 ModelManager 审计核心字幕模型资源包后开启。仓库模型和显式
     env 路径只有在 LIVE_SUBTITLE_ALLOW_EXTERNAL_MODELS=1 时才通过
     externalReady 开发缝进入；普通 npm start 与打包应用都必须依赖 userData
     中清单匹配的 ready marker，不能被工作区模型悄悄遮蔽下载入口。 */
  const managerReady = modelManager?.isCoreReady() === true
  const approvedRuntime = (!devOptions.modelOverride && !structuralRuntime && managerReady)
    ? createApprovedRuntimeDefinition({
        recognitionSettings,
        userDataDir: app.getPath('userData'),
        allowExternal: allowsExternalModelResources(process.env, { packaged: app.isPackaged }),
        ...runtimeEvidenceOptions
      })
    : null
  let adapterFactory
  let runtimeOptions = devOptions
  let transitionTimeoutMs
  if (approvedRuntime) {
    console.log('[runtime] approved local core subtitle model bundle ready')
    approvedRuntimeActivatedInCoordinator = true
    adapterFactory = approvedRuntime.adapterFactory
    runtimeOptions = approvedRuntime.runtimeOptions
    transitionTimeoutMs = approvedRuntime.transitionTimeoutMs
  } else {
    if (managerReady && !devOptions.modelOverride && !structuralRuntime) {
      console.error('[runtime] model manager reported core ready but runtime bundle could not be resolved')
    }
    adapterFactory = () => structuralRuntime
      ? new RealtimeRuntimeAdapter(runtimeEvidenceOptions)
      : new FakeRuntimeAdapter()
  }
  const created = new SessionCoordinator({
    recognitionSettings,
    adapterFactory,
    runtimeOptions,
    transitionTimeoutMs,
    configuration: config.get(),
    persistenceSink,
    onListenerError: (error) => logError('runtime.listener', error)
  })
  created.onSnapshot(broadcastSnapshot)
  created.onAudioLevel((event) => {
    send(toolbarWin, CHANNELS.AUDIO_LEVEL_CHANGED, event)
    if (settingsWin && !settingsWin.isDestroyed()) send(settingsWin, CHANNELS.AUDIO_LEVEL_CHANGED, event)
  })
  created.onCaption((event) => {
    const displayEvent = applyDisplayGlossaryToEvent(event)
    for (const win of [captionWin, historyWin, settingsWin]) send(win, CHANNELS.CAPTION_EVENT, displayEvent)
  })
  created.onCaptionState((state) => {
    const displayState = applyDisplayGlossaryToState(state)
    for (const win of [captionWin, historyWin, settingsWin]) send(win, CHANNELS.CAPTION_STATE_CHANGED, displayState)
  })
  created.onRefinementFault((fault) => {
    if (!refinementFaultLog) return
    void refinementFaultLog.record({
      code: fault.code,
      stage: fault.stage,
      faultAtMs: fault.faultAtMs
    }).catch(() => console.error('[refinement.fault-log] write failed'))
  })
  return created
}

async function updateConfig (patch) {
  try {
    assertRendererConfigPatch(patch)
    if (changesCaptureConfiguration(patch) && coordinator.getSnapshot().sessionId !== null) {
      return failure('SESSION_ACTIVE', '请先停止当前会话', true)
    }
    const next = { ...config.get(), ...patch }
    coordinator.validateConfiguration(next)
    const touchesLockShortcut = Object.hasOwn(patch, 'captionLockShortcut') || Object.hasOwn(patch, 'captionLockShortcutEnabled')
    const touchesDesktopShortcuts =
      Object.hasOwn(patch, 'toggleCaptureShortcut') ||
      Object.hasOwn(patch, 'toggleCaptureShortcutEnabled') ||
      Object.hasOwn(patch, 'toggleCaptionVisibilityShortcut') ||
      Object.hasOwn(patch, 'toggleCaptionVisibilityShortcutEnabled')
    if (touchesLockShortcut && !captionLockShortcutController) {
      return failure('CAPTION_SHORTCUT_UNAVAILABLE', '快捷键暂时无法启用，请使用工具条锁定按钮。', true)
    }
    if (touchesDesktopShortcuts) {
      if (!desktopShortcutsController) {
        return failure('DESKTOP_SHORTCUT_UNAVAILABLE', '全局快捷键服务暂不可用。', true)
      }
      desktopShortcutsController.update(next, () => {
        if (touchesLockShortcut) captionLockShortcutController.update(next, () => config.set(patch))
        else config.set(patch)
      })
    } else if (touchesLockShortcut) {
      if (desktopShortcutsController) {
        desktopShortcutsController.update(next, () => captionLockShortcutController.update(next, () => config.set(patch)))
      } else {
        captionLockShortcutController.update(next, () => config.set(patch))
      }
    } else {
      config.set(patch)
    }
    coordinator.updateConfiguration(config.get())
    broadcastConfig()
    return success()
  } catch (error) {
    if (error?.code === 'CAPTION_SHORTCUT_CONFLICT') return failure(error.code, '这个快捷键已被其他应用占用，请换一个。', true)
    if (error?.code === 'CAPTION_SHORTCUT_UNAVAILABLE') return failure(error.code, '快捷键暂时无法启用，请使用工具条锁定按钮。', true)
    if (error?.code === DESKTOP_UX_ERROR_CODES.SHORTCUT_CONFLICT || error?.code === DESKTOP_UX_ERROR_CODES.INVALID_SHORTCUT) {
      return failure(error.code, error.message || '全局快捷键无效或与其他快捷键冲突。', true)
    }
    if (patch && (Object.hasOwn(patch, 'captionLockShortcut') || Object.hasOwn(patch, 'captionLockShortcutEnabled'))) console.error('[config.update] INVALID_CONFIG')
    else logError('config.update', error)
    return failure('INVALID_CONFIG', '设置未保存', true)
  }
}

async function selectPreset (input) {
  const preset = typeof input === 'string' ? input : input?.preset
  const expectedSessionId = typeof input === 'object' && input !== null ? (input.expectedSessionId ?? null) : null
  try {
    if (audioDeviceService) {
      return await audioDeviceService.selectMode(preset, expectedSessionId)
    }
    if (coordinator?.getSnapshot().sessionId !== null) {
      return failure('SESSION_ACTIVE', '请先停止当前会话', true)
    }
    config.applyPreset(preset)
    coordinator?.updateConfiguration(config.get())
    broadcastConfig()
    void broadcastAudioDevicesChanged()
    return success()
  } catch (error) {
    logError('preset.select', error)
    return failure('INVALID_PRESET', '场景未保存', true)
  }
}

function publicModelError (error) {
  const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.code)
    ? error.code
    : 'MODEL_INSTALL_FAILED'
  const messages = {
    ABORTED: '模型安装已停止',
    ARCHIVE_UNSAFE: '模型资源包无法安全安装',
    DOWNLOAD_FAILED: '模型下载失败',
    DOWNLOAD_HASH_MISMATCH: '模型校验失败',
    DOWNLOAD_HOST_BLOCKED: '模型下载来源不受信任',
    DOWNLOAD_SIZE_MISMATCH: '模型下载大小不符',
    INSTALL_FAILED: '模型安装失败',
    INVALID_MANIFEST: '模型资源清单无效',
    MODEL_FILES_MISSING: '模型文件不完整',
    MODEL_RUNTIME_UNAVAILABLE: '模型已安装，但识别服务尚未准备好，请重试',
    REFINEMENT_MODEL_NOT_READY: '请先下载精修模型',
    MODEL_INSTALL_NOT_ACTIVE: '当前没有可取消的模型下载',
    SESSION_ACTIVE: '请先停止当前字幕会话',
    SHUTDOWN: '模型管理服务已关闭',
    TOO_MANY_REDIRECTS: '下载地址多次跳转，无法继续下载'
  }
  return { code, message: messages[code] || '模型资源暂时不可用' }
}

async function installModelResourceGroup (install) {
  if (!modelManager || !coordinator) {
    return { ok: false, error: publicModelError({ code: 'MODEL_INSTALL_FAILED' }) }
  }
  if (coordinator.getSnapshot().sessionId !== null) {
    return { ok: false, error: publicModelError({ code: 'SESSION_ACTIVE' }) }
  }
  try {
    const status = await install()
    const devOptions = resolveRuntimeOptions(process.env, { packaged: app.isPackaged })
    const structuralRuntime = !app.isPackaged && process.env.LIVE_SUBTITLE_DEV_RUNTIME === 'structural'
    if (!devOptions.modelOverride && !structuralRuntime && modelManager.isCoreReady()) {
      activateApprovedRuntime({
        recognitionSettings,
        coordinator,
        userDataDir: app.getPath('userData'),
        allowExternal: allowsExternalModelResources(process.env, { packaged: app.isPackaged }),
        ...runtimeEvidenceOptions
      })
    }
    return { ok: true, value: status }
  } catch (error) {
    const safe = publicModelError(error)
    console.error(`[model.install] ${safe.code}`)
    return { ok: false, error: safe }
  }
}

async function installModelResources () {
  return installModelResourceGroup(() => modelManager.installCore())
}

async function installRefinementModelResources () {
  return installModelResourceGroup(() => modelManager.installRefinement())
}

function cancelModelInstall () {
  if (!modelManager || !coordinator) {
    return { ok: false, error: publicModelError({ code: 'MODEL_INSTALL_NOT_ACTIVE' }) }
  }
  if (coordinator.getSnapshot().sessionId !== null) {
    return { ok: false, error: publicModelError({ code: 'SESSION_ACTIVE' }) }
  }
  if (!modelManager.cancelInstall()) {
    return { ok: false, error: publicModelError({ code: 'MODEL_INSTALL_NOT_ACTIVE' }) }
  }
  return { ok: true, value: modelManager.getStatus() }
}

function setRefinementPreference (enabled) {
  if (typeof enabled !== 'boolean' || !modelManager || !coordinator) {
    return { ok: false, error: publicModelError({ code: 'REFINEMENT_MODEL_NOT_READY' }) }
  }
  try {
    const result = config.setRefinementPreference(enabled === true, modelManager.isRefinementReady())
    coordinator.updateConfiguration(config.get())
    if (!result.accepted) {
      broadcastConfig()
      return { ok: false, error: publicModelError({ code: result.reason }) }
    }
    refinementPreferenceFallbackNotice = false
    broadcastConfig()
    return { ok: true, value: payload() }
  } catch (error) {
    logError('refinement.preference', error)
    return { ok: false, error: publicModelError({ code: 'REFINEMENT_MODEL_NOT_READY' }) }
  }
}

ipcMain.on(CHANNELS.WINDOW_INTERACTION_READY, (event, intent) => {
  const { role, senderId } = requireSender(event, CHANNELS.WINDOW_INTERACTION_READY)
  if (!isInteractionReadyIntent(intent)) return
  windowInteractionController.stopForSender(senderId)
  windowInteractionGenerationController.replay(role)
})
ipcMain.on(CHANNELS.MOUSE_THROUGH, (event, intent) => {
  const { role } = requireSender(event, CHANNELS.MOUSE_THROUGH)
  windowInteractionGenerationController.acceptMouseThrough(role, intent)
})
ipcMain.on(CHANNELS.DRAG_START, (event, intent) => {
  const sender = requireSender(event, CHANNELS.DRAG_START)
  if (!windowInteractionGenerationController.acceptGesture(sender.role, intent)) return
  windowInteractionController.startDrag(sender)
})
ipcMain.on(CHANNELS.DRAG_END, (event, intent) => {
  const { role, senderId } = requireSender(event, CHANNELS.DRAG_END)
  if (!windowInteractionGenerationController.acceptGesture(role, intent)) return
  windowInteractionController.stopDrag(senderId)
})
ipcMain.on(CHANNELS.RESIZE_START, (event, intent) => {
  const { role, win, senderId } = requireSender(event, CHANNELS.RESIZE_START)
  if (!windowInteractionGenerationController.acceptResizeStart(role, intent)) return
  windowInteractionController.startResize({ win, senderId, edge: intent.edge })
})
ipcMain.on(CHANNELS.RESIZE_END, (event, intent) => {
  const { role, senderId } = requireSender(event, CHANNELS.RESIZE_END)
  if (!windowInteractionGenerationController.acceptGesture(role, intent)) return
  windowInteractionController.stopResize(senderId)
})
ipcMain.on(CHANNELS.LOCK_TOGGLE, (event) => {
  requireSender(event, CHANNELS.LOCK_TOGGLE)
  applyLock(!locked)
})
ipcMain.handle(CHANNELS.LOCK_GET, (event) => {
  requireSender(event, CHANNELS.LOCK_GET)
  return locked
})
ipcMain.handle(CHANNELS.TOOLBAR_LAYOUT_GET_CONTEXT, (event) => {
  const { win } = requireSender(event, CHANNELS.TOOLBAR_LAYOUT_GET_CONTEXT)
  if (win !== toolbarWin) throw new Error('IPC denied for stale toolbar layout context')
  return toolbarLayoutState.getContext()
})
ipcMain.on(CHANNELS.TOOLBAR_LAYOUT_REPORT_RECT, (event, report) => {
  const { win } = requireSender(event, CHANNELS.TOOLBAR_LAYOUT_REPORT_RECT)
  if (win !== toolbarWin) throw new Error('IPC denied for stale toolbar layout report')
  publishToolbarOverlap(toolbarLayoutState.acceptReport(report))
  schedulePointerHitRefresh(['caption', 'toolbar'])
})
ipcMain.on(CHANNELS.TOOLBAR_ACTION, (event, action) => {
  requireSender(event, CHANNELS.TOOLBAR_ACTION)
  if (action === 'settings') openSettingsWindow('settings')
  else if (action === 'open-audio-settings') openSettingsWindow({ pane: 'settings', section: 'audio' })
  else if (action === 'open-settings') {
    const snapshot = coordinator?.getSnapshot()
    const openAudio = snapshot?.lastError?.scope === 'audio' ||
      snapshot?.audioNotice?.nextAction === 'open-settings' ||
      snapshot?.capabilities?.limitations?.some((item) => item.code === 'NO_AUDIO_SOURCE' || item.code === 'SETUP_REQUIRED')
    openSettingsWindow(openAudio ? { pane: 'settings', section: 'audio' } : 'settings')
  } else if (action === 'open-model-manager') openSettingsWindow({ pane: 'settings', section: 'resources' })
  else if (action === 'history') {
    refinementNoticeStore.clear()
    openHistoryWindow()
  } else if (action === 'dismiss-refinement-notice') refinementNoticeStore.clear()
  else if (action === 'minimize') applicationWindowLifecycleController.minimize()
  else if (action === 'close') {
    if (!isHeadlessTest() && config.get().closeToTray === true && trayController) hideAllToTray()
    else app.quit()
  }
})
const settingsOpenChannel = CHANNELS.SETTINGS_OPEN || 'settings:open'
ipcMain.handle(settingsOpenChannel, (event, target = null) => {
  requireSender(event, settingsOpenChannel)
  openSettingsWindow(target)
  return true
})
ipcMain.on(CHANNELS.SETTINGS_CLOSE, (event) => {
  const { win } = requireSender(event, CHANNELS.SETTINGS_CLOSE)
  if (quitRequested || quitBarrierPromise || quitBarrierComplete) win.close()
  else hideSettingsWindow()
})
ipcMain.on(CHANNELS.HISTORY_CLOSE, (event) => {
  const { win } = requireSender(event, CHANNELS.HISTORY_CLOSE)
  win.close()
})
ipcMain.handle(CHANNELS.CONFIG_GET, (event) => {
  requireSender(event, CHANNELS.CONFIG_GET)
  return payload()
})
ipcMain.handle(CHANNELS.CONFIG_UPDATE, (event, patch) => {
  requireSender(event, CHANNELS.CONFIG_UPDATE)
  return updateConfig(patch)
})
ipcMain.handle(CHANNELS.CAPTION_LOCK_SHORTCUT_RECORDING, (event, request) => {
  const { win } = requireSender(event, CHANNELS.CAPTION_LOCK_SHORTCUT_RECORDING)
  assertShortcutRecordingRequest(request)
  if ((!captionLockShortcutController && !desktopShortcutsController) || (request.recording && !win.isFocused())) {
    return failure('CAPTION_SHORTCUT_UNAVAILABLE', '请保持设置窗口处于前台，再录入按键。', true)
  }
  captionLockShortcutController?.setRecording(request.recording)
  desktopShortcutsController?.setSuspended(request.recording)
  return success()
})
ipcMain.handle(CHANNELS.PRESET_SELECT, (event, preset) => {
  requireSender(event, CHANNELS.PRESET_SELECT)
  return selectPreset(preset)
})
ipcMain.handle(CHANNELS.AUDIO_DEVICES_GET, (event) => {
  requireSender(event, CHANNELS.AUDIO_DEVICES_GET)
  if (!audioDeviceService) {
    return {
      ok: false,
      code: 'AUDIO_NATIVE_UNAVAILABLE',
      message: AUDIO_ERRORS.AUDIO_NATIVE_UNAVAILABLE,
      recoverable: true,
      nextAction: 'open-settings'
    }
  }
  return audioDeviceService.list()
})
ipcMain.handle(CHANNELS.AUDIO_DEVICES_REFRESH, async (event) => {
  requireSender(event, CHANNELS.AUDIO_DEVICES_REFRESH)
  if (!audioDeviceService) {
    return {
      ok: false,
      code: 'AUDIO_NATIVE_UNAVAILABLE',
      message: AUDIO_ERRORS.AUDIO_NATIVE_UNAVAILABLE,
      recoverable: true,
      nextAction: 'open-settings'
    }
  }
  const result = await audioDeviceService.list({ forceRefresh: true })
  if (result.ok) {
    send(settingsWin, CHANNELS.AUDIO_DEVICES_CHANGED, result.value)
    send(toolbarWin, CHANNELS.AUDIO_DEVICES_CHANGED, result.value)
  }
  return result
})
ipcMain.handle(CHANNELS.AUDIO_DEVICES_SELECT, (event, request) => {
  requireSender(event, CHANNELS.AUDIO_DEVICES_SELECT)
  if (!audioDeviceService) {
    return {
      ok: false,
      code: 'AUDIO_NATIVE_UNAVAILABLE',
      message: AUDIO_ERRORS.AUDIO_NATIVE_UNAVAILABLE,
      recoverable: true,
      nextAction: 'open-settings'
    }
  }
  try {
    const { kind, endpointId, expectedSessionId } = assertAudioDeviceSelectRequest(request)
    return audioDeviceService.select({ kind, endpointId }, expectedSessionId)
  } catch (error) {
    const code = error?.code || 'AUDIO_TARGET_INVALID'
    return {
      ok: false,
      code,
      message: AUDIO_ERRORS[code] || AUDIO_ERRORS.AUDIO_TARGET_INVALID,
      recoverable: true,
      nextAction: 'open-settings'
    }
  }
})
ipcMain.handle(CHANNELS.AUDIO_PROBE_START, (event, request) => {
  requireSender(event, CHANNELS.AUDIO_PROBE_START)
  if (!audioDeviceService) {
    return {
      ok: false,
      code: 'AUDIO_NATIVE_UNAVAILABLE',
      message: AUDIO_ERRORS.AUDIO_NATIVE_UNAVAILABLE,
      recoverable: true,
      nextAction: 'open-settings'
    }
  }
  try {
    return audioDeviceService.startProbe(assertDeviceSelection(request))
  } catch (error) {
    const code = error?.code || 'AUDIO_TARGET_INVALID'
    return {
      ok: false,
      code,
      message: AUDIO_ERRORS[code] || AUDIO_ERRORS.AUDIO_TARGET_INVALID,
      recoverable: true,
      nextAction: 'open-settings'
    }
  }
})
ipcMain.handle(CHANNELS.AUDIO_PROBE_STOP, (event) => {
  requireSender(event, CHANNELS.AUDIO_PROBE_STOP)
  return audioDeviceService ? audioDeviceService.stopProbe() : { ok: true }
})
ipcMain.handle(CHANNELS.RUNTIME_GET, (event) => {
  requireSender(event, CHANNELS.RUNTIME_GET)
  return coordinator.getSnapshot()
})
ipcMain.handle(CHANNELS.CAPTION_STATE_GET, (event) => {
  requireSender(event, CHANNELS.CAPTION_STATE_GET)
  return applyDisplayGlossaryToState(coordinator.getCaptionState())
})
ipcMain.handle(CHANNELS.CAPTION_VIEWPORT_EVICT, (event, report) => {
  requireSender(event, CHANNELS.CAPTION_VIEWPORT_EVICT)
  return coordinator.acceptCaptionViewportEviction(report)
})
ipcMain.handle(CHANNELS.REFINEMENT_NOTICE_GET, (event) => {
  requireSender(event, CHANNELS.REFINEMENT_NOTICE_GET)
  return refinementNoticeStore.get()
})

async function refreshPostSessionRefinementNotice (sessionId) {
  try {
    if (!historyService) return
    const page = await historyService.getSessionPage({ sessionId, limit: 1, cursor: null })
    refinementNoticeStore.setFromResult(sessionId, page.refinement)
  } catch {
    /* A status hint may never turn a successfully closed durable session into
       a command failure. Detailed facts remain available through history. */
    console.error('[refinement.notice] result unavailable')
  }
}

async function runRuntimeCommand (name) {
  const before = coordinator.getSnapshot()
  const operation = coordinator.command(name)
  if (name === 'start' && before.sessionId === null && coordinator.getSnapshot().sessionId !== null) {
    refinementNoticeStore.clear()
  }
  const result = await operation
  if (name === 'stop' && result.ok && before.sessionId !== null && before.phase !== 'error') {
    await refreshPostSessionRefinementNotice(before.sessionId)
  }
  return result
}

ipcMain.handle(CHANNELS.RUNTIME_COMMAND, async (event, name) => {
  requireSender(event, CHANNELS.RUNTIME_COMMAND)
  try {
    return audioDeviceService ? await audioDeviceService.command(name) : await runRuntimeCommand(name)
  } catch (error) {
    logError('runtime.command', error)
    return failure('COMMAND_FAILED', '命令执行失败', true)
  }
})
ipcMain.handle(CHANNELS.MODEL_STATUS_GET, (event) => {
  requireSender(event, CHANNELS.MODEL_STATUS_GET)
  if (!modelManager) throw new Error('model manager is not ready')
  return modelManager.getStatus()
})
ipcMain.handle(CHANNELS.MODEL_INSTALL, (event) => {
  requireSender(event, CHANNELS.MODEL_INSTALL)
  return installModelResources()
})
ipcMain.handle(CHANNELS.MODEL_INSTALL_REFINEMENT, (event) => {
  requireSender(event, CHANNELS.MODEL_INSTALL_REFINEMENT)
  return installRefinementModelResources()
})
ipcMain.handle(CHANNELS.MODEL_CANCEL_INSTALL, (event) => {
  requireSender(event, CHANNELS.MODEL_CANCEL_INSTALL)
  return cancelModelInstall()
})
ipcMain.handle(CHANNELS.REFINEMENT_PREFERENCE_SET, (event, enabled) => {
  requireSender(event, CHANNELS.REFINEMENT_PREFERENCE_SET)
  return setRefinementPreference(enabled)
})

function publicHistoryError (error) {
  const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.code)
    ? error.code
    : 'HISTORY_UNAVAILABLE'
  const messages = {
    INVALID_HISTORY_REQUEST: '历史记录请求无效',
    INVALID_SESSION: '无法识别这场会话，请刷新记录后重试',
    INVALID_EXPORT_FORMAT: '不支持这种导出格式',
    SESSION_NOT_FOUND: '这条记录不存在或已移除',
    SESSION_ACTIVE: '会话还未结束，请停止后查看字幕记录'
  }
  return { code, message: messages[code] || '历史记录暂时不可用' }
}

async function invokeHistory (scope, operation) {
  try {
    if (!historyService) throw new Error('history service is not ready')
    return { ok: true, value: await operation() }
  } catch (error) {
    const safe = publicHistoryError(error)
    console.error(`[history.${scope}] ${safe.code}`)
    return { ok: false, error: safe }
  }
}

ipcMain.handle(CHANNELS.HISTORY_LIST, (event, input) => {
  requireSender(event, CHANNELS.HISTORY_LIST)
  return invokeHistory('list', () => historyService.listSessions(input))
})
ipcMain.handle(CHANNELS.HISTORY_PAGE, (event, input) => {
  requireSender(event, CHANNELS.HISTORY_PAGE)
  return invokeHistory('page', () => historyService.getSessionPage(input))
})
ipcMain.handle(CHANNELS.HISTORY_EXPORT, (event, input) => {
  const { win } = requireSender(event, CHANNELS.HISTORY_EXPORT)
  return invokeHistory('export', () => historyService.exportSession(input, win))
})

nativeTheme.on('updated', broadcastConfig)

async function bootstrapApplication () {
  if (quitRequested) return false
  config.load()
  captionLockShortcutController = new CaptionLockShortcutController({
    globalShortcut,
    readVirtualKeys: () => {
      if (!captionNativeInputAddon) captionNativeInputAddon = loadCaptionInputNative({ isPackaged: app.isPackaged })
      if (typeof captionNativeInputAddon?.readShortcutKeys !== 'function') throw new Error('caption shortcut native input unavailable')
      return captionNativeInputAddon.readShortcutKeys()
    },
    observeKeyEdges: (onEdge) => observeShortcutKeys(captionNativeInputAddon, onEdge),
    onToggle: () => applyLock(!locked),
    onStatusChanged: () => { if (toolbarWin) broadcastConfig() }
  })
  captionLockShortcutController.initialize(config.get())
  const userDataDir = app.getPath('userData')
  recognitionSettings = new RecognitionSettings({ directory: path.join(userDataDir, 'recognition'), safeStorage,
    isActive: () => coordinator?.getSnapshot().sessionId != null })
  refinementFaultLog = new RefinementFaultLog({
    directory: path.join(userDataDir, 'logs', 'refinement')
  })
  const externalModelsAllowed = allowsExternalModelResources(process.env, { packaged: app.isPackaged })
  modelManager = new ModelManager({
    userDataDir,
    ...(externalModelsAllowed
      ? { externalReady: (artifactId) => isExternalArtifactReady(artifactId) }
      : {})
  })
  modelManager.onStatus(broadcastModelStatus)
  approvedRuntimeActivatedInCoordinator = false
  const modelInitPromise = modelManager.initialize()
  applicationRuntime = new SubtitleApplicationRuntime({
    userDataDir,
    databasePath: path.join(userDataDir, 'data', 'speech-agent-v2.sqlite'),
    childEnvironment: childRuntimeEnvironment,
    coordinatorFactory: ({ persistenceSink }) => createCoordinator(persistenceSink),
    onError: (error) => logError('subtitle.storage', error),
    onStorageUtilityFatal: () => exitEvidence.recordUtilityFatal('storage')
  })
  const [, started] = await Promise.all([modelInitPromise, applicationRuntime.start()])
  if (quitRequested) return false
  coordinator = started.coordinator
  const refinementReadiness = config.reconcileRefinementReadiness(modelManager.isRefinementReady())
  refinementPreferenceFallbackNotice = refinementReadiness.changed
  if (refinementReadiness.changed) {
    coordinator.updateConfiguration(config.get())
    broadcastConfig()
  }
  const devOptions = resolveRuntimeOptions(process.env, { packaged: app.isPackaged })
  const structuralRuntime = !app.isPackaged && process.env.LIVE_SUBTITLE_DEV_RUNTIME === 'structural'
  if (!approvedRuntimeActivatedInCoordinator && !devOptions.modelOverride && !structuralRuntime && modelManager.isCoreReady()) {
    activateApprovedRuntime({
      recognitionSettings,
      coordinator,
      userDataDir,
      allowExternal: externalModelsAllowed,
      ...runtimeEvidenceOptions
    })
  }
  llmService = new LlmService({
    configPath: path.join(userDataDir, 'llm-config.json'),
    credentialVault: new CredentialVault({
      directory: path.join(userDataDir, 'llm-credentials'),
      safeStorage
    }),
    fetch: createSystemModelFetch(net)
  })
  glossaryService = new GlossaryService({ storageGateway: applicationRuntime.gateway })
  meetingSummaryService = new MeetingSummaryService({
    llmService,
    storageGateway: applicationRuntime.gateway,
    glossaryService,
    onSummaryUpdated: (event) => {
      for (const win of [historyWin, settingsWin]) send(win, CHANNELS.SUMMARY_UPDATED, event)
    },
    onStatusChanged: () => {}
  })
  registerLlmIpc({
    ipcMain,
    llmService,
    assertSender: requireSender,
    onPreferencesUpdated: () => meetingSummaryService?.refreshLiveAutoRefreshSchedule()
  })
  audioDeviceService = new AudioDeviceService({
    createHost: () => new WasapiUtilityHost({
      electron: require('electron'),
      env: childRuntimeEnvironment,
      onFatalError: () => exitEvidence.recordUtilityFatal('audio-host')
    }),
    getConfig: () => config.get(),
    saveConfig: (patch) => {
      config.set(patch)
      coordinator.updateConfiguration(config.get())
      broadcastConfig()
    },
    getSnapshot: () => coordinator.getSnapshot(),
    runCommand: (name) => runRuntimeCommand(name),
    onChanged: () => { void broadcastAudioDevicesChanged() },
    onProbe: (probeEvent) => send(settingsWin, CHANNELS.AUDIO_PROBE_CHANGED, probeEvent)
  })
  powerSessionGuard = new PowerSessionGuard({
    powerMonitor,
    getCoordinator: () => coordinator,
    onError: (error) => logError('power.session', error)
  })
  powerSessionGuard.start()
  historyService = new HistoryService({
    gateway: applicationRuntime.gateway,
    showSaveDialog: (ownerWindow, options) => ownerWindow
      ? dialog.showSaveDialog(ownerWindow, options)
      : dialog.showSaveDialog(options)
  })
  registerMeetingIpc({
    ipcMain,
    storageGateway: applicationRuntime.gateway,
    glossaryService,
    meetingSummaryService,
    historyService,
    getLiveState: getLiveMeetingState,
    openMeetingsInSettings: (sessionId) => {
      openSettingsWindow({ pane: 'meetings', sessionId: sessionId ?? null })
      return true
    },
    assertSender: requireSender
  })
  subtitleMcpService = new SubtitleMcpService({
    configPath: path.join(userDataDir, 'mcp-config.json'),
    credentialVault: new CredentialVault({
      directory: path.join(userDataDir, 'mcp-credentials'),
      safeStorage
    }),
    storageGateway: applicationRuntime.gateway,
    glossaryService,
    getLiveState: getLiveMeetingState
  })
  registerMcpIpc({
    ipcMain,
    mcpService: subtitleMcpService,
    copyText: (text) => clipboard.writeText(String(text || '')),
    assertSender: requireSender
  })
  desktopShortcutsController = new DesktopShortcutsController({
    globalShortcut,
    onToggleCapture: toggleCaptureFromShortcut,
    onToggleCaptionVisibility: () => setCaptionVisible(!captionVisible),
    onStatusChanged: () => { if (toolbarWin || settingsWin) broadcastConfig() }
  })
  desktopShortcutsController.initialize(config.get())
  if (!isHeadlessTest() && typeof Tray === 'function' && Menu) {
    const appIcons = getAppIconPaths({ isPackaged: app.isPackaged })
    trayController = new TrayController({
      Tray,
      Menu,
      nativeImage,
      iconPath: appIcons.trayIdle,
      capturingIconPath: appIcons.trayLive,
      onToggleCapture: toggleCaptureFromShortcut,
      onToggleCaptionVisibility: () => setCaptionVisible(!captionVisible),
      onOpenLiveTranscript: () => { openHistoryWindow() },
      onOpenSettings: () => { openSettingsWindow('meetings') },
      onRestoreWindows: restoreFromTray,
      onQuit: () => {
        quitRequested = true
        app.quit()
      }
    })
  }
  if (started.recoveryReport.recoveredSessionCount > 0) {
    console.warn(`[subtitle.storage] recovered ${started.recoveryReport.recoveredSessionCount} interrupted session`)
  }
  if (started.migrationReports.length > 0) {
    console.log(`[subtitle.storage] checked ${started.migrationReports.length} legacy transcript file(s)`)
  }
  createWindows()
  if (!config.get().onboardingCompleted) openSettingsWindow()

  trayController?.initialize()
  void glossaryService.initialize().catch((error) => logError('glossary.initialize', error))
  void subtitleMcpService.initialize().catch((error) => logError('mcp.initialize', error))

  return true
}

function cleanupUiRuntime () {
  captionLockShortcutController?.dispose()
  desktopShortcutsController?.dispose()
  desktopShortcutsController = null
  trayController?.dispose()
  trayController = null
  meetingSummaryService?.dispose()
  meetingSummaryService = null
  windowInteractionController.stopAll()
  disposeCaptionNativeInput()
  if (powerSessionGuard) {
    powerSessionGuard.stop()
    powerSessionGuard = null
  }
  if (quitRequested) {
    for (const win of [captionWin, toolbarWin, historyWin, settingsWin]) {
      if (win && !win.isDestroyed()) win.hide()
    }
  }
}

function beginQuitBarrier (event) {
  if (quitBarrierComplete) return
  quitRequested = true
  event.preventDefault()
  if (quitBarrierPromise) return
  exitEvidence.markLifecycle('quit-requested')
  cleanupUiRuntime()
  quitBarrierPromise = (async () => {
    const shutdownTasks = []
    if (audioDeviceService) {
      shutdownTasks.push(
        withTimeout(audioDeviceService.dispose(), NON_CRITICAL_SHUTDOWN_TIMEOUT_MS)
          .catch((error) => logError('shutdown.audio-device', error))
      )
      audioDeviceService = null
    }
    if (modelManager) {
      shutdownTasks.push(modelManager.shutdownWithin(DEFAULT_MODEL_SHUTDOWN_TIMEOUT_MS).then((modelOutcome) => {
        if (!modelOutcome.graceful) {
          console.error(`[model.manager] forced shutdown (${modelOutcome.reason})`)
        }
      }))
    }
    if (applicationRuntime) {
      shutdownTasks.push(applicationRuntime.shutdownWithin(DEFAULT_SHUTDOWN_TIMEOUT_MS).then((outcome) => {
        if (!outcome.graceful) {
          console.error(`[subtitle.storage] forced shutdown (${outcome.reason})`)
        }
      }))
    } else if (coordinator) {
      shutdownTasks.push(coordinator.dispose())
    }
    if (refinementFaultLog) {
      shutdownTasks.push(
        Promise.resolve(refinementFaultLog.close())
          .catch((error) => logError('shutdown.refinement-fault-log', error))
      )
    }
    if (subtitleMcpService) {
      const closingMcp = subtitleMcpService
      subtitleMcpService = null
      shutdownTasks.push(
        withTimeout(closingMcp.close(), NON_CRITICAL_SHUTDOWN_TIMEOUT_MS)
          .catch((error) => logError('shutdown.mcp', error))
      )
    }
    const settlements = await Promise.allSettled(shutdownTasks)
    try { recognitionSettings?.close() } finally { recognitionSettings = null }
    try { llmService?.close() } finally { llmService = null }
    const failed = settlements.find((result) => result.status === 'rejected')
    if (failed) throw failed.reason
  })().then(() => {
    /* Only confirmed root termination may release Electron's before-quit
       barrier.  In particular, a failed exact-child reap must leave the app
       alive and prevent will-quit/main exit. */
    quitBarrierComplete = true
    for (const win of [settingsWin, historyWin, captionWin, toolbarWin]) {
      if (win && !win.isDestroyed()) win.destroy()
    }
    app.quit()
  }).catch((error) => {
    logError('application.shutdown', error)
    quitBarrierPromise = null
  })
}

const hasSingleInstanceLock = app.requestSingleInstanceLock()
if (!hasSingleInstanceLock) {
  quitRequested = true
  exitEvidence.markLifecycle('quit-requested')
  app.once('will-quit', () => exitEvidence.markLifecycle('will-quit'))
  app.quit()
} else {
  if (process.platform === 'win32') app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID)
  app.on('second-instance', () => {
    restoreFromTray()
  })
  app.on('child-process-gone', (_event, details) => {
    /* serviceName distinguishes our utilities; type distinguishes Chromium
       roles such as GPU. Every string is selected from a fixed allow-list,
       never scrubbed from an arbitrary Electron value, so a path-shaped name
       cannot survive as text fragments in the log. */
    exitEvidence.recordChildProcessGone(details)
    const service = diagnosticLabel(details.serviceName, CHILD_SERVICE_LABELS)
    const type = diagnosticLabel(details.type, CHILD_PROCESS_TYPES)
    const reason = diagnosticLabel(details.reason, CHILD_PROCESS_REASONS)
    const exitCode = Number.isInteger(details.exitCode) ? details.exitCode : 'unknown'
    console.error(`[electron.child] service=${service} type=${type} reason=${reason} exitCode=${exitCode}`)
  })
  app.on('before-quit', beginQuitBarrier)
  app.on('will-quit', () => {
    exitEvidence.markLifecycle('will-quit')
    cleanupUiRuntime()
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
  app.on('activate', () => {
    if ((!toolbarWin || toolbarWin.isDestroyed()) && coordinator && !quitBarrierPromise) createWindows()
    else restoreFromTray()
  })
  app.whenReady().then(async () => {
    exitEvidence.markLifecycle('app-ready')
    const bootstrapped = await bootstrapApplication()
    if (bootstrapped) exitEvidence.markLifecycle('bootstrap-complete')
  }).catch((error) => {
    if (quitRequested) return
    if (exitHeadlessTest(app, 'application-startup-failed')) return
    logError('application.startup', error)
    process.exitCode = 1
    app.quit()
  })
}
