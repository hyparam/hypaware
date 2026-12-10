// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { IdentityClient } from '../../hypaware-core/plugins-workspace/central/src/identity_client.js'
import { exchangeCode } from '../../src/core/remote/identity_client.js'
import { cutName, machineIdPath, machineIdPathForPlugin, machineName, machineNameAsync, readOrCreateMachineId } from '../../src/core/remote/machine_identity.js'
import { spawn } from 'node:child_process'

const MACHINE_ID = /^col-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function tmpStateRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-machine-id-'))
}

// @ref LLP 0630#id [tests]: made once, then read back
test('the machine id is made on first use and is the same on every later read', () => {
  const file = machineIdPath(path.join(tmpStateRoot(), 'not-made-yet'))
  const first = readOrCreateMachineId(file)
  assert.match(String(first), MACHINE_ID)
  assert.equal(readOrCreateMachineId(file), first)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { machine_id: first })
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['machine.json'], 'no temp file is left behind')
})

test('a machine id file that holds no id is replaced, not sent', () => {
  const file = machineIdPath(tmpStateRoot())
  fs.writeFileSync(file, '{"machine_id":"not-a-uuid"}')
  const id = readOrCreateMachineId(file)
  assert.match(String(id), MACHINE_ID)
  assert.equal(readOrCreateMachineId(file), id)
})

test('a machine id that cannot be saved is left out, not thrown', () => {
  const root = tmpStateRoot()
  fs.writeFileSync(path.join(root, 'blocker'), '')
  assert.equal(readOrCreateMachineId(machineIdPath(path.join(root, 'blocker'))), undefined)
})

// @ref LLP 0630#home [tests]: the id sits at the state root, above the directory `hyp leave` empties
test('a plugin finds the machine id at the state root, above its own state directory', () => {
  const root = tmpStateRoot()
  assert.equal(
    machineIdPathForPlugin(path.join(root, 'plugins', '@hypaware', 'central'), '@hypaware/central'),
    machineIdPath(root)
  )
})

// @ref LLP 0630#name [tests]: the computer name on macOS, the hostname elsewhere
test('the machine name is the macOS computer name, and the hostname everywhere else', () => {
  const hostname = () => 'adas-mbp.lan'
  assert.equal(machineName({ platform: 'darwin', hostname, exec: () => "Ada's MacBook Pro\n" }), "Ada's MacBook Pro")
  assert.equal(machineName({ platform: 'darwin', hostname, exec: () => { throw new Error('no scutil') } }), 'adas-mbp.lan')
  assert.equal(machineName({ platform: 'darwin', hostname, exec: () => '\n' }), 'adas-mbp.lan')
  assert.equal(machineName({ platform: 'linux', hostname, exec: () => { throw new Error('not called') } }), 'adas-mbp.lan')
  assert.equal(machineName({ platform: 'linux', hostname: () => 'x'.repeat(300) }).length, 128)
})

// @ref LLP 0630#wire [tests]: the id and name ride beside host on a sign-in
test('exchangeCode sends the machine id and name beside the host label, and omits them when absent', async () => {
  /** @type {any[]} */
  const bodies = []
  const fetchImpl = /** @type {any} */ (async (/** @type {string} */ _url, /** @type {any} */ init) => {
    bodies.push(JSON.parse(init.body))
    return { ok: true, status: 200, text: async () => JSON.stringify({ refresh_token: 'r', access_jwt: 'a', expires_at: 1, org: 'acme' }) }
  })
  const base = { identityBase: 'https://central.example/v1/identity', code: 'c', codeVerifier: 'v', fetchImpl }
  await exchangeCode({ ...base, host: 'adas-mbp.lan', machineId: 'id-1', machineName: "Ada's MacBook Pro" })
  assert.equal(bodies[0].host, 'adas-mbp.lan')
  assert.equal(bodies[0].machine_id, 'id-1')
  assert.equal(bodies[0].machine_name, "Ada's MacBook Pro")
  await exchangeCode(base)
  assert.ok(!('machine_id' in bodies[1]) && !('machine_name' in bodies[1]))
})

