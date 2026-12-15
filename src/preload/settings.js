'use strict'

const { contextBridge } = require('electron')
const CHANNELS = require('../main/ipc/channels')
const { createWindowInteractionBridge, ipcRenderer, subscribe } = require('./shared')
const interaction = createWindowInteractionBridge('settings')
const { assertShortcutRecordingRequest } = require('../contracts/caption-lock-shortcut')
const { assertAudioDeviceSelectRequest, assertDeviceSelection } = require('../contracts/audio-devices')
const { assertUpdateRequest: assertRecognitionUpdateRequest, assertResponse: assertRecognitionResponse } = require('../contracts/recognition-settings')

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
  getLlmState: () => ipcRenderer.invoke(CHANNELS.LLM_GET_STATE),
  saveLlmProfile: (input) => ipcRenderer.invoke(CHANNELS.LLM_SAVE_PROFILE, input),
  deleteLlmProfile: (profileId) => ipcRenderer.invoke(CHANNELS.LLM_DELETE_PROFILE, profileId),
  setActiveLlmProfile: (profileId) => ipcRenderer.invoke(CHANNELS.LLM_SET_ACTIVE_PROFILE, profileId),
  setLlmApiKey: (profileId, apiKey) => ipcRenderer.invoke(CHANNELS.LLM_SET_API_KEY, { profileId, apiKey }),
  clearLlmApiKey: (profileId) => ipcRenderer.invoke(CHANNELS.LLM_CLEAR_API_KEY, profileId),
  updateLlmPreferences: (patch) => ipcRenderer.invoke(CHANNELS.LLM_UPDATE_PREFERENCES, patch),
  fetchLlmModels: (profileId) => ipcRenderer.invoke(CHANNELS.LLM_FETCH_MODELS, profileId),
  testLlmConnection: (profileId) => ipcRenderer.invoke(CHANNELS.LLM_TEST_CONNECTION, profileId),
  listSessions: (limit, cursor, options = {}) => ipcRenderer.invoke(CHANNELS.HISTORY_LIST, {
    limit: Number(limit),
    cursor: cursor === null ? null : {
      startedAt: Number(cursor?.startedAt),
      sessionId: String(cursor?.sessionId || '')
    },
    ...(options?.includeActive !== undefined ? { includeActive: Boolean(options.includeActive) } : {}),
    ...(options?.query !== undefined ? { query: options.query } : {}),
    ...(options?.tag !== undefined ? { tag: options.tag } : {}),
    ...(options?.hasSummary !== undefined ? { hasSummary: options.hasSummary } : {})
  }),
  getSessionPage: (sessionId, limit, cursor) => ipcRenderer.invoke(CHANNELS.HISTORY_PAGE, {
    sessionId: String(sessionId || ''),
    limit: Number(limit),
    cursor: cursor === null ? null : {
      t0Ms: Number(cursor?.t0Ms),
      firstEventOrder: Number(cursor?.firstEventOrder)
    }
  }),
  exportSession: (sessionId, format, version) => ipcRenderer.invoke(CHANNELS.HISTORY_EXPORT, {
    sessionId: String(sessionId || ''),
    format: String(format || ''),
    ...(version === undefined ? {} : { version: String(version) })
  }),
  listGlossaryTerms: (query) => ipcRenderer.invoke(
    CHANNELS.GLOSSARY_LIST,
    query === undefined ? undefined : { query }
  ),
  upsertGlossaryTerm: (input) => ipcRenderer.invoke(CHANNELS.GLOSSARY_UPSERT, input),
  deleteGlossaryTerm: (termId) => ipcRenderer.invoke(CHANNELS.GLOSSARY_DELETE, termId),
  getSessionSummary: (sessionId) => ipcRenderer.invoke(CHANNELS.SUMMARY_GET, sessionId),
  generateSessionSummary: (request) => ipcRenderer.invoke(CHANNELS.SUMMARY_GENERATE, request),
  onSummaryUpdated: (callback) => subscribe(CHANNELS.SUMMARY_UPDATED, callback),
  searchMeetingSegments: (request) => ipcRenderer.invoke(CHANNELS.MEETING_SEARCH_SEGMENTS, request),
  updateSessionMeta: (request) => ipcRenderer.invoke(CHANNELS.MEETING_UPDATE_SESSION_META, request),
  deleteSession: (sessionId) => ipcRenderer.invoke(CHANNELS.MEETING_DELETE_SESSION, sessionId),
  getLiveMeetingState: () => ipcRenderer.invoke(CHANNELS.MEETING_GET_LIVE_STATE),
  getMcpState: () => ipcRenderer.invoke(CHANNELS.MCP_GET_STATE),
  updateMcpConfig: (patch) => ipcRenderer.invoke(CHANNELS.MCP_UPDATE_CONFIG, patch),
  rotateMcpToken: () => ipcRenderer.invoke(CHANNELS.MCP_ROTATE_TOKEN),
  copyMcpToken: () => ipcRenderer.invoke(CHANNELS.MCP_COPY_TOKEN),
  copyMcpClientConfig: () => ipcRenderer.invoke(CHANNELS.MCP_COPY_CLIENT_CONFIG),
  onCaption: (callback) => subscribe(CHANNELS.CAPTION_EVENT, callback),
  onCaptionState: (callback) => subscribe(CHANNELS.CAPTION_STATE_CHANGED, callback)
})
