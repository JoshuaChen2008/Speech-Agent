'use strict'

const {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  nativeTheme,
  net,
  powerMonitor,
  safeStorage,
  screen,
  shell
} = require('electron')
const { createTestAwareWindow, exitHeadlessTest, installHeadlessTestMode, isHeadlessTest } = require('./main/headless-test-mode')
installHeadlessTestMode(app, dialog)
const path = require('node:path')
const crypto = require('node:crypto')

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
const { AgentRunDiagnostics } = require('./main/services/agent-run-diagnostics')
const {
  broadcastPersonalContextChanged,
  registerPersonalContextIpc
} = require('./main/ipc/personal-context-ipc')
const { registerContextSourceIpc } = require('./main/ipc/context-source-ipc')
const { registerPersonalMemoryFileIpc } = require('./main/ipc/personal-memory-file-ipc')
const { registerAgentSettingsIpc } = require('./main/ipc/agent-settings-ipc')
const { registerSessionSummarySettingsIpc } = require('./main/ipc/session-summary-settings-ipc')
const { publicConfigPayload } = require('./main/config-public-projection')
const {
  broadcastModelAccessChanged,
  registerModelAccessIpc
} = require('./main/ipc/model-access-ipc')
const { registerAgentRunIpc } = require('./main/ipc/agent-run-ipc')
const { registerSessionSummaryRunIpc } = require('./main/ipc/session-summary-run-ipc')
const agentRunUi = require('./agent/contracts/agent-run-ui')
const sessionSummaryRunUi = require('./agent/contracts/session-summary-run-ui')
const agentRunDiagnosticsUi = require('./agent/contracts/agent-run-diagnostics-ui')
const { AgentOperationService } = require('./agent/formal-run/agent-operation-service')
const { AgentInteractionSignalService } = require('./agent/formal-run/agent-interaction-signal-service')
const { AgentInteractionExporter } = require('./agent/formal-run/agent-interaction-exporter')
const { settleFormalAgentPrompt } = require('./agent/formal-run/settle-agent-prompt')
const { sanitizedEnvironment } = require('./agent/model-access/environment')
const { sha256Canonical } = require('./runtime/storage-worker/canonical-json')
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

const exitEvidence = createMainEvidenceBridge()
exitEvidence.markLifecycle('main-started')

const modelAccessChildEnvironment = sanitizedEnvironment(process.env)
for (const key of Object.keys(process.env)) {
  if (key.toUpperCase() === 'DEEPSEEK_API_KEY') delete process.env[key]
}

/** @type {SubtitleApplicationRuntime | null} */ let applicationRuntime = null
/** @type {ModelManager | null} */ let modelManager = null

/** @type {BrowserWindow | null} */ let captionWin = null
/** @type {BrowserWindow | null} */ let toolbarWin = null
/** @type {BrowserWindow | null} */ let settingsWin = null
let settingsPrewarmTimer = null
let settingsReadyToShow = false
let settingsPendingShow = false
let settingsPendingPane = null
/** @type {BrowserWindow | null} */ let historyWin = null
/** @type {BrowserWindow | null} */ let agentWin = null
let agentOpenRequestId = 0
let agentOpenWaitingTimer = null
let agentOpenFailed = false
let agentOpenPhase = 'closed'
let agentRendererReady = false
let agentRequestedSessionId = null
/** @type {SessionCoordinator | null} */ let coordinator = null
/** @type {AudioDeviceService | null} */ let audioDeviceService = null
/** @type {HistoryService | null} */ let historyService = null
/** @type {AgentRunDiagnostics | null} */ let agentRunDiagnostics = null
/** @type {PowerSessionGuard | null} */ let powerSessionGuard = null
/** @type {OverlayStartupController | null} */ let overlayStartupController = null
/** @type {null | { isAttached: Function, dispose: Function, matches: Function }} */ let captionNativeInputBinding = null
/** @type {object | null} */ let captionNativeInputAddon = null
let captionLockShortcutController = null
/** @type {RefinementFaultLog | null} */ let refinementFaultLog = null
/** @type {null | { start: Function, stop: Function, getOverview: Function, manage: Function }} */ let personalContextRuntime = null
/** @type {null | {catalog: Function, configure: Function, bind: Function, cancelAllModelTests?: Function, close?: Function}} */ let modelAccessRuntime = null
/** @type {null | import('./agent/model-access/credential-vault').CredentialVault} */ let modelAccessVault = null
let personalMemoryFileRuntime = null
let embeddingAccessRuntime = null
/** @type {null | import('./agent/model-access/remote-catalog-controller').RemoteModelCatalogPullController} */ let remoteModelCatalogController = null
/** @type {null | AgentOperationService} */ let agentOperations = null
/** @type {null | AgentInteractionSignalService} */ let formalAgentSignalService = null
/** @type {null | { start: Function, stop: Function, wake: Function, cancel: Function }} */ let formalAgentScheduler = null
/** @type {null | { submit: Function }} */ let formalRouteOrchestrator = null
const formalAgentPrompts = new Map()

