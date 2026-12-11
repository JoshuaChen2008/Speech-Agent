'use strict'

const { app } = require('electron')
const { exitHeadlessTest } = require('../../src/main/headless-test-mode')

module.exports = function loadProductMain () {
  // Electron prints a top-level module error before emitting uncaughtException.
  try {
    require('../../src/main')
  } catch (error) {
    if (!exitHeadlessTest(app, 'application-startup-failed')) throw error
  }
}
