'use strict'

const { contextBridge } = require('electron')
const CHANNELS = require('../main/ipc/channels')
const { createWindowInteractionBridge, ipcRenderer, subscribe } = require('./shared')
const interaction = createWindowInteractionBridge('history')

contextBridge.exposeInMainWorld('historyApi', {
  onInteractionSync: interaction.onInteractionSync,
  close: () => ipcRenderer.send(CHANNELS.HISTORY_CLOSE),
  getConfig: () => ipcRenderer.invoke(CHANNELS.CONFIG_GET),
  onConfig: (callback) => subscribe(CHANNELS.CONFIG_CHANGED, callback),
  onCaption: (callback) => subscribe(CHANNELS.CAPTION_EVENT, callback),
  onCaptionState: (callback) => subscribe(CHANNELS.CAPTION_STATE_CHANGED, callback),
  onSnapshot: (callback) => subscribe(CHANNELS.RUNTIME_CHANGED, callback),
  getLiveMeetingState: () => ipcRenderer.invoke(CHANNELS.MEETING_GET_LIVE_STATE),
  getSessionSummary: (sessionId) => ipcRenderer.invoke(CHANNELS.SUMMARY_GET, String(sessionId || '')),
  generateSessionSummary: (request) => ipcRenderer.invoke(
    CHANNELS.SUMMARY_GENERATE,
    typeof request === 'string' ? { sessionId: request, mode: 'incremental' } : request
  ),
  onSummaryUpdated: (callback) => subscribe(CHANNELS.SUMMARY_UPDATED, callback),
  openMeetingsInSettings: (sessionId) => ipcRenderer.invoke(
    CHANNELS.MEETING_OPEN_IN_SETTINGS,
    sessionId === undefined || sessionId === null ? null : String(sessionId)
  ),
  openSettings: (target) => ipcRenderer.invoke(CHANNELS.SETTINGS_OPEN, target),
  openAiSettings: () => ipcRenderer.invoke(CHANNELS.SETTINGS_OPEN, { pane: 'ai-mcp', tab: 'llm' })
})
