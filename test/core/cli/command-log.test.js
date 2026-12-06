// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'

import { commandName, environmentFlags, errorFields, isClientHookCommand } from '../../../src/core/cli/command_log.js'

const known = new Set(['daemon run', 'remote tokens'])
const isKnown = (/** @type {string} */ name) => known.has(name)

test('commandName keeps the second word only when the pair is a known command', () => {
  assert.equal(commandName(['daemon', 'run', '--supervised'], isKnown), 'daemon run')
  assert.equal(commandName(['join', 'secret-join-code'], isKnown), 'join')
  assert.equal(commandName(['remote', 'tokens', 'revoke', 'tok_123'], isKnown), 'remote tokens')
  assert.equal(commandName(['query', 'select * from x'], isKnown), 'query')
  assert.equal(commandName(['daemon', '--help'], () => true), 'daemon')
  assert.equal(commandName([], isKnown), '')
  assert.equal(commandName(['sessions', 'list'], isKnown), 'sessions', 'a guessed command is kept')
  const pasted = commandName(['ghp_' + 'a1B2'.repeat(9)], isKnown)
  assert.ok(!pasted.includes('a1B2'), 'a pasted token is masked')
  assert.equal(commandName(['x'.repeat(200)], isKnown).length, 64)
})

test('environmentFlags reports booleans, never values', () => {
  const flags = environmentFlags({
    https_proxy: 'http://user:pass@proxy:8080',
    NO_PROXY: 'localhost',
    NODE_EXTRA_CA_CERTS: '/etc/ca.pem',
  })
  assert.deepEqual(flags, {
    https_proxy_set: true,
    http_proxy_set: false,
    no_proxy_set: true,
    node_extra_ca_certs_set: true,
    hyp_home_set: false,
  })
  assert.deepEqual(Object.values(environmentFlags({})), [false, false, false, false, false])
})

test('isClientHookCommand matches the hook commands only', () => {
  assert.equal(isClientHookCommand(['claude-hook', 'session-context']), true)
  assert.equal(isClientHookCommand(['codex-hook']), true)
  assert.equal(isClientHookCommand(['status']), false)
  assert.equal(isClientHookCommand([]), false)
})

test('errorFields names the error and keeps its stack', () => {
  const fields = errorFields(new TypeError('boom'))
  assert.equal(fields.error_name, 'TypeError')
  assert.equal(fields.error_message, 'boom')
  assert.match(fields.error_stack ?? '', /TypeError: boom/)
  assert.deepEqual(errorFields('plain'), { error_name: 'string', error_message: 'plain' })
})
