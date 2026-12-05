// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  classifyInvocation,
  classifyNpmInstallError,
  classifyVersionManager,
  npmOutputExcerpt,
  npmVersionFromUserAgent,
} from '../../src/core/cli/global_install.js'

test('classifyVersionManager names the manager owning a node or prefix path', () => {
  assert.equal(classifyVersionManager('/Users/a/.nvm/versions/node/v22.1.0/bin/node'), 'nvm')
  assert.equal(classifyVersionManager('C:\\Users\\a\\AppData\\Roaming\\nvm\\v20.0.0'), 'nvm')
  assert.equal(classifyVersionManager('/Users/a/.local/state/fnm_multishells/123_456/bin/node'), 'fnm')
  assert.equal(classifyVersionManager('/Users/a/Library/Application Support/fnm/node-versions/v22/installation'), 'fnm')
  assert.equal(classifyVersionManager('/Users/a/.volta/tools/image/node/22.0.0/bin/node'), 'volta')
  assert.equal(classifyVersionManager('/Users/a/.asdf/installs/nodejs/22.0.0'), 'asdf')
  assert.equal(classifyVersionManager('/opt/homebrew/bin/node'), 'none')
  assert.equal(classifyVersionManager('/usr/local/nvm-old/bin/node'), 'none', 'whole segments only')
  assert.equal(classifyVersionManager(undefined), undefined)
})

test('classifyInvocation tells npx, a global install and a checkout apart', () => {
  const env = { npm_config_cache: '/Users/a/.npm' }
  assert.equal(classifyInvocation('/Users/a/.npm/_npx/abc/node_modules/hypaware/bin/hypaware.js', env), 'npx')
  assert.equal(classifyInvocation('/nonexistent/prefix/lib/node_modules/hypaware/bin/hypaware.js', env), 'global')
  assert.equal(classifyInvocation('/nonexistent/code/hypaware/bin/hypaware.js', env), 'source_checkout')
})

test('classifyNpmInstallError separates permission, network, disk and missing npm', () => {
  assert.equal(classifyNpmInstallError('npm error code EACCES\nnpm error syscall mkdir'), 'npm_permission')
  assert.equal(classifyNpmInstallError('npm ERR! Error: EPERM: operation not permitted'), 'npm_permission')
  assert.equal(classifyNpmInstallError('npm error code ENOTFOUND\nnpm error network request failed'), 'npm_network')
  assert.equal(classifyNpmInstallError('npm error code E404\nnpm error 404 Not Found'), 'npm_network')
  assert.equal(classifyNpmInstallError('npm error code ECONNRESET'), 'npm_network')
  assert.equal(classifyNpmInstallError('npm error code ENOSPC\nnpm error syscall write'), 'npm_disk_full')
  assert.equal(classifyNpmInstallError('spawn npm ENOENT'), 'npm_not_found')
  assert.equal(classifyNpmInstallError('npm error code ELIFECYCLE'), 'npm_install_failed')
  assert.equal(classifyNpmInstallError(''), 'npm_install_failed')
})

test('npmOutputExcerpt is bounded and scrubs credentials', () => {
  assert.equal(npmOutputExcerpt('x'.repeat(2000)).length, 500)
  assert.equal(npmOutputExcerpt('  abc  ', 2), 'ab')
  const scrubbed = npmOutputExcerpt(
    'GET https://user:s3cret@registry.example.com/hypaware\n'
    + '//registry.npmjs.org/:_authToken=abc123\n'
    + 'Authorization: Bearer tok456\n'
    + 'token npm_abcdefghijklmnopqrstuvwxyz0123456789\n'
    + 'GET https://registry.example.com/x?apikey=keyvalue789 403\n'
    + 'request to http://127.0.0.1:9/npm/?token=tokval1/pkg failed, ?a=1&auth=authval2&key=keyval3&npm_token=npmval4'
  )
  for (const secret of ['s3cret', 'abc123', 'tok456', 'abcdefghijklmnopqrstuvwxyz', 'keyvalue789', 'tokval1', 'authval2', 'keyval3', 'npmval4']) {
    assert.ok(!scrubbed.includes(secret), `${secret} is scrubbed`)
  }
})

test('npmOutputExcerpt masks a credential the cut would split, Basic auth, _password, and a password holding @', () => {
  const token = 'npm_' + 'Q'.repeat(36)
  const split = npmOutputExcerpt('x'.repeat(490) + ' ' + token, 500)
  assert.ok(!split.includes('QQQQ'), 'a token straddling the cut is masked before cutting')
  const urlSplit = npmOutputExcerpt('x'.repeat(480) + ' https://u:longpassword@registry.example.com/x', 500)
  assert.ok(!urlSplit.includes('longpass'), 'a URL password straddling the cut is masked before cutting')
  const scrubbed = npmOutputExcerpt(
    'Authorization: Basic dXNlcjpwYXNz\n'
    + '//registry.example.com/:_password=cGFzc3dvcmQ=\n'
    + 'GET https://user:p@ss@word@registry.example.com/hypaware'
  )
  for (const secret of ['dXNlcjpwYXNz', 'cGFzc3dvcmQ', 'p@ss', 'ss@word', 'word@']) {
    assert.ok(!scrubbed.includes(secret), `${secret} is scrubbed`)
  }
  assert.ok(scrubbed.includes('@registry.example.com/hypaware'), 'the host survives')
})

test('npmVersionFromUserAgent reads the npm version npm hands its children', () => {
  assert.equal(npmVersionFromUserAgent('npm/10.8.2 node/v22.11.0 darwin arm64 workspaces/false'), '10.8.2')
  assert.equal(npmVersionFromUserAgent('pnpm/9.0.0 npm/? node/v22.0.0'), '?')
  assert.equal(npmVersionFromUserAgent(undefined), undefined)
})
