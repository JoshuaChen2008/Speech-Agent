'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const { createRequire } = require('node:module')
const path = require('node:path')
const asar = require('@electron/asar')

const ROOT = path.resolve(__dirname, '..')
const DEFAULT_RELEASE_DIR = path.join(ROOT, '.artifacts', 'release-package')
const DEFAULT_PACKAGE_JSON = path.join(ROOT, 'package.json')
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const EMBEDDED_PDB_PATTERN = /[A-Za-z]:\\[^\x00\r\n]{1,260}\.pdb/i
const DEFAULT_MIN_INSTALLER_BYTES = 10 * 1024 * 1024
const DEFAULT_MIN_ZIP_BYTES = 10 * 1024 * 1024

const REQUIRED_MANIFEST_ENTRIES = Object.freeze([
  'caption/index.html',
  'toolbar/index.html',
  'settings/settings.html',
  'history/index.html'
])

const REQUIRED_ASAR_FILES = Object.freeze([
  'package.json',
  'src/main.js',
  'src/config.js',
  'src/preload/caption.js',
  'src/preload/toolbar.js',
  'src/preload/settings.js',
  'src/preload/history.js',
  'src/preload/shared.js',
  'src/preload/toolbar-layout-diagnostic.js',
  'src/renderer-dist/manifest.json',
  'src/renderer-dist/caption/index.html',
  'src/renderer-dist/toolbar/index.html',
  'src/renderer-dist/settings/settings.html',
  'src/renderer-dist/history/index.html',
  'src/ui/shared/caption-reducer.js',
  'src/runtime/audio-host/host.html',
  'src/runtime/audio-host/host.js',
  'src/runtime/audio-host/preload.js',
  'src/runtime/wasapi-audio/utility.js',
  'src/runtime/realtime-worker/realtime-worker.js',
  'src/runtime/refine-worker/refine-worker.js',
  'src/runtime/storage-worker/storage-worker.js'
])

const REQUIRED_UNPACKED_FILES = Object.freeze([
  'src/native/caption-input/caption_input_native.node',
  'src/native/wasapi-audio/wasapi_audio_native.node',
  'src/assets/icons/app-icon.ico',
  'src/assets/icons/tray-idle.ico',
  'src/assets/icons/tray-live.ico',
  'node_modules/sherpa-onnx-win-x64/sherpa-onnx.node',
  'node_modules/sherpa-onnx-win-x64/sherpa-onnx-c-api.dll',
  'node_modules/sherpa-onnx-win-x64/sherpa-onnx-cxx-api.dll',
  'node_modules/sherpa-onnx-win-x64/onnxruntime.dll',
  'node_modules/sherpa-onnx-win-x64/onnxruntime_providers_shared.dll'
])

const PRIVATE_NATIVE_ADDONS = Object.freeze([
  'src/native/caption-input/caption_input_native.node',
  'src/native/wasapi-audio/wasapi_audio_native.node'
])

const REQUIRED_NATIVE_EXPORTS = Object.freeze([
  {
    relativePath: 'src/native/caption-input/caption_input_native.node',
    functions: ['attach', 'isAttached', 'detach']
  },
  {
    relativePath: 'src/native/wasapi-audio/wasapi_audio_native.node',
    functions: ['enumerateDevices', 'startCapture', 'readCapture', 'stopCapture']
  },
  {
    relativePath: 'node_modules/sherpa-onnx-win-x64/sherpa-onnx.node',
    functions: ['createOnlineRecognizer', 'createOnlineStream']
  }
])

const FORBIDDEN_ASAR_PREFIXES = Object.freeze([
  'models/',
  '.artifacts/',
  '成品软件/',
  'test/',
  'native/',
  'scripts/',
  '.github/',
  'src/caption/',
  'src/toolbar/',
  'src/settings/',
  'src/history/',
  'src/ui/preview/',
  'src/native/memory-file/',
  'node_modules/react/',
  'node_modules/react-dom/',
  'node_modules/scheduler/'
])

const FORBIDDEN_ASAR_EXACT = Object.freeze([
  'src/ui/shared/fixtures.generated.js'
])

const FORBIDDEN_ASAR_EXTENSIONS = Object.freeze([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.map',
  '.pdb',
  '.sqlite',
  '.sqlite3',
  '.db',
  '.wav',
  '.pcm',
  '.log'
])

