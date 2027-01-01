'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const asar = require('@electron/asar')

const {
  REQUIRED_ASAR_FILES,
  REQUIRED_UNPACKED_FILES,
  isForbiddenAsarPath,
  parseArgs,
  verifyReleasePackage
} = require('../../scripts/verify-release-package')

function writeFileTree (baseDir, relPath, content) {
  const target = path.join(baseDir, ...relPath.split('/'))
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
}

function makeFakeNativeLoader () {
  return (filePath) => {
    const normalized = filePath.replaceAll('\\', '/')
    if (normalized.endsWith('caption_input_native.node')) {
      const obj = {}
      Object.defineProperties(obj, {
        attach: { value: () => {} },
        isAttached: { value: () => false },
        detach: { value: () => {} }
      })
      return obj
    }
    if (normalized.endsWith('wasapi_audio_native.node')) {
      const obj = {}
      Object.defineProperties(obj, {
        enumerateDevices: { value: () => [] },
        startCapture: { value: () => 'id' },
        readCapture: { value: () => new Float32Array(0) },
        stopCapture: { value: () => {} }
      })
      return obj
    }
    if (normalized.endsWith('sherpa-onnx.node')) {
      return {
        createOnlineRecognizer: () => ({}),
        createOnlineStream: () => ({})
      }
    }
    throw new Error(`Unexpected addon load: ${normalized}`)
  }
}

async function createSyntheticRelease (t, {
  rootVersion = '0.2.0',
  packagedVersion = rootVersion,
  extraAsarFiles = {},
  omitAsarFiles = [],
  omitManifestAssets = false,
  omitUnpackedOnDisk = null,
  unpackedPattern = '{**/*.node,**/*.dll,**/*.ico}',
  wasapiAddonBytes = Buffer.from('CLEAN_NATIVE_ADDON_BYTES'),
  installerBytes = Buffer.concat([Buffer.from('MZ'), Buffer.from('NSIS_INSTALLER_PAYLOAD_BYTES')]),
  zipBytes = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('PORTABLE_ZIP_PAYLOAD_BYTES')])
} = {}) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-agent-release-verify-'))
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }))

  const rootPkgPath = path.join(workDir, 'package.json')
  fs.writeFileSync(rootPkgPath, JSON.stringify({
    name: 'live-subtitle-agent',
    version: rootVersion,
    main: 'src/main.js'
  }, null, 2))

  const stageDir = path.join(workDir, 'asar-stage')
  const manifest = {
    'caption/index.html': { file: 'assets/caption.js', css: ['assets/caption.css'] },
    'toolbar/index.html': { file: 'assets/toolbar.js' },
    'settings/settings.html': { file: 'assets/settings.js' },
    'history/index.html': { file: 'assets/history.js' }
  }

  for (const rel of REQUIRED_ASAR_FILES) {
    if (omitAsarFiles.includes(rel)) continue
    if (rel === 'package.json') {
      writeFileTree(stageDir, rel, JSON.stringify({
        name: 'live-subtitle-agent',
        version: packagedVersion,
        main: 'src/main.js'
      }))
    } else if (rel === 'src/renderer-dist/manifest.json') {
      writeFileTree(stageDir, rel, JSON.stringify(manifest))
    } else {
      writeFileTree(stageDir, rel, `// ${rel}\n`)
    }
  }

  if (!omitManifestAssets) {
    for (const asset of [
      'src/renderer-dist/assets/caption.js',
      'src/renderer-dist/assets/caption.css',
      'src/renderer-dist/assets/toolbar.js',
      'src/renderer-dist/assets/settings.js',
      'src/renderer-dist/assets/history.js'
    ]) {
      writeFileTree(stageDir, asset, `/* ${asset} */\n`)
    }
  }

  for (const rel of REQUIRED_UNPACKED_FILES) {
    const content = rel.endsWith('wasapi_audio_native.node')
      ? wasapiAddonBytes
      : Buffer.from(`unpacked:${rel}`)
    writeFileTree(stageDir, rel, content)
  }

  for (const [rel, content] of Object.entries(extraAsarFiles)) {
    writeFileTree(stageDir, rel, content)
  }

  const releaseDir = path.join(workDir, 'release-package')
  const resourcesDir = path.join(releaseDir, 'win-unpacked', 'resources')
  fs.mkdirSync(resourcesDir, { recursive: true })
  fs.writeFileSync(path.join(releaseDir, 'win-unpacked', 'LiveSubtitle.exe'), Buffer.from('MZ_FAKE_EXE'))
  fs.writeFileSync(path.join(releaseDir, `Live-Subtitle-${rootVersion}-x64.exe`), installerBytes)
  fs.writeFileSync(path.join(releaseDir, `Live-Subtitle-${rootVersion}-x64.zip`), zipBytes)

  await asar.createPackageWithOptions(stageDir, path.join(resourcesDir, 'app.asar'), {
    unpack: unpackedPattern
  })

  if (omitUnpackedOnDisk) {
    fs.rmSync(path.join(resourcesDir, 'app.asar.unpacked', ...omitUnpackedOnDisk.split('/')), { force: true })
  }

  return { workDir, rootPkgPath, releaseDir }
}

