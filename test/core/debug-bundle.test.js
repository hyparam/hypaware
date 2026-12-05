// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

import { collectDebugFiles, readTail, redactConfig } from '../../src/core/commands/debug_bundle.js'

const execFileP = promisify(execFile)
const BIN = fileURLToPath(new URL('../../bin/hypaware.js', import.meta.url))

/** @returns {Promise<string>} */
function tmp() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'hyp-debug-bundle-'))
}

test('redactConfig masks secret-looking keys and secrets inside other strings', () => {
  const out = redactConfig({
    version: 2,
    plugins: {
      a: { api_token: 't1', client_secret: 's1', password: 'p1', credentials: { user: 'u' }, apiKey: 'k1' },
      b: { url: 'https://user:pw@example.com/x', note: 'uses ghp_abcdefghijklmnopqrstuvwxyz0123', retention_days: 30 },
    },
    list: [{ token: 'x' }, 'plain'],
  })
  assert.deepEqual(out, {
    version: 2,
    plugins: {
      a: { api_token: '[REDACTED]', client_secret: '[REDACTED]', password: '[REDACTED]', credentials: '[REDACTED]', apiKey: '[REDACTED]' },
      b: { url: 'https://***@example.com/x', note: 'uses [REDACTED]', retention_days: 30 },
    },
    list: [{ token: '[REDACTED]' }, 'plain'],
  })
})

test('readTail keeps only the last capBytes, cut at a line boundary', async (t) => {
  const dir = await tmp()
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'daemon.log')
  const lines = Array.from({ length: 200 }, (_, i) => `line ${String(i).padStart(4, '0')}`)
  await fs.writeFile(file, lines.join('\n') + '\n')
  const text = await readTail(file, 100)
  assert.ok(text !== undefined)
  const [marker, ...rest] = text.split('\n')
  assert.match(marker, /^\[truncated: last 100 of \d+ bytes\]$/)
  assert.ok(Buffer.byteLength(rest.join('\n')) <= 100)
  assert.equal(rest.at(-2), 'line 0199')
  assert.ok(rest[0].startsWith('line '), 'the partial first line is dropped')

  assert.equal(await readTail(file, 1 << 20), lines.join('\n') + '\n')
  assert.equal(await readTail(path.join(dir, 'missing.log'), 100), undefined)
})

test('collectDebugFiles works with nothing on disk', async (t) => {
  const home = await tmp()
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  const files = await collectDebugFiles({
    env: { HYP_HOME: home },
    status: async () => { throw new Error('no status') },
    plugins: async () => '{"plugins":[]}',
  })
  assert.deepEqual(Object.keys(files).sort(), ['environment.json', 'plugins.json', 'status.json'])
  assert.deepEqual(JSON.parse(files['status.json']), { error: 'no status' })
  const env = JSON.parse(files['environment.json'])
  assert.deepEqual(Object.keys(env).sort(), ['arch', 'hyp_version', 'node', 'os_release', 'platform'])
})

test('hyp debug bundle writes logs, status, plugins and redacted config, never credentials', async (t) => {
  const home = await tmp()
  const outDir = await tmp()
  t.after(() => Promise.all([home, outDir].map((d) => fs.rm(d, { recursive: true, force: true }))))
  const state = path.join(home, 'hypaware')
  await fs.mkdir(path.join(state, 'logs'), { recursive: true })
  await fs.mkdir(path.join(state, 'processing', 'logs'), { recursive: true })
  await fs.mkdir(path.join(state, 'tls'), { recursive: true })
  await fs.writeFile(path.join(home, 'hypaware-config.json'), JSON.stringify({ version: 2, plugins: { x: { access_token: 'CONFIG_SECRET_VALUE' } } }))
  await fs.writeFile(path.join(state, 'remote-credentials.json'), '{"token":"REMOTE_CRED_VALUE"}')
  await fs.writeFile(path.join(state, 'credentials.json'), '{"token":"KERNEL_CRED_VALUE"}')
  await fs.writeFile(path.join(state, 'tls', 'ca.key'), 'TLS_KEY_VALUE')
  await fs.writeFile(path.join(state, 'logs', 'daemon.log'), 'daemon line\n')
  await fs.writeFile(path.join(state, 'logs', 'cli.log'), 'cli line\n')
  await fs.writeFile(path.join(state, 'processing', 'logs', 'daemon.log'), 'processing line\n')

  const out = path.join(outDir, 'bundle.json.gz')
  const { stdout } = await execFileP(process.execPath, [BIN, 'debug', 'bundle', '--out', out], {
    env: { ...process.env, HYP_HOME: home, HYP_CONFIG: '' },
  })
  assert.match(stdout, /^Bundling: .*No conversations, transcripts, cache data, or credentials are included\.\n/)
  assert.ok(stdout.includes(`Wrote ${out} (`))

  const raw = zlib.gunzipSync(await fs.readFile(out)).toString('utf8')
  const bundle = JSON.parse(raw)
  assert.equal(bundle.format, 'hypaware-debug-bundle')
  assert.deepEqual(Object.keys(bundle.files).sort(), [
    'config.json',
    'environment.json',
    'logs/cli.log',
    'logs/daemon.log',
    'plugins.json',
    'processing/logs/daemon.log',
    'status.json',
  ])
  assert.equal(bundle.files['logs/daemon.log'], 'daemon line\n')
  assert.equal(bundle.files['processing/logs/daemon.log'], 'processing line\n')
  assert.equal(JSON.parse(bundle.files['config.json']).plugins.x.access_token, '[REDACTED]')
  assert.ok(Array.isArray(JSON.parse(bundle.files['plugins.json']).plugins))
  assert.ok('overall' in JSON.parse(bundle.files['status.json']))
  for (const secret of ['CONFIG_SECRET_VALUE', 'REMOTE_CRED_VALUE', 'KERNEL_CRED_VALUE', 'TLS_KEY_VALUE']) {
    assert.ok(!raw.includes(secret), `${secret} must not be in the bundle`)
  }
})
