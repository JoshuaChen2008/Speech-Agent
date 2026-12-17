'use strict'

// These values are main-owned device identifiers that must never cross the
// generic config IPC boundary into renderer windows.
const PRIVATE_CONFIG_KEYS = new Set([
  'loopbackDeviceId',
  'micDeviceId'
])

function publicConfigPayload (value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const result = {}
  for (const [key, entry] of Object.entries(value)) {
    if (!PRIVATE_CONFIG_KEYS.has(key)) result[key] = entry
  }
  return result
}

module.exports = { publicConfigPayload }
