'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')

function latestInput (directory) {
  let latest = 0
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name)
    if (entry.isDirectory() && entry.name !== 'build') latest = Math.max(latest, latestInput(file))
    if (entry.isFile()) latest = Math.max(latest, fs.statSync(file).mtimeMs)
  }
  return latest
}

function sha256 (file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function copyNativeOutput (built, output) {
  fs.mkdirSync(path.dirname(output), { recursive: true })
  fs.copyFileSync(built, output)
}

function reuseNativeOutput ({ directory, script, built, output }) {
  const inputTime = Math.max(latestInput(directory), fs.statSync(script).mtimeMs,
    fs.statSync(__filename).mtimeMs, fs.statSync(path.resolve(directory, '../../package.json')).mtimeMs)
  const release = fs.statSync(built, { throwIfNoEntry: false })
  if (!release?.isFile() || release.mtimeMs < inputTime) return false

  const destination = fs.statSync(output, { throwIfNoEntry: false })
  if (destination?.isFile() && destination.mtimeMs >= inputTime && sha256(built) === sha256(output)) {
    process.stdout.write(path.basename(built) + ": up to date, skipping rebuild.\n")
    return true
  }
  copyNativeOutput(built, output)
  process.stdout.write(path.basename(built) + ": synchronized from current build.\n")
  return true
}

module.exports = { copyNativeOutput, reuseNativeOutput }
