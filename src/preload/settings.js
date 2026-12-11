'use strict'

const { contextBridge } = require('electron')
const { createContextSourceBridge } = require('./context-source')
const CHANNELS = require('../main/ipc/channels')
const { createWindowInteractionBridge, ipcRenderer, subscribe } = require('./shared')
const contextSource = createContextSourceBridge(ipcRenderer)
const memoryFileContract = require('../agent/contracts/personal-memory-file-ui')
const interaction = createWindowInteractionBridge('settings')
const { assertShortcutRecordingRequest } = require('../contracts/caption-lock-shortcut')
const { assertAudioDeviceSelectRequest, assertDeviceSelection } = require('../contracts/audio-devices')
const { assertUpdateRequest: assertRecognitionUpdateRequest, assertResponse: assertRecognitionResponse } = require('../contracts/recognition-settings')
const {
  assertChangedEvent,
  assertGetOverviewRequest,
  assertGetOverviewResponse,
  assertManageRequest,
  assertManageResponse
} = require('../agent/contracts/agent-context-ui')
const {
  assertCatalogResponse: assertModelCatalogResponse,
  assertChangedEvent: assertModelChangedEvent,
  assertConfigureRequest: assertModelConfigureRequest,
  assertConfigureResponse: assertModelConfigureResponse,
  assertGetCatalogRequest: assertModelCatalogRequest,
  assertPullRequest: assertModelPullRequest,
  assertPullResponse: assertModelPullResponse
} = require('../agent/contracts/agent-model-ui')
const {
  CONTRACT_ID: PRESETS_CONTRACT_ID,
  CONTRACT_VERSION: PRESETS_CONTRACT_VERSION,
  assertGetPresetsRequest,
  assertGetPresetsResponse
} = require('../agent/contracts/agent-model-presets-ui')
const {
  CONTRACT_ID: TEST_CONTRACT_ID,
  CONTRACT_VERSION: TEST_CONTRACT_VERSION,
  assertCancelRequest: assertModelTestCancelRequest,
  assertTestRequest: assertModelTestRequest,
  assertTestResponse: assertModelTestResponse
} = require('../agent/contracts/agent-model-test-ui')
const {
  assertUpdateRequest: assertAgentSettingsUpdateRequest,
  assertUpdateResponse: assertAgentSettingsUpdateResponse
} = require('../agent/contracts/agent-settings-ui')
const {
  assertUpdateRequest: assertSummarySettingsUpdateRequest,
  assertUpdateResponse: assertSummarySettingsUpdateResponse
} = require('../agent/contracts/session-summary-settings-ui')

function onAgentContextChanged (callback) {
  if (typeof callback !== 'function') throw new TypeError('callback must be a function')
  const handler = (_event, value) => {
    try { callback(assertChangedEvent(value)) } catch { /* invalid events are dropped whole */ }
  }
  ipcRenderer.on(CHANNELS.AGENT_CONTEXT_CHANGED, handler)
  return () => ipcRenderer.removeListener(CHANNELS.AGENT_CONTEXT_CHANGED, handler)
}

function onAgentModelChanged (callback) {
  if (typeof callback !== 'function') throw new TypeError('callback must be a function')
  const handler = (_event, value) => { try { callback(assertModelChangedEvent(value)) } catch {} }
  ipcRenderer.on(CHANNELS.AGENT_MODEL_CHANGED, handler)
  return () => ipcRenderer.removeListener(CHANNELS.AGENT_MODEL_CHANGED, handler)
}

const navigationSubscribers = new Set()
let pendingPane = null
ipcRenderer.on(CHANNELS.SETTINGS_NAVIGATE, (_event, pane) => {
  // A hidden window can be ready to show before React subscribes.
  if (navigationSubscribers.size === 0) pendingPane = pane
  else for (const subscriber of navigationSubscribers) subscriber(pane)
})

function subscribeToNavigation (callback) {
  if (typeof callback !== 'function') throw new TypeError('callback must be a function')
  const subscriber = (pane) => callback(pane)
  navigationSubscribers.add(subscriber)
  if (pendingPane !== null) {
    const pane = pendingPane
    pendingPane = null
    subscriber(pane)
  }
  return () => { navigationSubscribers.delete(subscriber) }
}