test('verifyReleasePackage passes valid packaged build and writes LF no-BOM SHA256SUMS.txt', async (t) => {
  const installerPayload = Buffer.concat([Buffer.from('MZ'), Buffer.from('VALID_NSIS_INSTALLER_PAYLOAD')])
  const zipPayload = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('VALID_PORTABLE_ZIP_PAYLOAD')])
  const { rootPkgPath, releaseDir } = await createSyntheticRelease(t, {
    rootVersion: '0.2.0',
    installerBytes: installerPayload,
    zipBytes: zipPayload
  })

  const result = await verifyReleasePackage({
    releaseDir,
    packageJsonPath: rootPkgPath,
    expectedVersion: '0.2.0',
    writeChecksums: true,
    minInstallerBytes: 8,
    minZipBytes: 8,
    platform: 'win32',
    loadAddon: makeFakeNativeLoader(),
    checkFuses: async () => ({ version: '1' })
  })

  assert.equal(result.version, '0.2.0')
  assert.equal(result.installerName, 'Live-Subtitle-0.2.0-x64.exe')
  assert.equal(result.zipName, 'Live-Subtitle-0.2.0-x64.zip')
  assert.equal(result.checksums.length, 2)

  const checksumBytes = fs.readFileSync(result.checksumsPath)
  const checksumText = checksumBytes.toString('utf8')
  assert.ok(!checksumText.startsWith('\uFEFF'), 'SHA256SUMS.txt must not have UTF-8 BOM')
  assert.ok(!checksumText.includes('\r'), 'SHA256SUMS.txt must use LF line endings for Linux sha256sum -c')

  const expectedExeHash = crypto.createHash('sha256').update(installerPayload).digest('hex')
  const expectedZipHash = crypto.createHash('sha256').update(zipPayload).digest('hex')
  assert.equal(
    checksumText,
    `${expectedExeHash}  Live-Subtitle-0.2.0-x64.exe\n${expectedZipHash}  Live-Subtitle-0.2.0-x64.zip\n`
  )
})

test('verifyReleasePackage rejects expectedVersion or packaged package.json version mismatch', async (t) => {
  const { rootPkgPath, releaseDir } = await createSyntheticRelease(t, {
    rootVersion: '0.2.0',
    packagedVersion: '0.1.9'
  })

  await assert.rejects(
    verifyReleasePackage({
      releaseDir,
      packageJsonPath: rootPkgPath,
      expectedVersion: '0.2.0',
      minInstallerBytes: 8,
      minZipBytes: 8,
      loadAddon: makeFakeNativeLoader(),
      checkFuses: async () => ({ version: '1' })
    }),
    /Packaged package\.json mismatch/
  )

  await assert.rejects(
    verifyReleasePackage({
      releaseDir,
      packageJsonPath: rootPkgPath,
      expectedVersion: '0.3.0',
      minInstallerBytes: 8,
      minZipBytes: 8,
      loadAddon: makeFakeNativeLoader(),
      checkFuses: async () => ({ version: '1' })
    }),
    /Version mismatch/
  )
})

test('verifyReleasePackage rejects missing renderer manifest assets', async (t) => {
  const { rootPkgPath, releaseDir } = await createSyntheticRelease(t, {
    omitManifestAssets: true
  })

  await assert.rejects(
    verifyReleasePackage({
      releaseDir,
      packageJsonPath: rootPkgPath,
      minInstallerBytes: 8,
      minZipBytes: 8,
      loadAddon: makeFakeNativeLoader(),
      checkFuses: async () => ({ version: '1' })
    }),
    /Renderer manifest assets missing/
  )
})

test('verifyReleasePackage rejects forbidden leaked files in app.asar', async (t) => {
  for (const leakedPath of [
    'src/native/memory-file/memory_file_native.node',
    'node_modules/unapproved-addon/native.node',
    'node_modules/react/index.js',
    'node_modules/scheduler/index.js',
    'node_modules/zod/index.ts',
    'src/ui/shared/fixtures.generated.js',
    'models/vad.onnx',
    '.env.local'
  ]) {
    assert.equal(isForbiddenAsarPath(leakedPath), true, `${leakedPath} must be forbidden`)
  }
  assert.equal(isForbiddenAsarPath('src/native/wasapi-audio/wasapi_audio_native.node'), false)

  const { rootPkgPath, releaseDir } = await createSyntheticRelease(t, {
    extraAsarFiles: { 'src/settings/settings-view.tsx': 'export const x = 1\n' }
  })

  await assert.rejects(
    verifyReleasePackage({
      releaseDir,
      packageJsonPath: rootPkgPath,
      minInstallerBytes: 8,
      minZipBytes: 8,
      loadAddon: makeFakeNativeLoader(),
      checkFuses: async () => ({ version: '1' })
    }),
    /Forbidden files leaked into app\.asar/
  )
})

