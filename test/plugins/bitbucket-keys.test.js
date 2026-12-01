// @ts-check

import assert from 'node:assert/strict'
import test from 'node:test'

import { edgeId, makeRowBuilders, nodeId } from '../../hypaware-core/plugins-workspace/context-graph/src/contract-kit.js'
import { createAiGatewayGraphContract } from '../../hypaware-core/plugins-workspace/ai-gateway-graph/src/graph_contract.js'
import * as hostKeys from '../../hypaware-core/plugins-workspace/ai-gateway-graph/src/graph-keys.js'
import * as githubKeys from '../../hypaware-core/plugins-workspace/github/src/keys.js'
import {
  accountId, actorKey, commitKey, fileKey, pullRequestKey, repoKey, repoSlug, repoSlugFromRemote, reviewKey,
} from '../../hypaware-core/plugins-workspace/bitbucket/src/keys.js'

const UUID = '11111111-1111-4111-8111-111111111111'
const SHA = '6DCB09B5B57875F334F61AEBED695E2E4193DB5E'

/** @param {string | null} key @returns {string} */
function req(key) {
  assert.ok(key, 'key helper returned a normalized (non-null) key')
  return key
}

// @ref LLP 0629#keys [tests]: every committed Bitbucket graph row keys on these digests
test('node and edge ids pin for the Bitbucket key recipes', () => {
  const repo = nodeId('Repo', req(repoKey('Acme/Widgets')))
  const commit = nodeId('Commit', req(commitKey(SHA)))
  const pr = nodeId('PullRequest', req(pullRequestKey('Acme/Widgets', 7)))
  const file = nodeId('File', req(fileKey('Acme/Widgets', './src/App.js')))
  const actor = nodeId('Actor', req(actorKey(`{${UUID}}`)))
  const review = nodeId('Review', req(reviewKey('Acme/Widgets', 7, UUID, 'APPROVED')))
  assert.equal(repo, 'b51413be990a3af1cad738e0')
  assert.equal(pr, 'fd6b4ee7af814a1bcf01d42f')
  assert.equal(file, '602b6d7f397be2bec23c6ea5')
  assert.equal(actor, '54e067b15fb7f4bd98b14b45')
  assert.equal(review, 'd2e1c9efd89d65bfcdfaaa6d')
  assert.equal(edgeId(commit, 'in', repo), 'b62293a9818dd56c58d52d9c')
  assert.equal(edgeId(pr, 'references', commit), '65cefa76635a0d190f7e3d74')
  assert.equal(edgeId(pr, 'touched', file), 'f38a4832e9e185b18867136a')
  assert.equal(edgeId(actor, 'submitted', review), 'f750bf65fa156040cc571a40')
  // A sha is global across git: the same commit on either forge is one node,
  // and this is the digest the GitHub pins carry for it.
  assert.equal(commit, 'c40ec7e789b96f5b036504dd')
  assert.equal(commit, nodeId('Commit', req(githubKeys.commitKey(SHA))))
})

test('keys are host-qualified, lowercased, and disjoint from GitHub keys', () => {
  assert.equal(repoKey('Acme/Widgets'), 'bitbucket.org/acme/widgets')
  assert.equal(fileKey('Acme/Widgets', '/src\\App.js'), 'bitbucket.org/acme/widgets:src/App.js', 'path case is preserved')
  assert.equal(pullRequestKey('acme/widgets', 7n), 'bitbucket.org/acme/widgets#7')
  assert.equal(actorKey(`{${UUID.toUpperCase()}}`), `bitbucket:${UUID}`)
  assert.equal(reviewKey('acme/widgets', '7', `{${UUID}}`, 'CHANGES_REQUESTED'), `bitbucket.org/acme/widgets#7:review:${UUID}:CHANGES_REQUESTED`)
  assert.notEqual(repoKey('acme/widgets'), githubKeys.repoKey('acme/widgets'), 'same workspace/repo on GitHub is a different Repo')
  assert.notEqual(nodeId('Actor', req(actorKey(UUID))), nodeId('Actor', req(githubKeys.actorKey('dev'))))
})

test('malformed values mint no key', () => {
  for (const value of ['', 'no-slash', 'a/b/c', 'a b/c', '../etc', 'a/..', 'a/b?x', 'a/b#x', null, 7, ['a/b']]) {
    assert.equal(repoSlug(value), null, JSON.stringify(value))
    assert.equal(repoKey(value), null, JSON.stringify(value))
  }
  assert.equal(repoSlug('_Team.x/.config-repo'), '_team.x/.config-repo')
  for (const value of ['', 'dev', '{not-a-uuid}', `${UUID}x`, null]) assert.equal(accountId(value), null)
  assert.equal(commitKey('6dcb09b5'), null, 'an abbreviated sha would never converge')
  assert.equal(commitKey(null), null)
  assert.equal(fileKey('acme/widgets', ''), null)
  assert.equal(fileKey('acme/widgets', './'), null)
  for (const id of [0, -1, 1.5, 'x', null]) assert.equal(pullRequestKey('acme/widgets', id), null)
  assert.equal(reviewKey('acme/widgets', 7, UUID, 'COMMENTED'), null)
  assert.equal(reviewKey('acme/widgets', 7, 'dev', 'APPROVED'), null)
})