function loadElectronFuses () {
  try {
    return require('@electron/fuses')
  } catch {
    const builderRequire = createRequire(require.resolve('electron-builder/package.json'))
    return builderRequire('@electron/fuses')
  }
}

async function verifyElectronFuses (exePath) {
  const { getCurrentFuseWire, FuseV1Options } = loadElectronFuses()
  const wire = await getCurrentFuseWire(exePath)
  if (!wire || wire.version !== '1') {
    throw new Error(`Unexpected Electron fuse wire version on ${path.basename(exePath)}`)
  }
  const DISABLED = 48
  const ENABLED = 49
  const expected = [
    ['RunAsNode', FuseV1Options.RunAsNode, DISABLED],
    ['EnableNodeOptionsEnvironmentVariable', FuseV1Options.EnableNodeOptionsEnvironmentVariable, DISABLED],
    ['EnableNodeCliInspectArguments', FuseV1Options.EnableNodeCliInspectArguments, DISABLED],
    ['EnableEmbeddedAsarIntegrityValidation', FuseV1Options.EnableEmbeddedAsarIntegrityValidation, ENABLED],
    ['OnlyLoadAppFromAsar', FuseV1Options.OnlyLoadAppFromAsar, ENABLED]
  ]
  for (const [label, index, want] of expected) {
    if (wire[String(index)] !== want) {
      throw new Error(`Electron fuse mismatch for ${label}: expected ${want}, got ${wire[String(index)]}`)
    }
  }
  return wire
}

function collectAsarEntries (asarPath) {
  if (typeof asar.uncache === 'function') asar.uncache(asarPath)
  const raw = asar.getRawHeader(asarPath)
  const files = new Map()
  const walk = (node, prefix) => {
    if (!node || typeof node !== 'object' || !node.files) return
    for (const [name, child] of Object.entries(node.files)) {
      const rel = prefix ? `${prefix}/${name}` : name
      if (child && typeof child === 'object' && child.files) {
        walk(child, rel)
      } else {
        files.set(rel, {
          size: Number(child?.size || 0),
          unpacked: child?.unpacked === true
        })
      }
    }
  }
  walk(raw.header, '')
  return files
}

function extractAsarFile (asarPath, posixRelPath) {
  const nativeRelPath = posixRelPath.split('/').join(path.sep)
  return asar.extractFile(asarPath, nativeRelPath)
}

function isForbiddenAsarPath (relPath) {
  if (FORBIDDEN_ASAR_EXACT.includes(relPath)) return true
  if (FORBIDDEN_ASAR_PREFIXES.some((prefix) => relPath.startsWith(prefix))) return true
  const base = path.posix.basename(relPath).toLowerCase()
  if (base === '.env' || base.startsWith('.env.')) return true
  const lower = relPath.toLowerCase()
  if (lower.endsWith('.node') && !REQUIRED_UNPACKED_FILES.includes(relPath)) return true
  return FORBIDDEN_ASAR_EXTENSIONS.some((ext) => lower.endsWith(ext))
}

function assertMagicHeader (filePath, expectedBytes, label) {
  const fd = fs.openSync(filePath, 'r')
  const header = Buffer.alloc(expectedBytes.length)
  try {
    const read = fs.readSync(fd, header, 0, expectedBytes.length, 0)
    if (read < expectedBytes.length || !header.equals(expectedBytes)) {
      throw new Error(`Invalid binary header for ${label}: ${path.basename(filePath)}`)
    }
  } finally {
    fs.closeSync(fd)
  }
}