test('verifyReleasePackage rejects embedded Windows .pdb builder paths in native addons', async (t) => {
  const { rootPkgPath, releaseDir } = await createSyntheticRelease(t, {
    wasapiAddonBytes: Buffer.from('RSDS\0D:\\A1Project\\Speech-Agent2.0\\native\\wasapi-audio\\build\\Release\\wasapi_audio_native.pdb\0')
  })

  await assert.rejects(
    verifyReleasePackage({
      releaseDir,
      packageJsonPath: rootPkgPath,
      minInstallerBytes: 8,
      minZipBytes: 8,
      loadAddon: makeFakeNativeLoader(),
      checkFuses: async () => ({ version: '1' })
    }),
    /Embedded local \.pdb path detected/
  )
})

test('verifyReleasePackage rejects missing physical unpacked files and failed fuse checks', async (t) => {
  const { rootPkgPath, releaseDir } = await createSyntheticRelease(t, {
    omitUnpackedOnDisk: 'src/assets/icons/tray-live.ico'
  })

  await assert.rejects(
    verifyReleasePackage({
      releaseDir,
      packageJsonPath: rootPkgPath,
      minInstallerBytes: 8,
      minZipBytes: 8,
      loadAddon: makeFakeNativeLoader(),
      checkFuses: async () => ({ version: '1' })
    }),
    /Missing required release artifact \(unpacked src\/assets\/icons\/tray-live\.ico\)/
  )

  const okFixture = await createSyntheticRelease(t)
  await assert.rejects(
    verifyReleasePackage({
      releaseDir: okFixture.releaseDir,
      packageJsonPath: okFixture.rootPkgPath,
      minInstallerBytes: 8,
      minZipBytes: 8,
      loadAddon: makeFakeNativeLoader(),
      checkFuses: async () => { throw new Error('Electron fuse mismatch for RunAsNode') }
    }),
    /Electron fuse mismatch/
  )
})

test('verifyReleasePackage rejects non-unpacked native addons and missing N-API exports', async (t) => {
  const packedOnly = await createSyntheticRelease(t, {
    unpackedPattern: '{**/*.dll,**/*.ico}'
  })
  await assert.rejects(
    verifyReleasePackage({
      releaseDir: packedOnly.releaseDir,
      packageJsonPath: packedOnly.rootPkgPath,
      minInstallerBytes: 8,
      minZipBytes: 8,
      loadAddon: makeFakeNativeLoader(),
      checkFuses: async () => ({ version: '1' })
    }),
    /must be marked unpacked in app\.asar header/
  )

  const okFixture = await createSyntheticRelease(t)
  await assert.rejects(
    verifyReleasePackage({
      releaseDir: okFixture.releaseDir,
      packageJsonPath: okFixture.rootPkgPath,
      minInstallerBytes: 8,
      minZipBytes: 8,
      platform: 'win32',
      loadAddon: () => ({}),
      checkFuses: async () => ({ version: '1' })
    }),
    /missing exports/
  )
})

test('verifyReleasePackage rejects invalid binary headers and unpacked main entrypoints', async (t) => {
  const badZip = await createSyntheticRelease(t, {
    zipBytes: Buffer.from('NOT_A_REAL_ZIP_ARCHIVE')
  })
  await assert.rejects(
    verifyReleasePackage({
      releaseDir: badZip.releaseDir,
      packageJsonPath: badZip.rootPkgPath,
      minInstallerBytes: 8,
      minZipBytes: 8,
      loadAddon: makeFakeNativeLoader(),
      checkFuses: async () => ({ version: '1' })
    }),
    /Invalid binary header for portable ZIP/
  )

  const unpackedMain = await createSyntheticRelease(t, {
    unpackedPattern: '{**/*.node,**/*.dll,**/*.ico,**/main.js}'
  })
  await assert.rejects(
    verifyReleasePackage({
      releaseDir: unpackedMain.releaseDir,
      packageJsonPath: unpackedMain.rootPkgPath,
      minInstallerBytes: 8,
      minZipBytes: 8,
      loadAddon: makeFakeNativeLoader(),
      checkFuses: async () => ({ version: '1' })
    }),
    /Missing required packed files in app\.asar: src\/main\.js/
  )
})

test('parseArgs validates flags and rejects missing values or unknown flags', () => {
  const parsed = parseArgs(['--expected-version', '1.2.3-rc.1', '--write-checksums'])
  assert.equal(parsed.expectedVersion, '1.2.3-rc.1')
  assert.equal(parsed.writeChecksums, true)

  assert.throws(() => parseArgs(['--expected-version']), /Missing value/)
  assert.throws(() => parseArgs(['--expected-version', '--write-checksums']), /Missing value/)
  assert.throws(() => parseArgs(['--bogus']), /Unknown option/)
})