contextBridge.exposeInMainWorld('shell', {
  personalMemoryFiles: request => {
    memoryFileContract.assertRequest(request)
    return ipcRenderer.invoke(CHANNELS.PERSONAL_MEMORY_FILES, request).then(memoryFileContract.assertResponse)
  },
  onPersonalMemoryFilesChanged: callback => {
    if (typeof callback !== 'function') throw new TypeError('callback must be a function')
    const handler = (_event, value) => { if (value?.changed === true && Object.keys(value).length === 1) callback({ changed: true }) }
    ipcRenderer.on(CHANNELS.PERSONAL_MEMORY_FILES_CHANGED, handler)
    return () => ipcRenderer.removeListener(CHANNELS.PERSONAL_MEMORY_FILES_CHANGED, handler)
  },
  ...contextSource,
  getRecognitionSettings: () => ipcRenderer.invoke(CHANNELS.RECOGNITION_GET).then(response => assertRecognitionResponse(response)),
  updateRecognitionSettings: request => {
    assertRecognitionUpdateRequest(request)
    return ipcRenderer.invoke(CHANNELS.RECOGNITION_UPDATE, request).then(response => assertRecognitionResponse(response))
  },
  verifyRecognitionCredentials: () => ipcRenderer.invoke(CHANNELS.RECOGNITION_VERIFY).then(response => assertRecognitionResponse(response, true)),
  onInteractionSync: interaction.onInteractionSync,
  closeSettings: () => ipcRenderer.send(CHANNELS.SETTINGS_CLOSE),
  getConfig: () => ipcRenderer.invoke(CHANNELS.CONFIG_GET),
  setConfig: (patch) => ipcRenderer.invoke(CHANNELS.CONFIG_UPDATE, patch),
  setCaptionLockShortcutRecording: (request) => {
    assertShortcutRecordingRequest(request)
    return ipcRenderer.invoke(CHANNELS.CAPTION_LOCK_SHORTCUT_RECORDING, request)
  },
  setAgentSettings: (request) => {
    assertAgentSettingsUpdateRequest(request)
    return ipcRenderer.invoke(CHANNELS.AGENT_SETTINGS_UPDATE, request).then((response) => assertAgentSettingsUpdateResponse(response))
  },
  setSummaryMemoryPreference: (request) => {
    assertSummarySettingsUpdateRequest(request)
    return ipcRenderer.invoke(CHANNELS.SESSION_SUMMARY_SETTINGS_UPDATE, request).then((response) => assertSummarySettingsUpdateResponse(response))
  },
  onConfig: (callback) => subscribe(CHANNELS.CONFIG_CHANGED, callback),
  selectPreset: (preset) => ipcRenderer.invoke(CHANNELS.PRESET_SELECT, String(preset || '')),
  getAudioDevices: () => ipcRenderer.invoke(CHANNELS.AUDIO_DEVICES_GET),
  refreshAudioDevices: () => ipcRenderer.invoke(CHANNELS.AUDIO_DEVICES_REFRESH),
  selectAudioDevice: (request) => {
    const validated = assertAudioDeviceSelectRequest(request)
    return ipcRenderer.invoke(CHANNELS.AUDIO_DEVICES_SELECT, validated)
  },
  onAudioDevicesChanged: (callback) => subscribe(CHANNELS.AUDIO_DEVICES_CHANGED, callback),
  startAudioProbe: (request) => {
    const selection = assertDeviceSelection(request)
    return ipcRenderer.invoke(CHANNELS.AUDIO_PROBE_START, selection)
  },
  stopAudioProbe: () => ipcRenderer.invoke(CHANNELS.AUDIO_PROBE_STOP),
  onAudioProbe: (callback) => subscribe(CHANNELS.AUDIO_PROBE_CHANGED, callback),
  getModelStatus: () => ipcRenderer.invoke(CHANNELS.MODEL_STATUS_GET),
  installModelResources: () => ipcRenderer.invoke(CHANNELS.MODEL_INSTALL),
  installRefinementModel: () => ipcRenderer.invoke(CHANNELS.MODEL_INSTALL_REFINEMENT),
  cancelModelInstall: () => ipcRenderer.invoke(CHANNELS.MODEL_CANCEL_INSTALL),
  setRefinementPreference: (enabled) => ipcRenderer.invoke(CHANNELS.REFINEMENT_PREFERENCE_SET, enabled === true),
  onModelStatus: (callback) => subscribe(CHANNELS.MODEL_STATUS_CHANGED, callback),
  onNavigate: subscribeToNavigation,
  onHidden: (callback) => subscribe(CHANNELS.SETTINGS_HIDDEN, callback),
  getSnapshot: () => ipcRenderer.invoke(CHANNELS.RUNTIME_GET),
  onSnapshot: (callback) => subscribe(CHANNELS.RUNTIME_CHANGED, callback),
  onAudioLevel: (callback) => subscribe(CHANNELS.AUDIO_LEVEL_CHANGED, callback),
  getAgentContextOverview: (request) => {
    assertGetOverviewRequest(request)
    return ipcRenderer.invoke(CHANNELS.AGENT_CONTEXT_GET_OVERVIEW, request).then((response) => assertGetOverviewResponse(response))
  },
  manageAgentContext: (request) => {
    assertManageRequest(request)
    return ipcRenderer.invoke(CHANNELS.AGENT_CONTEXT_MANAGE, request).then((response) => assertManageResponse(response))
  },
  onAgentContextChanged,
  getAgentModelCatalog: (request) => {
    assertModelCatalogRequest(request)
    return ipcRenderer.invoke(CHANNELS.AGENT_MODEL_GET_CATALOG, request).then(assertModelCatalogResponse)
  },
  getAgentModelPresets: () => {
    const request = { contractId: PRESETS_CONTRACT_ID, contractVersion: PRESETS_CONTRACT_VERSION }
    assertGetPresetsRequest(request)
    return ipcRenderer.invoke(CHANNELS.AGENT_MODEL_GET_PRESETS, request).then((response) => assertGetPresetsResponse(response))
  },
  configureAgentModel: (request) => {
    assertModelConfigureRequest(request)
    return ipcRenderer.invoke(CHANNELS.AGENT_MODEL_CONFIGURE, request).then(assertModelConfigureResponse)
  },
  pullAgentModelCatalog: (request) => {
    assertModelPullRequest(request)
    return ipcRenderer.invoke(CHANNELS.AGENT_MODEL_PULL_REMOTE_CATALOG, request).then(assertModelPullResponse)
  },
  testSavedAgentModel: (request) => {
    assertModelTestRequest(request)
    return ipcRenderer.invoke(CHANNELS.AGENT_MODEL_TEST_SAVED, request).then((response) => assertModelTestResponse(response))
  },
  cancelSavedAgentModel: (request) => {
    assertModelTestCancelRequest(request)
    return ipcRenderer.invoke(CHANNELS.AGENT_MODEL_CANCEL_TEST, request).then((response) => assertModelTestResponse(response))
  },
  onAgentModelChanged
})
