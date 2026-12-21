'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')

const root = path.resolve(__dirname, '..', '..')

function read (relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8')
}

test('settings expose separate core and optional refinement resource controls without resource internals', () => {
  const html = read('src/settings/settings-view.tsx')
  const paneStart = html.indexOf('data-pane="resources"')
  const paneEnd = html.indexOf('data-pane="about"', paneStart)
  const pane = html.slice(paneStart, paneEnd)

  assert.ok(paneStart >= 0)
  assert.match(html, /\['resources', '模型资源'\]/)
  const coreCopy = html.slice(html.indexOf('const CORE_RESOURCE_COPY'), html.indexOf('] as const', html.indexOf('const CORE_RESOURCE_COPY')))
  const refinementCopy = html.slice(html.indexOf('const REFINEMENT_RESOURCE_COPY'), html.indexOf('] as const', html.indexOf('const REFINEMENT_RESOURCE_COPY')))
  assert.deepEqual(
    [...coreCopy.matchAll(/\['([^']+)', '[^']+', '[^']+'\]/g)].map((match) => match[1]),
    ['x-asr-160ms', 'silero-vad']
  )
  assert.deepEqual(
    [...refinementCopy.matchAll(/\['([^']+)', '[^']+', '[^']+'\]/g)].map((match) => match[1]),
    ['x-asr-offline']
  )
  assert.equal((pane.match(/id="modelInstallButton"/g) || []).length, 1)
  assert.equal((pane.match(/id="refinementInstallButton"/g) || []).length, 1)
  assert.equal((pane.match(/id="refinementCancelButton"/g) || []).length, 1)
  assert.equal((pane.match(/id="refinementPreferenceToggle"/g) || []).length, 1)
  assert.match(pane, /字幕必需模型/)
  assert.match(coreCopy, /字幕识别模型/)
  assert.match(coreCopy, /低占用中英双语实时识别/)
  assert.match(pane, /精修模型/)
  assert.match(pane, /下一次会话生效/)
  assert.match(pane, /本地模型仅用于离线字幕识别/)
  assert.doesNotMatch(pane.replace(/<input id="refinementPreferenceToggle"[^>]*>/, ''), /<(?:input|textarea|select)\b/i)
  assert.doesNotMatch(pane, /https?:\/\//i)
})

test('MVP settings do not advertise the deferred translation capability', () => {
  const html = read('src/settings/settings-view.tsx')
  const script = html

  assert.doesNotMatch(html, /显示双语译文|data-toggle="bilingual"/)
  assert.doesNotMatch(script, /setToggle\('bilingual'|next\.bilingual|data-toggle/)
  assert.match(html, /本地模型仅用于离线字幕识别/)
})

test('SEM-F23/J18: settings production entry mounts a React TypeScript view on an opaque Mica fallback', () => {
  const html = read('src/settings/settings.html')
  const entry = read('src/settings/entry.tsx')
  const view = read('src/settings/settings-view.tsx')
  const styles = read('src/settings/settings.css')
  const tokens = read('src/ui/shared/tokens.css')
  const main = read('src/main.js')

  assert.match(html, /id="root"/)
  assert.match(html, /src="\.\/entry\.tsx"/)
  assert.match(entry, /createRoot\(root\)\.render\(<SettingsView \/>\)/)
  assert.match(view, /useState<Dict \| null>/)
  assert.match(view, /onClick=\{\(\) => void install\('core'\)\}/)
  assert.doesNotMatch(view, /settings-markup|dangerouslySetInnerHTML=\{\{ __html: template\.innerHTML/)
  assert.match(main, /const M3_LIGHT_SURFACE = '#F8FAFD'/)
  assert.match(main, /const M3_DARK_SURFACE = '#131314'/)
  assert.match(main, /function openSettingsWindow[\s\S]*backgroundMaterial: 'none'[\s\S]*backgroundColor: resolveM3WindowBackgroundColor\(\)/)
  assert.match(main, /function openHistoryWindow[\s\S]*backgroundMaterial: 'none'[\s\S]*backgroundColor: resolveM3WindowBackgroundColor\(\)/)
  assert.doesNotMatch(main, /function openAgentWindow/)
  assert.match(tokens, /--md-surface:\s*#131314/)
  assert.match(tokens, /--md-surface:\s*#F8FAFD/)
  assert.match(tokens, /--surface-settings:\s*var\(--md-surface\)/)
  assert.doesNotMatch(styles, /backdrop-filter|backgroundMaterial:'acrylic'/)
})

test('settings preload grants only fixed model actions and a boolean-only refinement preference', () => {
  const preload = read('src/preload/settings.js')

  assert.match(preload, /getModelStatus: \(\) => ipcRenderer\.invoke\(CHANNELS\.MODEL_STATUS_GET\)/)
  assert.match(preload, /installModelResources: \(\) => ipcRenderer\.invoke\(CHANNELS\.MODEL_INSTALL\)/)
  assert.match(preload, /installRefinementModel: \(\) => ipcRenderer\.invoke\(CHANNELS\.MODEL_INSTALL_REFINEMENT\)/)
  assert.match(preload, /cancelModelInstall: \(\) => ipcRenderer\.invoke\(CHANNELS\.MODEL_CANCEL_INSTALL\)/)
  assert.match(preload, /setRefinementPreference: \(enabled\) => ipcRenderer\.invoke\(CHANNELS\.REFINEMENT_PREFERENCE_SET, enabled === true\)/)
  assert.match(preload, /onModelStatus: \(callback\) => subscribe\(CHANNELS\.MODEL_STATUS_CHANGED, callback\)/)
  assert.match(preload, /onNavigate: subscribeToNavigation/)
  assert.match(preload, /ipcRenderer\.on\(CHANNELS\.SETTINGS_NAVIGATE,/)
  assert.doesNotMatch(preload, /MODEL_INSTALL\s*,/)
  assert.doesNotMatch(preload, /MODEL_INSTALL_REFINEMENT\s*,/)
  assert.doesNotMatch(preload, /MODEL_CANCEL_INSTALL\s*,/)
  assert.doesNotMatch(preload, /downloadUrl|sha256|filePath|archive|extract/i)
})

test('resource renderer follows the public state contract and keeps errors path-safe', () => {
  const script = read('src/settings/settings-view.tsx')

  assert.match(script, /\['missing', 'downloading', 'verifying', 'ready', 'error'\]/)
  assert.match(script, /\['downloading', 'verifying'\]\.includes\(core\.state\)/)
  assert.match(script, /runtime\?\.sessionId != null/)
  assert.match(script, /shell\.installRefinementModel\(\)/)
  assert.match(script, /shell\.cancelModelInstall\(\)/)
  assert.match(script, /shell\.setRefinementPreference\(enabled\)/)
  assert.match(script, /models\?\.core \?\? fallbackGroup\(\)/)
  assert.match(script, /models\?\.refinement \?\? fallbackGroup\(\)/)
  assert.match(script, /kind === 'refinement' && group\.downloadedBytes > 0/)
  assert.match(script, /sessionActive \|\| anyBusy/)
  assert.match(script, /shell\.installModelResources\(\)/)
  assert.match(script, /shell\.onNavigate/)
  assert.match(script, /safeModelErrorMessage\(group\.error\)/)
  assert.doesNotMatch(script, /(?:next|modelStatus)\.error\.message/)
})

test('toolbar forwards the model-manager next action without running a runtime command', () => {
  const toolbar = read('src/toolbar/toolbar.ts')

  assert.match(toolbar, /'open-model-manager': \(\) => bridge\.action\('open-model-manager'\)/)
  assert.doesNotMatch(toolbar, /runCommand\('open-model-manager'\)/)
})

test('toolbar accepts the first live runtime snapshot independently of preview fixture revision', () => {
  const toolbar = read('src/toolbar/toolbar.ts')

  assert.match(toolbar, /let runtimeSnapshotAccepted = false/)
  assert.match(toolbar,
    /if \(runtimeSnapshotAccepted && snapshot && next\.revision < snapshot\.revision\) return/)
  assert.match(toolbar, /runtimeSnapshotAccepted = true\s+snapshot = next/)
})
