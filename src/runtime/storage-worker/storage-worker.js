'use strict'

// @ts-check

/* Storage utility process entrypoint. Executes protocol requests strictly
   in FIFO order. Renderer processes never connect to this port directly. */

const { StorageWorkerService } = require('./worker-service')

const service = new StorageWorkerService()
let commandQueue = Promise.resolve()

function post (message) {
  try { process.parentPort.postMessage(message) } catch { /* parent exited */ }
}

process.parentPort.on('message', (event) => {
  commandQueue = commandQueue.then(async () => {
    const response = await service.handle(event.data)
    post(response)
    if (service.shuttingDown) setImmediate(() => process.exit(0))
  }).catch(() => {
    /* service.handle normalizes every expected failure. A queue-level failure is
       intentionally not echoed because it could contain a path or transcript. */
    setImmediate(() => process.exit(1))
  })
})