test('only bitbucket.org remotes reduce to a repository, and never keep a credential', () => {
  for (const remote of [
    'git@bitbucket.org:Acme/Widgets.git',
    'https://dev@bitbucket.org/acme/widgets.git',
    'https://x-token-auth:secret-token@bitbucket.org/acme/widgets.git',
    'https://www.bitbucket.org/acme/widgets/',
    'ssh://git@bitbucket.org/acme/widgets.git',
    'ssh://git@altssh.bitbucket.org:443/acme/widgets.git',
  ]) assert.equal(repoSlugFromRemote(remote), 'acme/widgets', remote)
  for (const remote of [
    'git@github.com:acme/widgets.git',
    'https://gitlab.com/acme/widgets.git',
    'https://bitbucket.org.evil.test/acme/widgets.git',
    'https://evilbitbucket.org/acme/widgets.git',
    'https://bitbucket.org/acme/group/widgets.git',
    'https://bitbucket.org/acme',
    'acme/widgets',
    '',
    null,
  ]) assert.equal(repoSlugFromRemote(remote), null, String(remote))
})

// @ref LLP 0629#session-bridge [tests]: the session connector and the collector agree on every shared key
test('the session connector derives the same Repo and File keys from a Bitbucket remote', () => {
  const remotes = [
    'git@bitbucket.org:Acme/Widgets.git',
    'https://x-token-auth:secret-token@bitbucket.org/acme/widgets.git',
    'ssh://git@altssh.bitbucket.org:443/Acme/Widgets.git',
    'https://bitbucket.org/acme/group/widgets.git',
    'https://bitbucket.org/acme/..',
    'git@gitlab.com:acme/widgets.git',
    '',
  ]
  for (const remote of remotes) {
    const slug = repoSlugFromRemote(remote)
    assert.equal(hostKeys.repoKeyFromRemote(remote), slug ? repoKey(slug) : null, `repoKeyFromRemote(${JSON.stringify(remote)})`)
  }
  assert.equal(
    hostKeys.fileKeyFromParts('git@bitbucket.org:Acme/Widgets.git', '/work/widgets', '/work/widgets/src/App.js'),
    fileKey('acme/widgets', 'src/App.js'),
  )
  for (const sha of [SHA, SHA.toLowerCase()]) assert.equal(hostKeys.commitKey(sha), commitKey(sha))
  assert.equal(hostKeys.commitKey('6dcb09b5'), commitKey('6dcb09b5'), 'both sides refuse an abbreviated sha')
  // GitHub remotes are untouched by the Bitbucket branch.
  assert.equal(hostKeys.repoKeyFromRemote('git@github.com:Acme/Widgets.git'), 'acme/widgets')
})

test('a session recorded in a Bitbucket checkout converges on the collector nodes and edge', () => {
  const contract = createAiGatewayGraphContract({ nodeId, edgeId, makeRowBuilders })
  /** @param {'node' | 'edge'} kind @param {string} type @param {number} [nth] */
  const rule = (kind, type, nth = 0) => {
    const found = contract.rules.filter((r) => r.kind === kind && r.type === type)
    assert.ok(found[nth], `${kind} rule ${type} #${nth} exists`)
    return found[nth]
  }
  const ts = '2026-11-17T12:00:00.000Z'
  const remote = 'https://x-token-auth:secret-token@bitbucket.org/Acme/Widgets.git'
  const repo = rule('node', 'Repo').toRow({ git_remote: remote, message_created_at: ts })
  assert.equal(repo?.natural_key, 'bitbucket.org/acme/widgets')
  assert.equal(repo?.node_id, 'b51413be990a3af1cad738e0')
  const file = rule('node', 'File').toRow({
    tool_name: 'Edit', tool_args: { file_path: '/work/widgets/src/App.js' },
    git_remote: remote, repo_root: '/work/widgets', message_created_at: ts,
  })
  assert.equal(file?.node_id, '602b6d7f397be2bec23c6ea5')
  const commitInRepo = rule('edge', 'in', 1).toRow({ head_sha: SHA, git_remote: remote, message_created_at: ts })
  assert.equal(commitInRepo?.edge_id, 'b62293a9818dd56c58d52d9c')
})