let quitBarrierComplete = false
let quitBarrierPromise = null
let quitRequested = false
let refinementPreferenceFallbackNotice = false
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
    history: historyWin,
    agent: agentWin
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
  getAgentWindow: () => agentWin,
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
  childEnvironment: modelAccessChildEnvironment,
  ...(process.platform === 'win32'
    ? {
        hostFactory: () => new WasapiUtilityHost({
          electron: require('electron'),
          env: modelAccessChildEnvironment,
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
  personalMemoryFileRuntime?.policyChanged()
  for (const win of [captionWin, toolbarWin, settingsWin, historyWin, agentWin]) send(win, CHANNELS.CONFIG_CHANGED, value)
}

function diagnosticLabel (value, allowlist) {
  return typeof value === 'string' && allowlist.includes(value) ? value : 'other'
}

function broadcastSnapshot (snapshot) {
  for (const win of [toolbarWin, settingsWin]) send(win, CHANNELS.RUNTIME_CHANGED, snapshot)
}

async function broadcastAudioDevicesChanged () {
  if (!audioDeviceService) return
  if ((!settingsWin || settingsWin.isDestroyed()) && (!toolbarWin || toolbarWin.isDestroyed())) return
  const result = await audioDeviceService.list()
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

function broadcastAgentContextChanged (event) {
  broadcastPersonalContextChanged({ settings: settingsWin, history: historyWin, agent: agentWin }, event)
}

function broadcastAgentModelChanged (event) {
  broadcastModelAccessChanged(settingsWin, event.revision)
}

function broadcastAgentRunChanged (event) {
  send(agentWin, CHANNELS.AGENT_RUN_CHANGED, event)
  send(historyWin, CHANNELS.AGENT_RUN_CHANGED, event)
}

function broadcastSessionSummaryRunChanged (event) {
  try { send(agentWin, CHANNELS.SESSION_SUMMARY_RUN_CHANGED, sessionSummaryRunUi.assertChangedEvent(event)) } catch {}
}

refinementNoticeStore.onChanged(broadcastRefinementNotice)

registerPersonalContextIpc({
  ipcMain,
  authorize: requireSender,
  getRuntime: () => personalContextRuntime
})

registerPersonalMemoryFileIpc({
  ipcMain, authorize: requireSender, getRuntime: () => personalMemoryFileRuntime,
  dialog, shell, clipboard, getWindow: sender => BrowserWindow.fromWebContents(sender)
})

const contextSourceOrigins = new Map()
registerContextSourceIpc({
  ipcMain, authorize: requireSender,
  getStorage: () => applicationRuntime?.gateway,
  openSource: (location, sender) => {
    const origin = BrowserWindow.fromWebContents(sender)
    if (location.target.kind === 'interaction') {
      const opened = openAgentWindow({ sessionId: location.scope.kind === 'session' ? location.scope.reference : null, sourceLocation: location })
      if (!opened.ok) return false
      if (origin !== agentWin) contextSourceOrigins.set(agentWin.webContents.id, origin)
    } else {
      if (openHistoryWindow({ sourceLocation: location }) === false) return false
      if (origin !== historyWin) contextSourceOrigins.set(historyWin.webContents.id, origin)
    }
    return true
  },
  returnSource: (sender) => {
    const origin = contextSourceOrigins.get(sender.id)
    contextSourceOrigins.delete(sender.id)
    if (!origin || origin.isDestroyed()) return false
    applicationWindowLifecycleController.showAuxiliaryWindow(origin, windowRoles.get(origin.webContents.id))
    return true
  }
})

registerAgentSettingsIpc({
  ipcMain,
  authorize: requireSender,
  getRuntime: () => personalContextRuntime,
  onChanged: () => broadcastConfig()
})

registerRecognitionIpc({ ipcMain, authorize: requireSender, getSettings: () => recognitionSettings })

registerSessionSummarySettingsIpc({
  ipcMain,
  authorize: requireSender,
  getConfig: () => config.get(),
  updateSummaryUseMemory: (request) => config.updateSummaryUseMemory(request),
  onChanged: () => broadcastConfig()
})

registerModelAccessIpc({
  ipcMain,
  authorize: requireSender,
  getRuntime: () => modelAccessRuntime,
  getPullController: () => remoteModelCatalogController
})

function unavailableAgentCommand () {
  return { contract_id: agentRunUi.CONTRACT_ID, contract_version: agentRunUi.CONTRACT_VERSION, ok: false, error: { category: 'unavailable', code: agentRunUi.ERROR_CODES.unavailable, next_action: null }, result: null }
}

function unavailableAgentScopes () {
  return { contract_id: agentRunUi.CONTRACT_ID, contract_version: agentRunUi.CONTRACT_VERSION, ok: true, error: null, scopes: [], next_cursor: null, default_scope: null, revision: 0 }
}

// Formal Agent IPC is main-owned. The proxy keeps the subtitle shell available
// while the storage/model services are still starting or have failed closed.
registerAgentRunIpc({
  ipcMain,
  authorize: requireSender,
  service: {
    async getScopes (request, context) { return agentOperations ? agentOperations.getScopes(request, context) : unavailableAgentScopes() },
    async getEligibility (request, context) { return agentOperations ? agentOperations.getEligibility(request, context) : { contract_id: agentRunUi.CONTRACT_ID, contract_version: agentRunUi.CONTRACT_VERSION, ok: true, error: null, snapshot: { scope: request.scope, eligibility: 'provider_not_configured', next_action: null, revision: 0 } } },
    async submit (request, context) { return agentOperations ? agentOperations.submit(request, context) : unavailableAgentCommand() },
    async cancel (request, context) {
      if (!agentOperations) return unavailableAgentCommand()
      const response = await agentOperations.cancelInteraction(request, context)
      if (response?.ok && response.result?.state === 'cancelled' && formalAgentSignalService) {
        await formalAgentSignalService.recordPromptSignal({ interactionId: request.interaction_id })
      }
      if (response?.ok && response.result?.state === 'cancelled') {
        try {
          const detail = await applicationRuntime?.gateway?.getAgentInteraction({ interactionId: request.interaction_id })
          const runId = detail?.interaction?.runId || detail?.interaction?.run_id || detail?.runId
          if (typeof runId === 'string') formalAgentPrompts.delete(runId)
        } catch { /* prompt cleanup remains best effort when storage is unavailable */ }
      }
      return response
    },
    async getHistory (request, context) { return agentOperations ? agentOperations.getHistory(request, context) : { contract_id: agentRunUi.CONTRACT_ID, contract_version: agentRunUi.CONTRACT_VERSION, ok: true, error: null, result: { items: [], has_more: false, next_cursor: null } } },
    async getInteraction (request, context) { return agentOperations ? agentOperations.getInteraction(request, context) : unavailableAgentCommand() },
    async exportInteraction (request, context) { return agentOperations ? agentOperations.exportInteraction(request, context) : unavailableAgentCommand() },
    async recordSignal (request, context) { return formalAgentSignalService ? formalAgentSignalService.recordSignal(request, context) : unavailableAgentCommand() }
  }
})

function unavailableSessionSummaryRunResponse () {
  return {
    contract_id: sessionSummaryRunUi.CONTRACT_ID,
    contract_version: sessionSummaryRunUi.CONTRACT_VERSION,
    ok: false,
    error: { code: 'AGENT_RUN_UNAVAILABLE', next_action: 'retry' },
    result: null
  }
}

function unavailableAgentRunDiagnosticsResponse (code = 'AGENT_DIAGNOSTICS_UNAVAILABLE') {
  return {
    contract_id: agentRunDiagnosticsUi.CONTRACT_ID,
    contract_version: agentRunDiagnosticsUi.CONTRACT_VERSION,
    ok: false,
    error: { code, next_action: 'retry' },
    result: null
  }
}

registerSessionSummaryRunIpc({
  ipcMain,
  authorize: requireSender,
  service: {
    async accept (request, context) { return agentOperations ? agentOperations.submit(request, context) : unavailableSessionSummaryRunResponse() },
    async get (request, context) { return agentOperations ? agentOperations.getSnapshot(request, context) : unavailableSessionSummaryRunResponse() },
    async cancel (request, context) { return agentOperations ? agentOperations.cancel(request, context) : unavailableSessionSummaryRunResponse() },
    async resume (request, context) { return agentOperations ? agentOperations.resume(request, context) : unavailableSessionSummaryRunResponse() },
    async listRecoverable (request, context) { return agentOperations ? agentOperations.listRecoverable(request, context) : unavailableSessionSummaryRunResponse() },
    async getDiagnostics (request, context) { return agentOperations ? agentOperations.getDiagnostics(request, context) : unavailableAgentRunDiagnosticsResponse() },
    async exportDiagnostics (request, context) { return agentOperations ? agentOperations.exportDiagnostics(request, context) : unavailableAgentRunDiagnosticsResponse() }
  }
})

function cancelSettingsModelTests () {
  try { modelAccessRuntime?.cancelAllModelTests?.() } catch {}
}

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
    if (role === 'settings') cancelSettingsModelTests()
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
    if (role === 'settings') cancelSettingsModelTests()
    navigationEpoch += 1
    windowInteractionController.stopForSender(senderId)
    windowInteractionGenerationController.failClosedAfterRendererGone(role)
    if (role === 'settings') cancelSettingsAudioProbe()
    if (role === 'agent' && agentWin === win) {
      agentOpenRequestId += 1
      agentRendererReady = false
      agentOpenFailed = true
      publishAgentOpenStatus('failed')
    }
    if (role === 'toolbar') invalidateToolbarOverlap()
    exitEvidence.recordRenderProcessGone(win.webContents, details)
    console.error(`[electron.renderer] role=${role} reason=${details.reason} exitCode=${details.exitCode}`)
  })
  win.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (!isMainFrame || isInPlace) return
    if (role === 'settings') cancelSettingsModelTests()
    navigationEpoch += 1
    windowInteractionController.stopForSender(senderId)
    windowInteractionGenerationController.suspendRoleForReload(role)
    if (role === 'settings') cancelSettingsAudioProbe()
    if (role === 'agent' && agentWin === win) agentRendererReady = false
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
  const win = createTestAwareWindow(BrowserWindow, {
    width,
    height,
    x,
    y,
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
      scheduleSettingsPrewarm()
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
    app.quit()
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

function clearSettingsPrewarm () {
  clearTimeout(settingsPrewarmTimer)
  settingsPrewarmTimer = null
}

function scheduleSettingsPrewarm () {
  if ((isHeadlessTest() && process.env.SPEECH_AGENT_ALLOW_HEADLESS_PREWARM !== '1') ||
      quitRequested || quitBarrierPromise || quitBarrierComplete || settingsPrewarmTimer ||
      (settingsWin && !settingsWin.isDestroyed())) return
  settingsPrewarmTimer = setTimeout(() => openSettingsWindow(null, { prewarm: true }), 350)
  settingsPrewarmTimer.unref?.()
}

function hideSettingsWindow () {
  settingsPendingShow = false
  settingsPendingPane = null
  stopShortcutRecording()
  cancelSettingsModelTests()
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
}

function openSettingsWindow (initialPane = null, { prewarm = false } = {}) {
  clearSettingsPrewarm()
  if (quitRequested || quitBarrierPromise || quitBarrierComplete) return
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
  if (!prewarm) {
    settingsPendingShow = true
    if (initialPane) settingsPendingPane = initialPane
  }
  if (settingsWin && !settingsWin.isDestroyed()) {
    if (!settingsReadyToShow && !settingsWin.webContents.isLoadingMainFrame?.()) {
      settingsReadyToShow = true
    }
    if (settingsReadyToShow) present()
    return
  }
  settingsWin = createTestAwareWindow(BrowserWindow, {
    width: 880,
    height: 620,
    titleBarStyle: 'hidden',
    backgroundMaterial: 'none',
    backgroundColor: '#202020',
    resizable: false,
    maximizable: false,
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
    cancelSettingsModelTests()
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

function openHistoryWindow ({ sourceLocation = null } = {}) {
  if (!historyService) return false
  if (historyWin && !historyWin.isDestroyed()) {
    applicationWindowLifecycleController.showAuxiliaryWindow(historyWin, 'history')
    if (sourceLocation) {
      const targetWindow = historyWin
      if (targetWindow.webContents.isLoadingMainFrame?.()) targetWindow.webContents.once('did-finish-load', () => send(targetWindow, CHANNELS.AGENT_CONTEXT_SOURCE_REQUESTED, sourceLocation))
      else send(targetWindow, CHANNELS.AGENT_CONTEXT_SOURCE_REQUESTED, sourceLocation)
    }
    return true
  }
  historyWin = createTestAwareWindow(BrowserWindow, {
    width: 1060,
    height: 720,
    minWidth: 780,
    minHeight: 520,
    titleBarStyle: 'hidden',
    backgroundMaterial: 'none',
    backgroundColor: '#202020',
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
  registerWindowRole(historyWin, 'history')
  applicationWindowLifecycleController.bindAuxiliaryWindow(historyWin, 'history')
  windowLayerController.bindForegroundWindow(historyWin, 'history')
  hardenContents(historyWin)
  if (sourceLocation) historyWin.webContents.once('did-finish-load', () => send(historyWin, CHANNELS.AGENT_CONTEXT_SOURCE_REQUESTED, sourceLocation))
  historyWin.webContents.on('console-message', (details) => console.log('[history]', details.message))
  historyWin.once('ready-to-show', () => {
    applicationWindowLifecycleController.showAuxiliaryWindow(historyWin, 'history')
  })
  const sourceHistoryId = historyWin.webContents.id
  historyWin.on('closed', () => { contextSourceOrigins.delete(sourceHistoryId); windowInteractionController.stopAll(); historyWin = null })
  void loadRendererFailClosed(historyWin, 'history', { isPackaged: app.isPackaged })
    .catch((error) => logError('renderer.history.load', error))
  return true
}

function validAgentSessionReference (value) {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,160}$/.test(value) ? value : null
}

function publishAgentOpenStatus (phase) {
  const messages = {
    opening: '正在打开 AI 助手…',
    ready: 'AI 助手已打开',
    waiting: '打开时间较长，可重试',
    failed: '暂时无法打开 AI 助手，请重试',
    closed: ''
  }
  if (phase !== 'opening' && agentOpenWaitingTimer) {
    clearTimeout(agentOpenWaitingTimer)
    agentOpenWaitingTimer = null
  }
  agentOpenPhase = phase
  send(toolbarWin, CHANNELS.AGENT_OPEN_STATUS, { schemaVersion: 1, phase, message: messages[phase] || '' })
}

function requestAgentScope (sessionId) {
  const reference = validAgentSessionReference(sessionId)
  if (reference) send(agentWin, CHANNELS.AGENT_SCOPE_REQUESTED, { kind: 'session', reference })
}

function loadAgentWindow (win) {
  const requestId = ++agentOpenRequestId
  agentOpenFailed = false
  agentRendererReady = false
  publishAgentOpenStatus('opening')
  if (agentOpenWaitingTimer) clearTimeout(agentOpenWaitingTimer)
  agentOpenWaitingTimer = setTimeout(() => {
    if (requestId === agentOpenRequestId && agentWin === win && !win.isDestroyed() && !agentRendererReady) publishAgentOpenStatus('waiting')
  }, 5000)
  // Own fail-closed handling here: an obsolete navigation rejection must not
  // destroy a window that is already loading a newer retry.
  const load = async () => loadRenderer(win, 'agent', { isPackaged: app.isPackaged })
  void load()
    .then(() => {
      if (requestId !== agentOpenRequestId || agentWin !== win || win.isDestroyed()) return
      agentRendererReady = true
      publishAgentOpenStatus('ready')
      applicationWindowLifecycleController.showAuxiliaryWindow(win, 'agent')
    })
    .catch((error) => {
      if (requestId !== agentOpenRequestId || agentWin !== win || win.isDestroyed()) return
      agentOpenFailed = true
      agentRendererReady = false
      win.destroy()
      if (agentWin === null && agentOpenRequestId === requestId + 1) publishAgentOpenStatus('failed')
      logError('renderer.agent.load', error)
    })
}

function openAgentWindow ({ sessionId = null, sourceLocation = null } = {}) {
  const requestedSession = validAgentSessionReference(sessionId)
  if (requestedSession) agentRequestedSessionId = requestedSession
  if (agentWin && !agentWin.isDestroyed()) {
    applicationWindowLifecycleController.showAuxiliaryWindow(agentWin, 'agent')
    requestAgentScope(agentRequestedSessionId)
    if (sourceLocation) {
      const targetWindow = agentWin
      if (targetWindow.webContents.isLoadingMainFrame?.()) targetWindow.webContents.once('did-finish-load', () => send(targetWindow, CHANNELS.AGENT_CONTEXT_SOURCE_REQUESTED, sourceLocation))
      else send(targetWindow, CHANNELS.AGENT_CONTEXT_SOURCE_REQUESTED, sourceLocation)
    }
    if (agentOpenFailed || agentOpenPhase === 'waiting' || agentOpenPhase === 'failed') {
      loadAgentWindow(agentWin)
    } else if (agentRendererReady) {
      publishAgentOpenStatus('ready')
    } else if (agentOpenPhase !== 'opening') {
      publishAgentOpenStatus('opening')
    }
    return { ok: true, phase: agentOpenPhase, reused: true }
  }
  if (requestedSession) agentRequestedSessionId = requestedSession
  agentRendererReady = false
  publishAgentOpenStatus('opening')
  try {
    agentWin = createTestAwareWindow(BrowserWindow, {
      width: 720, height: 640, minWidth: 520, minHeight: 420,
      titleBarStyle: 'hidden', backgroundMaterial: 'none', backgroundColor: '#202020',
      resizable: true, maximizable: true, minimizable: true, skipTaskbar: false, show: false,
      webPreferences: { preload: preloadPath('agent'), contextIsolation: true, nodeIntegration: false, sandbox: false }
    })
  } catch (error) {
    if (agentOpenWaitingTimer) { clearTimeout(agentOpenWaitingTimer); agentOpenWaitingTimer = null }
    agentWin = null
    agentOpenFailed = true
    publishAgentOpenStatus('failed')
    logError('window.agent.create', error)
    return { ok: false, phase: 'failed', reused: false }
  }
  registerWindowRole(agentWin, 'agent')
  applicationWindowLifecycleController.bindAuxiliaryWindow(agentWin, 'agent')
  windowLayerController.bindForegroundWindow(agentWin, 'agent')
  hardenContents(agentWin)
  const openedWindow = agentWin
  agentWin.webContents.on('did-finish-load', () => {
    if (agentWin !== openedWindow || openedWindow.isDestroyed()) return
    agentRendererReady = true
    agentOpenFailed = false
    publishAgentOpenStatus('ready')
    requestAgentScope(agentRequestedSessionId)
  })
  if (sourceLocation) openedWindow.webContents.once('did-finish-load', () => {
    if (agentWin === openedWindow && !openedWindow.isDestroyed()) send(openedWindow, CHANNELS.AGENT_CONTEXT_SOURCE_REQUESTED, sourceLocation)
  })
  agentWin.once('ready-to-show', () => {
    if (agentWin === openedWindow && !openedWindow.isDestroyed()) applicationWindowLifecycleController.showAuxiliaryWindow(openedWindow, 'agent')
  })
  const sourceAgentId = agentWin.webContents.id
  agentWin.on('closed', () => {
    contextSourceOrigins.delete(sourceAgentId)
    if (agentWin !== openedWindow) return
    if (agentOpenWaitingTimer) { clearTimeout(agentOpenWaitingTimer); agentOpenWaitingTimer = null }
    agentWin = null
    agentOpenRequestId += 1
    publishAgentOpenStatus('closed')
    agentOpenFailed = false
    agentRendererReady = false
  })
  loadAgentWindow(openedWindow)
  return { ok: true, phase: 'opening', reused: false }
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
  created.onCaption((event) => send(captionWin, CHANNELS.CAPTION_EVENT, event))
  created.onCaptionState((state) => send(captionWin, CHANNELS.CAPTION_STATE_CHANGED, state))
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
    if (Object.hasOwn(patch, 'captionLockShortcut') || Object.hasOwn(patch, 'captionLockShortcutEnabled')) {
      if (!captionLockShortcutController) return failure('CAPTION_SHORTCUT_UNAVAILABLE', '快捷键暂时无法启用，请使用工具条锁定按钮。', true)
      captionLockShortcutController.update(next, () => config.set(patch))
    } else config.set(patch)
    coordinator.updateConfiguration(config.get())
    broadcastConfig()
    return success()
  } catch (error) {
    if (error?.code === 'CAPTION_SHORTCUT_CONFLICT') return failure(error.code, '这个快捷键已被其他应用占用，请换一个。', true)
    if (error?.code === 'CAPTION_SHORTCUT_UNAVAILABLE') return failure(error.code, '快捷键暂时无法启用，请使用工具条锁定按钮。', true)
    if (patch && (Object.hasOwn(patch, 'captionLockShortcut') || Object.hasOwn(patch, 'captionLockShortcutEnabled'))) console.error('[config.update] INVALID_CONFIG')
    else logError('config.update', error)
    return failure('INVALID_CONFIG', '设置未保存', true)
  }
}

async function selectPreset (preset) {
  try {
    if (audioDeviceService?.selecting || coordinator.getSnapshot().sessionId !== null) {
      return failure('SESSION_ACTIVE', '请先停止当前会话', true)
    }
    config.applyPreset(preset)
    coordinator.updateConfiguration(config.get())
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
  if (action === 'settings') openSettingsWindow()
  else if (action === 'open-audio-settings') openSettingsWindow('audio')
  else if (action === 'open-settings') {
    const snapshot = coordinator?.getSnapshot()
    const openAudio = snapshot?.lastError?.scope === 'audio' ||
      snapshot?.audioNotice?.nextAction === 'open-settings' ||
      snapshot?.capabilities?.limitations?.some((item) => item.code === 'NO_AUDIO_SOURCE' || item.code === 'SETUP_REQUIRED')
    openSettingsWindow(openAudio ? 'audio' : null)
  } else if (action === 'open-model-manager') openSettingsWindow('resources')
  else if (action === 'history') {
    refinementNoticeStore.clear()
    openHistoryWindow()
  } else if (action === 'agent') openAgentWindow()
  else if (action === 'dismiss-refinement-notice') refinementNoticeStore.clear()
  else if (action === 'minimize') applicationWindowLifecycleController.minimize()
  else if (action === 'close') app.quit()
})
ipcMain.handle(CHANNELS.AGENT_OPEN, (event) => {
  requireSender(event, CHANNELS.AGENT_OPEN)
  return openAgentWindow()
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
ipcMain.on(CHANNELS.HISTORY_SUMMARY, (event, sessionId) => {
  requireSender(event, CHANNELS.HISTORY_SUMMARY)
  const reference = validAgentSessionReference(sessionId)
  if (reference) openAgentWindow({ sessionId: reference })
})
ipcMain.on(CHANNELS.AGENT_CLOSE, (event) => {
  const { win } = requireSender(event, CHANNELS.AGENT_CLOSE)
  win.close()
})
ipcMain.on(CHANNELS.AGENT_OPEN_SETTINGS, (event) => {
  requireSender(event, CHANNELS.AGENT_OPEN_SETTINGS)
  openSettingsWindow('agentModel')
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
  if (!captionLockShortcutController || (request.recording && !win.isFocused())) {
    return failure('CAPTION_SHORTCUT_UNAVAILABLE', '请保持设置窗口处于前台，再录入按键。', true)
  }
  captionLockShortcutController.setRecording(request.recording)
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
  const result = await audioDeviceService.list()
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
  return coordinator.getCaptionState()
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
  agentRunDiagnostics = new AgentRunDiagnostics({
    directory: path.join(userDataDir, 'logs', 'agent-run-diagnostics'),
    appVersion: app.getVersion(),
    onAvailabilityChanged: (status) => {
      if (agentOperations) void agentOperations.setDiagnosticsAvailability(status.available)
    }
  })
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
  await modelManager.initialize()
  const refinementReadiness = config.reconcileRefinementReadiness(modelManager.isRefinementReady())
  refinementPreferenceFallbackNotice = refinementReadiness.changed
  if (refinementReadiness.changed) broadcastConfig()
  if (quitRequested) return false
  applicationRuntime = new SubtitleApplicationRuntime({
    userDataDir,
    childEnvironment: modelAccessChildEnvironment,
    coordinatorFactory: ({ persistenceSink }) => createCoordinator(persistenceSink),
    onError: (error) => logError('subtitle.storage', error),
    onStorageUtilityFatal: () => exitEvidence.recordUtilityFatal('storage')
  })
  const started = await applicationRuntime.start()
  if (quitRequested) return false
  coordinator = started.coordinator
  audioDeviceService = new AudioDeviceService({
    createHost: () => new WasapiUtilityHost({
      electron: require('electron'),
      env: modelAccessChildEnvironment,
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
  const retirementFailure = applicationRuntime.gateway.getRetirementFailure?.() || null
  if (retirementFailure) console.error(`[agent.retirement] ${retirementFailure}`)
  try {
    if (retirementFailure) throw new Error('AGENT_RETIREMENT_PENDING')
    const { CredentialVault } = require('./agent/model-access/credential-vault')
    const { createModelAccess } = require('./agent/model-access')
    const { OpenAiCompatibleAdapter } = require('./agent/model-access/openai-compatible-adapter')
    const { createSystemModelFetch } = require('./main/services/system-model-fetch')
    const { RemoteModelCatalogPullController } = require('./agent/model-access/remote-catalog-controller')
    modelAccessVault = new CredentialVault({
      directory: path.join(userDataDir, 'agent-model-credentials'),
      safeStorage
    })
    // Desktop requests use Chromium's system proxy and certificate trust.
    // The adapter still owns exact HTTPS origins, manual redirects and limits.
    const modelAdapter = new OpenAiCompatibleAdapter({ fetch: createSystemModelFetch(net) })
    modelAccessRuntime = await createModelAccess({
      gateway: applicationRuntime.gateway,
      vault: modelAccessVault,
      adapter: modelAdapter,
      onChanged: broadcastAgentModelChanged
    })
    remoteModelCatalogController = new RemoteModelCatalogPullController({
      runtime: modelAccessRuntime,
      gateway: applicationRuntime.gateway,
      vault: modelAccessVault,
      adapter: modelAdapter
    })
  } catch {
    try { modelAccessVault?.close() } catch {}
    modelAccessVault = null
    modelAccessRuntime = null
    remoteModelCatalogController = null
    console.error('[agent.model-access] MODEL_ACCESS_UNAVAILABLE')
  }
  try {
    if (retirementFailure) throw new Error('AGENT_RETIREMENT_PENDING')
    const { PersonalContextRuntime } = require('./agent/personal-context/runtime')
    const { PersonalMemoryFileRuntime } = require('./agent/personal-context/memory-file-runtime')
    const { EmbeddingAccessRuntime } = require('./agent/model-access/embedding-access')
    const { evaluateAutomaticEligibility } = require('./agent/personal-context/automatic-eligibility')
    const { AgentLoopExecutor } = require('./agent/execution-host')
    const gateway = applicationRuntime.gateway
    if (modelAccessRuntime) {
      try {
        const { CredentialVault } = require('./agent/model-access/credential-vault')
        embeddingAccessRuntime = await new EmbeddingAccessRuntime({ gateway,
          vault: new CredentialVault({ directory: path.join(userDataDir, 'agent-embedding-credentials'), safeStorage }),
          onChanged: () => { personalMemoryFileRuntime?.cancelIndex(); send(settingsWin, CHANNELS.PERSONAL_MEMORY_FILES_CHANGED, { changed: true }) }
        }).initialize()
        modelAccessRuntime.attachEmbeddingAccess(embeddingAccessRuntime)
      } catch { embeddingAccessRuntime?.close(); embeddingAccessRuntime = null; console.error('[agent.embedding-access] EMBEDDING_UNAVAILABLE') }
    }
    let lastFileContextRevision = -1
    let lastFileRootReason = null
    personalMemoryFileRuntime = new PersonalMemoryFileRuntime({ gateway, directory: path.join(userDataDir, 'personal-memory'), getConfig: () => config.get(), modelAccess: modelAccessRuntime,
      onChanged: () => {
        send(settingsWin, CHANNELS.PERSONAL_MEMORY_FILES_CHANGED, { changed: true })
        void gateway.personalMemoryFiles({ type: 'revision' }).then(({ revision }) => {
          if (!personalContextRuntime) return
          const publicRevision = revision + config.get().agentSettingsRevision
          const reason = personalMemoryFileRuntime?.root?.error || null
          if (publicRevision === lastFileContextRevision && reason === lastFileRootReason) return
          lastFileContextRevision = publicRevision; lastFileRootReason = reason
          personalContextRuntime.controller.changed(publicRevision)
        }).catch(() => {})
      } })
    personalMemoryFileRuntime.ready = personalMemoryFileRuntime.initialize()
    void personalMemoryFileRuntime.ready.then(() => personalMemoryFileRuntime?.scheduleIndex()).catch(() => {})
    const getAutomaticEligibility = async ({ sessionId }) => {
      let detail
      try {
        detail = await gateway.getSessionTranscript(sessionId)
      } catch {
        return 'no_committed_transcript'
      }
      const catalog = await modelAccessRuntime?.catalog?.()
      return evaluateAutomaticEligibility({
        session: detail?.session,
        segmentCount: Array.isArray(detail?.segments) ? detail.segments.length : 0,
        settings: config.get(),
        catalog
      })
    }
    personalContextRuntime = new PersonalContextRuntime({
      gateway,
      config,
      modelAccess: modelAccessRuntime,
      loopFactory: modelAccessRuntime?.createLoopAdapter
        ? (binding) => new AgentLoopExecutor({ adapter: modelAccessRuntime.createLoopAdapter(binding) })
        : null,
      getAutomaticEligibility,
      onChanged: broadcastAgentContextChanged,
      onDiagnostic: () => console.error('[agent.scheduler] AGENT_SCHEDULER_FAILED')
    })
    personalContextRuntime.start(applicationRuntime.recorder)
  } catch {
    personalContextRuntime = null
    console.error('[agent.runtime] AGENT_CONTEXT_UNAVAILABLE')
  }
  try {
    if (retirementFailure) throw new Error('AGENT_RETIREMENT_PENDING')
    const { AgentLoopExecutor, IntentRouteOrchestrator } = require('./agent/execution-host')
    if (!modelAccessRuntime || typeof modelAccessRuntime.createLoopAdapter !== 'function') {
      throw new Error('intent route model access is unavailable')
    }
    const gateway = applicationRuntime.gateway
    formalRouteOrchestrator = new IntentRouteOrchestrator({
      questionRecipeVersion: '5',
      runs: {
        create: (request) => gateway.createAgentRun(request),
        cancel: (request) => gateway.cancelAgentRun(request),
        getInteraction: (request) => gateway.getAgentInteraction(request),
        reserveModelRequest: (request) => gateway.reserveFormalAgentModelRequest(request)
      },
      modelAccess: modelAccessRuntime,
      interactions: {
        create: (request) => gateway.createAgentInteraction(request),
        terminalize: (request) => gateway.terminalizeAgentInteraction(request)
      },
      loopFactory: (binding) => new AgentLoopExecutor({
        adapter: modelAccessRuntime.createLoopAdapter(binding)
      }),
      allowedTargetRecipes: ['summary.minutes', 'qa.answer'],
      idFactory: (prefix, stableKey) => {
        const identity = stableKey === undefined ? crypto.randomUUID() : stableKey
        return `${prefix}.${sha256Canonical(identity).slice(0, 48)}`
      }
    })
  } catch (error) {
    formalRouteOrchestrator = null
    console.error(`[agent.route] ${error instanceof Error ? error.message : 'AGENT_ROUTE_UNAVAILABLE'}`)
  }
  try {
    if (retirementFailure) throw new Error('AGENT_RETIREMENT_PENDING')
    formalAgentSignalService = new AgentInteractionSignalService({
      storage: applicationRuntime.gateway,
      personalContext: personalContextRuntime,
      promptStore: formalAgentPrompts
    })
  } catch (error) {
    formalAgentSignalService = null
    console.error(`[agent.signal] ${error instanceof Error ? error.message : 'AGENT_SIGNAL_UNAVAILABLE'}`)
  }
  try {
    if (retirementFailure) throw new Error('AGENT_RETIREMENT_PENDING')
    const { FormalAgentRunRunner, FormalAgentJobScheduler } = require('./agent/execution-host')
    const executionAdapter = personalContextRuntime?.executionAdapter
    if (!executionAdapter || !modelAccessRuntime) throw new Error('formal Agent execution dependencies are unavailable')
    const runner = new FormalAgentRunRunner({
      storage: applicationRuntime.gateway,
      personalContext: executionAdapter,
      modelAccess: modelAccessRuntime,
      promptProvider: (runId) => formalAgentPrompts.get(runId) || null,
      onProgress: (event, signal) => agentOperations?.recordProgress(event, signal),
      onSettled: (runId, terminalReason, interactionId) => settleFormalAgentPrompt({
        promptStore: formalAgentPrompts,
        signalService: formalAgentSignalService,
        runId,
        terminalReason,
        interactionId
      }),
      onChanged: (event) => {
        void agentOperations?.notifyRunChanged(event)
      },
      interactions: {
        terminalize: (request, signal) => applicationRuntime.gateway.terminalizeAgentInteraction(request, signal),
        startToolCall: (request, signal) => applicationRuntime.gateway.startAgentToolCall(request, signal),
        finishToolCall: (request, signal) => applicationRuntime.gateway.finishAgentToolCall(request, signal)
      }
    })
    formalAgentScheduler = new FormalAgentJobScheduler({
      storage: applicationRuntime.gateway,
      runner,
      requestedBy: 'user',
      onDiagnostic: () => console.error('[agent.scheduler] AGENT_SCHEDULER_FAILED')
    })
  } catch (error) {
    formalAgentScheduler = null
    console.error(`[agent.run] ${error instanceof Error ? error.message : 'AGENT_RUN_UNAVAILABLE'}`)
  }
  try {
    agentOperations = new AgentOperationService({
      questionRecipeVersion: '5',
      storage: applicationRuntime.gateway,
      modelAccess: modelAccessRuntime,
      scheduler: formalAgentScheduler,
      routeOrchestrator: formalRouteOrchestrator,
      promptStore: formalAgentPrompts,
      getConfig: () => config.get(),
      exporter: new AgentInteractionExporter({
        storage: applicationRuntime.gateway,
        showSaveDialog: (ownerWindow, options) => ownerWindow
          ? dialog.showSaveDialog(ownerWindow, options)
          : dialog.showSaveDialog(options)
      }),
      diagnostics: agentRunDiagnostics,
      showDiagnosticSaveDialog: (ownerWindow, options) => ownerWindow
        ? dialog.showSaveDialog(ownerWindow, options)
        : dialog.showSaveDialog(options),
      getOwnerWindow: (sender) => {
        try { return sender ? BrowserWindow.fromWebContents(sender) : null } catch { return null }
      },
      onChanged: broadcastAgentRunChanged,
      onRequestChanged: broadcastSessionSummaryRunChanged
    })
    await agentOperations.setDiagnosticsAvailability(agentRunDiagnostics.getStatus().available)
    await agentOperations.recoverAfterRestart()
    formalAgentScheduler?.start()
  } catch {
    agentOperations = null
    console.error('[agent.operations] AGENT_RUN_UNAVAILABLE')
  }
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
  if (started.recoveryReport.recoveredSessionCount > 0) {
    console.warn(`[subtitle.storage] recovered ${started.recoveryReport.recoveredSessionCount} interrupted session`)
  }
  if (started.migrationReports.length > 0) {
    console.log(`[subtitle.storage] checked ${started.migrationReports.length} legacy transcript file(s)`)
  }
  createWindows()
  if (!config.get().onboardingCompleted) openSettingsWindow()

  return true
}

function cleanupUiRuntime () {
  clearSettingsPrewarm()
  captionLockShortcutController?.dispose()
  windowInteractionController.stopAll()
  disposeCaptionNativeInput()
  if (powerSessionGuard) {
    powerSessionGuard.stop()
    powerSessionGuard = null
  }
}

function beginQuitBarrier (event) {
  clearSettingsPrewarm()
  if (quitBarrierComplete) return
  quitRequested = true
  event.preventDefault()
  if (quitBarrierPromise) return
  exitEvidence.markLifecycle('quit-requested')
  cleanupUiRuntime()
  quitBarrierPromise = (async () => {
    if (personalContextRuntime) {
      try { await personalContextRuntime.stop() } catch { console.error('[agent.scheduler] AGENT_SCHEDULER_FAILED') }
      personalContextRuntime = null
    }
    if (formalAgentScheduler) {
      try { await formalAgentScheduler.stop() } catch { console.error('[agent.scheduler] AGENT_SCHEDULER_FAILED') }
      formalAgentScheduler = null
    }
    formalAgentPrompts.clear()
    if (personalMemoryFileRuntime) { try { await personalMemoryFileRuntime.close() } catch {}; personalMemoryFileRuntime = null }
    try { embeddingAccessRuntime?.close() } catch {}
    embeddingAccessRuntime = null
    let modelAccessClosed = false
    if (modelAccessRuntime) {
      try {
        modelAccessRuntime.close?.()
        modelAccessClosed = true
      } catch {}
      modelAccessRuntime = null
      remoteModelCatalogController = null
    }
    formalRouteOrchestrator = null
    agentOperations = null
    if (modelAccessVault && !modelAccessClosed) {
      try { modelAccessVault.close() } catch {}
      modelAccessVault = null
    }
    const shutdownTasks = []
    if (audioDeviceService) {
      shutdownTasks.push(audioDeviceService.dispose())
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
    if (refinementFaultLog) shutdownTasks.push(refinementFaultLog.close())
    const settlements = await Promise.allSettled(shutdownTasks)
    try { recognitionSettings?.close() } finally { recognitionSettings = null }
    const failed = settlements.find((result) => result.status === 'rejected')
    if (failed) throw failed.reason
  })().then(() => {
    /* Only confirmed root termination may release Electron's before-quit
       barrier.  In particular, a failed exact-child reap must leave the app
       alive and prevent will-quit/main exit. */
    quitBarrierComplete = true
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
    applicationWindowLifecycleController.restoreOrShow()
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
    else applicationWindowLifecycleController.restoreOrShow()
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
