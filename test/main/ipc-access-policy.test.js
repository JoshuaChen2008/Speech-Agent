'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')

const CHANNELS = require('../../src/main/ipc/channels')
const {
  ROLE_ACCESS,
  assertRendererConfigPatch,
  changesCaptureConfiguration,
  isRoleAllowed
} = require('../../src/main/ipc/access-policy')

test('every inbound channel has an explicit least-privilege role allowlist', () => {
  const inbound = Object.values(CHANNELS).filter((channel) => ![
    CHANNELS.LOCK_CHANGED,
    CHANNELS.WINDOW_INTERACTION_SYNC,
    CHANNELS.CAPTION_LAYOUT_TOOLBAR_OVERLAP,
    CHANNELS.SETTINGS_NAVIGATE,
    CHANNELS.SETTINGS_HIDDEN,
    CHANNELS.CONFIG_CHANGED,
    CHANNELS.AUDIO_DEVICES_CHANGED,
    CHANNELS.AUDIO_PROBE_CHANGED,
    CHANNELS.AUDIO_LEVEL_CHANGED,
    CHANNELS.MODEL_STATUS_CHANGED,
    CHANNELS.RUNTIME_CHANGED,
    CHANNELS.CAPTION_EVENT,
    CHANNELS.CAPTION_STATE_CHANGED,
    CHANNELS.REFINEMENT_NOTICE_CHANGED,
    CHANNELS.SUMMARY_UPDATED
  ].includes(channel))
  assert.deepEqual(Object.keys(ROLE_ACCESS).sort(), inbound.sort())
})

