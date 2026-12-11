'use strict'

const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const electron = require('electron')

function runFixture (t, mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-headless-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const env = { ...process.env, SPEECH_AGENT_HEADLESS_TEST: '1', SPEECH_AGENT_FIXTURE_DATA: dir, SPEECH_AGENT_FIXTURE_MODE: mode }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.LIVE_SUBTITLE_RENDERER_URL
  return new Promise(resolve => {
    execFile(electron, ['--disable-gpu', path.resolve(__dirname, '../../scripts/fixtures/headless-main-app.js')], {
      env,
      timeout: 20000,
      windowsHide: true
    }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }))
  })
}

test('SEM-T03/J9-CI production Electron loads five hidden windows and suppresses presentation requests', { timeout: 25000 }, async t => {
  const { code, stdout, stderr } = await runFixture(t, 'windows')
  assert.equal(code, 0, stderr)
  assert.match(stdout, /^five-hidden-windows$/m)
  assert.doesNotMatch(stderr, /headless-test|unexpected native modal/)
})

for (const [mode, diagnostic] of [
  ...(process.platform === 'win32' ? [['native-failure', 'overlay-startup-native-input-failed']] : []),
  ['load-failure', 'application-startup-failed'],
  ['blocked-dialog', 'native-dialog-blocked'],
  ['uncaught', 'uncaught-exception'],
  ['rejection', 'unhandled-rejection']
]) {
  test(`SEM-T03/F14/J9-CI Electron ${mode} exits nonzero with only a bounded diagnostic`, { timeout: 25000 }, async t => {
    const { code, stderr } = await runFixture(t, mode)
    assert.equal(code, 1, stderr)
    const diagnostics = stderr.split(/\r?\n/).filter(line => line.includes('"scope":"headless-test"'))
    assert.deepEqual(diagnostics.map(JSON.parse), [{ scope: 'headless-test', code: diagnostic }])
    assert.doesNotMatch(stderr, /SYNTHETIC_PRIVATE_ERROR|unexpected native modal|[A-Z]:[\\/]/i)
  })
}
