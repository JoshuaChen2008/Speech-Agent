'use strict'

require('../ui/dom-bootstrap')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { EventEmitter } = require('node:events')
const test = require('node:test')
const React = require('react')
const { act } = React
const { createRoot } = require('react-dom/client')
const { JSDOM } = require('jsdom')
const { loadRendererModule } = require('../ui/load-renderer-module')
const { RecognitionSettings } = require('../../src/main/recognition/recognition-settings')
const { registerRecognitionIpc } = require('../../src/main/ipc/recognition-ipc')
const { isRoleAllowed } = require('../../src/main/ipc/access-policy')

// Substitute Electron transport only; the production preload, exact IPC,
// credential vault, settings service and React pane remain real.
function preloadBridge (handlers) {
  let shell
  const ipcRenderer = new EventEmitter()
  ipcRenderer.send = () => {}
  ipcRenderer.invoke = async (channel, request) => {
    const response = await handlers.get(channel)({ role: 'settings' }, request === undefined ? undefined : structuredClone(request))
    return structuredClone(response)
  }
  const electron = { ipcRenderer, contextBridge: { exposeInMainWorld: (name, value) => { if (name === 'shell') shell = value } } }
  const filenames = ['../../src/preload/settings', '../../src/preload/shared'].map(name => require.resolve(name))
  const previousCache = filenames.map(filename => require.cache[filename])
  const originalLoad = Module._load
  try {
    for (const filename of filenames) delete require.cache[filename]
    Module._load = function (request, parent, isMain) { return request === 'electron' ? electron : originalLoad.call(this, request, parent, isMain) }
    require('../../src/preload/settings')
  } finally {
    Module._load = originalLoad
    filenames.forEach((filename, index) => { if (previousCache[index]) require.cache[filename] = previousCache[index]; else delete require.cache[filename] })
  }
  return shell
}

