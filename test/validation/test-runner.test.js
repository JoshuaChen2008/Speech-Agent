'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const test = require('node:test')
const { DESKTOP_INTEGRATION_TESTS, LANE_DIRECTORIES, selectFiles, runFiles, runSuite } = require('../../scripts/run-test-lanes')

function fixture (t, failingLane) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-lanes-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const directory of Object.values(LANE_DIRECTORIES).flat()) {
    fs.mkdirSync(path.join(root, 'test', directory), { recursive: true })
  }
  function writeTest (file, lane) {
    fs.writeFileSync(path.join(root, file), `
      const test = require('node:test')
      const fs = require('node:fs')
      test('runner child ${lane}', () => {
        fs.appendFileSync('executed.txt', '${lane}=' + (process.env.SPEECH_AGENT_HEADLESS_TEST ?? 'unset') + '\\n')
        ${lane === failingLane ? "throw new Error('deliberate runner failure')" : ''}
      })
    `)
  }
  for (const [lane, directories] of Object.entries(LANE_DIRECTORIES)) {
    writeTest(`test/${directories[0]}/behavior.test.js`, lane)
  }
  for (const file of DESKTOP_INTEGRATION_TESTS) writeTest(file, 'desktop')
  return root
}

test('SEM-T03/J9-CI explicit file selection rejects empty, unknown, outside and directory requests', (t) => {
  const root = fixture(t)
  assert.throws(() => selectFiles([], root), /at least one/)
  for (const file of ['test/contracts', '../outside.test.js', 'test/unknown/x.test.js',
    'test/contracts/missing.test.js', '--watch', 'test/**/*.test.js']) {
    assert.throws(() => selectFiles([file], root))
  }
  assert.deepEqual(selectFiles(['test/contracts/behavior.test.js', 'test/contracts/behavior.test.js'], root),
    ['test/contracts/behavior.test.js'])
  const cli = spawnSync(process.execPath, [path.resolve(__dirname, '../../scripts/run-test-lanes.js'), 'focus'],
    { encoding: 'utf8', windowsHide: true })
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /at least one/)
})

test('SEM-T03/J9-CI focused tests run once without unrelated lanes or renderer preparation', (t) => {
  const root = fixture(t)
  assert.equal(runFiles(['test/contracts/behavior.test.js', 'test/contracts/behavior.test.js'],
    { root, stdio: 'pipe', headless: true }), 0)
  assert.equal(fs.readFileSync(path.join(root, 'executed.txt'), 'utf8'), 'core=1\n')
})

test('SEM-T03/J9-CI each runner mode launches exactly its declared suites with the expected environment', (t) => {
  const desktop = 'desktop=unset\n'.repeat(DESKTOP_INTEGRATION_TESTS.length)
  const expected = {
    integration: 'integration=1\n',
    desktop,
    silent: 'core=1\nintegration=1\nevidence=1\n',
    all: 'core=1\nintegration=1\n' + desktop + 'evidence=1\n'
  }
  for (const [mode, executed] of Object.entries(expected)) {
    const root = fixture(t)
    assert.equal(runSuite(mode, { root, stdio: 'pipe' }), 0)
    assert.equal(fs.readFileSync(path.join(root, 'executed.txt'), 'utf8'), executed)
  }
})

test('SEM-T03/J9-CI runner stops before later suites when a child fails', (t) => {
  const root = fixture(t, 'integration')
  assert.equal(runSuite('all', { root, stdio: 'pipe' }), 1)
  assert.equal(fs.readFileSync(path.join(root, 'executed.txt'), 'utf8'), 'core=1\nintegration=1\n')
})
