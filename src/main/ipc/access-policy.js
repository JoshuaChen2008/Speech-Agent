'use strict'

const CHANNELS = require('./channels')

const ROLES = Object.freeze(['caption', 'toolbar', 'settings', 'history'])
const ROLE_ACCESS = Object.freeze({
  [CHANNELS.RECOGNITION_GET]: Object.freeze(['settings']),
  [CHANNELS.RECOGNITION_UPDATE]: Object.freeze(['settings']),
  [CHANNELS.RECOGNITION_VERIFY]: Object.freeze(['settings']),
  [CHANNELS.MOUSE_THROUGH]: Object.freeze(['caption', 'toolbar']),
  [CHANNELS.DRAG_START]: Object.freeze(['caption', 'toolbar']),
  [CHANNELS.DRAG_END]: Object.freeze(['caption', 'toolbar']),
  [CHANNELS.RESIZE_START]: Object.freeze(['caption']),
  [CHANNELS.RESIZE_END]: Object.freeze(['caption']),
  [CHANNELS.WINDOW_INTERACTION_READY]: Object.freeze(['caption', 'toolbar', 'settings', 'history']),
  [CHANNELS.LOCK_TOGGLE]: Object.freeze(['toolbar']),
  [CHANNELS.LOCK_GET]: Object.freeze(['caption', 'toolbar']),
  [CHANNELS.CAPTION_LOCK_SHORTCUT_RECORDING]: Object.freeze(['settings']),
  [CHANNELS.TOOLBAR_LAYOUT_GET_CONTEXT]: Object.freeze(['toolbar']),
  [CHANNELS.TOOLBAR_LAYOUT_REPORT_RECT]: Object.freeze(['toolbar']),
  [CHANNELS.TOOLBAR_ACTION]: Object.freeze(['toolbar']),
  [CHANNELS.SETTINGS_CLOSE]: Object.freeze(['settings']),
  [CHANNELS.SETTINGS_OPEN]: Object.freeze(['history', 'toolbar']),
  [CHANNELS.HISTORY_CLOSE]: Object.freeze(['history']),
  [CHANNELS.HISTORY_LIST]: Object.freeze(['settings']),
  [CHANNELS.HISTORY_PAGE]: Object.freeze(['settings']),
  [CHANNELS.HISTORY_EXPORT]: Object.freeze(['settings']),
  [CHANNELS.CONFIG_GET]: Object.freeze(['caption', 'toolbar', 'settings', 'history']),
  [CHANNELS.CONFIG_UPDATE]: Object.freeze(['settings']),
  [CHANNELS.PRESET_SELECT]: Object.freeze(['settings', 'toolbar']),
  [CHANNELS.AUDIO_DEVICES_GET]: Object.freeze(['settings', 'toolbar']),
  [CHANNELS.AUDIO_DEVICES_REFRESH]: Object.freeze(['settings', 'toolbar']),
  [CHANNELS.AUDIO_DEVICES_SELECT]: Object.freeze(['settings', 'toolbar']),
  [CHANNELS.AUDIO_PROBE_START]: Object.freeze(['settings']),
  [CHANNELS.AUDIO_PROBE_STOP]: Object.freeze(['settings']),
  [CHANNELS.MODEL_STATUS_GET]: Object.freeze(['settings']),
  [CHANNELS.MODEL_INSTALL]: Object.freeze(['settings']),
  [CHANNELS.MODEL_INSTALL_REFINEMENT]: Object.freeze(['settings']),
  [CHANNELS.MODEL_CANCEL_INSTALL]: Object.freeze(['settings']),
  [CHANNELS.REFINEMENT_PREFERENCE_SET]: Object.freeze(['settings']),
  [CHANNELS.RUNTIME_GET]: Object.freeze(['toolbar', 'settings', 'caption']),
  [CHANNELS.RUNTIME_COMMAND]: Object.freeze(['toolbar']),
  [CHANNELS.CAPTION_STATE_GET]: Object.freeze(['caption']),
  [CHANNELS.CAPTION_VIEWPORT_EVICT]: Object.freeze(['caption']),
  [CHANNELS.REFINEMENT_NOTICE_GET]: Object.freeze(['toolbar']),
  [CHANNELS.LLM_GET_STATE]: Object.freeze(['settings']),
  [CHANNELS.LLM_SAVE_PROFILE]: Object.freeze(['settings']),
  [CHANNELS.LLM_DELETE_PROFILE]: Object.freeze(['settings']),
  [CHANNELS.LLM_SET_ACTIVE_PROFILE]: Object.freeze(['settings']),
  [CHANNELS.LLM_SET_API_KEY]: Object.freeze(['settings']),
  [CHANNELS.LLM_CLEAR_API_KEY]: Object.freeze(['settings']),
  [CHANNELS.LLM_UPDATE_PREFERENCES]: Object.freeze(['settings']),
  [CHANNELS.LLM_FETCH_MODELS]: Object.freeze(['settings']),
  [CHANNELS.LLM_TEST_CONNECTION]: Object.freeze(['settings']),
  [CHANNELS.GLOSSARY_LIST]: Object.freeze(['settings']),
  [CHANNELS.GLOSSARY_UPSERT]: Object.freeze(['settings']),
  [CHANNELS.GLOSSARY_DELETE]: Object.freeze(['settings']),
  [CHANNELS.SUMMARY_GET]: Object.freeze(['settings', 'history']),
  [CHANNELS.SUMMARY_GENERATE]: Object.freeze(['settings', 'history']),
  [CHANNELS.MEETING_SEARCH_SEGMENTS]: Object.freeze(['settings']),
  [CHANNELS.MEETING_UPDATE_SESSION_META]: Object.freeze(['settings']),
  [CHANNELS.MEETING_DELETE_SESSION]: Object.freeze(['settings']),
  [CHANNELS.MEETING_GET_LIVE_STATE]: Object.freeze(['settings', 'history']),
  [CHANNELS.MEETING_OPEN_IN_SETTINGS]: Object.freeze(['history']),
  [CHANNELS.MCP_GET_STATE]: Object.freeze(['settings']),
  [CHANNELS.MCP_UPDATE_CONFIG]: Object.freeze(['settings']),
  [CHANNELS.MCP_ROTATE_TOKEN]: Object.freeze(['settings']),
  [CHANNELS.MCP_COPY_TOKEN]: Object.freeze(['settings']),
  [CHANNELS.MCP_COPY_CLIENT_CONFIG]: Object.freeze(['settings'])
})

