// @ts-check

/**
 * Issue #3167. A supervised restart shutdown awaited an in-flight cache
 * maintenance pass before it armed the forced exit, so the deadline that
 * exists to bound a restart did not cover its longest wait: a self-update
 * restart on our own recorder sat six minutes behind one partition's
 * compaction. The pass is now awaited inside the deadline, and no retention
 * pass starts once shutdown has begun.
 *
 * Driven through the real path: the self-update lane reports an applied
 * update while a maintenance pass is in flight, and the daemon's own
 * `triggerShutdown('restart')` runs. Three things are injected, each because
 * no fixture can stage it:
 * - a maintenance pass that does not end until the test lets it (a module
 *   hook over `maintainCache`, the shape
 *   `daemon-maintenance-tick-throw-status.test.js` already uses);
 * - an applied self-update (`runSelfUpdatePass`, which otherwise runs npm);
 * - a count of retention passes (`createRetentionEnforcer`).
 * The forced exit's two-minute timer is shortened, that one timer only, and
 * `process.exit` is recorded instead of run.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { register } from 'node:module'
import os from 'node:os'
import path from 'node:path'

import { defaultConfigPath } from '../../src/core/config/schema.js'

/**
 * @param {string} relative  the module, relative to this file
 * @param {string[]} lines  the shim's body, after the re-export of the real module
 */
function shimFor(relative, lines) {
  const url = new URL(relative, import.meta.url).href
  const real = JSON.stringify(`${url}?real=1`)
  return { url, source: [`export * from ${real}`, ...lines.map((line) => line.replaceAll('REAL', real))].join('\n') }
}

const shims = [
  shimFor('../../src/core/cache/maintenance.js', [
    'import { maintainCache as real } from REAL',
    'export async function maintainCache(opts) {',
    '  globalThis.__hyp3167.maintenanceEntered()',
    '  await globalThis.__hyp3167.maintenanceGate',
    '  return real(opts)',
    '}',
  ]),
  shimFor('../../src/core/update/self_update.js', [
    'export async function runSelfUpdatePass() {',
    '  await globalThis.__hyp3167.maintenanceStarted',
    '  return { action: "updated" }',
    '}',
  ]),
  shimFor('../../src/core/cache/retention.js', [
    'import { createRetentionEnforcer as real } from REAL',
    'export function createRetentionEnforcer(opts) {',
    '  const enforcer = real(opts)',
    '  return { ...enforcer, tick: (o) => { globalThis.__hyp3167.retentionPasses++; return enforcer.tick(o) } }',
    '}',
  ]),
]
const HOOK_SOURCE = [
  `const SHIMS = new Map(${JSON.stringify(shims.map((s) => [s.url, s.source]))})`,
  'export async function load(url, context, nextLoad) {',
  '  const source = SHIMS.get(url)',
  '  if (source === undefined) return nextLoad(url, context)',
  '  return { format: "module", shortCircuit: true, source }',
  '}',
].join('\n')
register(`data:text/javascript,${encodeURIComponent(HOOK_SOURCE)}`)

/** @type {() => void} */
let releaseMaintenance = () => {}
/** @type {() => void} */
let maintenanceEntered = () => {}
const injection = {
  maintenanceGate: new Promise((resolve) => { releaseMaintenance = () => resolve(undefined) }),
  maintenanceStarted: new Promise((resolve) => { maintenanceEntered = () => resolve(undefined) }),
  maintenanceEntered: () => maintenanceEntered(),
  retentionPasses: 0,
}
const injectionHost = /** @type {any} */ (globalThis)
injectionHost.__hyp3167 = injection

/**
 * @param {() => boolean} condition
 * @param {number} timeoutMs
 */
async function waitFor(condition, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return true
}

test('a supervised restart is exited by force while a maintenance pass is still running', async (t) => {
  // Imported after `register`: `runtime.js` imports the self-update module
  // statically, so loading it at the top of this file would bypass the shim.
  const { DAEMON_RESTART_EXIT_CODE, RESTART_EXIT_DEADLINE_MS, runDaemon } = await import('../../src/core/daemon/runtime.js')

  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-restart-maint-wait-'))
  const hypHome = path.join(home, '.hyp')
  const stateRoot = path.join(hypHome, 'hypaware')
  const configPath = defaultConfigPath(hypHome)
  await fs.mkdir(path.dirname(configPath), { recursive: true })
  await fs.writeFile(configPath, JSON.stringify({
    version: 2,
    plugins: [],
    query: { cache: { maintenance: { interval_minutes: 0.001 } } },
  }) + '\n')

  // The forced exit's timer only: anything else keeps its own delay.
  const realSetTimeout = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', /** @type {any} */ (
    /** @param {(...args: any[]) => void} fn @param {number} [ms] @param {...any} args */
    (fn, ms, ...args) => realSetTimeout(fn, ms === RESTART_EXIT_DEADLINE_MS ? 50 : ms, ...args)
  ))
  /** @type {Array<number | string | null | undefined>} */
  const exits = []
  t.mock.method(process, 'exit', /** @type {any} */ ((/** @type {number} */ code) => { exits.push(code) }))

  const { XPC_SERVICE_NAME: _x, INVOCATION_ID: _i, ...bare } = process.env
  const handle = await runDaemon({
    hypHome,
    configPath,
    env: { ...bare, HOME: home, HYP_HOME: hypHome, HYP_SUPERVISED: '1' },
    runId: 'restart-bounds-maintenance-wait-test',
    tickIntervalMs: 25,
    installSignalHandlers: false,
  })
  let released = false
  try {
    assert.ok(await waitFor(() => exits.length > 0, 15_000),
      'the restart is exited by force while the maintenance pass is still running, not held behind it')
    assert.deepEqual(exits, [DAEMON_RESTART_EXIT_CODE])

    const log = await fs.readFile(path.join(stateRoot, 'logs', 'daemon.log'), 'utf8')
    const forced = log.split('\n').filter(Boolean).map((line) => JSON.parse(line))
      .find((line) => line.event === 'daemon.restart_exit_forced')
    assert.ok(forced, 'the forced exit is logged')
    assert.equal(forced.maintenance_in_flight, true, 'the line says a maintenance pass was what the exit cut short')

    // Let the pass end, as it would in a process that was not exited: the
    // stop finishes, and no retention pass started while it was stopping.
    releaseMaintenance()
    released = true
    assert.equal(await handle.done, DAEMON_RESTART_EXIT_CODE)
    assert.equal(injection.retentionPasses, 0, 'no retention pass starts once shutdown has begun')
  } finally {
    if (!released) {
      releaseMaintenance()
      await handle.done
    }
    await fs.rm(home, { recursive: true, force: true })
  }
})
