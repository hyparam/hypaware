// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { V1_BUNDLED_PLUGIN_ALLOWLIST, V1_EXCLUDED_FROM_DEFAULT, defaultBundledWorkspaceDir } from '../../src/core/runtime/bundled.js'
import { matchesSemverRange } from '../../src/core/semver.js'

// The two sets are read by different code paths that must never disagree
// about a name: `discoverBundledPlugins` checks the allowlist before the
// exclude set, so a name in both lands in `loaded`, while
// `ridersInDefaultSet` (src/core/cli/walkthrough.js) drops anything in
// `V1_EXCLUDED_FROM_DEFAULT`. Coverage (the union spanning the bundled
// workspace) does no work here; only disjointness keeps those two reads in
// agreement (issue #761, follow-up to PR #757's round-2 review).
//
// `composedRiders` in hypaware-core/smoke/flows/walkthrough_picker_to_first_query.js
// rests on this: it reads only `loaded` and expects that set to agree with
// what `loadPickerCatalog` writes. Break disjointness on a plugin that
// declares `compose_with` and that smoke goes red on a rider the install
// never receives, pointing at its golden rather than at the two-list edit
// that caused it. Break it on any other name and the smoke stays green,
// because only riders reach `ridersInDefaultSet`, even though
// `computeSelectedPlugins` (src/core/runtime/boot.js) still drops that name
// from both default boot profiles: `all-bundled` and the `all-available` one
// bare `hyp` and `hyp init` actually run. This test names the cause in both
// cases.
test('the default-activation allowlist and the excluded set are disjoint', () => {
  const overlap = [...V1_BUNDLED_PLUGIN_ALLOWLIST].filter((name) => V1_EXCLUDED_FROM_DEFAULT.has(name))
  assert.deepEqual(
    overlap,
    [],
    `plugin(s) ${overlap.join(', ')} appear in both V1_BUNDLED_PLUGIN_ALLOWLIST and `
    + 'V1_EXCLUDED_FROM_DEFAULT: discoverBundledPlugins checks the allowlist first, so '
    + 'these land in its `loaded` bucket while ridersInDefaultSet treats them as excluded. '
    + 'Remove the name from whichever set does not match its intended default-activation '
    + 'boundary.'
  )
})

// The dependency resolver drops a plugin whose `requires.plugins` range does
// not match the version of the plugin it names, so a stale range ships a
// bundled plugin that can never activate (issue #3073: the two Antigravity
// manifests asked for ai-gateway ^0.1.0 while the bundled gateway was 2.0.0).
// Each manifest validates fine on its own; only a check across the workspace
// sees the mismatch.
test('every bundled requires.plugins range matches the bundled version it names', () => {
  const workspaceDir = defaultBundledWorkspaceDir()
  /** @type {Map<string, { version: string, requires?: { plugins?: Record<string, string> } }>} */
  const manifests = new Map()
  for (const entry of fs.readdirSync(workspaceDir, { withFileTypes: true })) {
    const file = path.join(workspaceDir, entry.name, 'hypaware.plugin.json')
    if (!entry.isDirectory() || !fs.existsSync(file)) continue
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
    manifests.set(manifest.name, manifest)
  }
  assert.ok(manifests.size > 0, `no bundled manifests found under ${workspaceDir}`)

  /** @type {string[]} */
  const mismatches = []
  for (const [name, manifest] of manifests) {
    for (const [depName, range] of Object.entries(manifest.requires?.plugins ?? {})) {
      const dep = manifests.get(depName)
      if (dep && !matchesSemverRange(dep.version, range)) {
        mismatches.push(`${name} requires ${depName}@${range} but the bundled version is ${dep.version}`)
      }
    }
  }
  assert.deepEqual(mismatches, [], 'update the range in the listed manifest(s) to cover the bundled version')
})
