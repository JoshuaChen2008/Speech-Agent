'use strict'

require('./dom-bootstrap')

const assert = require('node:assert/strict')
const path = require('node:path')
const test = require('node:test')
const React = require('react')
const { act } = React
const { createRoot } = require('react-dom/client')
const { JSDOM } = require('jsdom')
const { loadRendererModule } = require('./load-renderer-module')

const root = path.resolve(__dirname, '..', '..')

async function flush () {
  await act(async () => {
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
  })
}

function setInputValue (input, value) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  setter.call(input, value)
  input.dispatchEvent(new window.Event('input', { bubbles: true }))
}

test('Phase 3 McpSettingsPane renders status/tools, validates & saves port, toggles service, copies config/token without leaking plaintext, and rotates token', async (t) => {
  const { McpSettingsPane } = await loadRendererModule(path.join(root, 'src', 'settings', 'mcp-settings-pane.tsx'))
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://settings.test/' })
  const keys = ['window', 'document', 'HTMLElement', 'Event', 'MouseEvent']
  const previous = Object.fromEntries(keys.map((key) => [key, global[key]]))
  Object.assign(global, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent
  })
  global.IS_REACT_ACT_ENVIRONMENT = true
  t.after(async () => {
    await act(async () => reactRoot.unmount())
    dom.window.close()
    for (const [key, value] of Object.entries(previous)) value === undefined ? delete global[key] : (global[key] = value)
    delete global.IS_REACT_ACT_ENVIRONMENT
  })

  let state = {
    enabled: false,
    running: false,
    port: 47890,
    url: 'http://127.0.0.1:47890/mcp',
    hasToken: true,
    maskedToken: 'sa_mcp_****9f2a',
    lastError: null,
    tools: [
      { name: 'list_sessions', summary: '列出实时与历史会话目录。' },
      { name: 'read_session', summary: '智能读取纪要或分页字幕正文。' }
    ]
  }
  const calls = { update: [], rotate: 0, copyToken: 0, copyConfig: 0 }

  const shell = {
    getMcpState: async () => ({ ok: true, value: structuredClone(state) }),
    updateMcpConfig: async (patch) => {
      calls.update.push(structuredClone(patch))
      state = {
        ...state,
        ...patch,
        url: `http://127.0.0.1:${patch.port ?? state.port}/mcp`,
        running: patch.enabled !== undefined ? patch.enabled : state.enabled
      }
      return { ok: true, value: structuredClone(state) }
    },
    rotateMcpToken: async () => {
      calls.rotate += 1
      state = { ...state, maskedToken: 'sa_mcp_****b7c1' }
      return { ok: true, value: structuredClone(state) }
    },
    copyMcpToken: async () => {
      calls.copyToken += 1
      return { ok: true, value: { copied: true } }
    },
    copyMcpClientConfig: async () => {
      calls.copyConfig += 1
      return { ok: true, value: { copied: true } }
    }
  }

  const reactRoot = createRoot(document.getElementById('root'))
  await act(async () => reactRoot.render(React.createElement(McpSettingsPane, { shell })))
  await flush()

  // Initial disabled state & masked token + read-only 2-tool cards
  assert.equal(document.getElementById('mcpEnabledToggle').checked, false)
  assert.equal(document.getElementById('mcpStatusBadge').textContent, '已停用')
  assert.equal(document.getElementById('mcpMaskedToken').textContent, 'sa_mcp_****9f2a')
  assert.ok(document.querySelector('[data-mcp-tool="list_sessions"]'))
  assert.ok(document.querySelector('[data-mcp-tool="read_session"]'))

  // Toggle enabled on
  await act(async () => document.getElementById('mcpEnabledToggle').click())
  await flush()
  assert.deepEqual(calls.update[0], { enabled: true })
  assert.equal(document.getElementById('mcpEnabledToggle').checked, true)
  assert.match(document.getElementById('mcpStatusBadge').textContent, /运行中 · http:\/\/127\.0\.0\.1:47890\/mcp/)

  // Invalid port blocked locally without IPC call
  await act(async () => {
    setInputValue(document.getElementById('mcpPortInput'), '80')
    document.querySelector('form.mcp-port-row').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  })
  await flush()
  assert.equal(calls.update.length, 1)
  assert.match(document.getElementById('mcpErrorAlert').textContent, /1024–65535/)

  // Valid port submits cleanly and restarts running URL
  await act(async () => {
    setInputValue(document.getElementById('mcpPortInput'), '48123')
    document.querySelector('form.mcp-port-row').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  })
  await flush()
  assert.deepEqual(calls.update[1], { port: 48123 })
  assert.match(document.getElementById('mcpStatusBadge').textContent, /48123/)

  // Clipboard copy actions
  await act(async () => document.getElementById('mcpCopyTokenBtn').click())
  await flush()
  assert.equal(calls.copyToken, 1)
  assert.match(document.getElementById('mcpActionNotice').textContent, /剪贴板/)

  await act(async () => document.getElementById('mcpCopyConfigBtn').click())
  await flush()
  assert.equal(calls.copyConfig, 1)

  // Token rotation asks confirmation before executing
  await act(async () => document.getElementById('mcpRotateTokenBtn').click())
  await flush()
  assert.equal(calls.rotate, 0)
  await act(async () => document.getElementById('mcpRotateConfirmBtn').click())
  await flush()
  assert.equal(calls.rotate, 1)
  assert.equal(document.getElementById('mcpMaskedToken').textContent, 'sa_mcp_****b7c1')
})
