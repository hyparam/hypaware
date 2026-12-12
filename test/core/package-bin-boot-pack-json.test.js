// @ts-check

// The package_bin_boot smoke reads its file list from `npm pack --dry-run
// --json`, whose shape changed in npm 12 (issue #3188). The two fixtures below
// follow `npm pack --dry-run --json --ignore-scripts` at master 27d69edb: npm
// 11.3.0 printed the array, npm 12.2.3 the object keyed by package name, and
// both printed one entry with these field names. The id, name, version,
// filename, bundled and file paths are the printed values, trimmed to three
// files; the sizes, modes, checksums and entryCount are placeholders.

import test from 'node:test'
import assert from 'node:assert/strict'

import { packedFilePaths } from '../../hypaware-core/smoke/flows/package_bin_boot.js'

const ENTRY = {
  id: 'hypaware@1.60.0',
  name: 'hypaware',
  version: '1.60.0',
  size: 1,
  unpackedSize: 1,
  shasum: 'x',
  integrity: 'x',
  filename: 'hypaware-1.60.0.tgz',
  files: [
    { path: 'LICENSE', size: 1046, mode: 384 },
    { path: 'bin/hypaware.js', size: 1, mode: 493 },
    { path: 'package.json', size: 1, mode: 384 },
  ],
  entryCount: 3,
  bundled: [],
}
const PATHS = ['LICENSE', 'bin/hypaware.js', 'package.json']

test('npm 11: an array with one entry per package', () => {
  assert.deepEqual(packedFilePaths([ENTRY]), PATHS)
})

test('npm 12: an object keyed by package name', () => {
  assert.deepEqual(packedFilePaths({ hypaware: ENTRY }), PATHS)
})

test('anything else yields no paths, so the smoke fails on its first check', () => {
  for (const value of [null, undefined, 'text', 3, [], {}, [{}], { hypaware: { files: 'x' } }]) {
    assert.deepEqual(packedFilePaths(value), [], JSON.stringify(value))
  }
})