const RENDERER_CONFIG_KEYS = Object.freeze([
  'fontSize',
  'opacity',
  'toolbarOpacity',
  'barColor',
  'captionTextColor',
  'radius',
  'theme',
  'captionLockShortcutEnabled',
  'captionLockShortcut',
  'closeToTray',
  'showSpeakerLabels',
  'toggleCaptureShortcutEnabled',
  'toggleCaptureShortcut',
  'toggleCaptionVisibilityShortcutEnabled',
  'toggleCaptionVisibilityShortcut',
  'bilingual',
  'maxLines',
  'latency'
])
const CAPTURE_CONFIG_KEYS = Object.freeze(['mic', 'loopback', 'loopbackDeviceId', 'micDeviceId'])

function isRoleAllowed (channel, role) {
  return ROLES.includes(role) && !!ROLE_ACCESS[channel] && ROLE_ACCESS[channel].includes(role)
}

function assertRendererConfigPatch (patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new TypeError('config patch must be an object')
  }
  for (const key of Object.keys(patch)) {
    if (!RENDERER_CONFIG_KEYS.includes(key)) {
      throw new TypeError(`config patch key is not renderer-writable: ${key}`)
    }
  }
  return patch
}

function changesCaptureConfiguration (patch) {
  return Object.keys(patch).some((key) => CAPTURE_CONFIG_KEYS.includes(key))
}

module.exports = {
  CAPTURE_CONFIG_KEYS,
  RENDERER_CONFIG_KEYS,
  ROLE_ACCESS,
  ROLES,
  assertRendererConfigPatch,
  changesCaptureConfiguration,
  isRoleAllowed
}