test('window roles cannot invoke one another privileged APIs', () => {
  for (const role of ['caption', 'toolbar', 'settings', 'history']) {
    assert.equal(isRoleAllowed(CHANNELS.WINDOW_INTERACTION_READY, role), true)
    const overlay = ['caption', 'toolbar'].includes(role)
    assert.equal(isRoleAllowed(CHANNELS.DRAG_START, role), overlay)
    assert.equal(isRoleAllowed(CHANNELS.DRAG_END, role), overlay)
  }
  assert.equal(isRoleAllowed('window:drag-start', 'agent'), false)
  assert.equal(isRoleAllowed(CHANNELS.CONFIG_GET, 'agent'), false)
  assert.equal(isRoleAllowed(CHANNELS.RUNTIME_COMMAND, 'toolbar'), true)
  assert.equal(isRoleAllowed(CHANNELS.RUNTIME_COMMAND, 'caption'), false)
  assert.equal(isRoleAllowed(CHANNELS.RUNTIME_GET, 'toolbar'), true)
  assert.equal(isRoleAllowed(CHANNELS.RUNTIME_GET, 'settings'), true)
  assert.equal(isRoleAllowed(CHANNELS.RUNTIME_GET, 'caption'), false)
  assert.equal(isRoleAllowed(CHANNELS.CAPTION_STATE_GET, 'caption'), true)
  assert.equal(isRoleAllowed(CHANNELS.CAPTION_STATE_GET, 'toolbar'), false)
  assert.equal(isRoleAllowed(CHANNELS.CAPTION_STATE_GET, 'settings'), false)
  assert.equal(isRoleAllowed(CHANNELS.CAPTION_VIEWPORT_EVICT, 'caption'), true)
  assert.equal(isRoleAllowed(CHANNELS.CAPTION_VIEWPORT_EVICT, 'toolbar'), false)
  assert.equal(isRoleAllowed(CHANNELS.REFINEMENT_NOTICE_GET, 'toolbar'), true)
  assert.equal(isRoleAllowed(CHANNELS.REFINEMENT_NOTICE_GET, 'caption'), false)
  assert.equal(isRoleAllowed(CHANNELS.TOOLBAR_LAYOUT_GET_CONTEXT, 'toolbar'), true)
  assert.equal(isRoleAllowed(CHANNELS.TOOLBAR_LAYOUT_GET_CONTEXT, 'caption'), false)
  assert.equal(isRoleAllowed(CHANNELS.TOOLBAR_LAYOUT_REPORT_RECT, 'toolbar'), true)
  assert.equal(isRoleAllowed(CHANNELS.TOOLBAR_LAYOUT_REPORT_RECT, 'history'), false)
  assert.equal(isRoleAllowed(CHANNELS.CONFIG_UPDATE, 'settings'), true)
  assert.equal(isRoleAllowed(CHANNELS.CONFIG_UPDATE, 'toolbar'), false)
  assert.equal(isRoleAllowed(CHANNELS.PRESET_SELECT, 'settings'), true)
  assert.equal(isRoleAllowed(CHANNELS.PRESET_SELECT, 'toolbar'), true)
  assert.equal(isRoleAllowed(CHANNELS.PRESET_SELECT, 'caption'), false)
  assert.equal(isRoleAllowed(CHANNELS.CONFIG_GET, 'history'), true)
  for (const channel of [CHANNELS.AUDIO_DEVICES_GET, CHANNELS.AUDIO_DEVICES_REFRESH, CHANNELS.AUDIO_DEVICES_SELECT]) {
    assert.equal(isRoleAllowed(channel, 'settings'), true)
    assert.equal(isRoleAllowed(channel, 'toolbar'), true)
    for (const role of ['caption', 'history', 'unknown']) assert.equal(isRoleAllowed(channel, role), false)
  }
  for (const channel of [CHANNELS.AUDIO_PROBE_START, CHANNELS.AUDIO_PROBE_STOP]) {
    assert.equal(isRoleAllowed(channel, 'settings'), true)
    for (const role of ['toolbar', 'caption', 'history', 'unknown']) assert.equal(isRoleAllowed(channel, role), false)
  }
  assert.equal(isRoleAllowed(CHANNELS.MODEL_STATUS_GET, 'settings'), true)
  assert.equal(isRoleAllowed(CHANNELS.MODEL_INSTALL, 'settings'), true)
  assert.equal(isRoleAllowed(CHANNELS.MODEL_INSTALL_REFINEMENT, 'settings'), true)
  assert.equal(isRoleAllowed(CHANNELS.MODEL_CANCEL_INSTALL, 'settings'), true)
  assert.equal(isRoleAllowed(CHANNELS.REFINEMENT_PREFERENCE_SET, 'settings'), true)
  assert.equal(isRoleAllowed(CHANNELS.MODEL_STATUS_GET, 'toolbar'), false)
  assert.equal(isRoleAllowed(CHANNELS.MODEL_INSTALL, 'caption'), false)
  assert.equal(isRoleAllowed(CHANNELS.MODEL_INSTALL_REFINEMENT, 'toolbar'), false)
  assert.equal(isRoleAllowed(CHANNELS.MODEL_CANCEL_INSTALL, 'caption'), false)
  assert.equal(isRoleAllowed(CHANNELS.REFINEMENT_PREFERENCE_SET, 'history'), false)
  assert.equal(isRoleAllowed(CHANNELS.RESIZE_START, 'caption'), true)
  assert.equal(isRoleAllowed(CHANNELS.RESIZE_START, 'settings'), false)
  assert.equal(isRoleAllowed(CHANNELS.SETTINGS_CLOSE, 'settings'), true)
  assert.equal(isRoleAllowed(CHANNELS.SETTINGS_CLOSE, 'toolbar'), false)
  assert.equal(isRoleAllowed(CHANNELS.SETTINGS_OPEN, 'history'), true)
  assert.equal(isRoleAllowed(CHANNELS.SETTINGS_OPEN, 'toolbar'), true)
  assert.equal(isRoleAllowed(CHANNELS.SETTINGS_OPEN, 'caption'), false)
  assert.equal(isRoleAllowed(CHANNELS.SETTINGS_OPEN, 'settings'), false)
  assert.equal(isRoleAllowed(CHANNELS.HISTORY_LIST, 'settings'), true)
  assert.equal(isRoleAllowed(CHANNELS.HISTORY_PAGE, 'settings'), true)
  assert.equal(isRoleAllowed(CHANNELS.HISTORY_EXPORT, 'settings'), true)
  assert.equal(isRoleAllowed(CHANNELS.HISTORY_CLOSE, 'history'), true)
  assert.equal(isRoleAllowed(CHANNELS.HISTORY_LIST, 'history'), false)
  assert.equal(isRoleAllowed(CHANNELS.HISTORY_LIST, 'toolbar'), false)
  assert.equal(isRoleAllowed(CHANNELS.HISTORY_PAGE, 'toolbar'), false)
  assert.equal(isRoleAllowed(CHANNELS.HISTORY_EXPORT, 'caption'), false)
  assert.equal(isRoleAllowed(CHANNELS.HISTORY_CLOSE, 'toolbar'), false)
  for (const channel of [
    CHANNELS.GLOSSARY_LIST,
    CHANNELS.GLOSSARY_UPSERT,
    CHANNELS.GLOSSARY_DELETE,
    CHANNELS.MEETING_SEARCH_SEGMENTS,
    CHANNELS.MEETING_UPDATE_SESSION_META,
    CHANNELS.MEETING_DELETE_SESSION
  ]) {
    assert.equal(isRoleAllowed(channel, 'settings'), true)
    for (const role of ['history', 'caption', 'toolbar', 'unknown']) assert.equal(isRoleAllowed(channel, role), false)
  }
  for (const channel of [CHANNELS.SUMMARY_GET, CHANNELS.SUMMARY_GENERATE, CHANNELS.MEETING_GET_LIVE_STATE]) {
    assert.equal(isRoleAllowed(channel, 'settings'), true)
    assert.equal(isRoleAllowed(channel, 'history'), true)
    for (const role of ['caption', 'toolbar', 'unknown']) assert.equal(isRoleAllowed(channel, role), false)
  }
  assert.equal(isRoleAllowed(CHANNELS.MEETING_OPEN_IN_SETTINGS, 'history'), true)
  for (const role of ['settings', 'caption', 'toolbar', 'unknown']) assert.equal(isRoleAllowed(CHANNELS.MEETING_OPEN_IN_SETTINGS, role), false)
  for (const channel of [
    CHANNELS.LLM_GET_STATE,
    CHANNELS.LLM_SAVE_PROFILE,
    CHANNELS.LLM_DELETE_PROFILE,
    CHANNELS.LLM_SET_ACTIVE_PROFILE,
    CHANNELS.LLM_SET_API_KEY,
    CHANNELS.LLM_CLEAR_API_KEY,
    CHANNELS.LLM_UPDATE_PREFERENCES,
    CHANNELS.LLM_FETCH_MODELS,
    CHANNELS.LLM_TEST_CONNECTION,
    CHANNELS.MCP_GET_STATE,
    CHANNELS.MCP_UPDATE_CONFIG,
    CHANNELS.MCP_ROTATE_TOKEN,
    CHANNELS.MCP_COPY_TOKEN,
    CHANNELS.MCP_COPY_CLIENT_CONFIG
  ]) {
    assert.equal(isRoleAllowed(channel, 'settings'), true)
    for (const role of ['history', 'caption', 'toolbar', 'unknown']) assert.equal(isRoleAllowed(channel, role), false)
  }
})

