// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { exposedListeners, personEnrolled, sharedListenerDiagnostic } from '../../src/core/daemon/status/sinks.js'

/**
 * @import { HypAwareV2Config } from '../../hypaware-plugin-kernel-types.js'
 * @import { SourceSnapshot } from '../../src/core/daemon/types.js'
 */

const SECRET = `hsa_0123456789abcdef_${'A'.repeat(43)}`

/**
 * @param {{ identity?: boolean, origin?: string | null, keptRecord?: boolean, bootstrapToken?: string }} [opts]
 */
async function setup(opts = {}) {
  const stateRoot = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-shared-listener-')), 'hypaware')
  const dir = path.join(stateRoot, 'plugins', '@hypaware/central')
  await fs.mkdir(dir, { recursive: true })
  if (opts.identity !== false) {
    const origin = opts.origin === undefined ? 'login' : opts.origin
    await fs.writeFile(path.join(dir, 'identity.json'), JSON.stringify({ gateway_id: 'gw-1', jwt: 'x', expires_at: 0, ...(origin === null ? {} : { origin }) }))
  }
  if (opts.keptRecord) await fs.writeFile(path.join(dir, 'service-token'), '{"not":"a record"')
  /** @type {HypAwareV2Config} */
  const config = /** @type {any} */ ({
    version: 2,
    plugins: [],
    sinks: {
      central: {
        plugin: '@hypaware/central',
        config: { url: 'https://central.example', ...(opts.bootstrapToken ? { identity: { bootstrap_token: opts.bootstrapToken } } : {}) },
      },
    },
  })
  return { stateRoot, config }
}

/**
 * @param {string} host
 * @param {SourceSnapshot['state']} [state]
 * @returns {SourceSnapshot}
 */
function listener(host, state = 'started') {
  return { name: 'ai-gateway', plugin: '@hypaware/ai-gateway', state, details: { listen_host: host, listen_port: 18521 } }
}

test('loopback binds are not exposed; wildcard and routable ones are', () => {
  for (const host of ['127.0.0.1', '127.5.0.1', '::1', '[::1]', 'localhost']) {
    assert.deepEqual(exposedListeners([listener(host)]), [], host)
  }
  for (const host of ['0.0.0.0', '::', '192.168.1.5']) {
    assert.deepEqual(exposedListeners([listener(host)]), [{ source: 'ai-gateway', host }], host)
  }
  assert.deepEqual(exposedListeners([listener('0.0.0.0', 'failed')]), [])
  assert.deepEqual(exposedListeners([{ name: 'x', plugin: 'p', state: 'started', details: { listening: false } }]), [])
  assert.deepEqual(exposedListeners(undefined), [])
})

test('a login identity is a person; a service join or no identity is not', async () => {
  /** @param {Parameters<typeof setup>[0]} [opts] */
  const enrolled = async (opts) => {
    const { stateRoot, config } = await setup(opts)
    return personEnrolled(stateRoot, config)
  }
  assert.equal(await enrolled(), true)
  assert.equal(await enrolled({ identity: false }), false)
  assert.equal(await enrolled({ keptRecord: true }), false)
  assert.equal(await enrolled({ bootstrapToken: SECRET }), false)
  // A host joined with a bootstrap token has no owner: its identity carries no `login` origin.
  assert.equal(await enrolled({ origin: null, bootstrapToken: 'plain-org-bootstrap-token' }), false)
})

test('status warns only for a person-owned collector listening beyond loopback', async () => {
  const person = await setup()
  const found = await sharedListenerDiagnostic(person.stateRoot, person.config, [listener('0.0.0.0')])
  assert.ok(found)
  assert.equal(found.severity, 'warning')
  assert.equal(found.kind, 'shared_listener_person_owned')
  assert.match(found.message, /ai-gateway on 0\.0\.0\.0/)
  assert.match(found.message, /attributed to the signed-in person/)
  assert.match(String(found.repair), /service account/)

  assert.equal(await sharedListenerDiagnostic(person.stateRoot, person.config, [listener('127.0.0.1')]), null)
  const service = await setup({ bootstrapToken: SECRET })
  assert.equal(await sharedListenerDiagnostic(service.stateRoot, service.config, [listener('0.0.0.0')]), null)
  const joined = await setup({ origin: null, bootstrapToken: 'plain-org-bootstrap-token' })
  assert.equal(await sharedListenerDiagnostic(joined.stateRoot, joined.config, [listener('0.0.0.0')]), null)
  const none = await setup({ identity: false })
  assert.equal(await sharedListenerDiagnostic(none.stateRoot, none.config, [listener('0.0.0.0')]), null)
})
