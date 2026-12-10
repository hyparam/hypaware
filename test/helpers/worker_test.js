// @ts-check

import test from 'node:test'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'

/**
 * `test()`, with the body run in a worker thread that loads the same file.
 *
 * Once a process registers a test, node:test keeps an async hook on every
 * promise in that thread. A body that awaits per row over millions of rows
 * spends far more time in that hook than in the code under test. A worker has
 * no such hook, so the same work at the same scale runs several times faster.
 *
 * @param {string} url the calling file's `import.meta.url`
 * @param {string} name
 * @param {(t: { diagnostic: (message: string) => void }) => Promise<void>} fn
 */
export function workerTest(url, name, fn) {
  if (isMainThread) {
    test(name, (t) => new Promise((resolve, reject) => {
      const worker = new Worker(new URL(url), { workerData: { workerTest: name } })
      let passed = false
      worker.on('message', (message) => {
        if (message.passed) passed = true
        else t.diagnostic(message.diagnostic)
      })
      worker.on('error', reject)
      worker.on('exit', () => passed ? resolve() : reject(new Error('the worker exited before its test finished')))
    }))
  } else if (workerData.workerTest === name) {
    // A macrotask, so the file's remaining top-level setup runs first. A
    // rejection is uncaught here and reaches the parent as the worker's error.
    setImmediate(async () => {
      await fn({ diagnostic: (message) => parentPort?.postMessage({ diagnostic: message }) })
      parentPort?.postMessage({ passed: true })
    })
  }
}