test('SEM-F14/F21/F25 J20 settings pane uses real preload and IPC for DashScope default flow, provider switch disclosure reset, and legacy NLS flow', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nls-settings-renderer-'))
  let active = false
  let tokenRequests = 0
  let dashscopeVerifies = 0
  let settings = new RecognitionSettings({
    directory,
    isActive: () => active,
    tokenRequest: async credential => {
      tokenRequests++
      assert.deepEqual(credential, { accessKeyId: 'synthetic-id', accessKeySecret: 'synthetic-secret' })
      return { Token: { Id: 'synthetic-token', ExpireTime: Math.floor(Date.now() / 1000) + 3600 } }
    },
    dashscopeVerify: async ({ apiKey, model }) => {
      dashscopeVerifies++
      assert.equal(apiKey, 'sk-dashscope-ui-secret')
      assert.ok(typeof model === 'string' && model.length > 0)
    }
  })
  const handlers = new Map()
  registerRecognitionIpc({ ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    authorize: (event, channel) => { assert.equal(isRoleAllowed(channel, event.role), true) }, getSettings: () => settings })
  const shell = preloadBridge(handlers)
  const { RecognitionSettingsPane } = await loadRendererModule(path.resolve('src/settings/recognition-settings-pane.tsx'))
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://settings.test/' })
  const keys = ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'Event', 'MouseEvent', 'IS_REACT_ACT_ENVIRONMENT']
  const previous = Object.fromEntries(keys.map(key => [key, global[key]]))
  Object.assign(global, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true
  })
  const root = createRoot(document.getElementById('root'))
  t.after(async () => {
    await act(async () => root.unmount()); dom.window.close(); settings.close()
    for (const [key, value] of Object.entries(previous)) value === undefined ? delete global[key] : (global[key] = value)
    fs.rmSync(directory, { recursive: true, force: true })
  })
  const render = () => act(async () => root.render(React.createElement(RecognitionSettingsPane, { shell, active })))
  const input = async (id, value) => act(async () => {
    const element = document.getElementById(id)
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(element, value)
    element.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  const selectOption = async (id, value) => act(async () => {
    const element = document.getElementById(id)
    Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set.call(element, value)
    element.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  const button = label => [...document.querySelectorAll('button')].find(element => element.textContent === label)
  const click = element => act(async () => element.click())
  const status = () => document.querySelector('[role="status"]').textContent

  await render()
  // 1. Fresh install defaults to DashScope
  assert.equal(document.getElementById('recognitionStrategy').value, 'local-only')
  assert.equal(document.getElementById('cloudProvider').value, 'dashscope')
  assert.equal(document.getElementById('dashscopeModel').value, 'paraformer-realtime-v2')
  assert.equal(settings.freeze().strategy, 'local-only')
  assert.match(document.body.textContent, /云端识别暂不叠加离线精修/)
  assert.match(document.body.textContent, /允许将识别音频发送到阿里云百炼北京/)
  assert.match(document.body.textContent, /会议双路云端识别会同时开启双路连接/)
  assert.equal(button('验证 API Key').disabled, true)

  await selectOption('recognitionStrategy', 'cloud-primary')
  await input('dashscopeApiKey', 'sk-dashscope-ui-secret')
  await input('dashscopeVocabularyId', 'vocab-ui-1')
  await click(button('保存识别设置'))
  assert.match(status(), /确认音频上传说明/)
  assert.equal(document.getElementById('dashscopeApiKey').value, '')

  await click(document.querySelector('input[type="checkbox"]'))
  await input('dashscopeApiKey', 'sk-dashscope-ui-secret')
  await click(button('保存识别设置'))
  assert.match(status(), /识别设置已保存/)
  assert.equal(settings.freeze().provider, 'dashscope')
  assert.equal(settings.freeze().parameters.vocabulary_id, 'vocab-ui-1')
  assert.equal(document.getElementById('dashscopeApiKey').value, '')
  assert.equal(JSON.stringify(await shell.getRecognitionSettings()).includes('sk-dashscope-ui-secret'), false)
  assert.equal(dashscopeVerifies, 0)
  await click(button('验证 API Key'))
  assert.equal(dashscopeVerifies, 1)
  assert.equal(status(), 'API Key 验证通过（已完成百炼实时识别握手）。')

  // 1b. Non-hardcoded DashScope model presets, custom model input & protocol switching
  await click(document.querySelector('[data-model-preset="qwen3-asr-flash-realtime"]'))
  assert.equal(document.getElementById('dashscopeModel').value, 'qwen3-asr-flash-realtime')
  assert.match(document.getElementById('dashscopeResolvedEndpoint').textContent, /\/api-ws\/v1\/realtime\?model=qwen3-asr-flash-realtime/)
  assert.equal(button('验证 API Key').disabled, true, 'changing model must require save before verify')

  await input('dashscopeModel', 'qwen-audio-3.1-asr-flash-streaming')
  assert.match(document.getElementById('dashscopeResolvedEndpoint').textContent, /\/api-ws\/v1\/inference$/)
  await selectOption('dashscopeProtocol', 'realtime')
  assert.match(document.getElementById('dashscopeResolvedEndpoint').textContent, /\/api-ws\/v1\/realtime\?model=qwen-audio-3\.1-asr-flash-streaming/)
  await input('dashscopeModel', 'qwen3-asr-flash-realtime')
  await selectOption('dashscopeProtocol', 'inference')
  assert.equal(document.getElementById('dashscopeEffectiveParams').textContent.includes('"protocol"'), false, 'wire params preview must omit internal inference protocol marker')
  await selectOption('dashscopeProtocol', 'auto')
  await input('dashscopeModel', 'custom-asr-v9')
  await click(button('保存识别设置'))
  assert.match(status(), /识别设置已保存/)
  assert.equal(settings.freeze().modelLabel, 'custom-asr-v9')
  await click(button('验证 API Key'))
  assert.equal(dashscopeVerifies, 2)

  // Invalid vocabulary ID is rejected cleanly before submitting; invalid hidden DashScope edits must NOT block saving NLS!
  await input('dashscopeVocabularyId', 'bad vocab!')
  assert.equal(document.getElementById('dashscopeVocabularyId').getAttribute('aria-invalid'), 'true')
  await click(button('保存识别设置'))
  assert.match(status(), /热词表 ID 格式无效/)
  await input('dashscopeModel', 'bad model name')
  await selectOption('cloudProvider', 'nls')
  await input('nlsAppKey', 'cross-provider-app')
  await input('nlsModelLabel', 'cross-provider-label')
  await click(document.querySelector('input[type="checkbox"]'))
  await click(button('保存识别设置'))
  assert.match(status(), /识别设置已保存/)
  assert.equal(settings.getPublic().cloudProvider, 'nls')
  assert.equal(settings.getPublic().dashscopeModel, 'custom-asr-v9', 'saved DashScope model must survive cross-provider NLS save')
  assert.equal(settings.getPublic().dashscopeVocabularyId, 'vocab-ui-1')
  // Editing NLS modelLabel must mark form unsaved
  await input('nlsModelLabel', 'edited-unsaved-label')
  assert.match(document.body.textContent, /请先保存当前云端服务设置后再验证/)
  await selectOption('cloudProvider', 'dashscope')

  // Restore paraformer preset before testing legacy NLS flow
  await click(document.querySelector('[data-model-preset="paraformer-realtime-v2"]'))
  await click(document.querySelector('input[type="checkbox"]'))
  await click(button('保存识别设置'))
  assert.equal(settings.freeze().modelLabel, 'paraformer-realtime-v2')

  // 2. Switching cloudProvider to legacy NLS must reset disclosure checkbox to false!
  await selectOption('cloudProvider', 'nls')
  assert.equal(document.querySelector('input[type="checkbox"]').checked, false, 'switching provider must require fresh disclosure confirmation')
  assert.match(document.body.textContent, /允许将识别音频发送到阿里云上海/)
  assert.equal(button('验证已保存凭据').disabled, true)

  await input('nlsAppKey', 'synthetic-project')
  await input('nlsModelLabel', '用户声明的模型说明')
  await input('nlsAccessKeyId', 'synthetic-id')
  await input('nlsAccessKeySecret', 'synthetic-secret')
  await click(button('保存识别设置'))
  assert.match(status(), /确认音频上传说明/)
  assert.match(status(), /凭据输入已清空，请重新输入后保存/)
  for (const id of ['nlsAccessKeyId', 'nlsAccessKeySecret']) assert.equal(document.getElementById(id).value, '')

  await click(document.querySelector('input[type="checkbox"]'))
  await input('nlsAccessKeyId', 'synthetic-id')
  await input('nlsAccessKeySecret', 'synthetic-secret')
  await click(button('保存识别设置'))
  assert.match(status(), /识别设置已保存/)
  assert.equal(settings.freeze().strategy, 'cloud-primary')
  assert.equal(settings.freeze().provider, 'nls')
  assert.equal(settings.getPublic().credential.scope, 'session_only')
  assert.match(document.body.textContent, /AccessKey 仅在本次运行有效/)
  for (const id of ['nlsAccessKeyId', 'nlsAccessKeySecret']) assert.equal(document.getElementById(id).value, '')
  assert.equal(JSON.stringify(await shell.getRecognitionSettings()).includes('synthetic-secret'), false)
  assert.equal(fs.readFileSync(path.join(directory, 'settings.json'), 'utf8').includes('synthetic-secret'), false)
  assert.equal(tokenRequests, 0, 'saving does not perform a paid recognition request or Token verification')
  await click(button('验证已保存凭据'))
  assert.equal(tokenRequests, 1)
  assert.equal(status(), 'AccessKey 验证通过（已获取访问 Token）。')

  await selectOption('cloudProvider', 'dashscope')
  assert.equal(button('验证 API Key').disabled, true)
  assert.match(document.body.textContent, /请先保存当前云端服务设置后再验证/)
  assert.equal(document.querySelector('input[type="checkbox"]').checked, false)
  await selectOption('recognitionStrategy', 'local-only')
  await input('dashscopeApiKey', 'sk-dashscope-ui-secret')
  await click(button('保存识别设置'))
  assert.equal(settings.getPublic().cloudDisclosureAccepted, false)
  assert.equal(settings.freeze().provider, 'local')
  assert.equal(button('验证 API Key').disabled, false)
  await selectOption('recognitionStrategy', 'cloud-primary')
  await click(button('保存识别设置'))
  assert.match(status(), /确认音频上传说明/)
  assert.equal(settings.freeze().provider, 'local')
  await click(document.querySelector('input[type="checkbox"]'))
  await click(button('保存识别设置'))
  assert.equal(settings.freeze().provider, 'dashscope')
  await selectOption('cloudProvider', 'nls')
  assert.equal(document.querySelector('input[type="checkbox"]').checked, false)
  await click(document.querySelector('input[type="checkbox"]'))
  await click(button('保存识别设置'))

  const revBeforeActive = settings.getPublic().revision
  active = true; await render()
  assert.equal([...document.querySelectorAll('input,select,button')].every(element => element.disabled), true)
  await click(button('保存识别设置'))
  assert.equal(settings.getPublic().revision, revBeforeActive)
  active = false; await render()
  await click(button('清除凭据'))
  assert.equal(settings.getPublic().credential.present, false)
  assert.equal(button('验证已保存凭据').disabled, true)

  settings.close()
  fs.writeFileSync(path.join(directory, 'settings.json'), '{broken')
  settings = new RecognitionSettings({ directory, isActive: () => active })
  await act(async () => root.render(React.createElement(RecognitionSettingsPane, { shell, active, key: 'recovery' })))
  assert.match(document.querySelector('[role="alert"]').textContent, /识别设置损坏/)
  assert.throws(() => settings.freeze(), { code: 'NLS_SETTINGS_UNAVAILABLE' })
  await input('dashscopeApiKey', 'recovery-fixture')
  await click(button('保存识别设置'))
  assert.equal(settings.getPublic().dashscopeCredential.present, true)
  assert.equal(settings.getPublic().credential.present, false)
  assert.equal(settings.freeze().strategy, 'local-only')
  assert.equal(document.querySelector('[role="alert"]'), null)
})
