// @ts-check

// The CLI refuses to run below the Node floor in package.json's `engines`,
// with a message naming the Node it needs. The version is faked from outside
// the tree by an `--import` bootstrap, so the test runs on any supported Node.

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const BIN = path.join(REPO_ROOT, 'bin', 'hypaware.js')

const engines = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).engines.node
const floor = /^>=(\d+)\.(\d+)$/.exec(engines)
assert.ok(floor, `engines.node is "${engines}", expected ">=MAJOR.MINOR"`)
const major = Number(floor[1])
const minor = Number(floor[2])

/**
 * `hyp --version` under a Node that reports `version`.
 *
 * @param {string} version
 */
function runAs(version) {
  const fake = `data:text/javascript,Object.defineProperty(process.versions,'node',{value:'${version}'})`
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-node-floor-'))
  try {
    return spawnSync(process.execPath, ['--import', fake, BIN, '--version'], {
      encoding: 'utf8',
      env: { ...process.env, HYP_HOME: home },
    })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}

test('the CLI refuses a Node below the engines floor and names the floor', () => {
  for (const version of [`${major}.${minor - 1}.9`, `${major - 2}.99.0`]) {
    const result = runAs(version)
    assert.equal(result.status, 1, version)
    assert.equal(result.stdout, '', version)
    assert.equal(
      result.stderr,
      `hyp: HypAware requires Node.js ${major}.${minor} or newer, but this is Node.js ${version}. ` +
      'Upgrade Node.js, then run the command again.\n'
    )
  }
})

test('the CLI runs on the engines floor and above', () => {
  for (const version of [`${major}.${minor}.0`, `${major + 1}.0.0`]) {
    const result = runAs(version)
    assert.equal(result.status, 0, `${version}: ${result.stderr}`)
    assert.match(result.stdout, /^hypaware \d+\.\d+\.\d+/, version)
  }
})