test('renderer config writes are whitelisted and capture changes are classified', () => {
  assert.doesNotThrow(() => assertRendererConfigPatch({ opacity: 0.5, theme: 'dark', showSpeakerLabels: false, closeToTray: true }))
  assert.throws(() => assertRendererConfigPatch({ schemaVersion: 1 }), /not renderer-writable/)
  assert.throws(() => assertRendererConfigPatch({ onboardingCompleted: true }), /not renderer-writable/)
  assert.throws(() => assertRendererConfigPatch({ mic: true }), /not renderer-writable/)
  assert.throws(() => assertRendererConfigPatch({ loopback: true }), /not renderer-writable/)
  assert.throws(() => assertRendererConfigPatch({ loopbackDeviceId: 'dev-1' }), /not renderer-writable/)
  assert.throws(() => assertRendererConfigPatch({ micDeviceId: 'dev-2' }), /not renderer-writable/)
  assert.throws(() => assertRendererConfigPatch(null), /object/)
  assert.equal(changesCaptureConfiguration({ mic: true }), true)
  assert.equal(changesCaptureConfiguration({ loopbackDeviceId: 'dev-1' }), true)
  assert.equal(changesCaptureConfiguration({ micDeviceId: null }), true)
  assert.equal(changesCaptureConfiguration({ opacity: 0.5 }), false)
})