function sha256File (filePath) {
  const hash = crypto.createHash('sha256')
  const fd = fs.openSync(filePath, 'r')
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  try {
    let bytesRead = 0
    while ((bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead))
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

function assertFileSize (filePath, minBytes, label) {
  const stat = fs.statSync(filePath, { throwIfNoEntry: false })
  if (!stat?.isFile()) {
    throw new Error(`Missing required release artifact (${label}): ${path.basename(filePath)}`)
  }
  if (stat.size < minBytes) {
    throw new Error(`Release artifact (${label}) is too small (${stat.size} bytes < ${minBytes} bytes)`)
  }
  return stat.size
}

async function verifyReleasePackage ({
  releaseDir = DEFAULT_RELEASE_DIR,
  packageJsonPath = DEFAULT_PACKAGE_JSON,
  expectedVersion = null,
  writeChecksums = false,
  checksumsFile = null,
  minInstallerBytes = DEFAULT_MIN_INSTALLER_BYTES,
  minZipBytes = DEFAULT_MIN_ZIP_BYTES,
  platform = process.platform,
  loadAddon = (targetPath) => require(targetPath),
  checkFuses = verifyElectronFuses
} = {}) {
  const rootPkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'))
  const version = expectedVersion || rootPkg.version
  if (typeof version !== 'string' || !SEMVER_PATTERN.test(version)) {
    throw new Error(`Invalid release version: ${String(version)}`)
  }
  if (rootPkg.version !== version) {
    throw new Error(`Version mismatch: expected ${version}, but package.json has ${rootPkg.version}`)
  }

  const installerName = `Live-Subtitle-${version}-x64.exe`
  const zipName = `Live-Subtitle-${version}-x64.zip`
  const installerPath = path.join(releaseDir, installerName)
  const zipPath = path.join(releaseDir, zipName)
  const unpackedDir = path.join(releaseDir, 'win-unpacked')
  const exePath = path.join(unpackedDir, 'LiveSubtitle.exe')
  const asarPath = path.join(unpackedDir, 'resources', 'app.asar')
  const asarUnpackedDir = path.join(unpackedDir, 'resources', 'app.asar.unpacked')

  const installerBytes = assertFileSize(installerPath, minInstallerBytes, 'NSIS installer')
  const zipBytes = assertFileSize(zipPath, minZipBytes, 'portable ZIP')
  assertFileSize(exePath, 1, 'packaged executable')
  const asarBytes = assertFileSize(asarPath, 1, 'app.asar')

  const PE_MAGIC = Buffer.from([0x4d, 0x5a])
  const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04])
  assertMagicHeader(installerPath, PE_MAGIC, 'NSIS installer')
  assertMagicHeader(exePath, PE_MAGIC, 'packaged executable')
  assertMagicHeader(zipPath, ZIP_MAGIC, 'portable ZIP')

  if (!fs.statSync(asarUnpackedDir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('Missing app.asar.unpacked directory')
  }

  await checkFuses(exePath)

  const asarEntries = collectAsarEntries(asarPath)
  const missingAsarFiles = REQUIRED_ASAR_FILES.filter((rel) => {
    const entry = asarEntries.get(rel)
    return !entry || entry.unpacked || entry.size <= 0
  })
  if (missingAsarFiles.length > 0) {
    throw new Error(`Missing required packed files in app.asar: ${missingAsarFiles.join(', ')}`)
  }

  const forbiddenHits = []
  for (const rel of asarEntries.keys()) {
    if (isForbiddenAsarPath(rel)) forbiddenHits.push(rel)
  }
  if (forbiddenHits.length > 0) {
    throw new Error(`Forbidden files leaked into app.asar: ${forbiddenHits.slice(0, 10).join(', ')}`)
  }

  const packagedPkg = JSON.parse(extractAsarFile(asarPath, 'package.json').toString('utf8'))
  if (packagedPkg.name !== rootPkg.name || packagedPkg.version !== version || packagedPkg.main !== rootPkg.main) {
    throw new Error(
      `Packaged package.json mismatch: got name=${packagedPkg.name}, version=${packagedPkg.version}, main=${packagedPkg.main}`
    )
  }

  const manifest = JSON.parse(extractAsarFile(asarPath, 'src/renderer-dist/manifest.json').toString('utf8'))
  const missingManifestEntries = REQUIRED_MANIFEST_ENTRIES.filter((key) => !manifest[key]?.file)
  if (missingManifestEntries.length > 0) {
    throw new Error(`Renderer manifest missing required entries: ${missingManifestEntries.join(', ')}`)
  }
  const missingManifestAssets = []
  for (const entry of Object.values(manifest)) {
    const refs = [entry?.file, ...(entry?.css || []), ...(entry?.assets || [])].filter(Boolean)
    for (const ref of refs) {
      const normalized = `src/renderer-dist/${String(ref).replace(/^\/+/, '')}`
      const assetEntry = asarEntries.get(normalized)
      if (!assetEntry || assetEntry.unpacked || assetEntry.size <= 0) {
        missingManifestAssets.push(normalized)
      }
    }
  }
  if (missingManifestAssets.length > 0) {
    throw new Error(`Renderer manifest assets missing from app.asar: ${missingManifestAssets.join(', ')}`)
  }

  for (const rel of REQUIRED_UNPACKED_FILES) {
    const headerEntry = asarEntries.get(rel)
    if (!headerEntry || !headerEntry.unpacked) {
      throw new Error(`File must be marked unpacked in app.asar header: ${rel}`)
    }
    const diskPath = path.join(asarUnpackedDir, ...rel.split('/'))
    assertFileSize(diskPath, 1, `unpacked ${rel}`)
  }

  for (const rel of PRIVATE_NATIVE_ADDONS) {
    const diskPath = path.join(asarUnpackedDir, ...rel.split('/'))
    const binaryText = fs.readFileSync(diskPath).toString('latin1')
    if (EMBEDDED_PDB_PATTERN.test(binaryText)) {
      throw new Error(`Embedded local .pdb path detected in ${rel}`)
    }
  }

  if (platform === 'win32') {
    for (const spec of REQUIRED_NATIVE_EXPORTS) {
      const diskPath = path.join(asarUnpackedDir, ...spec.relativePath.split('/'))
      const addon = loadAddon(diskPath)
      if (!addon || (typeof addon !== 'object' && typeof addon !== 'function')) {
        throw new Error(`Native addon returned invalid export object: ${spec.relativePath}`)
      }
      const missingExports = spec.functions.filter((fn) => typeof addon[fn] !== 'function')
      if (missingExports.length > 0) {
        throw new Error(`Native addon ${spec.relativePath} missing exports: ${missingExports.join(', ')}`)
      }
    }
  }

  const deliverables = [installerPath, zipPath].sort((a, b) =>
    path.basename(a).localeCompare(path.basename(b), 'en')
  )
  const checksums = deliverables.map((filePath) => ({
    file: path.basename(filePath),
    sha256: sha256File(filePath)
  }))

  let writtenChecksumsPath = null
  if (writeChecksums) {
    writtenChecksumsPath = checksumsFile || path.join(releaseDir, 'SHA256SUMS.txt')
    const lines = checksums.map(({ sha256, file }) => `${sha256}  ${file}\n`).join('')
    fs.writeFileSync(writtenChecksumsPath, Buffer.from(lines, 'utf8'))
  }

  return {
    version,
    asarEntryCount: asarEntries.size,
    asarBytes,
    installerName,
    installerBytes,
    zipName,
    zipBytes,
    checksums,
    checksumsPath: writtenChecksumsPath
  }
}

function requireOptionValue (argv, index, flag) {
  const value = argv[index]
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`Missing value for option: ${flag}`)
  }
  return value
}

