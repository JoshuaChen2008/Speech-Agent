'use strict'

const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { promisify } = require('node:util')
const electron = require('electron')

const run = promisify(execFile)
const fixture = path.resolve(__dirname, '../../scripts/fixtures/b4-silent-probe-app.js')

test('SEM-F22/F23/J17/J18/J25: hidden settings reuse and native overlay hit, Z-order and gesture checks', { timeout: 45000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-b4-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  const env = {
    ...process.env,
    SPEECH_AGENT_HEADLESS_TEST: '1',
    SPEECH_AGENT_ALLOW_HEADLESS_PREWARM: '1',
    SPEECH_AGENT_B4_FIXTURE_DATA: dir
  }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.LIVE_SUBTITLE_RENDERER_URL
  const options = { env, timeout: 40000, windowsHide: true }
  const preload = await run(process.execPath, [fixture, '--preload-count'], options)
  const { modules, yaml } = JSON.parse(preload.stdout)
  assert.ok(modules > 0 && modules <= 35)
  assert.equal(yaml, 0)

  let result
  try {
    result = await run(electron, ['--disable-gpu', '--user-data-dir=' + dir, fixture], options)
  } catch (error) {
    const diagnostic = String(error.stderr).split(/\r?\n/).find(line => line.includes('b4-silent-probe-failed'))
    assert.fail(diagnostic || 'B4 Electron probe did not exit successfully')
  }
  const output = result.stdout.trim().split(/\r?\n/).at(-1)
  const evidence = JSON.parse(output)
  assert.equal(evidence.status, 'pass')
  assert.equal(evidence.presentations, 0)
  assert.equal(evidence.actualForwardTrue, 0)
  assert.equal(evidence.quitDestroyedSettings, true)
  assert.equal(evidence.hiddenCloses, 3)
  assert.equal(evidence.closeCleanupVerified, true)
  assert.equal(evidence.coldPaneNavigated, true)
  assert.ok(evidence.firstOpenMs >= 0 && evidence.firstOpenMs < 15)
  if (process.platform === 'win32') {
    assert.equal(evidence.nativeOcclusion, true)
    assert.equal(evidence.restoreCalls, 1)
    assert.equal(evidence.electronTopmostMatches, true)
    assert.equal(evidence.independentSizeMove, true)
    assert.equal(evidence.gestures, 20)
    assert.equal(evidence.dragMoveStops, 0)
  }
  t.diagnostic(JSON.stringify({ preloadModules: modules, yamlModules: yaml, ...evidence }))
})
