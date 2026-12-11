'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..')
const LANE_DIRECTORIES = Object.freeze({
  core: Object.freeze(['contracts', 'main', 'runtime', 'storage', 'ui']),
  integration: Object.freeze(['integration']),
  evidence: Object.freeze(['gate-0b', 'gate-0c', 'validation'])
})
// These files exercise visible Windows focus or native keyboard delivery.
const DESKTOP_INTEGRATION_TESTS = Object.freeze([
  'test/integration/agent-redesign-j25-formal-settings-journey.test.js',
  'test/integration/toolbar-layout-recovery-journey.test.js'
])
const TEST_ARGS = Object.freeze(['--test', '--experimental-test-isolation=none'])

function selectFiles (files, root = ROOT) {
  if (!files.length) throw new Error('Specify at least one test file; use npm test for the full suite.')
  const allowed = Object.values(LANE_DIRECTORIES).flat()
  const selected = files.map((file) => {
    const absolute = path.resolve(root, file)
    const relative = path.relative(root, absolute).replaceAll('\\', '/')
    if (!relative.startsWith('test/') || !allowed.includes(relative.split('/')[1]) ||
        !relative.endsWith('.test.js') || !fs.statSync(absolute).isFile()) {
      throw new Error('Select existing .test.js files inside the declared test lanes.')
    }
    // A symlink must not turn an allowed test path into an outside file.
    if (fs.realpathSync(absolute) !== path.join(fs.realpathSync(root), ...relative.split('/'))) {
      throw new Error('Symlinked test paths are not supported.')
    }
    return relative
  })
  return [...new Set(selected)]
}

function laneFiles (lane, root = ROOT) {
  return selectFiles(LANE_DIRECTORIES[lane].flatMap((directory) => {
    const base = path.join(root, 'test', directory)
    return fs.readdirSync(base, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.test.js'))
      .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
  }).sort(), root)
}

function integrationFiles (mode, root = ROOT) {
  const all = laneFiles('integration', root)
  const desktop = selectFiles(DESKTOP_INTEGRATION_TESTS, root)
  return mode === 'desktop' ? desktop : all.filter(file => !desktop.includes(file))
}

function runFiles (files, { root = ROOT, stdio = 'inherit', headless } = {}) {
  const env = { ...process.env }
  if (headless === true) env.SPEECH_AGENT_HEADLESS_TEST = '1'
  if (headless === false) delete env.SPEECH_AGENT_HEADLESS_TEST
  const result = spawnSync(process.execPath, [...TEST_ARGS, ...selectFiles(files, root)], {
    cwd: root,
    env,
    stdio,
    windowsHide: true
  })
  if (result.error) throw result.error
  return result.status === null ? 1 : result.status
}

function runSuite (mode, options = {}) {
  const silent = () => runFiles(integrationFiles('silent', options.root), { ...options, headless: true })
  const desktop = () => runFiles(integrationFiles('desktop', options.root), { ...options, headless: false })
  if (mode === 'integration') return silent()
  if (mode === 'desktop') return desktop()

  const core = runFiles(laneFiles('core', options.root), { ...options, headless: true })
  if (core !== 0) return core
  const integration = silent()
  if (integration !== 0) return integration
  if (mode === 'all') {
    const visible = desktop()
    if (visible !== 0) return visible
  }
  return runFiles(laneFiles('evidence', options.root), { ...options, headless: true })
}

function main (args) {
  if (args.length === 1 && ['all', 'silent', 'integration', 'desktop'].includes(args[0])) {
    return runSuite(args[0])
  }
  if (args[0] === 'focus') return runFiles(args.slice(1))
  throw new Error('Usage: run-test-lanes.js silent | integration | desktop | all | focus test/<lane>/<file>.test.js ...')
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

module.exports = { LANE_DIRECTORIES, DESKTOP_INTEGRATION_TESTS, TEST_ARGS, selectFiles, laneFiles, integrationFiles, runFiles, runSuite }