function parseArgs (argv) {
  const options = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--release-dir') options.releaseDir = path.resolve(requireOptionValue(argv, ++i, arg))
    else if (arg === '--package-json') options.packageJsonPath = path.resolve(requireOptionValue(argv, ++i, arg))
    else if (arg === '--expected-version') options.expectedVersion = requireOptionValue(argv, ++i, arg)
    else if (arg === '--write-checksums') options.writeChecksums = true
    else if (arg === '--checksums-file') options.checksumsFile = path.resolve(requireOptionValue(argv, ++i, arg))
    else throw new Error(`Unknown option: ${arg}`)
  }
  return options
}

async function main () {
  const result = await verifyReleasePackage(parseArgs(process.argv.slice(2)))
  process.stdout.write(
    `Release package verified: v${result.version} ` +
    `(asar=${(result.asarBytes / 1024 / 1024).toFixed(2)} MiB, ${result.asarEntryCount} entries; ` +
    `${result.installerName}=${(result.installerBytes / 1024 / 1024).toFixed(2)} MiB; ` +
    `${result.zipName}=${(result.zipBytes / 1024 / 1024).toFixed(2)} MiB)` +
    (result.checksumsPath ? ` [checksums written: ${path.basename(result.checksumsPath)}]` : '') +
    '\n'
  )
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Release package verification failed: ${error.message}`)
    process.exitCode = 1
  })
}

module.exports = {
  REQUIRED_ASAR_FILES,
  REQUIRED_UNPACKED_FILES,
  REQUIRED_NATIVE_EXPORTS,
  collectAsarEntries,
  isForbiddenAsarPath,
  parseArgs,
  verifyElectronFuses,
  verifyReleasePackage
}
