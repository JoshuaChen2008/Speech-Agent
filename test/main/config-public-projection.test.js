'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { publicConfigPayload } = require('../../src/main/config-public-projection')

test('generic renderer config projection omits device endpoint IDs', () => {
  const projected = publicConfigPayload({
    fontSize: 30,
    theme: 'dark',
    refinementEnabled: true,
    onboardingCompleted: true,
    loopbackDeviceId: '{0.0.0.00000000}.{raw-device-id}',
    micDeviceId: '{0.0.1.00000000}.{raw-mic-id}'
  })

  assert.deepEqual(projected, {
    fontSize: 30,
    theme: 'dark',
    refinementEnabled: true,
    onboardingCompleted: true
  })
  assert.equal(Object.hasOwn(projected, 'loopbackDeviceId'), false)
  assert.equal(Object.hasOwn(projected, 'micDeviceId'), false)
})

test('generic renderer config projection does not mutate its input', () => {
  const source = {
    loopbackDeviceId: '{0.0.0.00000000}.{raw-device-id}',
    theme: 'auto'
  }
  const projected = publicConfigPayload(source)

  assert.deepEqual(source, {
    loopbackDeviceId: '{0.0.0.00000000}.{raw-device-id}',
    theme: 'auto'
  })
  assert.deepEqual(projected, { theme: 'auto' })
})
