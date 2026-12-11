'use strict'

const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const path = require('node:path')
const test = require('node:test')
const electron = require('electron')

test('SEM-F22/F23/J17/J18 Batch 3 hidden-HWND probe verifies DwmFlush pacing, DWMSBT_NONE, S1 Z-order and sizemove pause', { timeout: 25000 }, async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Win32-only DwmFlush, DWM backdrop, and HWND Z-order probe')
    return
  }
  const env = { ...process.env, SPEECH_AGENT_HEADLESS_TEST: '1' }
  delete env.ELECTRON_RUN_AS_NODE

  const result = await new Promise((resolve) => {
    execFile(
      electron,
      ['--disable-gpu', path.resolve(__dirname, '../../scripts/fixtures/b3-silent-probe-app.js')],
      { env, timeout: 20000, windowsHide: true },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })
    )
  })

  assert.equal(result.code, 0, result.stderr)
  const line = result.stdout.trim().split(/\r?\n/).filter(Boolean).pop()
  const payload = JSON.parse(line)
  assert.deepEqual(payload, {
    ok: true,
    dragTicks: 26,
    resizeTicks: 26,
    dragZeroBloat: true,
    resizeToolbarZeroBloat: true,
    backdropNoneCount: 3,
    s1ZOrderVerified: true,
    sizeMovePauseAndDestroyCleared: true
  })
})