// @ref LLP 0630#wire [tests]: a join names the machine; a client built without the path sends what it always did
test('a bootstrap sends the machine id and a hostname label only when given a machine id path', async () => {
  const root = tmpStateRoot()
  /** @type {any[]} */
  const bodies = []
  const fetchFn = /** @type {any} */ (async (/** @type {string} */ _url, /** @type {any} */ init) => {
    bodies.push(JSON.parse(init.body))
    const b64 = (/** @type {object} */ obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')
    return new Response(JSON.stringify({ jwt: `${b64({ alg: 'none' })}.${b64({ sub: 'gw-1' })}.sig`, expires_at: 4_000_000_000 }), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  const opts = { centralUrl: 'https://central.example', bootstrapToken: 'tok', fetchFn }
  await new IdentityClient({ ...opts, persistedPath: path.join(root, 'a', 'identity.json'), machineIdPath: machineIdPath(root) }).acquire()
  assert.equal(bodies[0].bootstrap_token, 'tok')
  assert.equal(bodies[0].machine_id, readOrCreateMachineId(machineIdPath(root)))
  assert.equal(typeof bodies[0].labels.hostname, 'string')
  await new IdentityClient({ ...opts, persistedPath: path.join(root, 'b', 'identity.json') }).acquire()
  assert.deepEqual(bodies[1], { bootstrap_token: 'tok' })
})

// @ref LLP 0630#id [tests]: the exclusive link, not an overwrite, is what keeps racers to one id
test('processes that race to make the id with no file all get the same one', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-machine-race-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = machineIdPath(dir)
  // A file: URL, which an ESM import accepts on every platform (a bare Windows drive path is not one).
  const mod = new URL('../../src/core/remote/machine_identity.js', import.meta.url).href
  const at = Date.now() + 1500
  // Each child sleeps to just before the same instant, then spins onto it, so the
  // attempts overlap without eight cores busy for the whole wait.
  const code = `import { readOrCreateMachineId } from ${JSON.stringify(mod)}; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ${at} - Date.now() - 20)); while (Date.now() < ${at}); process.stdout.write(readOrCreateMachineId(${JSON.stringify(file)}) ?? 'none')`
  const ids = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.on('error', reject)
    child.on('close', () => resolve(out))
  })))
  assert.equal(new Set(ids).size, 1, `one id across racers: ${ids.join(' ')}`)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).machine_id, ids[0])
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'no temp file left behind')
})

test('the computer name is cut to 128 units on a whole character', () => {
  const emoji = '\u{1F600}'
  assert.equal(cutName('a'.repeat(127) + emoji), 'a'.repeat(127), 'an emoji across the cut is dropped whole')
  assert.equal(cutName('a'.repeat(126) + emoji + 'b'), 'a'.repeat(126) + emoji, 'an emoji that fits is kept')
  assert.equal(cutName('a'.repeat(200)).length, 128)
  assert.equal(cutName('short'), 'short')
  assert.equal(machineName({ platform: 'linux', hostname: () => 'h'.repeat(127) + emoji }), 'h'.repeat(127))
})

test('the computer name lookup the daemon uses does not block, and falls back the same way', async () => {
  assert.equal(await machineNameAsync({ platform: 'darwin', exec: async () => "Ada's MacBook Pro\n", hostname: () => 'ada.local' }), "Ada's MacBook Pro")
  assert.equal(await machineNameAsync({ platform: 'darwin', exec: async () => { throw new Error('timed out') }, hostname: () => 'ada.local' }), 'ada.local')
  assert.equal(await machineNameAsync({ platform: 'linux', exec: async () => { throw new Error('never called') }, hostname: () => 'build-7' }), 'build-7')
})
